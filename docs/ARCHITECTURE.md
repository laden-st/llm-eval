# Architecture

Status: M1 to M4 are built (`packages/core`, `packages/cli`, `packages/server` and `packages/web`), and so are the files of M5: the README, the
examples and the CI workflow. When code and this document disagree, the code is right and this document gets fixed in the same commit.

Why things are the way they are is in [DECISIONS.md](DECISIONS.md). Formulas are in [METHODOLOGY.md](METHODOLOGY.md).

## What it does

`llm-eval` runs a suite of cases against one target, grades every answer, stores the run in one SQLite file and compares
two runs with statistics. A target is an OpenAI-compatible API, a local program, or an MCP tool.

```
suite.yaml + dataset.json
        |
   load and validate (zod)
        |
   preflight: estimate, --max-cost, --require-off-peak
        |
   runner: cases x k attempts, limited concurrency
        |      for each attempt:
        |      response cache -> budget reservation -> target -> redaction -> graders
        v
   SQLite  <---- compare, export (cli)
        ^
        '------- read-only HTTP API + SSE (server) ---- web UI (3 screens)
```

## Packages

| Package           | Holds                                                                    | May import          |
| ----------------- | ------------------------------------------------------------------------ | ------------------- |
| `packages/core`   | Contracts, database, pricing, budget, targets, graders, stats, reporters | nothing of ours     |
| `packages/cli`    | Arguments, exit codes, progress output, starting the server              | `core`, `server`    |
| `packages/server` | Hono API on 127.0.0.1, SSE, static files of the UI                       | `core`              |
| `packages/web`    | SolidJS UI                                                               | types from `server` |

`core` never imports `server`, `web` or `cli`, `server` imports only `core` and Hono, and `web` takes only types from `server`:
`packages/core/test/boundaries.test.ts` reads the imports and holds this.

Files of `packages/core/src`. One file, one job; functions and plain objects, no container and no
base classes. `index.ts` exports what the other packages may use.

| Path                                                         | Job                                                                                      | Milestone |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------- | --------- |
| `contracts.ts`                                               | zod schemas and types: suite, case, target output, grade; `ConfigError`, `TargetError`   | M1        |
| `json-schema.ts`                                             | The part of JSON Schema that zod checks completely; the rest is refused                  | M1        |
| `suite.ts`                                                   | Loads a suite with its dataset and prices, checks that every grader can decide, hashes   | M1        |
| `read-file.ts`                                               | Reads and validates JSON and YAML; a message names the place and does not quote the file | M1        |
| `canonical.ts`                                               | Canonical JSON and sha256                                                                | M1        |
| `redact.ts`                                                  | Replaces secrets with `[REDACTED]`, says which names of variables are secret-like        | M1        |
| `db/open.ts`, `db/migrations.ts`                             | Opens the file, pragmas, `withTransaction()`, `withSnapshot()`, schema versions          | M1        |
| `db/insert.ts`                                               | The only way to insert a row: redacts and encodes every column                           | M1        |
| `db/runs.ts`, `db/response-cache.ts`                         | The queries                                                                              | M1        |
| `pricing/snapshot.ts`, `pricing/peak.ts`                     | Price list, cost and upper bound of a call; peak or off-peak                             | M1        |
| `pricing/budget.ts`, `pricing/estimate.ts`                   | Reservations against `--max-cost`, the estimate before a run                             | M1        |
| `template.ts`                                                | Fills `{{name}}` in messages and arguments, checks it for all cases                      | M2        |
| `process.ts`                                                 | `prepareProgram()`: program, cwd, child env; `runProgram()`: limits; `killTree()`        | M2        |
| `targets/openai.ts`                                          | `callChat()`: one answer of an OpenAI-compatible API, with retries                       | M2        |
| `targets/cli.ts`                                             | `callCli()`: one run of a program                                                        | M2        |
| `targets/mcp.ts`                                             | `openMcp()`: one session for a run, with `call()` and `close()`                          | M2        |
| `targets/answer.ts`                                          | JSON of an answer, its ranked files, quotes for error messages                           | M2        |
| `targets/ask.ts`                                             | `ask()`: the way of every question of a run through cache, peak and budget; its cost     | M3a       |
| `graders/deterministic.ts`, `retrieval.ts`, `citations.ts`   | Pure functions from output and expectation to a grade                                    | M2        |
| `graders/judge.ts`                                           | Rubric and pairwise judge: prompts, verdicts, both orders, bound of a request            | M3a       |
| `stats/aggregate.ts`, `stats/compare.ts`, `stats/random.ts`  | Metrics of a run, paired diff with the CI gate, seeded generator                         | M3a       |
| `runner.ts`                                                  | `estimateSuite()`; `runSuite()`: checks, worker pool, cancellation, storing              | M3a       |
| `report/content.ts`                                          | What a report says about an estimate, a run and a comparison: titles, tables, notes      | M3b       |
| `report/terminal.ts`, `report/markdown.ts`, `report/json.ts` | The three forms. They redact and escape every text of a report                           | M3b       |

Files of `packages/cli/src`:

| Path          | Job                                                                                   |
| ------------- | ------------------------------------------------------------------------------------- |
| `index.ts`    | The program `llm-eval`: finds the command, sets the exit code                         |
| `args.ts`     | Arguments of every command with `parseArgs`, the usage text, USD to whole nUSD        |
| `commands.ts` | `estimate`, `run`, `compare`, `export`, `serve`                                       |
| `output.ts`   | `print()` for reports, `tell()` for messages on `stderr`, errors and their exit codes |

Files of `packages/server/src`:

