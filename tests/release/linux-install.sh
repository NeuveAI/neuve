#!/bin/bash
# Runs inside a disposable native Amazon Linux container with only the archives and installer mounted.
set -euo pipefail
dnf install -qy git-core tar gzip findutils diffutils procps-ng gawk binutils glibc-common jq
test "$(getconf GNU_LIBC_VERSION)" = 'glibc 2.34'
git --version
if command -v bun || command -v go; then exit 1; fi
export HOME=$(mktemp -d) USER="$(id -un)"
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
neuve ace ls
git init -q -b main project
cd project
echo 'original' > README.md
git add README.md
git -c user.name=Fixture -c user.email=fixture@example.test commit -qm initial
neuve setup </dev/null
neuve jobs enqueue worker.probe '{"sleepMs":1}' --no-start --json > "$HOME/job"
seq=$(jq -er '.job.seq' "$HOME/job")
neuve worker start
for attempt in {1..30}; do
    if neuve jobs inspect "$seq" --json | jq -e '.state == "completed"'; then break; fi
    sleep 1
done
neuve jobs inspect "$seq" --json | jq -e '.state == "completed"'
neuve worker stop
cat .git/neuve/worker.log
cd "$HOME"
initial=$(neuve --version)
install_pair upgrade --no-agent
test "$(neuve --version)" != "$initial"
test "$(neuve --version)" = "neuve $(cat .neuve/lib/neuve/ace/version)"
neuve ace ls
sh /install.sh --uninstall
test ! -e .neuve/bin/neuve
test ! -e .neuve/lib/neuve/ace
test -s project/.git/neuve/setup/config.json
