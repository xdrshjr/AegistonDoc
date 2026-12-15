#!/usr/bin/env bash
set -euo pipefail
umask 077

wal_dir=${AEGISTONDOC_WAL_DIR:-/var/lib/aegistondoc-postgres/wal}
key_file=${AEGISTONDOC_ARCHIVE_KEY_FILE:-/etc/aegistondoc/postgres/archive.key}
cipher=(-aes-256-cbc -pbkdf2 -iter 600000 -md sha256 -pass "file:$key_file")

fail() { echo "$*" >&2; exit 1; }

case ${1:-} in
    --restore) [[ $# == 3 ]] || exit 2; action=restore; name=$2; destination=$3 ;;
    --verify) [[ $# == 2 ]] || exit 2; action=verify; name=$2 ;;
    *) [[ $# == 2 ]] || exit 2; action=archive; source_file=$1; name=$2 ;;
esac

[[ $name =~ ^([0-9A-F]{24}(\.partial|\.[0-9A-F]{8}\.backup)?|[0-9A-F]{8}\.history)$ ]] ||
    fail "Invalid WAL archive filename: $name"
[[ -d $wal_dir && -f $key_file && -r $key_file && -s $key_file ]] ||
    fail "WAL archive directory and nonempty passphrase file are required."

if [[ $action == archive && $source_file != /* ]]; then
    source_file=$PWD/$source_file
elif [[ $action == restore && $destination != /* ]]; then
    destination=$PWD/$destination
fi
cd -- "$wal_dir"
encrypted=$name.enc
checksum=$encrypted.sha256

verify_checksum() {
    local actual expected
    [[ -f $encrypted && ! -L $encrypted && -f $checksum && ! -L $checksum ]] || return 1
    actual=$(sha256sum -- "$encrypted") || return 1
    expected=$(<"$checksum")
    [[ $actual == "$expected" ]]
}

if [[ $action != archive ]]; then
    [[ -e $encrypted ]] || exit 1
    verify_checksum || fail "Invalid archived WAL checksum: $name"
    if [[ $action == verify ]]; then
        openssl enc -d "${cipher[@]}" -in "$encrypted" -out /dev/null
    else
        tmp=$(mktemp -- "${destination}.XXXXXX")
        trap 'rm -f -- "$tmp"' EXIT
        openssl enc -d "${cipher[@]}" -in "$encrypted" -out "$tmp"
        mv -T -- "$tmp" "$destination"
    fi
    exit 0
fi

exec 9>.archive.lock
flock -x 9
if [[ -e $encrypted || -L $encrypted ]]; then
    verify_checksum || fail "Existing archive is incomplete or damaged: $name"
    openssl enc -d "${cipher[@]}" -in "$encrypted" | cmp -s -- "$source_file" - ||
        fail "Existing archive does not match the source WAL: $name"
    sync -- "$checksum" "$encrypted" .
    exit 0
fi

tmp=$(mktemp -d -- .wal.XXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
openssl enc "${cipher[@]}" -salt -in "$source_file" -out "$tmp/$encrypted"
(cd -- "$tmp"; sha256sum -- "$encrypted" > "$checksum")
sync -- "$tmp/$encrypted" "$tmp/$checksum"
# The ciphertext is the commit marker. A retry can replace a checksum left by an interrupted write.
mv -T -- "$tmp/$checksum" "$checksum"
sync -- .
mv -T -- "$tmp/$encrypted" "$encrypted"
sync -- .