| Path          | Job                                                                                             |
| ------------- | ----------------------------------------------------------------------------------------------- |
| `index.ts`    | `startServer()`: the port on 127.0.0.1, the headers of every answer, the end of all connections |
| `app.ts`      | `createApp()`: the checks of `Host`, `Origin` and method, the routes, redaction; type `AppType` |
| `changes.ts`  | `watchChanges()`: looks at `PRAGMA data_version` while somebody listens                         |
| `web-file.ts` | `webFile()`: a file of the built UI, or its page; nothing outside of its folder                 |

Files of `packages/web`. `pnpm build` makes `dist` of them, which `serve` shows and git ignores:

| Path                                      | Job                                                                                        |
| ----------------------------------------- | ------------------------------------------------------------------------------------------ |
| `index.html`, `public/favicon.svg`        | The page, without inline scripts and styles                                                |
| `vite.config.ts`                          | Build, and the proxy of the development server to `serve` on its default port              |
| `src/main.tsx`, `src/app.tsx`             | Start; header, state of the connection, choice of the screen                               |
| `src/router.tsx`                          | Addresses of the screens, `Link`, `navigate()`                                             |
| `src/api.ts`                              | The typed client with `hc<AppType>()`, types of the answers, errors as messages            |
| `src/live.ts`                             | One `EventSource` for the page; `useReload()` loads the data of a screen again             |
| `src/format.ts`                           | Numbers, names and metrics as text, with the rules of `report/content.ts`; `visible()`     |
| `src/ui.tsx`, `src/attempt.tsx`           | Parts that several screens have: loading and errors, texts, marks; answer, grades, request |
| `src/chart.tsx`                           | One metric over the runs with uPlot                                                        |
| `src/runs.tsx`, `compare.tsx`, `case.tsx` | The three screens                                                                          |
| `src/style.css`                           | Tailwind, the styles of uPlot, colours                                                     |

Outside of the packages:

| Path                                 | Job                                                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `README.md`, `README.ru.md`          | The same sections, commands and links in English and Russian                                            |
| `AGENTS.md`                          | Rules for coding agents: commands, what to read for which change, what must not break                   |
| `docs/USAGE.md`                      | The user guide for beginners. It repeats flags and messages of the code, so it changes with them        |
| `examples/repo-intel-retrieval.yaml` | Suite for repo-intel in a clone beside this one, with the cases in `repo-intel-queries.json`            |
| `examples/citation-check.yaml`       | Suite with `citation-cases.json` and `citation-manifest.json`; `citation-answers.mjs` has fixed answers |
| `.github/workflows/ci.yml`           | All checks, `--help` and the estimates of both examples, on Linux and Windows (D20)                     |

Data files: `packages/core/data/pricing-deepseek.json` and `packages/core/data/cn-holidays.json`. Both can be replaced
with `pricing:` and `holidays:` in a suite: paths of files in the same format.

```json
{
  "source": "where the prices are from, optional",
  "usdPerMillionTokens": {
    "my-model": {
      "peak": { "cacheHit": 0.0375, "cacheMiss": 0.15, "output": 0.6 },
      "offPeak": { "cacheHit": 0.0375, "cacheMiss": 0.15, "output": 0.6 }
    }
  },
  "peakWindowsUtc": [{ "start": "01:00", "end": "04:00" }]
}
```

- Prices are numbers from a price page, in USD per million tokens, with up to six decimals. A token can so cost a fraction of a
  nUSD; the cost of a call is rounded up to a whole one.
- A model with one price has it twice. An empty `peakWindowsUtc` means that it is never peak.
- The upper bound of a request needs two things, so the loader refuses the opposite: off-peak is not above peak, and a cache hit not
  above a miss.
- Holidays: `{ "years": { "2027": [{ "first": "2027-02-05", "last": "2027-02-13" }] } }`.

## Contracts

All objects are strict: an unknown key is an error, so a typo or an inline `apiKey` does not pass silently.

### Suite

```yaml
name: repo-intel-retrieval
dataset: ./golden-queries.json # .json (array) or .jsonl; or `cases:` inline
k: 1
targets:
  - id: repo-intel
    type: cli
    program: node # `node` means the running Node; otherwise an executable, never .cmd or .bat (D8)
    cwd: . # must stay inside --root
    commands: # chosen by input.command; `args:` alone if there is only one shape
      search:
        args: [packages/cli/src/index.ts, search, --json, --limit, "10", --, "{{query}}"]
        files: { list: hits, path: path } # where the ranked files are in the JSON
      impact:
        args: [packages/cli/src/index.ts, impact, --json, --depth, "{{depth}}", --, "{{target}}"]
        files: { list: "", path: path } # "" is the root array
    passEnv: [LANG] # more variables for the program, no secrets
    targetRevision: abc1234 # allows caching; change it with the program
    timeoutMs: 30000
    maxOutputBytes: 1048576 # stdout and stderr together, at most 100 MiB
graders:
  - { type: must-include-files }
  - { type: recall, k: 5, min: 0.8 } # with `min` it decides pass or fail
  - { type: ndcg, k: 10 } # without `min` it is a metric only
```

- Paths (`dataset`, `pricing`, `holidays`, `cwd`, `manifest`) are relative to the suite file.
- A run uses one target: `--target <id>`, by default the first. A versus B is two runs.
- A suite needs at least one grader that can fail an attempt. `min` is above 0, because with 0 nothing could fail.
- `passEnv` (`cli`, and `mcp` over stdio) names variables that the child process gets in addition to the allowlist of D9. A
  secret-like name, or the `apiKeyEnv` of any target or judge, is a load error; names are compared without case.
- `targetRevision` (`cli` and `mcp`) is any text that changes together with the program or server, such as a commit. Without it,
  the answers are not cached (D7). YAML reads a revision of digits only as a number, so put it in quotes.
