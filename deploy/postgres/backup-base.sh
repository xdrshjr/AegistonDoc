#!/usr/bin/env bash
set -euo pipefail
umask 077

base_dir=${AEGISTONDOC_BASE_BACKUP_DIR:-/var/lib/aegistondoc-postgres/base}
key_file=${AEGISTONDOC_ARCHIVE_KEY_FILE:-/etc/aegistondoc/postgres/archive.key}
retention_days=${AEGISTONDOC_BACKUP_RETENTION_DAYS:-7}
keep_count=${AEGISTONDOC_BACKUP_KEEP_COUNT:-3}
pg_bin=/usr/lib/postgresql/16/bin
dry_run=false
case ${1:-} in
    '') ;;
    --dry-run) dry_run=true; shift ;;
    --help)
        echo "Usage: $0 [--dry-run] (run as postgres)"
        echo "AEGISTONDOC_BACKUP_RETENTION_DAYS: maximum age in days (default 7)"
        echo "AEGISTONDOC_BACKUP_KEEP_COUNT: maximum snapshots (default 3, newest always kept)"
        exit 0 ;;
    *) exit 2 ;;
esac
[[ $# == 0 ]] || exit 2
[[ $(id -un) == postgres ]] || { echo "Run as postgres." >&2; exit 1; }
[[ $retention_days =~ ^[1-9][0-9]{0,3}$ ]] || { echo "Invalid retention days." >&2; exit 2; }
[[ $keep_count =~ ^[1-9][0-9]{0,3}$ ]] || { echo "Invalid keep count." >&2; exit 2; }
[[ -d $base_dir && -w $base_dir && -r $key_file && -s $key_file ]] ||
    { echo "Backup directory and archive passphrase are required." >&2; exit 1; }
base_dir=$(realpath -e -- "$base_dir")
key_file=$(realpath -e -- "$key_file")

if $dry_run; then
    "$pg_bin/pg_isready" -h /var/run/postgresql -p 5432 -U postgres
    printf 'Would back up PostgreSQL 16 to %s and keep up to %s snapshots for %s days (newest always kept).\n' \
        "$base_dir" "$keep_count" "$retention_days"
    exit 0
fi

exec 9>"$base_dir/.backup.lock"
flock -x 9
work=$(mktemp -d -- "$base_dir/.backup.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
backup_id=base-$(date -u +%Y%m%dT%H%M%SZ)-${work##*.}
mkdir -- "$work/pg" "$work/publish"

"$pg_bin/pg_basebackup" --host=/var/run/postgresql --port=5432 --username=postgres \
    --no-password --pgdata="$work/pg" --format=tar --wal-method=stream --manifest-checksums=SHA256
archives=("$work/pg/"*.tar)
[[ ${#archives[@]} == 2 && -s $work/pg/base.tar && -s $work/pg/pg_wal.tar ]] ||
    { echo "Only clusters without external tablespaces are supported." >&2; exit 1; }

cd -- "$work/publish"
tar -czf - -C "$work/pg" base.tar pg_wal.tar backup_manifest |
    openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 -salt \
        -pass "file:$key_file" -out base.tar.gz.enc
jq -n --arg id "$backup_id" --arg created_at "$(date -u +%FT%TZ)" \
    '{format: 1, postgres_major: 16, backup_id: $id, created_at: $created_at, archive: "base.tar.gz.enc"}' \
    > manifest.json
sha256sum -- base.tar.gz.enc manifest.json > base.tar.gz.enc.sha256
sync -- base.tar.gz.enc manifest.json base.tar.gz.enc.sha256 .
cd -- "$base_dir"
mv -T -- "$work/publish" "$backup_id"
sync -- .
printf 'Published %s/%s\n' "$base_dir" "$backup_id"

# Only prune completed base snapshots. WAL retention depends on the recovery window and timelines.
# Reserve the new snapshot even if timestamps tie or the clock moved backwards.
export LC_ALL=C
snapshots=(./base-*)
cutoff=$(($(date +%s) - retention_days * 86400))
kept=1
for ((i=${#snapshots[@]}-1; i>=0; i--)); do
    old=${snapshots[i]}
    [[ $old != "./$backup_id" ]] || continue
    [[ $old =~ ^\./base-[0-9]{8}T[0-9]{6}Z-[[:alnum:]]{8}$ &&
       -d $old && ! -L $old && -f $old/manifest.json && -f $old/base.tar.gz.enc.sha256 ]] || continue
    modified=$(stat -c %Y -- "$old")
    if ((kept >= keep_count || modified < cutoff)); then
        rm -rf -- "$old"
    else
        ((kept += 1))
    fi
done
