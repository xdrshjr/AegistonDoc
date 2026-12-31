#!/usr/bin/env bash
set -euo pipefail

usage() {
    echo "Usage: $0 [--age-tarball /path/to/apache-age-1.6.0-src.tar.gz]"
}

age_tarball=
case $# in
    0) ;;
    1) [[ $1 == --help ]] && { usage; exit 0; }; usage >&2; exit 2 ;;
    2) [[ $1 == --age-tarball && -f $2 ]] || { usage >&2; exit 2; }; age_tarball=$(realpath -- "$2") ;;
    *) usage >&2; exit 2 ;;
esac
[[ $EUID == 0 ]] || { echo "Run as root." >&2; exit 1; }

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source /etc/os-release
case ${ID:-}:${VERSION_CODENAME:-} in
    debian:bookworm|debian:trixie|ubuntu:jammy|ubuntu:noble) ;;
    *) echo "A supported Debian/Ubuntu release with PGDG and PGroonga packages is required." >&2; exit 1 ;;
esac

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
age_version=1.6.0
age_sha512=1e0a434d53d669e5d067721e1eba8c3c3c2ae072709d5f90783beeba6f5e88f592fa5d8808d621b720c22edfe8c698baa9b0adb9c7b4e3e2a83e7a753bd795c8
if [[ -n $age_tarball ]]; then
    cp -- "$age_tarball" "$work/age.tar.gz"
else
    apt-get update
    apt-get install -y --no-install-recommends ca-certificates curl
    curl -fsSL --retry 3 -o "$work/age.tar.gz" \
        "https://archive.apache.org/dist/age/PG16/$age_version/apache-age-$age_version-src.tar.gz"
fi
printf '%s  %s\n' "$age_sha512" "$work/age.tar.gz" | sha512sum --check --strict

apt-get update
apt-get install -y --no-install-recommends ca-certificates curl postgresql-common
/usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
chmod 0755 "$work"
curl -fsSL --retry 3 -o "$work/groonga-apt-source.deb" \
    "https://packages.groonga.org/$ID/groonga-apt-source-latest-$VERSION_CODENAME.deb"
chmod 0644 "$work/groonga-apt-source.deb"
apt-get install -y --no-install-recommends "$work/groonga-apt-source.deb"
apt-get update
apt-get install -y --no-install-recommends \
    postgresql-16 postgresql-server-dev-16 postgresql-16-pgvector postgresql-16-pgdg-pgroonga \
    bison build-essential flex jq openssl

mkdir "$work/age"
tar -xzf "$work/age.tar.gz" -C "$work/age" --strip-components=1
make -C "$work/age" PG_CONFIG=/usr/lib/postgresql/16/bin/pg_config
make -C "$work/age" PG_CONFIG=/usr/lib/postgresql/16/bin/pg_config install

cluster_conf=/etc/postgresql/16/main
[[ -f $cluster_conf/postgresql.conf ]] || { echo "Create PostgreSQL cluster 16/main first." >&2; exit 1; }
install -d -m 0755 "$cluster_conf/conf.d" /usr/local/lib/aegistondoc/postgres
install -d -m 0750 -o root -g postgres /etc/aegistondoc/postgres
install -d -m 0700 -o postgres -g postgres \
    /var/lib/aegistondoc-postgres/{wal,base,pitr}
install -m 0755 "$script_dir"/{archive-wal,backup-base,pitr-restore}.sh /usr/local/lib/aegistondoc/postgres/
install -m 0644 "$script_dir/aegistondoc.conf" "$cluster_conf/conf.d/90-aegistondoc.conf"
install -m 0644 "$script_dir"/aegistondoc-pg-backup.{service,timer} /etc/systemd/system/
echo "Restart postgresql@16-main before bootstrapping."
echo "After provisioning /etc/aegistondoc/postgres/archive.key (root:postgres, 0640), run:"
echo "systemctl daemon-reload && systemctl enable --now aegistondoc-pg-backup.timer"