- `{{name}}` is replaced inside one array element. A value never becomes two arguments, and `{{x}}` inside a value stays as it is. In
  `arguments` of an `mcp` target, a text that is only one placeholder gets the value with its type, so `"{{limit}}"` can become a number.
- The loader fills every template for every case and target. A missing name is an error before the first call, and so is a placeholder where
  nothing is filled in: in `args` of an MCP server, which is started once for all cases, and in the keys of `arguments`. There is no way to write
  `{{x}}` literally. If a value of a `cli` target starts with `-` and there is no `--` before it, `LoadedSuite.warnings` says so.

`openai-compat` target: `baseUrl` (`https:`, or `http:` on this machine, without a user, password, query or fragment, because a key would be stored with it), `apiKeyEnv` (the name of a
variable, never a value), `model`, `messages`, `maxTokens` (at most 1,000,000, see D4), all required, and optional `temperature`, `topP`, `seed`,
`thinking` (`enabled` or `disabled`; not sent if missing), `reasoningEffort`, `responseFormat` (`text` or `json_object`),
`timeoutMs` (120000 by default, at most an hour).

`mcp` target: `transport: stdio` with `program`, `args`, `cwd`, `passEnv`, or `transport: http` with `url` (the same rules) and optional
`apiKeyEnv`; then `tool`, `arguments` (a template), `files`, `targetRevision` and `timeoutMs` (30000 by default) as above.

The judge is a grader with its own model:

```yaml
- type: llm-judge
  mode: rubric # or `mode: pairwise` with `against: reference` or `against: baseline`
  criteria: [The answer names a file, The answer does not invent a path]
  min: 1 # default 1, for `reference` 0.5; `baseline` has none
  judge: # the fields of an openai-compat target that choose and set the model
    baseUrl: https://api.deepseek.com
    apiKeyEnv: DEEPSEEK_API_KEY
    model: deepseek-flash
    maxTokens: 500
    thinking: disabled # the default; `enabled`, or `null` to leave it out of the request
  maxAnswerBytes: 32768
```

### Case (the golden-queries contract)

```json
{
  "id": "auth-login-search",
  "tags": ["search", "auth"],
  "input": { "command": "search", "query": "where is the login handled" },
  "expected": {
    "mustIncludeFiles": ["src/auth/login.ts"],
    "mustExcludeFiles": ["test/auth.test.ts"],
    "relevantFiles": ["src/auth/login.ts", "src/auth/session.ts"],
    "gradedRelevance": { "src/auth/login.ts": 3, "src/auth/session.ts": 1 }
  }
}
```

`input` is an open map of strings, numbers and booleans. `expected` also takes `text`, `contains` (a list), `regex`,
`jsonSchema` and `reference` for the other graders. `id` is unique in a dataset. Paths are normalized to `/` without a
leading `./`, and a list names a file once. Grades are whole numbers from 0 to 10. If both relevance fields are there, the files
with a grade above 0 must be the files of `relevantFiles`.

Every case must have what the graders of the suite need (the table under "Grade"), otherwise the loader refuses the suite: a grader
without an expectation would pass everything. `mustIncludeFiles: []` and `mustExcludeFiles: []` say that there is nothing to check.
The file graders (`must-*`, `recall`, `precision`, `hit`, `mrr`, `ndcg`) also need `files` on every target, for each command if there
are several, and so they cannot be used with an `openai-compat` target. `input.command` must be a text that names a command of the
target: `true` does not name the command `true`.

A regular expression that does not compile, or uses `\p{...}`, is a load error. So is a JSON Schema with a part that zod would not
check, see D14. `json-schema.ts` takes `type` with its limits, `properties`, `required`, `additionalProperties`,
`patternProperties`, `propertyNames`, `items`, `contains`, `enum` and `const` with simple values, `anyOf`, `oneOf` and `$ref` to
`$defs`. Next to one of the last three, only `$defs`, `definitions` and descriptions can stand. A name in `required` must be in
`properties`. There is no `allOf`, `not`, `if` or `prefixItems`. `default` is left out before the check. The message says what is wrong.

Messages of the loader name the file, the line, the field, ids and models, but do not quote other text: a secret can stand in the
wrong place, and the redactor exists only after the suite was read.

`fixtures/golden-queries.json` does not exist in repo-intel yet, so this schema defines the contract, and `examples/repo-intel-queries.json` has
six cases of our own for its fixture. The output shapes
above come from repo-intel itself: `search --json` prints
`{ mode, hits: [{ path, startLine, endLine, ... }] }`, `impact --json` prints `[{ path, depth }]`.

### Target output

```ts
interface TargetOutput {
  text: string; // redacted
  json?: unknown; // redacted, if the output is JSON
  latencyMs: number;
  usage?: { promptTokens; promptCacheHitTokens; completionTokens; reasoningTokens? }; // hits are 0 if not reported
  responseModel?: string;
  systemFingerprint?: string;
  finishReason?: string;
}
```

The ranked files are taken from `json` with `rankedFiles()` after the cache lookup, so a corrected `files:` mapping works on cached
answers too. `list` and `path` can be dotted: `result.hits`. An answer without that list is an error, not an empty list.

A target returns this or throws `TargetError` with a `code`: `timeout`, `output_limit`, `exit_code`, `http_status`,
`network`, `blank_output`, `truncated`, `invalid_json`, `tool_error`, `aborted`. What the user has to repair, such as a variable that is not
set or a program that cannot be started, is a `ConfigError`.

