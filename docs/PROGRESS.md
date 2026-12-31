# Progress

| Milestone    | Scope                                                                      | Status                      | Effort  |
| ------------ | -------------------------------------------------------------------------- | --------------------------- | ------- |
| Checkpoint 0 | Versions, architecture, decisions, methodology                             | done                        |         |
| M1           | Workspace, contracts, database, pricing, budget, response cache, redaction | done                        | `xhigh` |
| M2           | Targets (API, CLI, MCP) and deterministic, retrieval and citation graders  | done (`5340686`)            | `xhigh` |
| M3a          | Judge, statistics, compare, runner in `packages/core`                      | done (`10b3b16`)            | `xhigh` |
| M3b          | Reporters and `packages/cli`, end to end                                   | done (`4876e08`)            | `high`  |
| M4a          | `packages/server`: HTTP API, SSE, static files; `serve`                    | done (`77b2713`)            | `high`  |
| M4b          | `packages/web`: UI with 3 screens                                          | done (`1046382`)            | `high`  |
| M5           | README EN/RU, comparison, repo-intel example, CI, audit, last review       | done (`4444ae3`, `5ddd5fc`) | `high`  |

The definition of done of each milestone is in [ARCHITECTURE.md](ARCHITECTURE.md#milestones).

After M5 (2026-12-31): [USAGE.md](USAGE.md), the user guide. No code was changed. Its workflow for GitHub Actions was not run on GitHub.

## M5 (2026-12-30): done (`4444ae3`, `5ddd5fc`)

`4444ae3` is the milestone, `5ddd5fc` adds the MIT licence. CI is green for `5ddd5fc` on `ubuntu-latest` and `windows-latest`:
run [52750970273](https://github.com/laden-st/llm-eval/actions/runs/52750970273).

New: `README.md`, `README.ru.md`, `examples/` (two suites with their data, and `citation-answers.mjs`) and `.github/workflows/ci.yml`. Changed: the
documents in `docs/`, and the text `source` in `packages/core/data/cn-holidays.json`, which is not a part of the stored prices. No code of a package
and no dependency was changed.

### Definition of done

| Item                                                  | State                                                                                                                                                                                              |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CI is green on Windows and Linux                      | done: the first run, for `5ddd5fc`, with the tests of `killTree()` on both. `core` 262 of 264 on Ubuntu (2 skipped, only for Windows) and 264 of 264 on Windows; `server` 31 of 31, `cli` 22 of 22 |
| Every command of the README in a fresh clone          | done on Windows, in a clone of `1046382` with the new files copied into it                                                                                                                         |
| README in English and Russian, with the same sections | done: also the same commands and links                                                                                                                                                             |
| Claims about promptfoo and Evalite with links         | done: opened on 2026-12-30                                                                                                                                                                         |
| repo-intel against a real golden file, or say so      | there is none, and the README says so. The example ran against repo-intel `14b98d3`, `fc86d0e` and `8df3e6d`                                                                                       |
| 2027 holidays compared with the original notice       | **in part:** with the whole text in a reprint, because gov.cn does not open from here (D5)                                                                                                         |
| Forbidden packages in no manifest and not in the lock | done: also not as a dependency of a dependency                                                                                                                                                     |
| No open finding of the last review that is not listed | done, see "Review"                                                                                                                                                                                 |

### Commands and results

`pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm build`, on 2026-12-30 on Windows, after the last change of every other file, started at the same time: exit
code 0 each. 317 tests (264 in `core`, 31 in `server`, 22 in `cli`), all passed, none skipped, in 72 s. Between it and `4444ae3`, only this file was changed.

- **CI:** run [52750970273](https://github.com/laden-st/llm-eval/actions/runs/52750970273) on 2026-12-30, for the push of `5ddd5fc`, with
  Node 26.15.1 and pnpm 11.24.0. Every step passed on both systems, also `pnpm install --frozen-lockfile`. The numbers of the tests are in the table above.
- **Linux by hand, before CI:** Ubuntu 26.04 under WSL with Node 26.15.1, on its own file system. 317 tests, 315 passed and 2 skipped, which are only
  for Windows, among them all of `killTree()` through `ps`. Typecheck, lint, build, `--help`, both estimates and the first example passed too. The name server of WSL does not answer, so the
  dependencies were installed on Windows with `--os=linux` and a hoisted layout, and copied: `pnpm install` and `pnpm -r` were not tried there.
- **Fresh clone:** `pnpm install --frozen-lockfile`, `pnpm build` and every command of the README, with `serve` asked by `curl` (page and API 200, a
  foreign `Host` 403). `run --target deepseek` without a key ends with 2 before any request.
- **Checked again** on the same day by a session that had not seen the work: the four commands (317 tests passed, 67 s), the README in a new clone, the
  audit below, the links and sources. All results were the same, and only this file was changed between it and `4444ae3`.
- **`pnpm --filter @llm-eval/cli exec llm-eval --help`** fails with "Command not found", also there. The workflow calls the file instead (D20).

### Audit before the first push

All 6 commits, read only. The history has one ref, no stash and no object that cannot be reached.

- **Secrets:** none. Every match of a known pattern is a pattern of `redact.ts`, or an invented value in a test or a document.
- **Files:** `CLAUDE.md`, `.review/`, `.env*`, databases, archives and `dist/` were never committed. No personal path and no name of this machine.
- **Commits:** one name and one email for author and committer, not that of work. No mention of Claude.
- **Lockfile:** none of the forbidden packages, also not below others. `@testing-library/jest-dom` is named once, as an optional peer that is not installed.
- **File modes:** all files are `100644`, also `packages/cli/src/index.ts`. It is started with `node`, so this does not matter now. It would for a `bin` on Linux.

### Review

Two rounds, each by a fresh agent. The fixes of the second round were checked by the author and by the session that
checked everything again.

| Round | Found                        | Fixed | Left                                                                       |
| ----- | ---------------------------- | ----- | -------------------------------------------------------------------------- |
| 1     | 1 blocker, 3 should, 8 minor | 11    | 1 stays open in part: the original notice, see the table above. CI is done |
| 2     | 1 should, 4 minor            | 5     | none                                                                       |

The blocker was the format of a table, for which `pnpm lint` failed. The worst besides it: the README said that no p-value can be below 0.05 with fewer than 6
changed cases, which is true only for the sign test; it left out a limit of the costs that promptfoo has for one more provider; and the comparison did not say that
our own cost for comparing runs uses the peak rates too.

### Known weak spots

- Time limits in tests, such as the 3 s for the start of an MCP server in `mcp.test.ts`, passed in one run on the runners of GitHub. A slower
  one was not tried.
- Both READMEs have to be changed together. No test compares them.
- The comparison with promptfoo is a state of one day, from its documentation.
- The pinned actions, the prices and the holidays are updated by hand.

### Not checked

- macOS, a real API, publishing to npm, browsers other than Chromium.
- A golden file made by repo-intel itself.

## M4b (2026-12-29): done (`1046382`)

New: `packages/web` (the files are in [ARCHITECTURE.md](ARCHITECTURE.md#packages)). New dependencies, with the versions of the lockfile: `solid-js` and
`@solidjs/web` 2.0.6, `uplot` 1.6.32, `hono` 5.0.6 (for `hono/client`); for the build `@solidjs/vite-plugin` 3.0.1, `vite` 8.4.6, `tailwindcss` and
`@tailwindcss/vite` 4.3.5. Changed:

- `server/src/web-file.ts`: a missing file below `/assets/` is a 404. `server/src/app.ts`: `cases` in `/api/runs`; in `/api/events` a check of
  `stream.aborted` and a `catch()`. Hono 5.0.6 does both itself, so the new test for clients that go at once passes without them too.
- `boundaries.test.ts`: `web` takes only types from `server`, has no other package in its bundle, and no `innerHTML` or `style=`.

### Commands and results

`pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm build`, on 2026-12-29, after the last change of the code, started at the same time: exit code 0
each. 317 tests (264 in `core`, 31 in `server`, 22 in `cli`), all passed, none skipped, in 53 s. After it, only this file was changed.

- The run before it had one failure in `openai.test.ts`: "bad port". `fetch` refuses 19 ports above 1023, such as 6000, and Windows can give them to a
  mock server if its range of dynamic ports begins at 1024, as here. The two mock servers now take another port then. It was not new.
- `packages/web/dist` has 183 KB: a page, an icon, one script (166 KB, 64 KB with gzip) and one style sheet. A search for `node:`, `DatabaseSync`, `PRAGMA`,
  `child_process` and names of the server found nothing in it.
- Mutations: without the 404, and with a value from `server`, `innerHTML` or `react` in `web`, a test fails.

### Checked by hand in the browser

The built UI over `llm-eval serve`, in the browser of the desktop app, with runs that the real CLI made against a mock API: 24 cases in two versions with
`k` 3, a judge against the reference, the baseline and with a rubric, 20 retrieval cases with MRR, a run at peak and one that `--max-cost` stopped.

- All three screens: HTTP 200, also after a reload of their own address; every item of the table under "HTTP API and UI" was seen. No error of the console
  and no violation of the CSP came from the pages; one that was made on purpose was reported.
- `<script>` and `<img onerror>` in an answer, a label and the id of a case are shown as text and did not run.
- A run in another process: the list went from `running` to `completed` by itself. After `serve` was ended and started again, the page connected and
  showed what had changed in between.
- With slow answers, two fast choices are both kept. With a 500 on a reload, the screen and its choices stay.
- Charts follow the width of the window. At 390 px no screen is wider than the window.
- The development server of Vite with its proxy: no warnings of SolidJS on a way through the screens.
- `serve` was ended through the same event as in its test: exit code 0. The temporary database is deleted.

### Review

One round by a fresh agent, which had a browser too: no blocker, 4 should, 8 minor. The fixes were checked by the author only. A second round was left out
because the weekly limit was at 88 %.

- **Fixed (10):** a fast second choice in the diff undid the first; the charts went to another suite by themselves; one failed reload took the
  screen away; a line joined runs with different graders; six open tabs blocked each other; notes on incomplete runs, number of answers behind
  the latency and of cases behind a score; Windows line breaks as `\u000d`; the focus after a change of the screen; these docs.
- **Not a defect (1):** "only the first MRR grader is shown". `mrr` has no `k`, so two of them give the same number.
- **Left (1):** the id of a case with `../`, see below.

### Known weak spots

- There is no automated test of the UI.
- A case whose id leads out of the folder of the UI, such as `../../../../up`, opens with a click, but a reload of its address is a 403.
- More than five windows that can all be seen at once still share the six connections of the browser.
- The list and the diff ask for all runs and both whole runs after each change, also if the change is in another run.
- Numbers over the points of a chart need a mouse. The same numbers are in the list below, and the names of the charts have them for screen readers.
- `serve --port 0` can get a port that browsers refuse, for the same reason as in the tests above. The default port is not one of them.
- The proxy of Vite holds back the headers of the event stream, so the development page says "Connecting…" until the first change.

### Not checked

- Linux and macOS, browsers other than that of the desktop app (Chromium), a real telephone, a screen reader, measured contrast.
- A real API, and a database with hundreds of runs or requests of many KB in the UI.
- A tab that is really hidden: the event for it was raised by hand. A long session, and its memory.

## M4a (2026-12-29): done (`77b2713`)

New: `packages/server` (`src`: `index.ts`, `app.ts`, `changes.ts`, `web-file.ts`; `test`: `guard`, `api`, `events` and `web-file.test.ts`,
`helpers.ts`), and `packages/cli/test/serve.test.ts`. New dependencies: `hono` 5.0.6 and `@hono/node-server` 2.2.0. Changed:

- `core/src/db/runs.ts`: `readRun()` reads in one transaction, leaves out the requests, and also gives `finishedAt`, which is
  therefore in the JSON export too. New are `listRuns()` and `readAttempts()`. `db/open.ts` has `withSnapshot()` for them.
- `core/src/stats`: `overviewOf()` and `compareSides()`, which were a part of `commands.ts`, because the server needs the same.
- `cli`: `serve` with `--port`, `--root` and `--db`.
- `boundaries.test.ts`: checks the dependencies and the imports of `server`. `cli/test/mock.ts`: ends the programs that a failed test has left,
  because otherwise the tests would hang on Windows instead of failing.

### Commands and results

`pnpm typecheck && pnpm lint && pnpm test && pnpm build`, on 2026-12-29, after the last change of the code: exit code 0. 314 tests (263 in `core`, 29 in
`server`, 22 in `cli`), all passed, none skipped, in 62 s. After it, only this file was changed.

- Mutations: 59 lines were broken one at a time in copies, and the test file of that part had to fail. 55 did at once. The other four, the memory
  for finished runs and three columns of `readRun()`, got a test each or a better one, and are caught now. The unchanged copies passed.
- Ctrl+C: a real one was sent to `serve` in a hidden console window with `GenerateConsoleCtrlEvent`: exit code 0, and the `-wal` file was gone.
- A test of `serve` that was broken on purpose fails after 7 s and does not hang.
- How `PRAGMA data_version` behaves was checked with a small program outside this folder. The results are in D11.

### Review

Two rounds, each by a fresh agent. The fixes of the second round were checked only by the author, with the mutations above.

| Round | Found                        | Fixed | Left                                                                                          |
| ----- | ---------------------------- | ----- | --------------------------------------------------------------------------------------------- |
| 1     | 1 blocker, 2 should, 7 minor | 8     | 2 on purpose: broken JSON in one run, 200 for a missing file under `/assets/` (404 since M4b) |
| 2     | 2 should, 6 minor            | 8     | none                                                                                          |

The blocker was an error of `pnpm lint` in a test. The worst besides it: another site could keep the server busy with pictures, which have no
`Origin`; `readRun()` read all requests for nothing, so with long contexts the list would have blocked the server for many seconds; the test that
nothing is told without a change could not fail; and a failed test of `serve` made the test run hang.

### Known weak spots

- The first `/api/runs` of a big database blocks the server: 1.0 s for 200 runs of 300 attempts with answers of 2 KB, and
  longer with longer ones. After it, only runs that are not finished are read.
- A comparison and a case read whole runs, although a case needs only its own attempts.
- A run whose process was killed stays `running` and is read again for every list.
- A case with the name `.` or `..` has no address in the API. Two cases whose ids become the same by redaction after the run share one: the
  first is shown.
- The redaction of the API also covers words and numbers of our own, as in the JSON export: `MY_TOKEN=completed` hides the status of a run, and a
  cost that is equal to a secret of digits becomes a text, although `AppType` says that it is a number.
- One run with broken JSON, as after an edit by hand, makes the whole list a 500. The message does not say which run it is, and `serve` does
  not start with it.
- On `stderr`, `serve` knows the names in `apiKeyEnv` of the runs that were there when it started.
- A browser allows six connections to one address, and each open tab holds one of them for its events.
- An error while the server looks for changes is on `stderr` once, and is not told to the browser.

### Not checked

- A browser: `EventSource`, the CSP with a real page, uPlot and SolidJS under it. That is M4b.
- The Vite development server as a proxy. It has to send a `Host` with the port of `serve`.
- Linux and macOS, also the real `SIGINT` there, and `SIGTERM` on every system. On Windows the tests raise the event inside the process, as for
  `run`.
- A client that reads its events slower than they come.

### For M4b

- `hc<AppType>()` puts parameters into the path as they are: `caseId` needs `encodeURIComponent()`.
- After each `open` of the `EventSource`, load again: changes from the time without a connection are not told.
- `content.ts` has texts for people. The UI should take the numbers from the API.
- A missing file under `/assets/` is the page of the UI with 200, like every other path. After a new build, an open tab gets an error about a
  MIME type for an old name. A 404 for that folder would be clearer.
- No inline script or style passes the CSP. Setting `element.style` from a script does.

## M3b (2026-12-29): done (`4876e08`)

New: `packages/cli` (`src`: `index.ts`, `args.ts`, `commands.ts`, `output.ts`; `test`: `args`, `e2e`, `limits` and `errors.test.ts`, `mock.ts`,
`preload.ts`), and in `packages/core` `src/report/` (`content.ts`, `terminal.ts`, `markdown.ts`, `json.ts`) with `test/report.test.ts`. No new
dependency; the lockfile has the new package. Changed in `packages/core`:

- `db/open.ts`: the race in `refuseOthers()` is closed. The three reads are one transaction.
- `db/runs.ts`: `readRun()` also gives `target`, `label` and `startedAt`.
- `runner.ts`: the option `progress`; `targetOf()` is exported.
- `stats/aggregate.ts`: `totalCostUsd` and `totalSpentUsd` are `null` if there are calls and none has a known amount. Before, they were 0.
- `boundaries.test.ts`: checks the dependencies of `cli`.

### Commands and results

`pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm build`, on 2026-12-29, after the last change of the code, started at the same time:
exit code 0 each. 275 tests (257 in `core`, 18 in `cli`), all passed, none skipped, in 54 s. After it, only this file was changed.

- The test for the race failed with the old code ("a database of another program") and passes now. `BEGIN` works on a read-only connection.
- Mutations: 47 lines were broken one at a time in a copy, and the test file of that part had to fail. 46 did at once. The one for `--no-cache` did
  not: its test could not fail, was corrected, and catches it now. The unchanged copy passed.
- `several processes can create the same files at the same time`, which the race made fail now and then: 10 runs in a row passed.
- Ctrl+C: the test on Windows raises the event inside the process, because Windows cannot send `SIGINT` to one process. A real Ctrl+C was sent by
  hand to a hidden console window with `GenerateConsoleCtrlEvent`: exit code 130, and the run was stored as `interrupted`.

### Review

Two rounds, each by a fresh agent. The fixes of the second round were checked only by the author, with the mutations above.

| Round | Found             | Fixed | Left                                                           |
| ----- | ----------------- | ----- | -------------------------------------------------------------- |
| 1     | 5 should, 9 minor | 13    | 1 on purpose: `compare` and `export` open the file for writing |
| 2     | 2 should, 5 minor | 7     | none                                                           |

The worst: bare addresses in an answer became links in Markdown, the JSON had 0 for costs that nobody knows, and a run could be paid for although
no case could be compared with the baseline. The second round found that no test noticed if the CLI forgot the names in `apiKeyEnv`.

### Known weak spots

- `estimate` is far above the real cost with a judge: 112.89 USD for a mock suite of 24 cases that cost 0.02 USD. See the weak spots of M3a.
- `compare` and `export` open the database for writing: they bring an old one up to date and can leave `-wal` and `-shm` files beside it.
- On an issue or a pull request, GitHub can still make links of what we did not think of, such as the hash of a commit.
- A second Ctrl+C, or a kill, leaves the run as `running`.
- Columns in the terminal are not aligned for wide characters, such as Chinese or emoji.

### Not checked

- A real API. Linux and macOS, also the real `SIGINT` there.
- How GitHub shows the Markdown: the tests read the tables with a small parser of our own.
- The `bin` of the package, that is, `llm-eval` as a command. The tests start `node packages/cli/src/index.ts`.
- A run with thousands of cases.

## M3a (2026-12-28, fixes 2026-12-29): done (`10b3b16`)

New in `packages/core/src`: `graders/judge.ts`, `stats/` (`random.ts`, `aggregate.ts`, `compare.ts`), `runner.ts`, and `targets/ask.ts`, which
the target and the judge share (D17). New in `test`: `judge.test.ts`, `stats.test.ts`, `runner.test.ts`, `answer.test.ts` and `run-mock.ts`, a
chat API for the target and the judge. Changed: `db/runs.ts` (`readRun()`), `db/response-cache.ts` (`judgeCacheKey()`), `db/migrations.ts` (a
comment), `index.ts`, `process.test.ts`, the documents, and two things left from the review of M2:

- `process.ts`: 0 and negative numbers are no process and never reach `process.kill`, which takes them for a whole group.
- `targets/answer.ts`: `limitedFetch()` drops `content-encoding` and `content-length`, which described the packed body.

No new dependency.

### Commands and results

`pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm build`, on 2026-12-29, after the last change of the code, started at the same time:
exit code 0 each. 245 tests, all passed, none skipped, in 26 s. After it, only this file was changed.

The run before it on the same day failed twice: `lint` for the form of two new tests, and `several processes can create the same files at the
same time` in `db.test.ts`. The second was a race in `db/open.ts` from M1. It is fixed in M3b.

### Review

One round by a fresh agent. There was no second one, because the usage limit of the session was near. The fixes were checked only by the author: 25 lines were
broken one at a time in a copy, among them every fix with code, and a test had to fail. All 25 did, and the unchanged copy passed.

| Round | Found             | Fixed | Left |
| ----- | ----------------- | ----- | ---- |
| 1     | 5 should, 5 minor | 10    | none |

The worst: if the cost of an answer could not be counted (an absurd price and an absurd number of tokens), its reservation stayed open, the other
workers waited for it for ever, and Ctrl+C did not help. Also: the verdict about equal answers depended on `--concurrency`, and the upper end of
the confidence interval, the estimate and the end of the other workers after a crash had no test that could fail.

### Fixes after the review of the owner (2026-12-29)

- The second rule of the gate also needs more losses than wins. Before, it gave 1 for a mean that fell although the sign test was significant
  for a rise.
- An `ungraded` attempt of the baseline is no opponent for the judge any more, although it can have an answer. The grade says so.
- `signTest()` returns `p = 1` at once if nothing changed. The result was the same before, by way of a shift by -1.
- METHODOLOGY.md says that `promptCacheHitRate` also counts answers and judge calls from the local cache. The code was like this already.

The tests of the first two failed with the old code. No fresh agent has looked at these fixes.

### Known weak spots

- One verdict in a wrong form makes the run `incomplete`. It is not asked for again (D17).
- The estimate is far above the real cost, above all for judges: six bytes for each byte of `maxAnswerBytes`.
- A process that is killed leaves its run as `running` for ever. The gate gives 3 for it.
- `--require-off-peak` looks at the start of a request. One that starts at 00:59 is finished after 01:00.
- The judge sees `input` of the case and not the messages that were made from it.

### Not checked

- A real API, for the target and for the judge: how good the prompts of the judge are is not known.
- Linux and macOS.
- A run with thousands of cases: how long `readRun()` and the bootstrap take.

## M2 (2026-12-28): done (`5340686`)

New in `packages/core/src`: `template.ts`, `process.ts`, `targets/` (`openai.ts`, `cli.ts`, `mcp.ts`, `answer.ts`), `graders/`
(`deterministic.ts`, `retrieval.ts`, `citations.ts`). New in `test`: one file for each part, and `mcp-mock.ts`, a server with
`@modelcontextprotocol/server` that is started over stdio and served over HTTP. Changed: `suite.ts` (fills all templates, `warnings`),
`contracts.ts` (upper limit of `maxOutputBytes`), `index.ts`, `test/db.test.ts`, `test/suite.test.ts` (inputs that the templates need),
`test/helpers.ts`, `package.json`, the lockfile, and the documents.

New dependencies: `@modelcontextprotocol/client` 2.6.0, and `@modelcontextprotocol/server` 2.6.0 for tests.

### Commands and results

`pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm build`, on 2026-12-28, after the last change of the code, started at the same time:
exit code 0 each. 183 tests, all passed, none skipped, in 23 s. After it, only this file was changed.

- The debt of M1 is closed: the helper process of the lock tests has a `busy_timeout`, and its exit code is checked. Without the
  `busy_timeout`, the new check failed in 3 of 6 runs, with it in 0 of 6.
- `killTree()` on Windows: 168 kills with 16 at the same time gave no false alarm and left nothing behind. `taskkill` alone answered 255
  in 12 of 168.

### Review

Two rounds, each by a fresh agent. The fixes of the second round were checked only by the author: 12 of them were undone one at a time
in a copy, and a test had to fail. All 12 did, and the unchanged copy passed.

| Round | Found                         | Fixed | Left                                                                   |
| ----- | ----------------------------- | ----- | ---------------------------------------------------------------------- |
| 1     | 1 blocker, 10 should, 9 minor | 18    | 2 in part: the 5 minutes of `fetch`, the `logger` without a test       |
| 2     | 5 should, 4 minor             | 7     | 2 in part: a grandchild without its parent, three lines without a test |

The blocker: `taskkill` answers 255 if one process of the tree ends by itself during the kill. This was taken for a failure, so a
timeout had a wrong message and the tests failed now and then. The second round found, among others, that an answer with `\r` made the
citation grader need quadratic time (20 s for 200,000 characters), and that Ctrl+C was ignored while connecting over HTTP.

### Known weak spots

- **Linux and macOS:** the way through `ps` was never run (on Linux it was in M5). Only reading its output is tested, with lines from a real Ubuntu.
- `fetch` gives up after 5 minutes without headers, although `timeoutMs` can be an hour. The message says so.
- After a crash of an MCP server, all later cases of the run fail. A server over stdio that speaks only the protocol of 2026-07-28 is refused (D16).
- A program or server that ends by itself and leaves a detached child: the child stays alive. The same is true for the child of a process
  in the middle of the tree that ended before the timeout, and nothing says so.
- If the stream of one MCP answer over HTTP breaks, the call waits until its timeout. The message has the reason.
- `ServerProcess` in `targets/mcp.ts` needs a private field of the MCP SDK (D8). Check it with each new version.
- `citations` does not notice an invented file without a dot or a slash (`[Makefil:10]`) or directly after a word, and takes `[v1.2:10]` for
  a citation.
- Not covered by a test: the empty `logger` for the SDK, that a server that has ended is not killed again, and the last look into the pipes
  after our process was busy.

### Not checked

- Linux and macOS, above all `killTree()`. The Ubuntu on this machine has no Node.
- A real API, a real MCP server of somebody else.
- Node 26.11 to 26.14; only 26.15.1 was used.
- The wait of 5 minutes in `fetch`: read in the source of Node, not waited for.

## M1 (2026-12-27): done

Only `packages/core` exists. The file map with one line for each file is in [ARCHITECTURE.md](ARCHITECTURE.md#packages).

New: the workspace files in the root, `packages/core` with 16 source files, 2 data files and 10 test files. Changed: the three documents in
`docs/` and this file.

### Commands and results

`pnpm typecheck && pnpm lint && pnpm test && pnpm build`, on 2026-12-28, after the last change of the code: exit code 0. 100 tests, all
passed, none skipped, in 5 s. After it, only documents, `.gitignore` and a comment in `pnpm-workspace.yaml` were changed, so the full
check was not repeated.

- A type error planted in a test file made `pnpm typecheck` end with 2. The file was removed again.
- `pnpm build` does nothing yet, because no package has a `build` script. It ends with 0 through `--if-present`.
- Mutations: one line was broken at a time in a copy, and the test file of that module had to fail. The unchanged copy passed. After
  the review, all of the 42 tried were caught. They are a choice, not every line.
- Opening the database: 8 processes that created the same 150 files failed 15 times in 1200 before the retry for WAL, and 0 times in 4800 after.
- JSON Schema: 3.2 million random values against 81,000 accepted random schemas, no difference to a small validator of our own. With one known
  mistake put back, the same program found it.

### Review

Two rounds, each by a fresh agent. The fixes of the second round were checked only by the author.

| Round | Found                        | Fixed | Left                               |
| ----- | ---------------------------- | ----- | ---------------------------------- |
| 1     | 1 blocker, 7 should, 9 minor | 14    | 1 on purpose, 2 in part: see below |
| 2     | 8 should, 9 minor            | 15    | 2 in part: see below               |

The blocker: a key after a line break inside a JSON text (`"...\nsk-..."`) was not redacted and reached the database.

Then an external review (2026-12-28). Fixed after it, each with a test that failed before, except the code of SQLite:

- `redactDeep()` lost a `Date` (`{}`), and `canonicalJson()` gave a list with a hole the text of an empty one.
- `input.command: true` and a missing one were taken for the commands `true` and `undefined`.
- `maxTokens` has a limit of 1,000,000 (D4), a budget without a cap refuses a sum that is not exact, and an empty suite file is called empty.
- `cwd` is in the cache key with `/`. Entries of `cli` and `mcp` over stdio that were made before on Windows are not found any more.
- The retry for WAL compares the low byte of `errcode`, because `node:sqlite` gives extended codes (517 was seen). Not covered by a test.

These fixes were checked only by the author. `createRun()` needed none: it already runs in one `BEGIN IMMEDIATE`. 4 processes with 60 runs each
and the same new prices had no error; the same steps without the transaction failed 161 times in 240.

Left on purpose:

- Two keys of one object that are both secrets become one entry `[REDACTED]`. Nothing leaks, one value is lost.
- An input named `__proto__` is dropped without a message.
- `gradersHash` contains `timeoutMs` and `apiKeyEnv` of the judge, so renaming that variable gives "no verdict" and never a wrong one.
- Looking at a foreign database in WAL mode can leave empty `-shm` and `-wal` files next to it. Its own files stay the same.
- A message can name an id or a model of the suite.

### Open debt

- With a price above about 9,000 USD per million tokens, the bound of a request can end in a `RangeError` and not in a
  `ConfigError`. The arithmetic is in D4. No milestone has it yet.

### Known weak spots

- Redaction does not find a secret that is encoded, split, or shorter than 8 characters. A `sk-` or `Bearer` key without a digit is found
  only if it is the value of a variable.
- The 2027 holidays come from a reprint of the notice, not from the page of the government (compared in M5).
- DeepSeek does not say which moment of a request sets its price, nor whether weekdays that are free through a swap count as holidays. D5
  has the assumptions.
- The upper bound for `--max-cost` is much higher than the real cost, so a run can stop early near the cap.
- A provider that reports more than the bound can push the spending over the cap; the next request is then refused.
- With few cases the statistics find only large changes, and the gate does not fail for a few cases that go from 3 of 3 to 1 of 3.
  METHODOLOGY.md has the numbers; D12 has the reason.
- The SQL of the tables stands twice, in `db/migrations.ts` and in ARCHITECTURE.md. No test compares them. On 2026-12-28 a script found the
  columns and constraints of all seven equal.

### Not checked

- Linux and macOS: everything ran on Windows only. (Linux: done by hand in M5.)
- `engines` says Node 26.11 or newer; only 26.15.1 was used.
- A full disk, a network drive, or a database on a file system without WAL.
- Hono behind the Vite development server, a real call to DeepSeek: everything about it comes from the documentation.

### Environment

The project needs Node 26.11 or newer. Check `node -v` in the shell that is used.

## Checkpoint 0 (2026-12-27)

Files: `docs/PROGRESS.md`, `docs/ARCHITECTURE.md`, `docs/DECISIONS.md`, `docs/METHODOLOGY.md`. No code.

How it was checked: small throwaway programs outside this folder, on Node 26.15.1. Results are in the table of
[DECISIONS.md](DECISIONS.md#checked-at-checkpoint-0-2026-12-27).

A fresh agent recomputed the examples and found them right, and had 15 findings about the rules around them. 14 were fixed as proposed or in a
simpler way. For the regression rule, the old one was kept and its limits are written down.
