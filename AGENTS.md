# AGENTS.md

Rules for coding agents in this repository. It is a map and a list of what must not break; the details are in [docs/](docs/ARCHITECTURE.md).
If this file, a document and the code disagree, the code is right: fix the text in the same change, or ask if the code looks wrong.

## Project and layout

`llm-eval` is a local tool for regression tests of prompts, models, command-line programs and MCP tools. It runs a suite of cases, grades the
answers, stores each run in one SQLite file and compares two runs with statistics. No Docker, no cloud.

| Package           | Holds                                                                           | May import                                         |
| ----------------- | ------------------------------------------------------------------------------- | -------------------------------------------------- |
| `packages/core`   | Contracts, database, pricing, budget, targets, graders, statistics, reports     | none of our packages                               |
| `packages/cli`    | Arguments, commands, exit codes                                                 | `@llm-eval/core`, `@llm-eval/server`, nothing else |
| `packages/server` | HTTP API (only reads), SSE, files of the built UI                               | `@llm-eval/core`, `hono`, `@hono/node-server`      |
| `packages/web`    | SolidJS UI with three screens: `/`, `/compare`, `/runs/:id` with its `/cases/…` | only types from `@llm-eval/server`                 |

[boundaries.test.ts](packages/core/test/boundaries.test.ts) checks these directions. The job of each file is in
[ARCHITECTURE.md, "Packages"](docs/ARCHITECTURE.md#packages).

## Commands

Needs Node.js `>= 26.11` and `pnpm@11.24.0` (`packageManager` in `package.json`). Run everything from the root of the repository.

```sh
node -v                          # check this first, see below
pnpm install --frozen-lockfile
pnpm typecheck                   # sources and tests of every package
pnpm lint                        # oxlint, then oxfmt --check
pnpm format                      # oxfmt, writes the files
pnpm test                        # node:test in core, server and cli
pnpm build                       # only packages/web; `serve` needs its dist
node --test packages/core/test/budget.test.ts      # one test file
node packages/cli/src/index.ts --help              # the CLI from a clone
node packages/cli/src/index.ts estimate examples/citation-check.yaml
```

- `engineStrict: true` makes pnpm refuse an older Node. A direct `node --test` or `node packages/cli/...` is not checked by pnpm, so look at
  `node -v` before you believe a strange failure.
- Do not use `pnpm --filter @llm-eval/cli exec llm-eval`: pnpm does not link the `bin` of a package into the package itself.
- After a change, run the tests of what changed. Run `typecheck`, `lint`, `test` and `build` once at the end.

## Where to read first

Do not read all of `docs/`. Find the row, read that section and the source file, then run the test. Test names without a folder are in
`packages/core/test/`. D1 to D20 are the entries of [DECISIONS.md](docs/DECISIONS.md).

| If you change                                | Read first                                                        | Then run                                                          |
| -------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------- |
| Fields of a suite or case, loader, templates | [Contracts](docs/ARCHITECTURE.md#contracts), D13                  | `suite`, `template`, `json-schema`                                |
| Starting or killing programs                 | [Threat model](docs/ARCHITECTURE.md#threat-model), D8, D9         | `process`, `cli`, `mcp`                                           |
| MCP target, or an update of its SDK          | D8, D16                                                           | `mcp`                                                             |
| `openai-compat` target, retries              | [Limits of a run](docs/ARCHITECTURE.md#limits-of-a-run), D14, D17 | `openai`, `answer`, `runner`                                      |
| Redaction                                    | D10                                                               | `redact`, `secrets-at-rest`, `report`                             |
| Tables, migrations, queries                  | [Database](docs/ARCHITECTURE.md#database), D2                     | `db`, `secrets-at-rest`                                           |
| Response cache                               | D7                                                                | `response-cache`, `canonical`, `judge`                            |
| Prices, peak hours, budget, estimate         | [Budget](docs/ARCHITECTURE.md#budget), D3 to D6                   | `pricing`, `budget`, `runner`                                     |
| Deterministic, retrieval or citation graders | [Grade](docs/ARCHITECTURE.md#grade), D14                          | `graders`, `json-schema`                                          |
| Judge                                        | [LLM judge](docs/METHODOLOGY.md#llm-judge), D17                   | `judge`                                                           |
| Statistics, comparison, CI gate              | [METHODOLOGY.md](docs/METHODOLOGY.md), D12                        | `stats`, `report`                                                 |
| Reports, flags, exit codes                   | [CLI](docs/ARCHITECTURE.md#cli), D18                              | `report`, all of `packages/cli/test/`                             |
| HTTP API, events, served files               | [HTTP API and UI](docs/ARCHITECTURE.md#http-api-and-ui), D11      | all of `packages/server/test/`, `packages/cli/test/serve.test.ts` |
| Web UI                                       | the same section, D19, the two files of SolidJS named below       | `boundaries`, `pnpm build`, then look at it in a browser          |
| Dependencies or imports between packages     | [Forbidden packages](docs/DECISIONS.md#forbidden-packages), D1    | `boundaries`                                                      |
| CI                                           | D20, [ci.yml](.github/workflows/ci.yml)                           | the commands of its steps                                         |

[PROGRESS.md](docs/PROGRESS.md) has the known weak spots and what was never checked.

## Stack and TypeScript rules

- **No build for Node packages.** Node runs the `.ts` files, and `exports` point to `src/index.ts`. `tsc` only checks.
- **Erasable TypeScript only** (`erasableSyntaxOnly`): no enums, parameter properties or namespaces. Relative imports end in `.ts`. Types come in
  through a separate `import type` (`verbatimModuleSyntax` and a lint rule).
- `core`, `cli` and `server` have a `tsconfig.json` for `src` and a `tsconfig.test.json` that adds `test`. Without the second, a type error in a
  test is not seen. The strict flags are in `tsconfig.base.json`; do not relax them.
- **Lint and format:** `oxlint` and `oxfmt` (120 columns, sorted imports, also for Markdown). An unused disable comment is an error.
- **Tests:** `node:test` with `node:assert/strict`. **Validation:** `zod` 4, strict objects. **YAML:** `yaml`. **Arguments:** `parseArgs` of `node:util`.
- **Database:** `node:sqlite` with `DatabaseSync`, no ORM.
  - Writes that belong together go through `withTransaction()`, reads that must fit together through `withSnapshot()`. The callback is never async.
  - No `createTagStore()` (D2). Use prepared statements.
  - `refuseOthers()` looks at an existing file through a read-only connection and in one transaction, before anything can write to it. Keep both.
  - The change to WAL has its own retry, because `busy_timeout` does not cover it. It compares the low byte of `errcode`, as `node:sqlite` gives
    extended codes.
- **MCP:** `@modelcontextprotocol/client` 2. `@modelcontextprotocol/server` 2 is a dev dependency for the mock server of the tests.
- **Server:** `hono` 5 and `@hono/node-server` 2.
- **UI:** `solid-js` 2 with `@solidjs/web`, `vite` 8, `tailwindcss` 4, `uplot` 1.6.32 or newer (older ones have a CVE, D19).
  - SolidJS 2 is neither React nor SolidJS 1. Before UI work, read `CHEATSHEET.md` and `skills/solid-2.0/SKILL.md` in
    `packages/web/node_modules/solid-js/` (they are there after the install).
- **Style:** functions and plain objects. No dependency container, no factory for one class, no layer for a later need. Time comes in as
  `now?: () => Date` and randomness as a generator, so that tests are repeatable.
- Errors are shown, not swallowed. What is not built throws; it does not return a made-up value.
- Stored and compared paths use `/`. Code must work on Windows and on POSIX.

## Hard invariants

Do not weaken these to make a test pass or a feature easier. A change here needs the owner's agreement and an entry in `docs/DECISIONS.md`.

### Programs

- Programs of a suite start only through `runProgram()`: `execFile` with an array, `shell: false`, a timeout, and one limit for `stdout` and
  `stderr` together. `.cmd` and `.bat` are refused, also if Windows would find them for a name without an extension.
- `prepareProgram()` checks before each start: `cwd` stays inside `--root` after all links are followed, and `childEnv()` passes an allowlist plus
  `passEnv`, never a key.
- `killTree()` runs while the parent is alive; the timeout of `execFile` alone leaves grandchildren behind. Only an id above 0 may reach
  `process.kill`, because 0 and negative numbers mean whole groups, our own among them.
- The one exception is an MCP server over stdio, which the SDK starts. It still goes through `prepareProgram()`, and `ServerProcess` in
  `targets/mcp.ts` calls `killTree()` when it closes. It takes the process from the private field `_process`, so check that at each update of the SDK.

### Secrets

- Keys come only from environment variables. A suite names the variable (`apiKeyEnv`), never the value.
- `redact()` runs on every text of a target as soon as it arrives, before graders, cache and messages, and again for each column in `db/insert.ts`.
  Rows are inserted only with `insert()`. `OWN_COLUMNS` are the exception: words, hashes and times of our own code. Never add a column there that
  can hold foreign text.
- Cut a text after the redaction, not before: half a key is not found.
- `passEnv` may not have a secret-like name or any name from `apiKeyNames()`. Names are compared without case.
- URLs are `https:`, or `http:` on loopback, without user, password, query or fragment (`httpUrl`). Requests use `redirect: "error"`, so another
  host never gets the key.
- `visible()` shows control characters as an escape and does not remove them: without the character, the two halves of a key would come together
  after the redaction.

### Patterns and schemas from datasets

- `regex` and `json-schema` run inside `vm` with a limit of 250 ms. It is a time limit, not a sandbox.
- `json-schema.ts` accepts only what `z.fromJSONSchema` checks completely. The rest (`allOf`, `not`, `if`, `prefixItems`, a `required` name that
  is not in `properties`, and more) is a load error, because zod would ignore some of it without a word.

### Judge

- Foreign text stands between tags with a fresh nonce, `randomBytes(16).toString("hex")`, made after the answer exists.
- A pair is asked in both orders, `AB` and `BA`. Verdicts that do not agree are `inconsistent`, not a win. Two equal answers are a `tie` without a call.
- If a judge fails, the attempt is `ungraded` and the run `incomplete`: neither passed nor failed. What it cost is stored.
- `judge.thinking` is `disabled` by default; `null` leaves the parameter out of the request.
- Pairwise against the baseline never passes or fails an attempt.

### Money and cache

- Money is a whole number of nUSD (10^-9 USD), rounded up once for each call. `cost` is at the peak price, for comparing. `spent` is what this run
  paid, with retries, and 0 for an answer from the local cache.
- What is not known is `null`, never 0: a model without a price, a program, an MCP tool.
- Before every request, also a retry and a judge call, `budget.reserve()` takes its upper bound. The bound is a function, because the peak can begin
  during the wait. If the outcome is unknown, the whole reservation counts as spent.
- `maxTokens` is required and at most 1,000,000, so that the bound is an exact integer.
- All questions of a run go through `ask()` in `targets/ask.ts`. Do not add a second way.
- The cache key has every field of the target that is not in `NOT_IN_KEY`, and `attemptIndex`; without it, all repeats would be the first answer.
  `cli` and `mcp` are cached only with a `targetRevision`.
- `judgeCacheKey()` takes the prompt before the nonce is put in, and has no `attemptIndex`.
- `rankedFiles()` runs after the cache lookup. An answer whose files or verdict cannot be read is not written to the cache.

### Statistics and exit codes

- `pass@k` and `pass^k` are the unbiased estimators of [METHODOLOGY.md](docs/METHODOLOGY.md), not `(c / n)^k`. For `k > n` they are `null`.
- The unit is the case, not the attempt. The gate is red for a case from `pass` to `fail`, or if the mean fell, `losses > wins` and the sign test has
  `p < 0.05`. The test is two-sided, so do not drop `losses > wins`.

| Exit code | Meaning                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------- |
| 0         | Done. Also a complete `run` without a baseline, whatever its cases did, and `serve` ended by Ctrl+C           |
| 1         | Regression, only with `--fail-on-regression`                                                                  |
| 2         | Wrong arguments, suite or dataset, or something else that the user has to repair (`ConfigError`)              |
| 3         | No verdict: an incomplete run, or runs that cannot be compared. Also every unexpected error, which is never 1 |
| 130       | `run` was interrupted                                                                                         |

### HTTP and UI

- The server listens on `127.0.0.1`, answers only `GET` and cannot start a run. It checks `Host` and `Origin`, on `/api/` also `Sec-Fetch-Site`, and
  sets `PRAGMA query_only = ON`. No CORS headers.
- The CSP allows only files of the server, no inline script or style. So there is no `style=` and no `innerHTML` in `packages/web/src`; an answer of
  a model is only ever a text node.
- `caseId` in a path needs `encodeURIComponent()`, because `hono/client` does not encode it.
- A missing file below `/assets/` is a 404. Other unknown paths outside of `/api/` get `index.html`.
- Events: load again after each `open` and each `change`, because changes during a break are not told later. A hidden tab closes its stream.
- `web/src/format.ts` repeats words of `core/src/report/content.ts` on purpose and must not import `core`, which would bring Node into the bundle.
  Change both together.

### Forbidden packages

- The list stands in `boundaries.test.ts` and under "Forbidden packages" in [DECISIONS.md](docs/DECISIONS.md#forbidden-packages). The test reads that
  document and wants every name in it in backticks, so change both together and do not remove the section.

## Scope, tests and documents

**Out of scope:** plugins, queues, Redis, login and multi-tenancy, publishing to npm (all packages are `private: true`), targets other than
`openai-compat`, `cli` and `mcp`, more than three screens.

**Tests**

- No test calls a real API. Targets and judges have offline mocks: a `node:http` server, a small program or a local MCP server.
- A failing test is fixed in the code. Do not skip it, weaken it or mark it `todo`. The few tests that run only on Windows are the exception.
- The UI has no automated test. After a change, look at all three screens in a browser, with the console open.
- CI runs the install, all checks, `--help` and the estimates of both examples on `ubuntu-latest` and `windows-latest`.

**Only after a clear "ok" of the owner:** commit, push, rewrite history, take a file out of tracking, delete files or data, turn off a check, a lint
rule, a limit or `engineStrict`. An ok is for the step it names, not for later ones.

**Documents are part of the change.** Read the section before you edit the code, and correct it in the same change:

| If this changed                                      | Update                                                                |
| ---------------------------------------------------- | --------------------------------------------------------------------- |
| Flags, messages, fields of a suite, what a user sees | [USAGE.md](docs/USAGE.md), and the READMEs if they name it            |
| Files, contracts, tables, routes, limits, threats    | [ARCHITECTURE.md](docs/ARCHITECTURE.md)                               |
| A design choice, a dependency or its version         | [DECISIONS.md](docs/DECISIONS.md): Decision, Why, Rejected, Trade-off |
| A formula, a threshold or the meaning of a metric    | [METHODOLOGY.md](docs/METHODOLOGY.md)                                 |
| Status, weak spots, what was not checked             | [PROGRESS.md](docs/PROGRESS.md)                                       |
| `README.md`                                          | [README.ru.md](README.ru.md) too: same sections, commands and links   |
| A rule, command or path in this file                 | `AGENTS.md`                                                           |

- The README has no number that was not measured with this tool, and says how each was measured.
- Files have LF line ends (`.gitattributes`). Never write keys, personal data or paths of your machine into a file of the repository.
- Report what you ran with its real result, and what you did not check.
