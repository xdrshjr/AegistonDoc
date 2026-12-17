#!/usr/bin/env bash
set -euo pipefail

usage() {
    echo "Usage: $0 [--dry-run] [--keep-releases N] /path/to/aegistondoc-online.tar.gz"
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
[[ $# == 1 && -f $1 ]] || { usage >&2; exit 2; }

archive=$(realpath -e -- "$1")
prefix=/opt/aegistondoc
env_dir=/etc/aegistondoc
uv_cache_dir=/var/cache/aegistondoc-uv
units=(docx-sidecar phoenix collab-server kb-server kb-workers kb-beat)
envs=(sidecar phoenix collab kb kb-worker kb-beat collab-migration kb-migration)

if $dry_run; then
    bundle=$(mktemp -d)
else
    [[ $EUID == 0 ]] || { echo "Run as root, or use --dry-run." >&2; exit 1; }
    umask 022
    install -d -m 0755 "$prefix/releases" "$prefix/shared" "$uv_cache_dir"
    exec 9>"$prefix/.deploy.lock"
    flock -x 9
    bundle=$(mktemp -d -- "$prefix/releases/release-$(date -u +%Y%m%dT%H%M%SZ).XXXXXXXX")
fi

activated=false
staged_link=
phoenix_tmp=
cleanup() {
    if [[ -n $staged_link ]]; then rm -f -- "$staged_link"; fi
    if [[ -n $phoenix_tmp ]]; then rm -rf -- "$phoenix_tmp"; fi
    if ! $activated; then rm -rf -- "$bundle"; fi
}
trap cleanup EXIT

# Extract only archives from the trusted CI build host. The checksum inventory detects transfer errors.
tar -xzf "$archive" -C "$bundle" --no-same-owner --no-same-permissions
(
    cd -- "$bundle"
    test -f SHA256SUMS && test ! -L SHA256SUMS
    test -f SYMLINKS && test ! -L SYMLINKS
    test -f requirements.txt && test ! -L requirements.txt
    test -f workspace-packages.txt && test ! -L workspace-packages.txt
    test -f phoenix-version.txt && test ! -L phoenix-version.txt
    find . -type f ! -path ./SHA256SUMS -print0 | LC_ALL=C sort -z |
        xargs -0 -r sha256sum | cmp -s -- SHA256SUMS -
    find . -type l -printf '%p -> %l\n' | LC_ALL=C sort | cmp -s -- SYMLINKS -
    find . -type l -print0 | while IFS= read -r -d '' link; do
        resolved=$(realpath -e -- "$link")
        [[ $resolved == "$bundle/"* ]] || { echo "External release symlink: $link" >&2; exit 1; }
    done
    sha256sum --check --strict --quiet SHA256SUMS
)

phoenix_version=$(tr -d '[:space:]' < "$bundle/phoenix-version.txt")
[[ $phoenix_version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
    { echo "Invalid phoenix-version.txt content: $phoenix_version" >&2; exit 1; }

if $dry_run; then
    echo "Release verified (Phoenix $phoenix_version). Deployment would install venv via uv cache, migrate collab and kb, restart and probe services."
    exit 0
fi

for name in "${envs[@]}"; do
    env_file=$env_dir/$name.env
    [[ -f $env_file && ! -L $env_file && $(stat -c '%u:%a' -- "$env_file") =~ ^0:(400|600)$ ]] ||
        { echo "$env_file must be a root-owned regular file with mode 0400 or 0600." >&2; exit 1; }
done
python=$(command -v python3.12) || { echo "Install Python 3.12 on the host." >&2; exit 1; }
command -v uv >/dev/null || { echo "Install uv on the host." >&2; exit 1; }
test -x /usr/bin/node
test -x /usr/bin/bwrap
if ! id aegistondoc >/dev/null 2>&1; then
    useradd --system --user-group --home-dir /var/lib/aegistondoc --shell /usr/sbin/nologin aegistondoc
fi

chmod -R a+rX "$bundle"
chmod 0755 "$bundle"
export UV_CACHE_DIR=$uv_cache_dir

# Install application dependencies with strict hash verification from uv cache / configured index.
uv venv --no-python-downloads --python "$python" "$bundle/.venv"
uv pip install --python "$bundle/.venv/bin/python" --only-binary :all: \
    --require-hashes --requirement "$bundle/requirements.txt"
uv pip install --python "$bundle/.venv/bin/python" --offline --no-index --only-binary :all: \
    --find-links "$bundle/wheelhouse" --no-deps --requirement "$bundle/workspace-packages.txt"
chmod -R a+rX "$bundle/.venv"

# Build or reuse shared Phoenix virtualenv for the requested version (protected by .deploy.lock).
shared_phoenix=$prefix/shared/venv-phoenix-$phoenix_version
if [[ ! -f $shared_phoenix/.complete ]]; then
    rm -rf -- "$shared_phoenix"
    phoenix_tmp=$shared_phoenix
    uv venv --no-python-downloads --python "$python" "$shared_phoenix"
    uv pip install --python "$shared_phoenix/bin/python" --only-binary :all: \
        "arize-phoenix[pg]==$phoenix_version"
    chmod -R a+rX "$shared_phoenix"
    chmod 0755 "$shared_phoenix"
    touch "$shared_phoenix/.complete"
    phoenix_tmp=
fi
ln -s -- "$shared_phoenix" "$bundle/.venv-phoenix"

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
staged_link=
systemctl daemon-reload

dump_unit_diagnostics() {
    local unit=$1
    echo "=== Diagnostics for $unit.service ===" >&2
    systemctl status --no-pager -l "$unit.service" >&2 || true
    if [[ -f /var/log/aegistondoc/$unit.log ]]; then
        echo "--- tail /var/log/aegistondoc/$unit.log ---" >&2
        tail -n 50 "/var/log/aegistondoc/$unit.log" >&2 || true
    fi
}

restart_and_probe() {
    local unit=$1 url=$2 max_attempts=${3:-30} attempt
    if ! systemctl restart "$unit.service"; then
        dump_unit_diagnostics "$unit"
        return 1
    fi
    for ((attempt = 1; attempt <= max_attempts; attempt++)); do
        if curl --noproxy '*' --fail --silent --max-time 2 "$url" >/dev/null; then
            return 0
        fi
        sleep 2
    done
    echo "Health probe failed for $unit at $url." >&2
    dump_unit_diagnostics "$unit"
    return 1
}

restart_and_verify_active() {
    local unit=$1
    if ! systemctl restart "$unit.service"; then
        dump_unit_diagnostics "$unit"
        return 1
    fi
    sleep 2
    if ! systemctl is-active --quiet "$unit.service"; then
        echo "Service $unit.service is not active after restart." >&2
        dump_unit_diagnostics "$unit"
        return 1
    fi
}

restart_and_probe docx-sidecar http://127.0.0.1:3000/healthz
restart_and_probe phoenix http://127.0.0.1:6006/healthz 60
restart_and_probe collab-server http://127.0.0.1:8000/api/v1/healthz
restart_and_probe kb-server http://127.0.0.1:8001/api/v1/healthz
restart_and_verify_active kb-workers
restart_and_verify_active kb-beat
systemctl enable "${units[@]/%/.service}"

# Prune old releases beyond keep_releases (never removing the active target).
current_target=$(realpath -e -- "$prefix/current")
mapfile -t releases < <(find "$prefix/releases" -mindepth 1 -maxdepth 1 -type d -name 'release-*' | LC_ALL=C sort -r)
kept=0
for rel in "${releases[@]}"; do
    rel_real=$(realpath -e -- "$rel")
    if [[ $rel_real == "$current_target" ]]; then
        ((kept += 1))
        continue
    fi
    if ((kept < keep_releases)); then
        ((kept += 1))
        continue
    fi
    echo "Pruning old release: $rel"
    rm -rf -- "$rel"
done

# Prune shared Phoenix virtualenvs no longer referenced by any remaining release.
for pv in "$prefix"/shared/venv-phoenix-*; do
    [[ -d $pv ]] || continue
    pv_real=$(realpath -e -- "$pv")
    in_use=false
    for rel in "$prefix"/releases/release-*; do
        [[ -L $rel/.venv-phoenix ]] || continue
        if [[ $(realpath -m -- "$rel/.venv-phoenix") == "$pv_real" ]]; then
            in_use=true
            break
        fi
    done
    if ! $in_use; then
        echo "Pruning unused shared Phoenix venv: $pv"
        rm -rf -- "$pv"
    fi
done

printf 'Activated %s\n' "$bundle"
