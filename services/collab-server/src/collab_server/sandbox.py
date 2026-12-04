"""Bubblewrap isolation and a trusted-script runner for local development."""

import asyncio
import ctypes
import os
import shutil
import signal
import stat
import subprocess
import sys
import sysconfig
from collections.abc import Callable
from ctypes import wintypes
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory
from threading import Lock, Thread
from typing import BinaryIO, Literal

Backend = Literal["auto", "bwrap", "local"]
_SYSTEM_MOUNTS = ("/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc/ld.so.cache")
_LOCAL_GATE = """
import runpy, sys
if sys.stdin.buffer.read(1) == b'1':
    script, site_packages, *args = sys.argv[1:]
    sys.path.append(site_packages)
    sys.argv = [script, *args]
    runpy.run_path(script, run_name='__main__')
"""


@dataclass(frozen=True)
class SandboxRequest:
    workspace_dir: Path
    script_path: str
    args: tuple[str, ...] = ()
    trusted: bool = False


@dataclass(frozen=True)
class SandboxResult:
    returncode: int
    stdout: bytes
    stderr: bytes
    timed_out: bool
    output_truncated: bool


def build_bwrap_command(
    bwrap: str,
    workspace_dir: Path,
    command: tuple[str, ...],
    *,
    mounts: tuple[str, ...] = (),
    script: Path | None = None,
) -> list[str]:
    """Build the production command from explicitly selected runtime mounts."""
    argv = [
        bwrap,
        "--unshare-user",
        "--unshare-net",
        "--unshare-pid",
        "--unshare-ipc",
        "--unshare-uts",
        "--die-with-parent",
        "--new-session",
        "--cap-drop",
        "ALL",
        "--clearenv",
        "--setenv",
        "PATH",
        "/usr/bin:/bin",
        "--setenv",
        "HOME",
        "/tmp",
        "--setenv",
        "TMPDIR",
        "/tmp",
        "--setenv",
        "LANG",
        "C.UTF-8",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
    ]
    for mount in mounts:
        argv.extend(("--ro-bind", mount, mount))
    argv.extend(("--ro-bind", str(workspace_dir), "/workspace", "--tmpfs", "/tmp"))
    if script is not None:
        argv.extend(("--ro-bind", str(script), "/tmp/sandbox-script.py"))
    return [*argv, "--chdir", "/workspace", "--", *command]


def _script_path(path: str) -> PurePosixPath:
    if any(part in {"", ".", ".."} for part in path.split("/")) or any(
        char in path for char in ("\\", ":", "\x00")
    ):
        raise ValueError("Script must be a workspace-relative path")
    candidate = PurePosixPath(path)
    if candidate.suffix != ".py":
        raise ValueError("Sandbox scripts must be Python files")
    return candidate


def _check_entry(path: Path) -> os.stat_result:
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or (
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    ):
        raise ValueError(f"Workspace links are forbidden: {path.name}")
    return info


def _project_workspace(source: Path, target: Path) -> None:
    if not stat.S_ISDIR(_check_entry(source).st_mode):
        raise ValueError("Sandbox workspace must be a directory")
    target.mkdir()
    for entry in source.iterdir():
        info = _check_entry(entry)
        destination = target / entry.name
        if stat.S_ISDIR(info.st_mode):
            _project_workspace(entry, destination)
        elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
            shutil.copyfile(entry, destination, follow_symlinks=False)
            _check_entry(destination)
        else:
            raise ValueError(
                f"Workspace entry must be a regular, unlinked file: {entry.name}"
            )


class _IO_COUNTERS(ctypes.Structure):
    _fields_ = [
        (name, ctypes.c_uint64)
        for name in (
            "ReadOperationCount",
            "WriteOperationCount",
            "OtherOperationCount",
            "ReadTransferCount",
            "WriteTransferCount",
            "OtherTransferCount",
        )
    ]


