#!/usr/bin/env bash
# Root-owned sudo entrypoint installed at /usr/local/sbin/aegistondoc-deploy.
# Allows the restricted `deploy` user to deploy a verified release archive from /opt/aegistondoc/incoming/.
set -euo pipefail

usage() {
    echo "Usage: $0 [--dry-run] [--keep-releases N] <release-filename.tar.gz>"
}

dry_run=false
keep_releases=5
while (($#)); do
    case $1 in
        --dry-run) dry_run=true; shift ;;
        --keep-releases)
            keep_releases=${2:?Missing keep-releases value}
            [[ $keep_releases =~ ^[1-9][0-9]*$ ]] || { usage >&2; exit 2; }
            shift 2
            ;;
        --help) usage; exit 0 ;;
        --) shift; break ;;
        -*) usage >&2; exit 2 ;;
        *) break ;;
    esac
done
[[ $# == 1 ]] || { usage >&2; exit 2; }
[[ $EUID == 0 ]] || { echo "Must be invoked as root via sudo." >&2; exit 1; }

filename=$1
[[ $filename =~ ^[A-Za-z0-9._-]+\.tar\.gz$ && $filename != *..* ]] ||
    { echo "Invalid release filename: $filename" >&2; exit 2; }

incoming_dir=/opt/aegistondoc/incoming
archive=$incoming_dir/$filename
checksum=$archive.sha256

[[ -f $archive && ! -L $archive ]] || { echo "Missing release archive: $archive" >&2; exit 1; }
[[ -f $checksum && ! -L $checksum ]] || { echo "Missing checksum file: $checksum" >&2; exit 1; }

(
    cd -- "$incoming_dir"
    sha256sum --check --strict --quiet "$filename.sha256"
)

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

tar -xzf "$archive" -C "$work" --no-same-owner --no-same-permissions ./deploy/systemd/deploy-online-release.sh
deploy_script=$work/deploy/systemd/deploy-online-release.sh
[[ -f $deploy_script && ! -L $deploy_script ]] ||
    { echo "Release archive is missing deploy/systemd/deploy-online-release.sh" >&2; exit 1; }

bash "$deploy_script" --dry-run "$archive"
if $dry_run; then
    exit 0
fi

bash "$deploy_script" --keep-releases "$keep_releases" "$archive"
rm -f -- "$archive" "$checksum"
