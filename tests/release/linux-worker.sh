#!/bin/bash
# Run in a disposable repository using only the installed CLI.
set -Eeuo pipefail
trap 'echo "::error file=tests/release/linux-worker.sh,line=$LINENO::Failed: $BASH_COMMAND"' ERR

completed() {
    local seq=$1
    for attempt in {1..30}; do
        state=$(neuve jobs inspect "$seq" --json | jq -er '.state')
        case "$state" in
            completed) echo "Worker completed job $seq"; return 0 ;;
            waiting|active) sleep 1 ;;
            *) break ;;
        esac
    done
    neuve jobs inspect "$seq" --json
    cat .git/neuve/worker.log
    return 1
}

neuve --version
if [[ $1 == systemd ]]; then
    # The first on-demand worker registers this repository for future sweeps.
    first=$(neuve jobs enqueue worker.probe '{}' --json | jq -er '.job.seq')
    completed "$first"
    neuve worker stop
fi
seq=$(neuve jobs enqueue worker.probe '{}' --no-start --json | jq -er 'select(.worker == null and .job.state == "waiting") | .job.seq')
case "$1" in
    systemd) systemctl --user start dev.neuve.worker.service ;;
    manual) neuve worker start ;;
    *) exit 2 ;;
esac
completed "$seq"
neuve worker stop
cat .git/neuve/worker.log
