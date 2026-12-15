#!/usr/bin/env bash
set -euo pipefail

usage() {
    echo "Usage: $0 [--timeout SECONDS] --workspace DIRECTORY -- COMMAND [ARG ...]"
    echo "       $0 --self-test"
}

self_test=false
workspace=
timeout_seconds=30
if [[ ${1:-} == --self-test && $# == 1 ]]; then
    self_test=true
    work=$(mktemp -d)
    trap 'rm -rf -- "$work"' EXIT
    workspace=$work
    touch -- "$workspace/input"
    export AEGISTONDOC_SANDBOX_PROBE=host-only
    set -- /bin/sh -ec '
        test -f /workspace/input
        test "$(pwd)" = /workspace
        test -z "${AEGISTONDOC_SANDBOX_PROBE+x}"
        test "$(readlink /proc/self/ns/net)" != "$1"
        if touch /workspace/output 2>/dev/null; then exit 1; fi
        touch /tmp/output
    ' self-test "$(readlink /proc/self/ns/net)"
else
    while (($#)); do
        case $1 in
            --timeout) timeout_seconds=${2:?Missing timeout}; shift ;;
            --workspace) workspace=${2:?Missing workspace}; shift ;;
            --) shift; break ;;
            --help) usage; exit 0 ;;
            *) usage >&2; exit 2 ;;
        esac
        shift
    done
fi

[[ -n $workspace && -d $workspace && $# -gt 0 && $timeout_seconds =~ ^[1-9][0-9]{0,2}$ ]] ||
    { usage >&2; exit 2; }
workspace=$(realpath -e -- "$workspace")
[[ $workspace != / ]] || { echo "Workspace must be a dedicated directory." >&2; exit 2; }
mounts=()
for mount in /usr /bin /sbin /lib /lib64 /etc/ld.so.cache; do
    if [[ -e $mount ]]; then
        mounts+=(--ro-bind "$mount" "$mount")
    fi
done
command=(
    timeout --signal=TERM --kill-after=5s "${timeout_seconds}s" /usr/bin/bwrap
    --unshare-user --unshare-net --unshare-pid --unshare-ipc --unshare-uts
    --die-with-parent --new-session --cap-drop ALL --clearenv
    --setenv PATH /usr/bin:/bin --setenv HOME /tmp --setenv TMPDIR /tmp --setenv LANG C.UTF-8
    --dev /dev --proc /proc "${mounts[@]}"
    --ro-bind "$workspace" /workspace --tmpfs /tmp --chdir /workspace -- "$@"
)
if $self_test; then
    "${command[@]}"
    echo "Bubblewrap self-test passed."
else
    exec "${command[@]}"
fi
