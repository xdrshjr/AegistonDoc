import ctypes
import os
import sys
from ctypes import wintypes
from pathlib import Path

import pytest
from collab_server.sandbox import SandboxExecutor, SandboxRequest, build_bwrap_command


def test_bwrap_command_isolation(tmp_path: Path):
    script = tmp_path / "script.py"
    argv = build_bwrap_command(
        "/usr/bin/bwrap",
        tmp_path,
        ("/usr/bin/python3", "-I", "/tmp/sandbox-script.py"),
        mounts=("/usr",),
        script=script,
    )
    assert argv[0] == "/usr/bin/bwrap"
    for flag in (
        "--unshare-net",
        "--unshare-pid",
        "--die-with-parent",
        "--new-session",
        "--clearenv",
    ):
        assert flag in argv
    assert argv[argv.index(str(tmp_path)) - 1 : argv.index(str(tmp_path)) + 2] == [
        "--ro-bind",
        str(tmp_path),
        "/workspace",
    ]
    assert argv[argv.index("--tmpfs") : argv.index("--tmpfs") + 2] == [
        "--tmpfs",
        "/tmp",
    ]
    assert argv[-6:] == [
        "--chdir",
        "/workspace",
        "--",
        "/usr/bin/python3",
        "-I",
        "/tmp/sandbox-script.py",
    ]
    with pytest.raises(ValueError, match="requires bubblewrap"):
        SandboxExecutor(backend="local", production=True)


async def test_local_projects_workspace_and_limits_environment_and_output(
    tmp_path: Path, monkeypatch
):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "outline.md").write_text("original")
    sensitive = (
        "JWT_SECRET_KEY",
        "INTERNAL_SIDECAR_SECRET",
        "DASHSCOPE_API_KEY",
        "TEST_DATABASE_URL",
        "OSS_ACCESS_KEY_ID",
    )
    for name in sensitive:
        monkeypatch.setenv(name, "secret")
    runner = SandboxExecutor(backend="local", timeout=5, max_output_bytes=256)
    result = await runner.execute_script(
        workspace,
        f"""
import os, sys
from pathlib import Path
assert not any(key in os.environ for key in {sensitive!r})
path = Path("outline.md")
assert path.read_text() == "original"
path.write_text("changed")
print("isolated", flush=True)
sys.stdout.write("o" * 4096)
sys.stderr.write("e" * 4096)
""",
        trusted=True,
    )
    assert result.returncode == 0, result.stderr
    assert not result.timed_out and result.output_truncated
    assert len(result.stdout) + len(result.stderr) == 256
    assert (workspace / "outline.md").read_text() == "original"

    with pytest.raises(PermissionError):
        await runner.execute_script(workspace, "raise RuntimeError('untrusted')")


@pytest.mark.parametrize(
    "path", ["../outside.py", "inner/../../outside.py", "/outside.py", r"C:\outside.py"]
)
async def test_reject_workspace_escape(tmp_path: Path, path: str):
    runner = SandboxExecutor(backend="local")
    with pytest.raises(ValueError, match="workspace-relative"):
        await runner.execute(SandboxRequest(tmp_path, path, trusted=True))


async def test_reject_linked_script(tmp_path: Path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside = tmp_path / "outside.py"
    outside.write_text("raise RuntimeError")
    os.link(outside, workspace / "script.py")
    runner = SandboxExecutor(backend="local")
    with pytest.raises(ValueError, match="unlinked"):
        await runner.execute(SandboxRequest(workspace, "script.py", trusted=True))


@pytest.mark.skipif(sys.platform != "win32", reason="Windows Job Object integration")
async def test_windows_timeout_terminates_subprocess_tree(tmp_path: Path):
    runner = SandboxExecutor(backend="local", timeout=2)
    result = await runner.execute_script(
        tmp_path,
        """
import subprocess, sys, time
child = subprocess.Popen([sys.executable, "-I", "-c", "import time; time.sleep(60)"])
print(child.pid, flush=True)
time.sleep(60)
""",
        trusted=True,
    )
    assert result.timed_out and result.returncode != 0
    pid = int(result.stdout.strip())
    if sys.platform == "win32":
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if handle:
            try:
                assert kernel.WaitForSingleObject(handle, 1000) == 0
            finally:
                kernel.CloseHandle(handle)
        else:
            assert (
                ctypes.get_last_error() == 87
            )  # ERROR_INVALID_PARAMETER: PID has exited