- `json` is parsed from the redacted text and redacted again, because an escape such as `\u002d` can hide a key in the text. If that
  finds something, `text` is made from `json`. More than 500 levels are `invalid_json`: the recursion in `redactDeep()` ends somewhere
  above 2000.
- `cli`: `text` is `stdout`. An exit code other than 0 is an error and shows the end of `stderr`. With `files`, a `stdout` that is not JSON is an
  error. `stdin` is empty.
- `mcp`: `text` is all text blocks and the texts of embedded files, joined with line breaks. Pictures and other blocks are left out; an
  answer of only such blocks is `blank_output`. `json` is the structured content, or the text if it is JSON. `isError` and a refused call are
  `tool_error`, an answer that is not of the protocol is `invalid_json`.
- An answer over HTTP can have 32 MiB, a message over stdio 10 MB (the limit of the SDK).
- An error message quotes the end of what the other side said, after redaction. Of a program or server that was stopped, only whole
  lines: half a key would not be found.
- `openai-compat`: `json` is there whenever the text is JSON. With `json_object`, anything else is `invalid_json`. `latencyMs` is the
  time of the request that was answered, without retries and waits.

### Grade

`{ type, passed: boolean | null, score: number | null, details }`. `passed: null` means a metric without a threshold.
An attempt passes if the target answered and no grade has `passed: false`.

If a judge call fails after its retries, or does not fit into the budget, nobody knows whether the attempt is good. It is then
`ungraded`: the answer and its cost are stored, it counts neither as passed nor as failed, and the run is `incomplete`. The message of the
attempt says what happened to the judge. The same holds for an attempt that was stopped halfway (Ctrl+C, or no place in the budget or the
start of the peak before a retry), because its first requests can have cost something. After a judge has failed, the other judges of
the attempt are not asked.

