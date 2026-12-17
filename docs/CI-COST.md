# CI cost: how the pipeline spends GitHub Actions minutes

The repository is private, so Actions draws on the plan's monthly allowance. In the week of 2026-10-15
to 2026-10-22 it ran 80 times at about 47 minutes each (CI 32, Keycloak flow 10, scans 5), roughly
3,800 minutes, and the allowance ran out: jobs stopped starting with "recent account payments have
failed or your spending limit needs to be increased".

## What runs when

| Event | Always | Only when the change needs it |
|---|---|---|
| Pull request (ready for review) | unit jobs: typecheck, backend and frontend tests, script tests, backend build, gitleaks (about 11 min) | **ui** (browser suites: e2e chromium, webkit, mobile, accessibility, about 26 min) when `frontend/`, `tests/`, `contracts/`, root package files or `.github/workflows/` changed; **stack** (real Keycloak + backend + Postgres, about 10 min) when ui or `backend/`, `keycloak/`, `terraform/`, `scripts/ci/` changed |
| Pull request in draft | nothing | nothing |
| Push to main | the unit jobs (the deploy workflows follow `CI`) | nothing heavy: the pull request already ran them on the merged result |
| Weekly (Monday 04:37 UTC) and manual dispatch | everything | everything |

`scripts/ci/changed-paths.sh` makes the decision and `scripts/ci/changed-paths.test.sh` tests it. A
docs, `.planning` or `deploy/selfhost`-only change costs the unit jobs (about 11 minutes) instead
of 47. A newer commit on a pull request cancels the run in progress; a push to main is never
cancelled.

Dependabot is monthly and never re-bases by itself: each update PR, and each automatic re-base of an
open one after a merge, used to cost a full run. Security updates are not tied to that schedule.

## How to work with it

1. Open the pull request as a **draft**, verify locally (`cd frontend && npm run typecheck &&
   npm run test:run`, the backend suite with Postgres, the mocked e2e you touched, `bash
   deploy/selfhost/tests/scripts.test.sh`, shellcheck) and push to it freely: nothing runs.
2. Mark it **ready for review** when it is done. CI runs once.
3. Merge when green. Do not push tiny fixes one by one: each push to a ready pull request re-runs
   the jobs it needs.
4. To run everything on demand: Actions, the workflow, "Run workflow".

Exception, on purpose: a **docs-only** pull request (`.planning/`, `docs/`, markdown) is opened ready for review, not
as a draft. The change gating then runs only the light jobs (about 11 minutes), once; a draft would need a full manual
dispatch (about 44 minutes) to get the same checks. The draft-first rule is for changes that need the browser suites.

## Knobs if it is still too much

- `e2e-webkit` and `e2e-mobile` already run only when the product code changed (`cross` in `changed-paths.sh`: `frontend/`, the root
  package files, the workflows, the Playwright config); a spec-only or contract-only change runs on chromium and leaves them to the
  weekly run. Moving them to the weekly run for every change would save the rest (about 7 minutes per pull request on the server).
- Run `idp-flow` only when `keycloak/`, `terraform/` or the auth code changed.
- Run CI on the server's own self-hosted runner: see the next section and
  [SELF-HOSTED-RUNNER.md](SELF-HOSTED-RUNNER.md).
- Lab Web Vitals (`web-vitals.yml`, [practices/web-vitals-budgets.md](practices/web-vitals-budgets.md)) always runs on
  GitHub-hosted runners, so it spends plan minutes even when the rest of CI is on the server: an estimated 7 to 12 minutes per
  push to a frontend pull request, and 20 to 30 for the manual `VITE_VT_EXPECT_MAP` measurement. It is off until the owner
  sets `WEB_VITALS_ENABLED=true`; delete the variable to stop it. Estimates, not measured (it has not run yet).

## Measured: where a pull request's time goes (2026-11-04, a full run on the server)

About 44 minutes of runner time in all, in two lanes:

