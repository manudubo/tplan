#!/usr/bin/env bash
# Failure rate per CI job per ISO week, for the last N completed runs of a workflow.
# Answers "is idp-flow flaky, and is it getting better or worse?" with numbers instead of impressions.
#
#   scripts/ci/job-failure-rate.sh                          # idp-flow, last 100 runs of keycloak-flow.yml
#   scripts/ci/job-failure-rate.sh --runs 200               # more history (100 runs per API page)
#   scripts/ci/job-failure-rate.sh --job idp-flow --job e2e # several jobs (a job matches by name prefix)
#   scripts/ci/job-failure-rate.sh --all-jobs               # every job of the workflow
#   scripts/ci/job-failure-rate.sh --workflow ci.yml --all-jobs --branch main
#   scripts/ci/job-failure-rate.sh --attempts latest        # count only the last attempt of each run
#   scripts/ci/job-failure-rate.sh --json                   # machine-readable
#   scripts/ci/job-failure-rate.sh --input runs.json        # offline: read runs from a file (no gh, no network)
#
# NEEDS gh AUTH: it reads the repository's Actions data through `gh api` (read access to Actions is enough).
# Authenticate once with `gh auth login` (or export GH_TOKEN). The script reads only; it changes nothing and
# prints no token. Cost: one request per 100 runs plus one per run for its jobs (N + N/100 calls), so
# --runs 100 is about 101 requests, well inside the hourly API allowance. Actions minutes are not used.
#
# Counting: a job attempt counts as failed when its conclusion is `failure` or `timed_out`, and as passed when
# it is `success`. Cancelled, skipped and unfinished jobs are left out (a cancelled run says nothing about
# the job). By default every attempt counts (a job that failed and passed on re-run is one failure out of two),
# which is what flakiness is; --attempts latest counts only the final attempt of each run. A week is the ISO
# week (Monday start, UTC) of the run's creation time.
#
# --input format (what the script builds itself from the API): a JSON array of runs, each
#   {"id": 1, "created_at": "2026-10-20T09:00:00Z", "jobs": [{"name": "idp-flow", "conclusion": "failure"}]}
set -euo pipefail

WORKFLOW="keycloak-flow.yml"
RUNS=100
ATTEMPTS=all
BRANCH=""
INPUT=""
JSON=0
ALL_JOBS=0
JOBS=()
REPO="${GITHUB_REPOSITORY:-}"

die() { printf 'job-failure-rate: %s\n' "$*" >&2; exit 1; }
usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --workflow) WORKFLOW="${2:-}"; shift 2 ;;
    --runs) RUNS="${2:-}"; shift 2 ;;
    --job) JOBS+=("${2:-}"); shift 2 ;;
    --all-jobs) ALL_JOBS=1; shift ;;
    --branch) BRANCH="${2:-}"; shift 2 ;;
    --attempts) ATTEMPTS="${2:-}"; shift 2 ;;
    --repo) REPO="${2:-}"; shift 2 ;;
    --input) INPUT="${2:-}"; shift 2 ;;
    --json) JSON=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument '$1' (see --help)" ;;
  esac
done

if ! { [[ "$RUNS" =~ ^[0-9]+$ ]] && [ "$RUNS" -ge 1 ] && [ "$RUNS" -le 1000 ]; }; then
  die "--runs must be a whole number from 1 to 1000 (got '$RUNS')"
fi
case "$ATTEMPTS" in all|latest) ;; *) die "--attempts must be 'all' or 'latest' (got '$ATTEMPTS')" ;; esac
[[ "$WORKFLOW" =~ ^[A-Za-z0-9._-]+$ ]] || die "--workflow must be a workflow file name such as keycloak-flow.yml"
[[ -z "$BRANCH" || "$BRANCH" =~ ^[A-Za-z0-9._/-]+$ ]] || die "--branch has characters a branch name does not need"
command -v jq >/dev/null 2>&1 || die "jq is required"
if [ "$ALL_JOBS" = 0 ] && [ "${#JOBS[@]}" -eq 0 ]; then JOBS=(idp-flow); fi