class _JOB_BASIC_LIMITS(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_int64),
        ("PerJobUserTimeLimit", ctypes.c_int64),
        ("LimitFlags", wintypes.DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", wintypes.DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", wintypes.DWORD),
        ("SchedulingClass", wintypes.DWORD),
    ]


class _JOB_LIMITS(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", _JOB_BASIC_LIMITS),
        ("IoInfo", _IO_COUNTERS),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


class _WindowsJob:
    # The platform guard makes these assignments unreachable for Linux type checking.
    kernel: ctypes.CDLL
    handle: int
    _win_error: Callable[[int], OSError]
    _last_error: Callable[[], int]

    def __init__(self) -> None:
        if sys.platform != "win32":
            raise RuntimeError("Job Objects require Windows")
        self._win_error = ctypes.WinError
        self._last_error = ctypes.get_last_error
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        kernel.CreateJobObjectW.restype = wintypes.HANDLE
        kernel.SetInformationJobObject.argtypes = [
            wintypes.HANDLE,
            ctypes.c_int,
            ctypes.c_void_p,
            wintypes.DWORD,
        ]
        kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
        self.kernel = kernel
        self.handle = kernel.CreateJobObjectW(None, None)
        if not self.handle:
            raise self._win_error(self._last_error())
        limits = _JOB_LIMITS()
        limits.BasicLimitInformation.LimitFlags = (
            0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        )
        if not kernel.SetInformationJobObject(
            self.handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)
        ):
            error = self._win_error(self._last_error())
            self.close()
            raise error

    def assign(self, pid: int) -> None:
        process = self.kernel.OpenProcess(0x0101, False, pid)  # SET_QUOTA | TERMINATE
        if not process:
            raise self._win_error(self._last_error())
        try:
            if not self.kernel.AssignProcessToJobObject(self.handle, process):
                raise self._win_error(self._last_error())
        finally:
            self.kernel.CloseHandle(process)

    def terminate(self) -> None:
        if not self.kernel.TerminateJobObject(self.handle, 1):
            raise self._win_error(self._last_error())

    def close(self) -> None:
        self.kernel.CloseHandle(self.handle)


class _Output:
    def __init__(self, limit: int):
        self.limit = limit
        self.lock = Lock()
        self.truncated = False

    def drain(self, pipe: BinaryIO, output: bytearray) -> None:
        with pipe:
            while chunk := pipe.read(16384):
                with self.lock:
                    count = min(len(chunk), self.limit)
                    output.extend(chunk[:count])
                    self.limit -= count
                    self.truncated |= count < len(chunk)


