#!/bin/zsh
# Runs the Second Brain test scripts, each on its OWN fresh copy of a DB backup, and writes a results file.
# Never touches ./data/brain.sqlite. Usage (from the repo root):
#   scripts/run-tests.sh <backup.sqlite> [results-dir] [test-file ...]
# Default results dir: ~/Projects/second-brain-test-results/<timestamp>. Default tests: every apps/api/src/test-*.ts
# except the ones listed in SKIP below (with the reason). Exit code is 0 only if every test that ran exited 0.
set -u
SRC=${1:?usage: scripts/run-tests.sh <backup.sqlite> [results-dir] [test-file ...]}
[[ -f "$SRC" ]] || { echo "No such DB backup: $SRC"; exit 2; }
LIVE=${PWD}/data/brain.sqlite
if [[ -e "$LIVE" && "$(cd "$(dirname "$SRC")" && pwd -P)/$(basename "$SRC")" == "$(cd "$(dirname "$LIVE")" && pwd -P)/brain.sqlite" ]]; then echo "Refusing: pass a backup, not the live DB"; exit 2; fi
OUT=${2:-$HOME/Projects/second-brain-test-results/$(date +%Y%m%d-%H%M%S)}
shift 2 2>/dev/null || shift $#
mkdir -p "$OUT/logs" "$OUT/db"
TIMEOUT=${TEST_TIMEOUT_SECS:-600}
typeset -A SKIP
SKIP[test-evaluation-recovery.ts]="opens ./data/brain.sqlite directly (not copy-safe)"
SKIP[test-voice-sim.ts]="boots its own voice server and needs VOICE_SIM_DEVICE; run by hand for voice work"
if (( $# )); then TESTS=("$@"); else TESTS=(apps/api/src/test-*.ts(N:t)); fi
RES="$OUT/results.txt"
print "# Second Brain test run $(date '+%Y-%m-%d %H:%M:%S %Z') on $(git rev-parse --abbrev-ref HEAD)@$(git rev-parse --short HEAD)" > "$RES"
print "# source DB: $SRC" >> "$RES"
okc=0; badc=0; skipc=0
for t in $TESTS; do
  t=${t:t}
  if [[ -n "${SKIP[$t]-}" ]]; then print "SKIP  $t  (${SKIP[$t]})" | tee -a "$RES"; (( skipc++ )); continue; fi
  copy="$OUT/db/${t%.ts}.sqlite"
  sqlite3 "$SRC" ".backup '$copy'"
  start=$(date +%s)
  BRAIN_DB="$copy" SECOND_BRAIN_NO_LISTEN=1 VOICE_WARM_ON_OPEN=${VOICE_WARM_ON_OPEN:-0} perl -e 'alarm shift; exec @ARGV' $TIMEOUT npx tsx "apps/api/src/$t" > "$OUT/logs/${t%.ts}.log" 2>&1
  code=$?
  secs=$(( $(date +%s) - start ))
  summary=$(grep -E '[0-9]+ passed' "$OUT/logs/${t%.ts}.log" | tail -1)
  fails=$(grep -c '^FAIL' "$OUT/logs/${t%.ts}.log")
  if (( code == 0 )); then st=PASS; (( okc++ )); else st=FAIL; (( badc++ )); fi
  (( code == 142 )) && summary="timed out after ${TIMEOUT}s"
  print "$st  $t  exit=$code  ${secs}s  ${summary:-no summary line}  FAIL-lines=$fails" | tee -a "$RES"
done
print "# totals: $okc passed, $badc failed, $skipc skipped" | tee -a "$RES"
rm -rf "$OUT/db"
print "Results: $RES"
(( badc == 0 ))
