#!/bin/bash
# Runs inside a disposable native Amazon Linux container with only the archives and installer mounted.
set -Eeuo pipefail
trap 'echo "::error file=tests/release/linux-install.sh,line=$LINENO::Failed: $BASH_COMMAND"' ERR
dnf install -qy git-core tar gzip findutils diffutils procps-ng gawk binutils glibc-common jq
test "$(getconf GNU_LIBC_VERSION)" = 'glibc 2.34'
git --version
if command -v bun || command -v go; then exit 1; fi
HOME=$(mktemp -d)
USER=$(id -un)
export HOME USER
export PATH="$HOME/.neuve/bin:/usr/bin:/bin"
cd "$HOME"
install_pair() {
    local assets="/releases/$1"
    shift
    sh /install.sh --archive "$assets"/neuve-linux-*.tar.gz \
        --checksums "$assets/SHA256SUMS" --ace-archive "$assets"/neuve-ace-linux-*.tar.gz \
        --no-modify-path --no-skills "$@" </dev/null
}
install_pair current --with ace 2>&1 | tee install.log
grep -F 'Run neuve worker start' install.log
for binary in .neuve/bin/neuve .neuve/lib/neuve/entire-graph; do
    readelf -d "$binary" | grep NEEDED
    ldd -v "$binary" | tee dependencies
    if grep -F 'not found' dependencies; then exit 1; fi
done
neuve --version
jq '{version, target, commit, graphRevision}' .neuve/lib/neuve/release.json
.neuve/lib/neuve/entire-graph version
git init -q -b main project
cd project
git config user.name Fixture
git config user.email fixture@example.test
echo 'export const original = true;' > example.ts
git add example.ts
git commit -qm initial
neuve ace ls
neuve setup --agents none --no-skills </dev/null
neuve worker stop
bash /tests/linux-worker.sh manual
cd "$HOME"
initial=$(neuve --version)
install_pair upgrade --no-agent
test "$(neuve --version)" != "$initial"
test "$(neuve --version)" = "neuve $(cat .neuve/lib/neuve/ace/version)"
(cd project && neuve ace ls)
sh /install.sh --uninstall
test ! -e .neuve/bin/neuve
test ! -e .neuve/lib/neuve/ace
test -s project/.git/neuve/setup/config.json