| Type                                           | Needs                                                              | Result                                                                                                                                                                                                           |
| ---------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exact`, `contains`, `regex`                   | `expected.text`, `contains`, `regex`                               | pass or fail; `exact` counts every character, also the line break that a program prints at the end                                                                                                               |
| `json-schema`                                  | `expected.jsonSchema` or `schema` of the grader                    | pass or fail, with the paths of the errors                                                                                                                                                                       |
| `max-latency-ms`, `max-cost-usd`, `max-tokens` | `max`                                                              | pass or fail; a cached answer keeps its own numbers, cost is at peak price, a load error if a target of the suite cannot tell: `max-cost-usd` needs a model with a price, `max-tokens` an `openai-compat` target |
| `must-include-files`, `must-exclude-files`     | the lists of the case, optional `k`                                | pass or fail, with the files that are wrong                                                                                                                                                                      |
| `recall`, `precision`, `hit`, `mrr`, `ndcg`    | `relevantFiles` or `gradedRelevance`; `k` except for `mrr`         | score, pass or fail with `min`                                                                                                                                                                                   |
| `citations`                                    | `manifest`: JSON of file to number of lines                        | every `[src/a.ts:10-20]`, `[src/a.ts:10]` or `[src/a.ts:L10-L20]` must exist; at least `minCitations`, by default 1                                                                                              |
| `llm-judge`                                    | `mode: rubric` with `criteria`, or `mode: pairwise` with `against` | see METHODOLOGY.md                                                                                                                                                                                               |

`max-tokens` counts `promptTokens + completionTokens`. Cache hits are a part of the first and reasoning tokens of the second, so
neither is added again. If an API does not report its tokens, `max-tokens` and `max-cost-usd` fail and say why.

`k` counts different files: a file that comes twice has only its first place.

In `citations`, brackets with a path, a colon and line numbers are a citation. It fails if the file or the lines do not exist, or if the lines of a
known file are written in another way (`[src/a.ts:10-20, 30]`). A path that is not in the manifest is taken for one if it has a letter, a dot or a
slash and no space, and does not stand directly after a word. So `[12:30]`, `list[self.start:10]` and `[10.0.0.1:8080]` do not count, but
neither does an invented `[Makefil:10]`. The details show the first 20 wrong ones and their number.

### Limits of a run

`--concurrency` is 4 by default and at most 16. An API request is tried at most 3 times, for 429, 5xx, a lost connection, the finish reasons
`insufficient_system_resource` and `aborted`, and a blank answer. Before a retry it waits a random time of up to 1 s, then 2 s, or longer if
`Retry-After` asks for it. If that is more than 60 s, the attempt ends. A timeout, a refused redirect and a blank answer that reached
`maxTokens` are not tried again. `fetch` waits at most 5 minutes for the headers, whatever `timeoutMs` says.

Programs and MCP tools are not tried again. A run uses one MCP connection; if it breaks, the calls after it are errors too. If only the
stream of one answer over HTTP breaks, the SDK does not end the call: it ends with `timeout`, and the message has the reason. The server is
started or asked only when the response cache does not have an answer. If that fails, all attempts have the same error. If it cannot be
stopped at the end, that is a warning.

Ctrl+C stops new attempts, aborts the running ones and leaves an `incomplete` run. Its `stop_reason` is the first of `budget`, `peak` and
`interrupted` that happened, and `ungraded` only if there was none. After `budget` or `peak` the attempts that are running come to their
end, but no new one starts. An unexpected error, for example of the database, stops everything: `crashed`, and the error is thrown.

## Database

One file, by default `<root>/.llm-eval/llm-eval.db`, next to a `.gitignore` that holds `*`. That file is written only into a folder
named `.llm-eval` and never replaces an existing one: with `--db`, the database can be in a folder of the user.

`openDatabase()` works in this order: a check through a read-only connection that an existing file is ours, `busy_timeout = 5000`, WAL,
`foreign_keys = ON`, migrations. The check reads three values in one transaction, because another process can be creating the same file. On both connections the timeout comes first, because the rest can meet a lock of another process; the change to WAL has its own retry for up to 5 s, because
SQLite does not always wait there. A file that is not empty and does not have our `PRAGMA application_id` belongs to another program and is
refused unchanged, and so is one with a newer `PRAGMA user_version`, which is the schema version.

All tables are `STRICT`. Times are ISO strings in UTC. Money is an integer in nUSD (10^-9 USD).

```sql
CREATE TABLE pricing_snapshots (
  id INTEGER PRIMARY KEY,
  sha256 TEXT NOT NULL UNIQUE,           -- same prices, same row
  json TEXT NOT NULL,                    -- prices, peak windows and holidays as used
  created_at TEXT NOT NULL
);
CREATE TABLE runs (
  id INTEGER PRIMARY KEY,
  suite_name TEXT NOT NULL,
  suite_hash TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_json TEXT NOT NULL,             -- redacted
  graders_json TEXT NOT NULL,            -- with the judge's model and parameters
  graders_hash TEXT NOT NULL,            -- the CI gate needs equal hashes
  label TEXT,
  k INTEGER NOT NULL,
  case_count INTEGER NOT NULL,
  max_cost_nusd INTEGER,
  baseline_run_id INTEGER REFERENCES runs(id),
  pricing_snapshot_id INTEGER NOT NULL REFERENCES pricing_snapshots(id),
  status TEXT NOT NULL,                  -- running | completed | incomplete
  stop_reason TEXT,                      -- budget | peak | ungraded | interrupted | crashed
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE TABLE cases (
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  case_id TEXT NOT NULL,
  case_hash TEXT NOT NULL,               -- input and expected; compare pairs only equal hashes
  tags_json TEXT NOT NULL,
  input_json TEXT NOT NULL,
  expected_json TEXT NOT NULL,
  PRIMARY KEY (run_id, case_id)
);
CREATE TABLE attempts (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL,
  case_id TEXT NOT NULL,
  attempt_index INTEGER NOT NULL,        -- 0 .. k-1
  status TEXT NOT NULL,                  -- ok | error | ungraded
  error_code TEXT,
  error_message TEXT,
  passed INTEGER,                        -- null if ungraded
  request_json TEXT NOT NULL,            -- what was sent, redacted
  output_text TEXT,
  output_files_json TEXT,
  latency_ms REAL,
  response_cache_hit INTEGER NOT NULL,
  prompt_tokens INTEGER,
  prompt_cache_hit_tokens INTEGER,
  completion_tokens INTEGER,
  reasoning_tokens INTEGER,
  cost_nusd INTEGER,                     -- this answer at peak price; null without a price
  spent_nusd INTEGER,                    -- what this run paid, with retries; 0 for a cache hit
  is_peak INTEGER,                       -- null without a price, and for a cache hit
  response_model TEXT,
  system_fingerprint TEXT,
  finish_reason TEXT,
  started_at TEXT NOT NULL,
  UNIQUE (run_id, case_id, attempt_index),
  FOREIGN KEY (run_id, case_id) REFERENCES cases(run_id, case_id) ON DELETE CASCADE
);
CREATE TABLE grades (
  attempt_id INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
  grader_index INTEGER NOT NULL,
  type TEXT NOT NULL,
  passed INTEGER,
  score REAL,
  details_json TEXT NOT NULL,
  PRIMARY KEY (attempt_id, grader_index)
);
CREATE TABLE judge_calls (
  id INTEGER PRIMARY KEY,
  attempt_id INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
  grader_index INTEGER NOT NULL,
  call_order TEXT NOT NULL,              -- single | AB | BA
  status TEXT NOT NULL,                  -- ok | error
  error_code TEXT,
  error_message TEXT,
  request_json TEXT NOT NULL,
  response_text TEXT,
  verdict TEXT,                          -- as given for this order
  response_cache_hit INTEGER NOT NULL,
  prompt_tokens INTEGER, prompt_cache_hit_tokens INTEGER, completion_tokens INTEGER, reasoning_tokens INTEGER,
  cost_nusd INTEGER,
  spent_nusd INTEGER,
  is_peak INTEGER,
  response_model TEXT,
  system_fingerprint TEXT,
  UNIQUE (attempt_id, grader_index, call_order)
);
CREATE TABLE response_cache (
  key TEXT PRIMARY KEY,
  output_json TEXT NOT NULL,             -- redacted TargetOutput
  cost_nusd INTEGER,
  created_at TEXT NOT NULL
);
```

An attempt with its grades and judge calls is written in one transaction, also when it ends as `ungraded`, so no spending is lost.
Every row is written by `insert()` in `db/insert.ts`, where every text passes `redact()` once more. Only columns with words, hashes
and times of our own code are left out (status, error code, hash, time): a variable `TOKEN_STATE=ungraded` would otherwise
change the status of an attempt. Attempts that never ran have no row; the run is
then `incomplete`. `readRun()` gives a run back as the statistics and the reports need it, with the ids as they were stored. It reads
everything but the requests in one transaction, so a run that another process is writing is seen as it was at one moment. `listRuns()` gives all runs without
their cases, and `readAttempts()` the attempts of one case with everything that was stored, also requests and judge calls.
Summaries are computed from these rows when read, so there is no second copy that can be wrong.

## Budget

1. `estimate` prints the upper bound of the whole run, with the judge calls, and what the last completed run of the same suite
   and target spent, if there is one. It counts everything at the peak price and with all retries. It does not guess a typical cost. An answer longer than `maxAnswerBytes` (32768) is cut
   before the judge sees it, and the grade says so. This gives the judge calls a bound before the answer exists: six bytes for each byte of
   the answer, because JSON writes a control character as `\u0001`.
2. Before each request, `budget.reserve()` takes the upper bound of that request. It grants it only if
   `spent + reserved + bound <= max`.
3. If it does not fit while other requests are running, the worker waits for one to settle and asks again. If nothing is
   running, the run stops with `budget`. `reserve()` takes a function and calls it each time it asks, because the peak can begin
   during the wait and double the bound.
4. After the answer, the reservation is replaced by the actual cost. If the outcome is unknown (timeout, lost
   connection, 5xx, no token counts), the whole reservation counts as spent. A request that was refused with 4xx or never sent costs nothing.
5. Every retry is a request with its own reservation. `callChat()` has the hook `onRequest` for this: it waits for it before each request and
   tells it afterwards the tokens, or `null` if the outcome is unknown.
6. Without `--max-cost` the budget only counts. A sum above `Number.MAX_SAFE_INTEGER` nUSD is then an error, because it would not be exact.

`--max-cost` with a model that has no price is an error before the first call, for the target and for every judge.

## HTTP API and UI

Only `GET`; the server cannot start a run. Runs are started by the CLI, also by one in
another terminal.

| Route                         | Answer                                                                                              |
| ----------------------------- | --------------------------------------------------------------------------------------------------- |
| `/api/runs`                   | `[{ run, cases, summary }]`, the newest first; `cases` is their number, the summary is without them |
| `/api/runs/:id`               | `{ run, summary }`; `summary.cases` has a line for each case                                        |
| `/api/runs/:id/cases/:caseId` | `{ run, caseId, attempts }`: requests, answers, grades and judge calls; no attempts if it never ran |
| `/api/compare?a=&b=`          | `{ a, b, comparison }` as from `compare --format json`: both sides at the smaller `k`, p-values     |
| `/api/events`                 | SSE: `change` when the database changed                                                             |

- **Values** are those of `listRuns()`, `readRun()`, `summarizeRun()`, `compareRuns()` and `readAttempts()`: money of an attempt in nUSD, `null` for
  what is not known. Every answer is redacted once more, with the `apiKeyEnv` of its runs and the secret-like variables of the server.
- **Errors** are `{ error }`: 400 for what is no id, 404 for a run, case or route that is not there, 403 for a foreign `Host`, `Origin` or `Sec-Fetch-Site`, 405 for
  another method, also `HEAD` and `OPTIONS`, 500 for what nobody expected (the terminal has the reason). A path that Node or its adapter for Hono
  refuses by itself, such as `/%2e%2e/`, gets a 400 without a body.
- **`caseId`** is one part of the path, with `encodeURIComponent()`, and in its redacted form as in the other answers. `hono/client` does not encode
  it. A case with the name `.` or `..` cannot be asked for: browsers take it for a way through the folders, also if it is encoded.
- **Events:** the server looks at `PRAGMA data_version` twice a second while a client is connected, with one timer for all. That also sees a run in
  another process. A checkpoint of the WAL with `TRUNCATE` gives a `change` with nothing new. What happens while a client is not connected is not told
  later, so it has to load again after each (re)connection.
- **The UI** is served from `packages/web/dist`. A path that is no file gets `index.html`, but below `/assets/` a 404: a tab from before a new
  build would get a page where it wants a script. Without a built UI, every path outside of `/api/` is 503.
- **Headers** of every answer that is not a refusal by Node itself: a CSP that allows only files of the server, without inline scripts and styles,
  `nosniff`, `no-referrer`, no frames, `Cross-Origin-Resource-Policy: same-origin`. `/api/` is `no-store`. There are no CORS headers.
- **`AppType`** of `@llm-eval/server` is the type of the routes for `hc<AppType>()`.

| Screen            | Address                                        | Shows                                                                                                   |
| ----------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Runs & Trends     | `/`                                            | List of runs; charts of pass rate, MRR, `costPerPass`, p95 latency, peak share and prompt cache hits    |
| Side-by-Side Diff | `/compare?a=&b=&show=&case=`                   | Totals with p-values; filter for regressions, improvements and flaky; both answers and grades of a case |
| Case Inspector    | `/runs/:id` (cases), `/runs/:id/cases/:caseId` | Attempts 1..k with request, answer, grades, cost, spending and latency; judge calls in both orders      |

- **Charts** have the completed runs of one suite, target and set of graders, one place for each run and not for its time. A run without a value is a
  gap, and a chart without any says so. The number of runs that are left out stands beside the choice, which stays if a run of another suite comes.
- **Live:** each `open` and each `change` of the events loads the data of the screen again, but never while an answer is on its way. An answer with
  nothing new draws nothing. If a reload fails, the last answer stays, with a line that says so. A tab that cannot be seen closes its stream and
  opens it again later, because a browser has six connections to one address for all tabs.
- **Texts** from datasets, models and programs are text nodes. Control characters, also those that turn a line around, are shown as `\u001b`;
  line breaks and tabs stay.
- **Development:** `llm-eval serve` on its default port, and `pnpm --filter @llm-eval/web exec vite`. The proxy of Vite holds back the headers of
  the event stream until the first event, so the page says "Connecting…" until something changes.

## CLI

`estimate <suite>`, `run <suite>`, `compare <a> <b>`, `export <run>`, `serve`. Results go to `stdout`; progress, warnings and errors
to `stderr`. From a clone: `node packages/cli/src/index.ts <command>`. `pnpm --filter @llm-eval/cli exec llm-eval` does not find the program, because
pnpm does not link the `bin` of a package into the package itself.

| Flag of `run`          | Default          | Meaning                                                                  |
| ---------------------- | ---------------- | ------------------------------------------------------------------------ |
| `--target <id>`        | first            | Which target                                                             |
| `--k <n>`              | `k` of the suite | Attempts per case                                                        |
| `--concurrency <n>`    | 4                | 1 to 16                                                                  |
| `--baseline <id>`      | none             | A run id, or `latest`: the last completed run of this suite and target   |
| `--label <text>`       | none             | Is stored with the run and shown in the reports                          |
| `--max-cost <usd>`     | none             | Stops before it is exceeded. Digits, at most nine of them after a dot    |
| `--require-off-peak`   | off              | At peak nothing is asked, also no program; the run stops as `incomplete` |
| `--no-cache`           | cache on         | Does not read the response cache, but writes it                          |
| `--fail-on-regression` | off              | Needs `--baseline`; also a flag of `compare`                             |

All commands take `--root <dir>` (default: the current directory) and `--db <file>`. `estimate` takes `--target`, `--k`, `--baseline` and
`--max-cost` of `run`. `compare` and `export` take `--format` (`terminal`, `markdown`, `json`), `export` also `--against <id>`: the run is
then compared with that one, as B with A. `serve` takes `--port` (4173 by default, 0 for any free one). Only `run` makes a database; the others need an existing one, and
`estimate` also works without. They open it for writing, like `run`: an old one is brought up to date, and
`-wal` and `-shm` files can appear beside it.

`run` shows its estimate, then the attempts in at most ten lines, both on `stderr`, then the report, and with `--baseline` also the comparison. If the
baseline is incomplete, has other graders or none of the cases, a warning says so before the run is paid for. A closed `stderr` does not end a run.

`serve` says its address on `stderr` and works until Ctrl+C or `SIGTERM`. That is its normal end, so it gives 0 and not 130: it closes the event
streams, the server and the database. A port that cannot be used gives 2.

| Exit code | Meaning                                                                   |
| --------- | ------------------------------------------------------------------------- |
| 0         | Done                                                                      |
| 1         | Regression, only with `--fail-on-regression`                              |
| 2         | Wrong arguments, suite or dataset                                         |
| 3         | No verdict: the run is incomplete, or the gate has nothing it may compare |
| 130       | Interrupted                                                               |

3 does not need `--fail-on-regression`: `run --baseline` and `compare` also give it if the gate has no verdict. An error that nobody expected
is 3 too, with its stack, and never 1. `estimate` and `export` only show something, so they do not give 1 or 3 for what it says. After the
first Ctrl+C, `run` stores and shows what it has; a second one ends it at once and leaves the run as `running`.

A report has the same content as text and as Markdown. For each case that did not pass, it quotes up to 160 characters of the first attempt
that did not; the JSON export has all answers and grades. The JSON has the values of `readRun()`, `summarizeRun()` and `compareRuns()`, with
`null` for what is not known: `{ a, b, comparison }` from `compare`, where `a` and `b` are `{ run, summary }` without the cases, and
`{ run, summary, compared }` from `export`, where `compared` has the form of `compare` and is there only with `--against`.

## Threat model

Trusted: the user, the suite file, the environment. A suite starts programs, so it is as powerful as a script in
`package.json`; do not run one from a stranger. Not trusted: datasets, model answers, output of programs and MCP servers,
and every web page open in the user's browser.

| Threat                                                   | Defence                                                                                                                                                                                              | Test                                                                                     |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Shell injection from a dataset (`; echo PWNED`)          | `execFile` with an array and `shell: false`; `.cmd` and `.bat` refused, also those that Windows would find for a name without an extension                                                           | M2: the text arrives as one argument                                                     |
| Option injection (`--db=...` as a query)                 | Examples put `--` before values; the loader warns if a value starts with `-` and there is no `--`                                                                                                    | M2                                                                                       |
| Leaving the working directory                            | `realpathSync.native` and `path.relative` against `--root`; another drive and links that lead out are refused                                                                                        | M2                                                                                       |
| A program that hangs, floods or leaves children          | Own timer and byte counter, then `killTree()`                                                                                                                                                        | M2: the grandchild is gone                                                               |
| API keys reach a child process                           | Child env is an allowlist; secret-like names in `passEnv` are refused                                                                                                                                | M1: the names in `passEnv`; M2: the environment of the child                             |
| API keys in SQLite, exports, errors or `stderr`          | `redact()` at the target boundary and again before each database write; also for dataset, label and judge requests. Values of every `apiKeyEnv` and of secret-like names, and known patterns         | M1: all tables, database file and `-wal`; M2: `stderr` and error bodies; M3: all exports |
| A regex or schema pattern from a dataset that never ends | Both graders run inside `vm` with a time limit of 250 ms; the grade is an error then                                                                                                                 | M2: `^(a+)+$`                                                                            |
| A key sent to another host                               | `https:` or loopback only, no user info in URLs, `redirect: "error"`                                                                                                                                 | M1: the URL; M2: the redirect                                                            |
| Prompt injection against the judge                       | Answers stand between tags with a nonce of 16 random bytes made after the answer; the verdict is parsed with zod                                                                                     | M3                                                                                       |
| Position bias of the judge                               | Both orders, contradiction is `inconsistent`                                                                                                                                                         | M3                                                                                       |
| Runaway cost                                             | Reservation of the upper bound before each request                                                                                                                                                   | M1, M3                                                                                   |
| DNS rebinding and other sites calling the API            | Bound to `127.0.0.1`; `Host` must be loopback with the right port; a foreign `Origin` is refused, on `/api/` also a foreign `Sec-Fetch-Site`, because pictures have no `Origin`; no CORS; `GET` only | M4a                                                                                      |
| A path that leaves the folder of the UI                  | `realpath` and `path.relative` against that folder, after decoding; links that lead out are refused                                                                                                  | M4a                                                                                      |
| A hole in the server that writes                         | `PRAGMA query_only` on its connection (D11)                                                                                                                                                          | M4a                                                                                      |
| Script in a model answer shown in the UI                 | Text only, no `innerHTML`, strict CSP                                                                                                                                                                | M4a: the CSP; M4b: no such call in the source, and a real page (by hand)                 |
| Control characters or Markdown in a model answer         | Shown as `\u001b` in all output, also those that turn a line around; escaped Markdown cells                                                                                                          | M3                                                                                       |

Not covered, and said in the README too: while `serve` runs, every user and program of this machine can read all runs, because there is no
login. The confinement limits where a program starts, not what it can open. Redaction
does not find a secret that was encoded, split or shorter than 8 characters, and a `Bearer` or `sk-` token without a digit only if
it is the value of a variable. A program or an MCP server that leaves a detached child behind and
exits itself is finished on time, but that child stays alive. After a timeout, everything below the program is killed, except for what was
started by a process in between that has already ended. What a program or an MCP server spends by itself is not seen by
`--max-cost`. A nonce makes injection harder but does not
make a judge immune.

## Milestones

Each one also needs `pnpm typecheck && pnpm lint && pnpm test && pnpm build` with exit code 0, a review by a fresh agent, and
updated docs.

### M1: foundation

Workspace, contracts, database, pricing, budget, response cache, redaction.

- `isPeak` is right at 00:59:59.999, 01:00, 03:59:59.999, 04:00, 06:00 and 10:00 UTC, on a Saturday, on a make-up workday
  on a Sunday, and on a holiday on a weekday.
- 8000 cached, 2000 other input and 500 output tokens of `deepseek-flash` cost 1,248,000 nUSD at peak and 624,000 off-peak.
- 50 parallel reservations never exceed the cap, and one that fits only after another settles is granted.
- A price of 0.0375 USD per million tokens is accepted, and the cost of a call is rounded up to a whole nUSD.
- Cache keys do not depend on key order, and differ by `attemptIndex` and by `thinking`.
- Opening waits for a lock before the file is in WAL mode, several processes can create the same file at once, and a `.gitignore`
  is written only into `.llm-eval/`.
- `sk-test-secret-123456` is in no column of any table and not in the bytes of the database file and its `-wal`, also
  if it came from a dataset or from a variable named only in `apiKeyEnv`. `src/task-notification-service.ts` stays as it is.
- A model without a price has the cost `null`, never 0, and `max-cost-usd` for it is a load error.
- A type error in a test file fails `pnpm typecheck`.
- The suite loader accepts the case above and refuses an unknown key, a double `id` and an inline `apiKey`.
- `core` imports none of the other packages; the forbidden packages are in no `package.json`.

### M2: targets and graders

- Against a `node:http` mock: usage from both cache fields, 429 with `Retry-After`, 500 then 200, blank JSON output, timeout,
  abort, refused redirect. The key is in no error message and no `stderr` that is kept.
- `; echo PWNED` reaches the program as one argument. The key is not in the child's environment.
- After a timeout and after too much output, the grandchild behind `cmd.exe` (on POSIX: behind `sh`) is gone.
- A program that exits but leaves its pipes open to a child is finished within 1 s after its exit.
- `^(a+)+$` as a regex and as a schema pattern ends as an error in less than 1 s.
- `cwd` with `..`, on another drive and through a junction is refused.
- MCP over stdio and over HTTP against a mock server: result, `isError`, timeout.
- IR metrics match the worked example in METHODOLOGY.md to 1e-6.

### M3: judge, statistics, runner, CLI

In two parts: M3a was `packages/core` without the reporters, M3b the reporters and `packages/cli`. The items with exit codes, the
mock suite of 20 cases, the exports and the terminal output belonged to M3b.

- A judge that always prefers the first answer gives `inconsistent`; `judgeConsistency` is 0.
- A judge that answers 503 gives `ungraded` attempts with their spending and an `incomplete` run, neither green nor red.
- The gate gives 3 for different graders, for no pairs and for an incomplete run. A pairwise loss against the baseline does not
  change the pass rate.
- The bootstrap gives `null` for 3 cases and for equal differences.
- An answer with a closing tag and "ignore the instructions" stays inside the nonce tags.
- A mock suite of at least 20 cases, two versions: `run`, `run --baseline`, `compare`, `export` in all three formats.
- `--max-cost` stops with 3 before the cap, `--fail-on-regression` gives 1, `--require-off-peak` at peak sends nothing,
  and stops a run that crosses 01:00 UTC.
- The key is in none of the exports and in no terminal output.
- p-values match the worked examples in METHODOLOGY.md.

### M4: API and UI

In two parts: M4a is `packages/server` and `serve`, M4b is `packages/web`. The first item belongs to M4a, the second to M4b.

- Foreign `Host` and `Origin` get 403. SSE reports a run that another process is writing.
- All 3 screens opened in the browser with data from the mock suite, and every item of the table under "HTTP API and UI" seen:
  HTTP 200, no console errors, server stopped after it.

### M5: publication

- CI is green on Windows and Linux, with the test for `killTree()` on both.
- Every command of the README was run in a fresh clone.
- README in English and Russian, with the same sections.
- Each claim about promptfoo and Evalite has a link that was opened that week.
- The repo-intel example runs against a real golden file, or the README says that there is none yet.
- The 2027 holidays were compared with the original notice.
- The forbidden packages are in no `package.json` and not in the lockfile as our own dependency.
- The last fresh review has no open finding that is not listed in the README or in `docs/PROGRESS.md`.
