#!/usr/bin/env bash
set -euo pipefail

usage() {
    echo "Usage: $0 --phoenix-version VERSION --output /path/to/aegistondoc-online.tar.gz"
}

output=
phoenix_version=
while (($#)); do
    case $1 in
        --output) output=${2:?Missing output path}; shift ;;
        --phoenix-version) phoenix_version=${2:?Missing Phoenix version}; shift ;;
        --help) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
    shift
done
[[ $output == *.tar.gz && $phoenix_version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
    { usage >&2; exit 2; }
[[ $(uname -s) == Linux && $EUID != 0 ]] || { echo "Build on Linux as a non-root user." >&2; exit 1; }

output=$(realpath -m -- "$output")
[[ -d $(dirname -- "$output") && ! -e $output && ! -L $output ]] ||
    { echo "Output parent must exist and output must be new." >&2; exit 1; }

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
work=$(mktemp -d)
archive_tmp=
trap 'rm -rf -- "$work"; if [[ -n $archive_tmp ]]; then rm -f -- "$archive_tmp"; fi' EXIT
bundle=$work/release
mkdir -p -- "$bundle"/{wheelhouse,apps,services,deploy}
cd -- "$repo"

uv export --frozen --no-dev --all-packages --no-emit-workspace \
    --output-file "$bundle/requirements.txt"
printf '%s\n' "$phoenix_version" > "$bundle/phoenix-version.txt"

workspace_packages=(shared-py collab-server kb-server kb-workers)
for package in "${workspace_packages[@]}"; do
    uv build --package "$package" --wheel --out-dir "$bundle/wheelhouse"
done
printf '%s\n' "${workspace_packages[@]}" > "$bundle/workspace-packages.txt"

CI=true pnpm install --frozen-lockfile
pnpm run build
for app in collab-web kb-web; do
    mkdir -- "$bundle/apps/$app"
    cp -a -- "apps/$app/dist" "$bundle/apps/$app/"
done
pnpm --filter docx-sidecar --prod --ignore-scripts --config.hoist=false deploy --legacy "$bundle/services/docx-sidecar"
cp -a -- services/docx-sidecar/dist "$bundle/services/docx-sidecar/"
test -f "$bundle/services/docx-sidecar/dist/index.js"
test -f "$bundle/services/docx-sidecar/node_modules/@docx-editor.dev/core/dist/index.js"
for service in collab-server kb-server; do
    mkdir -- "$bundle/services/$service"
    cp -a -- "services/$service/alembic" "services/$service/alembic.ini" "$bundle/services/$service/"
done

cp -a -- deploy/{postgres,systemd,nginx} "$bundle/deploy/"
if [[ -f deploy/README.md ]]; then
    cp -a -- deploy/README.md "$bundle/deploy/"
fi
chmod 0755 "$bundle"/deploy/{postgres,systemd}/*.sh

git_sha=$(git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)
cat > "$bundle/RELEASE_META" <<EOF
git_sha=$git_sha
built_at_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)
phoenix_version=$phoenix_version
mode=online
EOF

cd -- "$bundle"
find . -type l -printf '%p -> %l\n' | LC_ALL=C sort > SYMLINKS
find . -type l -print0 | while IFS= read -r -d '' link; do
    resolved=$(realpath -e -- "$link")
    [[ $resolved == "$bundle/"* ]] || { echo "External release symlink: $link" >&2; exit 1; }
done
find . -type f ! -path ./SHA256SUMS -print0 | LC_ALL=C sort -z |
    xargs -0 -r sha256sum > SHA256SUMS

archive_tmp=$(mktemp -- "$output.XXXXXXXX")
tar -czf "$archive_tmp" -C "$bundle" .
ln -T -- "$archive_tmp" "$output"
sha256sum -- "$output"