fetch_runs() {
  command -v gh >/dev/null 2>&1 || die "gh is required (or pass --input FILE). Install it and run: gh auth login"
  if [ -z "$REPO" ]; then
    local url
    url="$(git config --get remote.origin.url 2>/dev/null || true)"
    REPO="$(printf '%s' "$url" | sed -nE 's#.*github\.com[:/]([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)/?$#\1#p')"
    REPO="${REPO%.git}"
    [ -n "$REPO" ] || die "cannot tell the repository from the git remote; pass --repo owner/name"
  fi
  [[ "$REPO" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || die "--repo must look like owner/name"

  local branch_q="" filter=latest ids page=1 got=0 pages
  [ -n "$BRANCH" ] && branch_q="&branch=$BRANCH"
  [ "$ATTEMPTS" = all ] && filter=all
  pages=$(( (RUNS + 99) / 100 ))
  local runs_json="[]" chunk
  while [ "$page" -le "$pages" ]; do
    chunk="$(gh api "repos/$REPO/actions/workflows/$WORKFLOW/runs?per_page=100&page=$page&status=completed$branch_q" \
      --jq '[.workflow_runs[] | {id, created_at}]')" \
      || die "gh api failed listing runs of $WORKFLOW in $REPO (is gh authenticated? run: gh auth status)"
    got="$(printf '%s' "$chunk" | jq 'length')"
    runs_json="$(jq -s '.[0] + .[1]' <(printf '%s' "$runs_json") <(printf '%s' "$chunk"))"
    [ "$got" -lt 100 ] && break
    page=$((page + 1))
  done
  runs_json="$(printf '%s' "$runs_json" | jq --argjson n "$RUNS" '.[:$n]')"

  ids="$(printf '%s' "$runs_json" | jq -r '.[].id')"
  local out="[]" id jobs
  while read -r id; do
    [ -n "$id" ] || continue
    [[ "$id" =~ ^[0-9]+$ ]] || continue
    jobs="$(gh api "repos/$REPO/actions/runs/$id/jobs?per_page=100&filter=$filter" \
      --jq '[.jobs[] | {name, conclusion}]')" \
      || die "gh api failed reading the jobs of run $id"
    out="$(jq -s --argjson id "$id" --argjson runs "$runs_json" \
      '.[0] + [{id: $id, created_at: ($runs[] | select(.id == $id) | .created_at), jobs: .[1]}]' \
      <(printf '%s' "$out") <(printf '%s' "$jobs"))"
  done <<< "$ids"
  printf '%s' "$out"
}

if [ -n "$INPUT" ]; then
  [ -r "$INPUT" ] || die "cannot read --input file '$INPUT'"
  DATA="$(cat "$INPUT")"
else
  DATA="$(fetch_runs)"
fi

wanted="$(printf '%s\n' "${JOBS[@]:-}" | jq -R . | jq -s .)"

# One row per (ISO week, job): attempts counted, failures, rate.
ROWS="$(printf '%s' "$DATA" | jq --argjson wanted "$wanted" --argjson all "$ALL_JOBS" '
  [ .[] | . as $run
    | ($run.created_at | fromdateiso8601 | strftime("%G-W%V")) as $week
    | $run.jobs[]
    | select(.conclusion == "success" or .conclusion == "failure" or .conclusion == "timed_out")
    | select($all == 1 or (.name as $n | any($wanted[]; . as $w | $n | startswith($w))))
    | {week: $week, job: .name, failed: (.conclusion != "success")} ]
  | group_by([.week, .job])
  | map({week: .[0].week, job: .[0].job, runs: length, failed: (map(select(.failed)) | length)})
  | map(. + {rate: ((.failed * 1000 / .runs | round) / 10)})
  | sort_by(.week, .job)')"

if [ "$JSON" = 1 ]; then
  printf '%s\n' "$ROWS"
  exit 0
fi

if [ "$(printf '%s' "$ROWS" | jq 'length')" -eq 0 ]; then
  printf 'No completed attempts of the selected job(s) in the last %s run(s).\n' "$RUNS"
  exit 0
fi

printf '%-9s %-28s %5s %7s %7s\n' week job runs failed rate
printf '%s' "$ROWS" | jq -r '.[] | [.week, .job, .runs, .failed, .rate] | @tsv' \
  | while IFS=$'\t' read -r week job runs failed rate; do
      LC_NUMERIC=C printf '%-9s %-28s %5s %7s %6.1f%%\n' "$week" "$job" "$runs" "$failed" "$rate"
    done
printf '%s' "$ROWS" | jq -r '
  (map(.runs) | add) as $r | (map(.failed) | add) as $f
  | "total: \($f) failed of \($r) attempts (\(($f * 1000 / $r | round) / 10)%)"'