class SandboxExecutor:
    def __init__(
        self,
        *,
        backend: Backend = "auto",
        production: bool = False,
        timeout: float = 30,
        max_output_bytes: int = 262144,
    ):
        self.backend = (
            ("bwrap" if sys.platform == "linux" else "local")
            if backend == "auto"
            else backend
        )
        if production and self.backend != "bwrap":
            raise ValueError("Production script execution requires bubblewrap")
        if self.backend == "bwrap" and sys.platform != "linux":
            raise ValueError("Bubblewrap requires Linux")
        if timeout <= 0 or max_output_bytes <= 0:
            raise ValueError("Sandbox limits must be positive")
        self.timeout = timeout
        self.max_output_bytes = max_output_bytes

    async def execute(self, request: SandboxRequest) -> SandboxResult:
        return await asyncio.to_thread(self._execute, request)

    async def execute_script(
        self,
        workspace_dir: Path,
        source: str,
        *,
        trusted: bool = False,
    ) -> SandboxResult:
        """Execute source with a read-only workspace in production."""
        request = SandboxRequest(workspace_dir, "sandbox-script.py", trusted=trusted)
        return await asyncio.to_thread(self._execute, request, source)

    def _execute(
        self, request: SandboxRequest, source: str | None = None
    ) -> SandboxResult:
        if self.backend == "local" and not request.trusted:
            raise PermissionError(
                "Local development execution requires a trusted script"
            )
        relative_script = _script_path(request.script_path)
        # This is a service-owned input directory. Copy before launch so local scripts
        # can only mutate their disposable working copy through workspace-relative paths.
        if ".." in request.workspace_dir.parts:
            raise ValueError("Workspace directory must be canonical")
        workspace = request.workspace_dir.absolute()
        for parent in reversed(workspace.parents):
            _check_entry(parent)
        with TemporaryDirectory(prefix="collab-sandbox-") as location:
            root = Path(location)
            projected = root / "workspace"
            _project_workspace(workspace, projected)
            if source is not None:
                script = root / "sandbox-script.py"
                script.write_text(source, encoding="utf-8")
            else:
                script = projected.joinpath(*relative_script.parts)
                if not script.is_file():
                    raise ValueError("Script file does not exist in the workspace")

            if self.backend == "bwrap":
                bwrap = shutil.which("bwrap")
                if bwrap is None:
                    raise RuntimeError("Bubblewrap executable is unavailable")
                sandbox_script = (
                    "/tmp/sandbox-script.py"
                    if source is not None
                    else f"/workspace/{relative_script}"
                )
                command = build_bwrap_command(
                    bwrap,
                    projected,
                    (sys.executable, "-I", "-B", sandbox_script, *request.args),
                    mounts=_runtime_mounts(),
                    script=script if source is not None else None,
                )
                return self._execute_process(command, projected, {})

            scratch = root / "tmp"
            scratch.mkdir()
            env = {
                "HOME": str(root),
                "TMP": str(scratch),
                "TEMP": str(scratch),
                "TMPDIR": str(scratch),
            }
            if sys.platform == "win32":
                env["SYSTEMROOT"] = os.environ.get("SYSTEMROOT", r"C:\Windows")
                executable = str(Path(sys.base_prefix) / "python.exe")
                command = [
                    executable,
                    "-I",
                    "-S",
                    "-B",
                    "-c",
                    _LOCAL_GATE,
                    str(script),
                    sysconfig.get_path("purelib"),
                    *request.args,
                ]
            else:
                command = [sys.executable, "-I", "-B", str(script), *request.args]
            return self._execute_process(command, projected, env)

    def _execute_process(
        self, command: list[str], cwd: Path, env: dict[str, str]
    ) -> SandboxResult:
        windows = sys.platform == "win32"
        job = _WindowsJob() if windows else None
        try:
            process = subprocess.Popen(
                command,
                cwd=cwd,
                env=env,
                stdin=subprocess.PIPE if windows else subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                start_new_session=not windows,
                creationflags=subprocess.CREATE_NO_WINDOW
                if sys.platform == "win32"
                else 0,
            )
        except BaseException:
            if job:
                job.close()
            raise

        assert process.stdout is not None and process.stderr is not None
        stdout, stderr = bytearray(), bytearray()
        output = _Output(self.max_output_bytes)
        readers = [
            Thread(target=output.drain, args=(process.stdout, stdout)),
            Thread(target=output.drain, args=(process.stderr, stderr)),
        ]
        for reader in readers:
            reader.start()

        timed_out = False
        try:
            if job:
                assert process.stdin is not None
                with process.stdin:
                    # The bootstrap waits here, before any script code can spawn children.
                    job.assign(process.pid)
                    process.stdin.write(b"1")
            process.wait(timeout=self.timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
            if job:
                job.terminate()
        finally:
            if job:
                job.close()
                if process.poll() is None:
                    process.kill()
            elif sys.platform != "win32":
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            returncode = process.wait()
            for reader in readers:
                reader.join()
        return SandboxResult(
            returncode, bytes(stdout), bytes(stderr), timed_out, output.truncated
        )


def _runtime_mounts() -> tuple[str, ...]:
    mounts = [path for path in _SYSTEM_MOUNTS if Path(path).exists()]
    for prefix in (sys.base_prefix, sys.prefix):
        if not any(Path(prefix).is_relative_to(path) for path in mounts):
            mounts.append(prefix)
    return tuple(mounts)