| Lane | Jobs (minutes on the server's i7) | Runs on |
|---|---|---|
| Unit (always, ready PRs) | test-backend 3.5, test-scripts 2.8, test-frontend 1, typecheck x2 0.7, gitleaks, build-backend, changes: about 9 | `RUNNER_LIGHT` |
| Browser (only what the change needs) | idp-flow 12, accessibility 8, e2e 7.4, e2e-webkit 4.7, e2e-mobile 2.6, e2e-selfhost 0.7: about 35 | `RUNNER` |

Two facts that change the choice of runner:

- **Almost half of the wait on the server is dead time.** Both lanes share one host and the fixed ports of the realm
  (:5173, :8080), so `scripts/ci/port-lock.sh` serialises the browser jobs: 232 s of the 484 s of `accessibility` and 168 s
  of the 716 s of `idp-flow` were spent waiting for the lock, and the single heavy runner takes one job at a time anyway.
  On GitHub-hosted runners every job has its own machine, the lock is free and the lane runs in parallel: a pull request
  waits for its slowest job (idp-flow, about 12 to 18 minutes there) instead of the sum (25 to 45 minutes).
- **Volume, not size, is what spends the allowance.** On GitHub-hosted runners the browser lane is about 45 to 55 minutes
  per pull request (a 2-core machine is slower than the server's i7, and Docker images are pulled each time), so 2000 free
  minutes are about 35 to 45 browser pull requests a month, fewer if every push to a ready pull request re-runs it.

What the first month on the Free plan showed (`scripts/ci/actions-minutes.sh`, 2026-11-01 to 2026-11-04): the server ran
427 jobs and 787 minutes, which on GitHub-hosted runners would have been about 1000 to 1200 billed minutes, more than half of the
2000 free minutes in four days, because that pace is one pull request or fix after another. The runs that always use GitHub
(the Pages and Workers deploys after each merge, Dependabot's own jobs) took 39 billed minutes in the same days, about 290 a
month.

So, for a Free plan: **the server stays the default** (it is free and has no monthly limit), and GitHub-hosted runners are a
**burst reserve** of roughly 1700 minutes a month. Use it for a day when the wait matters (switch `RUNNER` to
`"ubuntu-24.04"`, work, put the server's labels back) and watch it with `scripts/ci/actions-minutes.sh --allowance 2000`.
Keep the spending limit for Actions at $0 in Billing so nothing is ever charged. Whatever the runner, batch the work: open the
pull request as a draft, check it locally, mark it ready once, and avoid a push per small fix; that is what spends minutes.

## Which runner runs CI: switching by variable

The jobs read two repository variables (Settings > Secrets and variables > Actions > **Variables**; no code change,
effective from the next run): `RUNNER` (heavy lane: `e2e*`, `idp-flow`) and `RUNNER_LIGHT` (everything else).
Light jobs use `RUNNER_LIGHT`, else `RUNNER`, else GitHub-hosted (`fromJSON(vars.RUNNER_LIGHT || vars.RUNNER ||
'"ubuntu-24.04"')`); heavy jobs use `RUNNER`, else GitHub-hosted.

| Goal | Variables |
|---|---|
| Everything on the server (today) | `RUNNER` = `["self-hosted","linux","x64","travelmap-ci"]`, `RUNNER_LIGHT` = `["self-hosted","linux","x64","travelmap-light"]` |
| Everything on GitHub-hosted (free minutes available again) | delete both |
| Light lane on GitHub, heavy lane on the server | keep `RUNNER`, set `RUNNER_LIGHT` = `"ubuntu-24.04"` (with the quotes: it is JSON) |

With `gh` (needs repository admin): `gh variable set RUNNER_LIGHT --body '"ubuntu-24.04"'`, `gh variable delete
RUNNER_LIGHT`, `gh variable set RUNNER --body '["self-hosted","linux","x64","travelmap-ci"]'`.

Things to know before switching:

- The deploy workflows always use GitHub-hosted runners (they publish to Pages and Workers and hold the deploy
  secrets); they need free minutes whatever these variables say.
- A full push costs about 44 minutes on GitHub-hosted runners (CI 32, Keycloak flow 10, scans 5), so the free 2000
  minutes of a private repository are about 45 full pushes a month. The light lane alone is much less (an estimate
  from its durations on the server: about 12 minutes), which makes the third row last roughly four times longer.
- When the free minutes are exhausted GitHub-hosted jobs do not start: put the variables back to the server.
- GitHub-hosted runners run Ubuntu 24.04, the server Ubuntu 26.04 (kit workarounds in SELF-HOSTED-RUNNER.md): a test
  can pass on one and fail on the other.
- GitHub has no automatic fallback between runners (no "use the server when the minutes run out", no "use GitHub
  when the server is down"; the request is open in the community). Automating the switch needs a personal access
  token stored as a secret and the billing API, which is in beta and not checked for this account. Decision of
  2026-10-23: no automation, the variables above are changed by hand when the monthly allowance resets or runs out.

## Does GitHub charge for self-hosted runner minutes? (checked 2026-10-22)

**No, not today.** In December 2025 GitHub announced a platform charge of $0.002 per minute for
self-hosted runner usage in private repositories, to start in March 2026. It was postponed within a day
("We're postponing the announced billing change for self-hosted GitHub Actions to take time to
re-evaluate our approach"; sources differ on 15 or 17 December 2025). Pages dated August to October
2026 report that it has never been billed and that no new date is announced: postponed, not
cancelled, so it could return in a revised form. Separately, GitHub-hosted minutes got up to 39%
cheaper on 2026-01-01 (Linux 2-core $0.006/min). Self-hosted usage does not draw on the plan's
allowance in the meantime.

Caveat: this came from a web search over secondary sources (vendor blogs), not from GitHub's
changelog, which could not be fetched. Before relying on it, read the current text at
<https://docs.github.com/billing/managing-billing-for-your-products/managing-billing-for-github-actions/about-billing-for-github-actions>
and the GitHub changelog entry "Pricing changes for GitHub Actions". Sources:
<https://tenki.cloud/blog/github-actions-runner-pricing-2026>,
<https://www.crosstecch.com/blog/self-hosted-github-actions-runners-real-cost>,
<https://prodevs.in/tutorials/self-hosted-github-runners-cost-2026/>.

## Minutes used this month (`actions-minutes.sh`)

The billing API is not available to the tools that build this repository, so `scripts/ci/actions-minutes.sh` adds up the
durations of the month's jobs the way GitHub bills them (each GitHub-hosted job rounded up to whole minutes) and keeps the jobs
of the self-hosted runners apart, because they do not draw on the allowance:

```bash
scripts/ci/actions-minutes.sh --allowance 2000            # used, left, and where the month ends at this pace
scripts/ci/actions-minutes.sh --month 2026-10 --json
```

It needs `gh` authenticated (`gh auth login`), only reads, and uses no minutes. It is an estimate; the Billing page is the
figure that counts. Tested against a fixture in `scripts/ci/actions-minutes.test.sh`.

## Failure rate per job (CI-METRICS-01)

`scripts/ci/job-failure-rate.sh` prints, per ISO week and job, how many attempts failed in the last N completed
runs of a workflow, so "idp-flow fails about half the time" becomes a number you can watch go down:

```bash
scripts/ci/job-failure-rate.sh                       # idp-flow, last 100 runs of keycloak-flow.yml
scripts/ci/job-failure-rate.sh --runs 200 --all-jobs # more history, every job
scripts/ci/job-failure-rate.sh --workflow ci.yml --job e2e --branch main
```

**It needs `gh` authenticated** (`gh auth login`, or `GH_TOKEN` in the environment; read access to Actions is
enough). It only reads and uses no Actions minutes: about N + N/100 API requests. Every attempt counts (a job that
failed and passed on re-run is one failure out of two), because that is what flakiness is; cancelled and skipped
attempts are left out. `--attempts latest` counts only the final attempt of each run. `scripts/ci/job-failure-rate.test.sh`
runs it against a fixture and a stub `gh` (no network). Unverified: it has not been run against the real repository
(the build sandbox has no Actions read access), so check the first real output against the Actions page.

## Why the GitHub-hosted label is `ubuntu-24.04`, not `ubuntu-latest`
Since December 2026 `ubuntu-latest` is Ubuntu 26.04: Playwright does not support it and it has no `postgresql-client-16`, so the
E2E, accessibility and test-backend jobs fail there. Every GitHub-hosted fallback in `ci.yml`, `security.yml`, `keycloak-flow.yml`
and `visual-baselines.yml` therefore names `ubuntu-24.04`. Move it to a newer image only after the Playwright and Postgres 16
steps are checked on it.
