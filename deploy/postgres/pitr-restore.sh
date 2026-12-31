#!/usr/bin/env bash
set -euo pipefail
umask 077

usage() {
    echo "Usage: $0 --backup /path/to/base-ID --target /var/lib/aegistondoc-postgres/pitr/NAME (--snapshot-only | --target-time '2026-12-02T06:00:00Z') [--dry-run]"
    echo "--snapshot-only uses the WAL bundled with the snapshot, without an external WAL archive."
}

restore_root=/var/lib/aegistondoc-postgres/pitr
wal_dir=${AEGISTONDOC_WAL_DIR:-/var/lib/aegistondoc-postgres/wal}
key_file=${AEGISTONDOC_ARCHIVE_KEY_FILE:-/etc/aegistondoc/postgres/archive.key}
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
pg_bin=/usr/lib/postgresql/16/bin
backup=
target=
target_time=
snapshot_only=false
dry_run=false
fail() { echo "$*" >&2; exit 1; }

while (($#)); do
    case $1 in
        --backup) backup=${2:?Missing backup directory}; shift ;;
        --target) target=${2:?Missing restore directory}; shift ;;
        --target-time) target_time=${2:?Missing recovery target time}; shift ;;
        --snapshot-only) snapshot_only=true ;;
        --dry-run) dry_run=true ;;
        --help) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
    shift
done
[[ -n $backup && -n $target ]] || { usage >&2; exit 2; }
if $snapshot_only; then
    [[ -z $target_time ]] || { usage >&2; exit 2; }
else
    [[ -n $target_time ]] || { usage >&2; exit 2; }
    [[ $target_time =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] ||
        fail "Use UTC target time in YYYY-MM-DDTHH:MM:SSZ format."
    # PostgreSQL 16 requires a numeric offset here instead of the CLI's trailing Z.
    target_time=$(date -u -d "$target_time" '+%F %T+00') || fail "Invalid recovery target time."
fi
[[ $(id -un) == postgres ]] || fail "Run as postgres."

target_name=${target##*/}
[[ $target == "$restore_root/$target_name" && $target_name =~ ^[[:alnum:]][[:alnum:]_.-]*$ &&
   $(realpath -e -- "$restore_root") == "$restore_root" ]] ||
    fail "Target must be a direct child of the isolated restore directory $restore_root."
[[ -z ${PGDATA:-} || $(realpath -m -- "$PGDATA") != "$target" ]] ||
    fail "Refusing to restore into configured production PGDATA."

check_target() {
    [[ ! -L $target ]] || fail "Refusing a symlink restore target."
    if [[ -e $target ]]; then
        [[ -d $target ]] || fail "Restore target must be an empty directory."
        local contents
        contents=$(find "$target" -mindepth 1 -maxdepth 1 -print -quit) || fail "Cannot inspect restore target."
        [[ -z $contents ]] || fail "Restore target must be an empty directory."
    fi
}
if ! $dry_run; then
    exec 9>"$restore_root/.restore.lock"
    flock -x 9
fi
check_target

backup=$(realpath -e -- "$backup")
key_file=$(realpath -e -- "$key_file")
[[ -r $key_file && -s $key_file ]] || fail "Archive passphrase is required."
if ! $snapshot_only; then
    wal_dir=$(realpath -e -- "$wal_dir")
    [[ -d $wal_dir ]] || fail "WAL archive is required for PITR."
    # These paths are embedded in both PostgreSQL and shell configuration.
    for config_path in "$wal_dir" "$key_file" "$script_dir"; do
        [[ $config_path =~ ^/[[:alnum:]_./-]+$ ]] || fail "Unsupported path in restore command: $config_path"
    done
fi

(
    cd -- "$backup"
    expected=$(sha256sum -- base.tar.gz.enc manifest.json)
    [[ $(<base.tar.gz.enc.sha256) == "$expected" ]] || fail "Invalid base backup checksum."
    jq -e --arg id "${backup##*/}" \
        '.format == 1 and .postgres_major == 16 and .backup_id == $id and .archive == "base.tar.gz.enc"' \
        manifest.json >/dev/null
)
work=$(mktemp -d -- "$restore_root/.restore.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir -- "$work/archive" "$work/pgdata"
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 -pass "file:$key_file" \
    -in "$backup/base.tar.gz.enc" |
    tar -xzf - -C "$work/archive" --no-same-owner -- base.tar pg_wal.tar backup_manifest
tar -xf "$work/archive/base.tar" -C "$work/pgdata" --no-same-owner
mkdir -p -- "$work/pgdata/pg_wal"
tar -xf "$work/archive/pg_wal.tar" -C "$work/pgdata/pg_wal" --no-same-owner
mv -- "$work/archive/backup_manifest" "$work/pgdata/backup_manifest"
"$pg_bin/pg_verifybackup" "$work/pgdata"

if $dry_run; then
    if $snapshot_only; then
        printf 'Verified self-contained snapshot for an isolated restore to %s.\n' "$target"
        exit 0
    fi
    export AEGISTONDOC_WAL_DIR="$wal_dir" AEGISTONDOC_ARCHIVE_KEY_FILE="$key_file"
    shopt -s nullglob
    wal_files=("$wal_dir/"*.enc)
    ((${#wal_files[@]})) || fail "No archived WAL segments found."
    for wal in "${wal_files[@]}"; do
        name=${wal##*/}
        "$script_dir/archive-wal.sh" --verify "${name%.enc}"
    done
    printf 'Verified base backup and archived WAL files for an isolated restore to %s.\n' "$target"
    exit 0
fi

cd -- "$work/pgdata"
# Discard source overrides and any standby settings before generating isolated configuration.
rm -f -- postgresql.auto.conf standby.signal recovery.signal postgresql.conf pg_hba.conf pg_ident.conf
: > postgresql.auto.conf
: > pg_ident.conf
printf 'local all postgres peer\nlocal all all reject\n' > pg_hba.conf
cat > postgresql.conf <<EOF
listen_addresses = ''
port = 55432
unix_socket_directories = '$target'
unix_socket_permissions = 0700
archive_mode = off
shared_preload_libraries = 'age'
EOF
if ! $snapshot_only; then
    cat >> postgresql.conf <<EOF
restore_command = 'AEGISTONDOC_WAL_DIR=$wal_dir AEGISTONDOC_ARCHIVE_KEY_FILE=$key_file $script_dir/archive-wal.sh --restore "%f" "%p"'
recovery_target_time = '$target_time'
recovery_target_action = 'pause'
EOF
    touch recovery.signal
fi
cd -- "$restore_root"
check_target
mv -T -- "$work/pgdata" "$target"
printf 'Restore prepared. Start the isolated instance with %s/pg_ctl -D %s -l %s/recovery.log start\n' \
    "$pg_bin" "$target" "$target"
