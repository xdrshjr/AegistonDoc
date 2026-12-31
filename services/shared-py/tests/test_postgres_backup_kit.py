import os
import shutil
import subprocess
from pathlib import Path

import pytest

KIT = Path(__file__).resolve().parents[3] / "deploy" / "postgres"


def read(name: str) -> str:
    return (KIT / name).read_text(encoding="utf-8")


@pytest.fixture
def bash() -> str:
    git = shutil.which("git")
    if os.name == "nt" and git:
        git_bash = Path(git).parents[1] / "bin" / "bash.exe"
        if git_bash.is_file():
            return str(git_bash)
    executable = shutil.which("bash")
    if not executable or "WindowsApps" in executable:
        pytest.skip("Bash unavailable")
    return executable


def test_snapshot_defaults_and_restore_guards():
    active = {
        line.partition("=")[0].strip(): line.partition("=")[2].strip()
        for line in read("aegistondoc.conf").splitlines()
        if "=" in line and not line.startswith("#")
    }
    assert active["archive_mode"] == "off"
    assert active["wal_level"] == "replica"
    assert active["max_wal_senders"] == "5"
    assert {"archive_command", "archive_timeout"}.isdisjoint(active)
    backup = read("backup-base.sh")
    assert "--wal-method=stream" in backup
    assert "base.tar pg_wal.tar backup_manifest" in backup
    assert "AEGISTONDOC_BACKUP_KEEP_COUNT:-3" in backup
    assert "AEGISTONDOC_BACKUP_RETENTION_DAYS:-7" in backup
    restore = read("pitr-restore.sh")
    assert "[[ ! -L $target ]]" in restore
    assert 'realpath -m -- "$PGDATA"' in restore
    assert "archive_mode = off" in restore and "port = 55432" in restore
    assert "local all postgres peer" in restore
    assert """date -u -d "$target_time" '+%F %T+00'""" in restore
    assert restore.index("pg_verifybackup") < restore.index("if $dry_run; then")
    pitr = restore.rsplit("if ! $snapshot_only; then", 1)[1].split("\nfi")[0]
    assert "restore_command =" in pitr and "touch recovery.signal" in pitr


def test_daily_backup_units():
    assert {
        "Requisite=postgresql@16-main.service",
        "Type=oneshot",
        "User=postgres",
        "Group=postgres",
        "UMask=0077",
        "ExecStart=/usr/local/lib/aegistondoc/postgres/backup-base.sh",
        "ProtectSystem=strict",
        "ReadWritePaths=/var/lib/aegistondoc-postgres/base",
        "NoNewPrivileges=true",
        "TimeoutStartSec=2h",
    } <= set(read("aegistondoc-pg-backup.service").splitlines())
    assert {
        "OnCalendar=*-*-* 03:15:00",
        "RandomizedDelaySec=15m",
        "Persistent=true",
        "WantedBy=timers.target",
    } <= set(read("aegistondoc-pg-backup.timer").splitlines())
    installer = read("install-pg16-extensions.sh")
    assert "aegistondoc-pg-backup.{service,timer}" in installer
    assert "(root:postgres, 0640)" in installer


def test_script_interfaces(bash: str):
    for script in KIT.glob("*.sh"):
        subprocess.run([bash, "-n", script.name], cwd=KIT, check=True)
    for script, flags in (
        ("backup-base.sh", ["BACKUP_KEEP_COUNT", "BACKUP_RETENTION_DAYS"]),
        ("pitr-restore.sh", ["--snapshot-only", "--target-time"]),
    ):
        help_text = subprocess.check_output(
            [bash, script, "--help"], cwd=KIT, text=True
        )
        assert all(flag in help_text for flag in flags)
    restore = [bash, "pitr-restore.sh", "--backup", "x", "--target", "y"]
    for args in ([], ["--snapshot-only", "--target-time", "2026-12-02T06:00:00Z"]):
        assert subprocess.run(restore + args, cwd=KIT, check=False).returncode == 2
    for bad_time in ("2026-02-29T00:00:00Z", "2026-12-02 06:00:00+00"):
        result = subprocess.run(
            restore + ["--target-time", bad_time],
            cwd=KIT,
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode == 1
        assert "target time" in result.stderr.lower()


@pytest.mark.parametrize("limit", [1, 3])
def test_prune_completed_snapshots(bash: str, tmp_path: Path, limit: int):
    names = [f"base-2026010{i}T000000Z-abcdefgh" for i in range(1, 7)]
    current, _oldest, middle, latest, expired, incomplete = names
    for name in names + ["base-invalid"]:
        directory = tmp_path / name
        directory.mkdir()
        (directory / "manifest.json").touch()
        if name != incomplete:
            (directory / "base.tar.gz.enc.sha256").touch()
    for name in (expired, current):
        os.utime(tmp_path / name, (1700000000, 1700000000))

    # Exercise just the pruning loop after publication, without a live cluster.
    script = read("backup-base.sh")
    prune = script[script.index("export LC_ALL=C") :]
    setup = f"set -euo pipefail; backup_id={current}; keep_count={limit}; retention_days=7\n"
    subprocess.run([bash, "-c", setup + prune], cwd=tmp_path, check=True)
    expected = {current, incomplete, "base-invalid"}
    if limit == 3:
        expected.update([middle, latest])
    assert {p.name for p in tmp_path.iterdir()} == expected
