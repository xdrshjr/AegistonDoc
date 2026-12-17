#!/usr/bin/env bash
set -euo pipefail

usage() {
    echo "Usage: $0 [--dry-run] /path/to/aegistondoc.tar.gz"
}

dry_run=false
case ${1:-} in
    --dry-run) dry_run=true; shift ;;
    --help) usage; exit 0 ;;
esac
[[ $# == 1 && -f $1 ]] || { usage >&2; exit 2; }
archive=$(realpath -e -- "$1")
prefix=/opt/aegistondoc
env_dir=/etc/aegistondoc
units=(docx-sidecar phoenix collab-server kb-server kb-workers kb-beat)
envs=(sidecar phoenix collab kb kb-worker kb-beat collab-migration kb-migration)

if $dry_run; then
    bundle=$(mktemp -d)
else
    [[ $EUID == 0 ]] || { echo "Run as root, or use --dry-run." >&2; exit 1; }
    umask 022
    install -d -m 0755 "$prefix/releases"
    exec 9>"$prefix/.deploy.lock"
    flock -x 9
    bundle=$(mktemp -d -- "$prefix/releases/release-$(date -u +%Y%m%dT%H%M%SZ).XXXXXXXX")
fi
activated=false
staged_link=
cleanup() {
    if [[ -n $staged_link ]]; then rm -f -- "$staged_link"; fi
    if ! $activated; then rm -rf -- "$bundle"; fi
}
trap cleanup EXIT

# Extract only archives from the trusted build host. The checksum inventory detects transfer errors.
tar -xzf "$archive" -C "$bundle" --no-same-owner --no-same-permissions
(
    cd -- "$bundle"
    test -f SHA256SUMS && test ! -L SHA256SUMS
    find . -type f ! -path ./SHA256SUMS -print0 | LC_ALL=C sort -z |
        xargs -0 -r sha256sum | cmp -s -- SHA256SUMS -
    find . -type l -printf '%p -> %l\n' | LC_ALL=C sort | cmp -s -- SYMLINKS -
    find . -type l -print0 | while IFS= read -r -d '' link; do
        resolved=$(realpath -e -- "$link")
        [[ $resolved == "$bundle/"* ]] || { echo "External release symlink: $link" >&2; exit 1; }
    done
    sha256sum --check --strict --quiet SHA256SUMS
)

if $dry_run; then
    echo "Release verified. Deployment would install wheelhouses, migrate collab and kb, restart and probe the services."
    exit 0
fi

for name in "${envs[@]}"; do
    env_file=$env_dir/$name.env
    [[ -f $env_file && ! -L $env_file && $(stat -c '%u:%a' -- "$env_file") =~ ^0:(400|600)$ ]] ||
        { echo "$env_file must be a root-owned regular file with mode 0400 or 0600." >&2; exit 1; }
done
python=$(command -v python3.12) || { echo "Install Python 3.12 on the host." >&2; exit 1; }
command -v uv >/dev/null
test -x /usr/bin/node
test -x /usr/bin/bwrap
if ! id aegistondoc >/dev/null 2>&1; then
    useradd --system --user-group --home-dir /var/lib/aegistondoc --shell /usr/sbin/nologin aegistondoc
fi
chmod -R a+rX "$bundle"
chmod 0755 "$bundle"
uv venv --offline --no-python-downloads --python "$python" "$bundle/.venv"
uv venv --offline --no-python-downloads --python "$python" "$bundle/.venv-phoenix"
uv pip install --python "$bundle/.venv/bin/python" --offline --no-index --only-binary :all: \
    --find-links "$bundle/wheelhouse" --require-hashes --requirement "$bundle/requirements.txt"
uv pip install --python "$bundle/.venv/bin/python" --offline --no-index --only-binary :all: \
    --find-links "$bundle/wheelhouse" --no-deps --requirement "$bundle/workspace-packages.txt"
uv pip install --python "$bundle/.venv-phoenix/bin/python" --offline --no-index --only-binary :all: \
    --find-links "$bundle/phoenix-wheelhouse" --requirement "$bundle/requirements-phoenix.txt"

systemctl start postgresql@16-main.service redis-server.service
if [[ -L $prefix/current ]]; then
    systemctl stop kb-beat.service kb-workers.service collab-server.service kb-server.service
fi
for service in collab kb; do
    systemd-run --wait --collect --pipe --uid=aegistondoc --gid=aegistondoc \
        --property="EnvironmentFile=$env_dir/$service-migration.env" \
        --working-directory="$bundle/services/$service-server" \
        /bin/sh -ec 'test -n "$(printenv "$1")"; exec "$2" upgrade head' migration \
        "${service^^}_MIGRATION_DATABASE_URL" "$bundle/.venv/bin/alembic"
done

for unit in "${units[@]}"; do
    install -m 0644 "$bundle/deploy/systemd/$unit.service" /etc/systemd/system/
done
install -m 0644 "$bundle/deploy/systemd/aegistondoc.logrotate" /etc/logrotate.d/aegistondoc
staged_link=$prefix/.current-${bundle##*/}
ln -s -- "$bundle" "$staged_link"
# Keep the new release if activation is interrupted after this point.
activated=true
mv -T -- "$staged_link" "$prefix/current"
systemctl daemon-reload

restart_and_probe() {
    local unit=$1 url=$2 max_attempts=${3:-30} attempt
    systemctl restart "$unit.service"
    for ((attempt = 1; attempt <= max_attempts; attempt++)); do
        if curl --noproxy '*' --fail --silent --max-time 2 "$url" >/dev/null; then return 0; fi
        sleep 2
    done
    echo "Health probe failed for $unit at $url. Check /var/log/aegistondoc/$unit.log." >&2
    return 1
}

restart_and_probe docx-sidecar http://127.0.0.1:3000/healthz
restart_and_probe phoenix http://127.0.0.1:6006/healthz 60
restart_and_probe collab-server http://127.0.0.1:8000/api/v1/healthz
restart_and_probe kb-server http://127.0.0.1:8001/api/v1/healthz
systemctl restart kb-workers.service
systemctl restart kb-beat.service
systemctl enable "${units[@]/%/.service}"
printf 'Activated %s\n' "$bundle"
