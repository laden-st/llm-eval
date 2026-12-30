# Decisions

Newest facts win: if a check below no longer holds, add an entry instead of working around it.

## Checked at Checkpoint 0 (2026-12-27)

Everything in this table was checked on Windows.

| Package                                    | Version | Checked how                                                                                           |
| ------------------------------------------ | ------- | ----------------------------------------------------------------------------------------------------- |
| Node.js                                    | 26.15.1 | LTS "Lithium"                                                                                         |
| pnpm                                       | 11.24.0 | Installed, workspace probe passed. 12.31.0 exists                                                     |
| typescript                                 | 7.1.2   | Typecheck of Hono, MCP and Solid probes; emit works                                                   |
| @types/node                                | 26.6.12 | Has no type for `Database` of `node:sqlite`, only `DatabaseSync`                                      |
| zod                                        | 4.6.7   | `z.fromJSONSchema` works. It throws on some of what it does not support and ignores the rest, see D14 |
| yaml                                       | 2.9.1   | Version only                                                                                          |
| hono                                       | 5.0.6   | Server, typed client, SSE and `Host` check ran                                                        |
| @hono/node-server                          | 2.2.0   | Peer `hono ^4 \|\| ^5.0.0-0`                                                                          |
| @hono/zod-validator                        | 0.9.3   | Ran with Hono 5 and zod 4                                                                             |
| @modelcontextprotocol/client and `/server` | 2.6.0   | Calls over stdio and HTTP, wrong arguments, timeout                                                   |
| solid-js, @solidjs/web                     | 2.0.6   | Page with signals, `<For>`, `<Loading>` and uPlot ran in the browser                                  |
| @solidjs/vite-plugin                       | 3.0.1   | Peer `vite ^8 \|\| ^9`                                                                                |
| vite                                       | 8.4.6   | Production build of that page                                                                         |
| tailwindcss, @tailwindcss/vite             | 4.3.5   | Same build                                                                                            |
| uplot                                      | 1.6.32  | Same page; the minified IIFE file is 51 KB                                                            |
| oxlint                                     | 1.99.0  | Solid 2 TSX, no findings and no parse errors                                                          |
| oxfmt                                      | 0.84.0  | Solid 2 TSX formatted, second pass changes nothing                                                    |

No conflict between peer dependencies was found, so no workaround is needed.

Differences from the initial plan:

- `Database` exists at run time in Node 26.15.1 but not in the types. See D2.
- The fix for the WebSocket crash in `@hono/node-server` (CVE-2026-126343) is in 2.1.6. No source for a reason to require
  2.1.13 was found; 2.2.0 covers both.
- `solid-js/CHEATSHEET.md` and `solid-js/skills/solid-2.0/SKILL.md` exist in the package at the expected paths.
- repo-intel has no `fixtures/golden-queries.json` yet. See D13.
- promptfoo is no longer "being acquired": its README says "now part of OpenAI". See D15.
- An automated local browser opened a local page, clicked and read the console, so the UI check of M4 can be done there.

## D1. TypeScript runs from source, without a build of our packages

- **Decision:** Node runs the `.ts` files. `exports` of each package point to `src/index.ts`. `tsc` only checks. `pnpm build`
  builds the web UI.
- **Why:** One way to run the code, no stale `dist`, stack traces with real lines. repo-intel does the same.
- **Rejected:** `dist` for every package with a `source` condition for development. The probe worked, but it is a second way
  to run everything that must be tested too.
- **Trade-off:** It works from a clone, not from npm, because Node does not strip types inside `node_modules`. Publishing to npm
  would need the build step.
- **Tests** need a second `tsconfig.test.json` with `rootDir: "."`. With `src` alone, a type error in a test is not seen (checked).
- **Follows:** `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`, `rootDir: "./src"`,
  `types: ["node"]`. `module: "nodenext"` for Node packages, `moduleResolution: "bundler"` for the web. The web also needs
  `types: ["node"]`, because `AppType` pulls in the source of the server (checked: without it, typecheck fails).

- **`pnpm build`** is `pnpm -r --if-present run build`. Only `packages/web` has such a script. `serve` needs its `dist`, so a fresh clone has to
  build once.

## D2. `node:sqlite` with the name `DatabaseSync`

- **Decision:** `DatabaseSync` and a small `withTransaction()`. No `createTagStore()`.
- **Why:** `Database` and `DatabaseSync` are the same class at run time, but only the second has types. `createTagStore()` had
  CVE-2026-58041 (an iterator could run a write again), and prepared statements are enough.
- **Rejected:** `better-sqlite3`, Prisma, Drizzle: native builds or a layer over seven tables. A cast to get the shorter name.
- **Trade-off:** Queries block the event loop. They are short, and the tool has one user.
- **WAL:** `busy_timeout` does not cover the change of the journal mode. With 8 processes that opened 150 new files at the same time,
  15 of 1200 openings failed at once with `database is locked`; with our retry, 0 of 4800 (measured in M1). So `openDatabase()` has
  that retry although the timeout is set first.
- **`application_id`:** `--db` can name the database of another program by mistake. Without a mark of our own, the migrations would add
  tables to it.

## D3. Money is an integer in nUSD

- **Decision:** Cost is counted in 10^-9 USD as an integer, and rounded up for each call.
- **Why:** All DeepSeek prices are whole nUSD per token (0.003 USD per million is 3). Comparing with the cap is exact.
- **Rejected:** Floating-point USD: sums depend on the order, and "stops before the cap" becomes "nearly".
- **Two amounts:** cost at the peak price for comparing, spent at the real price for the budget. See METHODOLOGY.md.
- **Fractions:** The price list is in USD per million tokens with up to six decimals, as on price pages. That is a whole number of
  10^-12 USD per token, so the sum of a call is exact, and `Math.ceil` makes it a whole nUSD. Rounding the price of each token
  instead would make 37.5 to 38 and count 1.3 % too much.
- **Trade-off:** One conversion for display. More than six decimals are refused.

## D4. Reserve the upper bound before each request

- **Decision:** See "Budget" in ARCHITECTURE.md. The bound uses the bytes of the request body as input tokens and requires
  `maxTokens`.
- **Why:** With parallel requests, checking the money already spent is too late. DeepSeek uses up to 64K output tokens by
  default in thinking mode, so a missing `max_tokens` has no useful bound.
- **Rejected:** An estimate with four characters per token (can be too low), a tokenizer for each model (heavy, and wrong
  for the next model).
- **After a wait** the bound is computed again (found by the review of M1): a request that got its bound at 00:58 and started at 01:00:30
  cost twice as much and went over the cap.
- **Limit of `maxTokens`:** 1,000,000, for targets and judges. The bound is computed in whole 10^-12 USD and has to stay a safe integer.
  With this limit it does up to an output price of about 9,000 USD per million tokens; with 10,000,000 it would only up to 900. The
  price list accepts up to 1,000,000 USD, for which 9,007 tokens would be the limit, too few for any use. So a price above 9,000 can
  still end in a `RangeError` with the amount in its message, and not in a `ConfigError`.
- **Trade-off:** The bound is several times the real cost. Near the cap, a run becomes sequential and can stop although the
  rest would have fitted. The message says so.

## D5. Peak and off-peak

- **Decision:** Peak is Monday to Friday, 01:00–04:00 and 06:00–10:00 UTC, start included and end excluded, except on days in
  `cn-holidays.json`. The clock is passed in as `now?: () => Date`. If the list does not have the year, weekdays count as
  normal days and the run warns.
- **Why:** This is the rule on the official price page, checked on 2026-12-27, with these prices in USD per million tokens:

  | Model             | Rate     | Input, cache hit | Input, cache miss | Output |
  | ----------------- | -------- | ---------------- | ----------------- | ------ |
  | `deepseek-flash`  | peak     | 0.006            | 0.30              | 1.20   |
  | `deepseek-flash`  | off-peak | 0.003            | 0.15              | 0.60   |
  | `deepseek-v4-pro` | peak     | 0.044            | 1.32              | 3.96   |
  | `deepseek-v4-pro` | off-peak | 0.022            | 0.66              | 1.98   |

  Weekends are off-peak without exception, so a make-up workday on a Sunday is off-peak too. The windows are 09:00–12:00 and
  14:00–18:00 in Beijing, so the date in UTC and in Beijing is always the same inside them.

- **Holidays 2026:** 01-01 to 01-03, 02-15 to 02-23, 04-04 to 04-06, 05-01 to 05-05, 06-19 to 06-21, 09-25 to 09-27,
  10-01 to 10-07.
- **Holidays 2027:** 01-01 to 01-03, 02-05 to 02-13, 04-03 to 04-05, 05-01 to 05-05, 06-09, 09-15, 10-01 to 10-07.
- **Sources of the holidays:** 2026 from a reprint of the notice (thepaper.cn). 2027 (notice 国办发明电〔2026〕10号 of 2026-11-05):
  compared on 2026-12-30 with the whole text of the notice as Xinhua sent it, in a reprint of The Beijing News (bjnews.com.cn). All seven periods are
  the same, and also in the summary of China Briefing, which has the number of the notice. The page on gov.cn itself could not be opened from here:
  its name does not resolve.
- **Rejected:** Computing the holidays (they are decided each year), a web request at each run.
- **Trade-off:** The list needs an update each November. Three points are assumptions, because DeepSeek does not say: a request is
  priced by its start, 04:00:00 exactly is off-peak, and weekdays that are free only through a swap count as holidays.

## D6. Prices are stored with each run

- **Decision:** The prices, windows and holidays used are one JSON row in `pricing_snapshots`, found by hash.
- **Why:** Old runs keep their cost when prices change.
- **Rejected:** Computing cost when reading, from the current price list.
- **Trade-off:** A wrong price in a run stays wrong. It can be seen in the snapshot.

## D7. Response cache

- **Decision:** The key is the sha256 of canonical JSON with: a format version, target type and id, base URL, model, every
  parameter that is sent (with `thinking`, `reasoningEffort`, `maxTokens`, `responseFormat`), seed, prompt hash, input
  hash and `attemptIndex`. Entries older than 7 days are not used. For `cli` and `mcp` the cache is off unless the target has
  a `targetRevision`, which then is part of the key together with the program, `cwd` and arguments, or the server, tool and
  arguments. What is cached is the answer; ranked files are taken out of it after the lookup. Judge calls are keyed by the settings of the
  judge and their prompt before the nonce is put in, without `attemptIndex`: the same answer gets the same verdict, also if
  several attempts ask at the same time, because the later ones wait for the first. With `--no-cache` each asks for itself.
- **In code:** `responseCacheKey()` takes every field of the target except a short list of those that do not change an answer (templates,
  which are in it as they were sent, `files`, limits, `apiKeyEnv`). A parameter that is added later is in the key by itself. `cwd` is
  in it as an absolute path with `/`, and `passEnv` with its names, not its values.
- **Why:** Without `attemptIndex`, all repeats would be the first answer and `pass^k` would be `pass@1`. Without the age limit, a
  model behind an unchanged name (`deepseek-flash` moved to a new version on 2026-12-14) would never be asked again. With the
  nonce in the key, a judge call would never hit.
- **Not written:** an answer whose ranked files or whose verdict cannot be read. A second run would only find the same error again.
- **Not used either:** an entry from the future, because the clock was wrong when it was written, and one that does not have the shape of
  an answer. Both count as missing.
- **Rejected:** Joining the parts as strings (`"a" + "bc"` equals `"ab" + "c"`).
- **Trade-off:** A cached answer keeps its old latency and cost, so reports count both `cost` and `spent`.

## D8. Programs: `execFile` and our own `killTree()`

- **Decision:** One function `runProgram()` with `execFile`, an array, `shell: false` and `windowsHide`. It has its own timer and
  byte counter, which call `killTree()` while the parent is alive: `taskkill /pid <pid> /T /F` on Windows, a walk through the
  output of `ps` on POSIX. The limits of `execFile` stay as a second line with higher values.
- **Why:** Checked on Windows: after the `timeout` of `execFile`, a grandchild behind `cmd.exe` was still running, and after
  `taskkill /T /F` it was gone. With a Node parent the grandchild dies in both cases, so a test with Node alone proves
  nothing. After a timeout the error has `code: null` and `killed: true`, so the code cannot be used to recognize it.
- **A parent that exits first:** if a detached child keeps the pipes open, the callback of `execFile` waits for its timeout and then
  comes without an error, and `taskkill` cannot find the tree any more. So `runProgram()` finishes 500 ms after `exit`, and our own
  timer decides what a timeout is. That child stays alive; the README has to say so.
- **A program that is stopped:** its pipes are paused first. More output would reach the limit of `execFile`, which kills only the parent,
  and then `taskkill` could not find the children any more.
- **What `taskkill` answers:** 0; 128 if the process has already ended, whose children cannot be found then; and 255 also if one process of the
  tree ended by itself during the kill (12 of 168 runs with 16 at the same time, and nothing was left). Its text is in the language of
  the system, so we read only the ids in it and look whether those processes are gone. If we cannot be sure, the error message says so.
- **MCP over stdio** is started by the SDK, not by `runProgram()`. Program, `cwd` and variables are checked by the same function,
  `prepareProgram()`. The SDK also closes the connection by itself, after a failed start and after a message that is too long, and forgets
  the `pid` then. So `killTree()` runs inside `close()` of the transport, whoever calls it (found in M2: the children of a server that did
  not answer stayed alive). The price: a server over stdio is killed and not asked to end.
- **The process of the MCP SDK** is in a private field, `_process`, and we take it from there. Without it, a server that writes without an end
  kept our process so busy that no timeout came (44 s instead of 1.5 s in the review of M2), and a server that ended while its child held the pipes
  was not noticed. If a new version of the SDK moves the field, the start fails with a message, and the tests with it.
- **`.cmd` and `.bat`:** `execFile` throws `EINVAL` for them, synchronously. We refuse them earlier with a message that names the
  way out: `program: node` and the path of the script. For MCP this check is needed even more, because the SDK depends on
  `cross-spawn`, which starts such files through `cmd.exe`, also for a name without an extension such as `npm`.
- **Finding a program on Windows:** only an `.exe` or `.com`, by its whole path, from `PATH` or relative to `cwd` if the name has a slash. Without
  that, `execFile` and `cross-spawn` look into `cwd` before `PATH` (checked, unless `NoDefaultCurrentDirectoryInExePath` is set), so a
  `git.exe` in a checked-out repository would be started.
- **Rejected:** `spawn` with `detached` and a kill of the process group on POSIX. It is cleaner, but `execFile` does not pass
  `detached` on, and the initial plan allows only `execFile`.
- **Trade-off:** Between `ps` and the kill, a new child can appear. What was started by a process in the middle of the tree that has already ended
  cannot be found on either system, and we do not notice it (checked on Windows in the review of M2). A job object of Windows would
  find it, but needs native code. The way through `ps` passed its tests on Linux in M5 (Ubuntu under WSL). Not tried on macOS yet.

## D9. Child processes get an allowlist of variables

- **Decision:** `PATH`, home, temp and system variables, and the names in `passEnv`. A name in `passEnv` that looks like a secret
  (`KEY`, `TOKEN`, `SECRET`, `PASS`, `PWD`, `CREDENTIAL`, except `PWD` and `OLDPWD` themselves), or that is the `apiKeyEnv` of a target or
  judge, is an error. MCP over stdio uses the same function.
- **Why:** A list of forbidden names always misses one.
- **Rejected:** Passing everything except `*_API_KEY`.
- **The MCP SDK** adds variables of its own choice to those it is given. All of them are on our list, which a test checks. An `apiKeyEnv` with a
  name from the list, such as `USERNAME`, is refused, because every program would get it.
- **Trade-off:** A pipeline that needs its own key must read it from its own file.

## D10. Redaction at the boundary

- **Decision:** `redact()` runs on every string of a target's answer or error as soon as it arrives. Graders, cache, database and
  reports only see the result. The functions that write to the database call it again, which covers datasets, labels and requests. It
  replaces the values of every `apiKeyEnv` and of secret-like variables with at least 8 characters, and known patterns (`sk-`,
  `ghp_`, `AKIA`, `Bearer`, and so on). A pattern does not start inside a word, so `src/task-notification.ts` is left
  alone, but it does start after `\n` in a text that is itself JSON, after `%20` and after a colour of the terminal, where a letter or
  digit stands before the key. A `sk-` or `Bearer` text without a digit is a word and stays too (`docs/sk-learn-user-guide.md`). It works on strings before they become JSON, and also knows the value of a variable in the way JSON
  prints it, for programs that print JSON themselves. The patterns stay fast on a hostile megabyte, which a test checks.
- **Why:** Two places instead of one for each output. A secret with a quote or a backslash looks different inside JSON.
- **Known limits:** a password in a URL is found up to the next quote or backslash. Two keys of one object that are both secrets become one
  entry. A secret that was encoded or split is not found. A `Bearer` or `sk-` token without a digit is found only as the value of a
  variable, because `hasDigit()` takes it for words.
- **Rejected:** Redaction when writing or exporting: one forgotten path is a leak.
- **Trade-off:** If an answer must contain something that looks like a key, a grader sees `[REDACTED]`.

## D11. The HTTP server only reads

- **Decision:** Only `GET`, on `127.0.0.1`, with checks of `Host` and `Origin`. Runs start in the CLI. Live updates come from
  polling `PRAGMA data_version`.
- **Why:** A suite starts programs. An HTTP route that runs one would let any hole in the browser checks start them.
- **The connection** is opened with `openDatabase()`, like that of every command, and then gets `PRAGMA query_only = ON`. One with `readOnly: true`
  sees changes just as well (checked), but cannot bring an old file up to date, and leaves `-wal` and `-shm` behind when it is closed (checked).
- **`PRAGMA data_version`** (checked with `node:sqlite` in WAL mode, on both kinds of connection): it changes after a write of another connection, in
  this process or in another one, also for a kept statement. It does not change after a write that changes nothing or inside an open read
  transaction, but it does after a checkpoint with `TRUNCATE` alone, not after the automatic ones. So a `change` means "look again" and not "there is something new".
- **Finished runs are kept in memory** as the list shows them, because they never change. 200 runs of 300 attempts, with answers and requests of 2 KB each, took
  1.0 s to read and sum up, which blocks the server, and the UI asks for the list after every change of a running run.
- **`readRun()` leaves out the requests**, which only the page of a case needs. With requests of 60 KB, reading 20 runs of 300 attempts took 0.4 s
  without them; the review measured 2.1 s with them.
- **The headers** are set in Node and not in Hono: `@hono/node-server` answers some broken requests without asking the app.
- **Rejected:** A "Run" button. WebSocket: SSE is enough for one direction. `serveStatic()` of `@hono/node-server`: it follows links that lead out of
  the folder (read in 2.2.0).
- **Trade-off:** The UI shows, the terminal does.

## D12. Statistics

- **Decision:** Cases are the unit. Sign test for the CI gate, paired bootstrap for the size of a change. Written by hand in about a
  hundred lines, with a seeded generator.
- **Why:** See the simulation in METHODOLOGY.md. The formulas are short and easy to explain.
- **Regression rule:** `pass` to `fail` only, not "fewer than half". The second finds more, but gives a false alarm in 39 % of the
  comparisons of 24 cases that pass with a probability of 0.9 at `k = 3`, against 1.7 %. A gate that is often wrong gets ignored.
- **Second rule:** a fallen mean with `p < 0.05` counts only if more cases fell than rose (`losses > wins`), because the test is two-sided.
- **Rejected:** A t-test (the differences are mostly -1, 0 and 1), attempts as units (makes p-values too small), a
  statistics package.
- **Trade-off:** Little power with few cases. The report says how many changed cases a significant result needs.

## D13. The golden-queries contract is defined here

- **Decision:** The schema in ARCHITECTURE.md. File lists are found with `files: { list, path }`, not with a query language.
- **Why:** The file does not exist in repo-intel yet, but the JSON output of its commands does, and two dotted names reach it.
- **Rejected:** JSONPath, a grader made only for repo-intel.
- **Trade-off:** If repo-intel later chooses other names, its file or this schema must change.

## D14. DeepSeek specifics in the `openai-compat` target

- **Decision:** `thinking` and `reasoningEffort` are sent only if set; for the judge, `judge.thinking` is `disabled` by default and can
  be set to `null` to leave it out. Cache hits are read from `prompt_cache_hit_tokens`, then from
  `prompt_tokens_details.cached_tokens`. `finish_reason: insufficient_system_resource` and an answer of only spaces are errors
  that are retried. `length` is the error `truncated` if JSON was asked for.
- **Why:** From the API documentation of 2026-12-27: thinking is on by default, its tokens are billed as output, `temperature` has
  no effect with it, and in JSON mode an answer that is not JSON is replaced with spaces. `max_tokens` defaults to 8K without
  thinking, 64K with it, and 128K with the effort `max`.
- **Since M2:** The finish reason `aborted` ("if the generation was interrupted", documentation of 2026-12-28) is treated like
  `insufficient_system_resource`: `truncated`, and tried again. `length` with a blank answer is `truncated` too and not tried again, because
  thinking has used up `maxTokens` and would do so again.
- **Rejected:** Recognizing DeepSeek by its host name.
- **Trade-off:** `seed` is not in DeepSeek's documentation. It is sent only if set, and repeatable answers are not promised.
- **Also:** `json-schema` uses `z.fromJSONSchema` instead of `ajv`. It throws for `if`/`then`/`else` and external `$ref`, but ignores
  much else without a word: `{ type: object, required: [a] }` accepts `{}`, and `additionalProperties: false` does nothing next to
  `allOf` (both checked). So `json-schema.ts` describes the part that is checked completely, and the loader refuses the rest before
  the run. Its limits: `$ref`, `anyOf` and `oneOf` accept nothing next to them except `$defs`, `definitions` and descriptions; every name
  in `required` must be in `properties`; there is no `allOf`, `not`, `if` or `prefixItems`. `$defs` are found without `$schema`, but
  `definitions` only with the `$schema` of draft-07, which in turn does not know `$defs` (checked). In M1, 3.2 million random values against 81,000 random schemas of this part gave the same answer as a small validator written
  from the specification. If more of JSON Schema is needed, a real validator is better than more exceptions here.
  It and `regex` run inside `vm` with a time limit, which stops a pattern that never ends (checked).
- **`max-tokens`** counts `promptTokens + completionTokens`, the whole call. Rejected: only the answer, which `maxTokens` of the request
  already limits.

## D15. Position towards promptfoo and Evalite

- **Decision:** The README claims only what was checked, and says where promptfoo is the better choice.
- **Why:** Checked on 2026-12-27:
  - promptfoo 0.128.0: active, MIT, "now part of OpenAI" by its README. It already runs local programs (`exec:`, without a
    shell), calls MCP tools directly (`mcp` provider), repeats tests (`--repeat`) and has `cost`, `latency`, `llm-rubric`,
    `select-best` and `context-recall`.
  - Evalite 0.19.0: archived on 2026-11-09, deprecated on npm, recommends Langfuse.
- **Checked again on 2026-12-30** for the README, with a search through the full text of the promptfoo documentation (`llms-full.txt`, 4.3 MB):
  - Nothing for NDCG, MRR, reciprocal rank, `recall@`, `precision@`, `pass^k`, `pass@k`, McNemar, sign test or p-value.
  - `--repeat` does more than was known here: it flags groups with mixed results, and gives a Wilson 95 % interval for each group without cached answers.
  - Some providers have a limit of their own: `max_budget_usd` (Claude Agent SDK, one execution), `max_list_cost` (Claude Managed Agents, one session)
    and `max_cost_usd` (Codex Security, scans). None was found for a whole evaluation.
  - DeepSeek is counted at the peak rates; its page says to set off-peak prices by hand.
  - The guide about judges advises a random order in pairs. That `select-best` changes the order by itself was not found.
- **So programs and MCP are not what makes this project different.** What is left, and was not found in the promptfoo pages
  that were read: ranked retrieval metrics (NDCG, MRR) from a golden file, unbiased `pass^k`, paired tests between two runs,
  prices by time of day, and a cap for a whole run that is checked before each request. "Not found" is not "does not exist", and the README
  says so.
- **Trade-off:** A smaller claim, but one that holds up to verification.

## D16. MCP: one session, and which protocol it speaks

- **Decision:** `openMcp()` makes one session for a run and does not connect again. Over HTTP the client asks the server which protocol it speaks
  (`versionNegotiation: auto`); over stdio it uses the handshake with `initialize` of 2025.
- **Why:** The default of the SDK is the old handshake, which a server that speaks only the protocol of 2026-07-28 refuses (checked with
  2.6.0). Over stdio, `auto` sends its question as the first message, and the documentation of the SDK names servers that end when they do not know
  it. For its own transport the SDK asks a second process, which we could not kill with its children; for ours it would not.
- **Also:** The SDK gets an empty `logger`, because by default it writes to our console, where nothing is redacted.
- **Rejected:** A new session for each case: the start of a small Node server took about 0.4 s here. A second try after a break: a server that crashes is a
  finding.
- **Trade-off:** A server over stdio that speaks only the new protocol is refused; the other way round, some old ones would be. After a crash,
  all later cases of the run fail.

## D17. One way for every question of a run

- **Decision:** `ask()` in `targets/ask.ts` takes the questions to the target and to the judges the same way: response cache, Ctrl+C and
  peak, budget, target, response cache. If a run has to stop, it says so in its result (`halt`) and does not throw. Before each
  request, also a retry, Ctrl+C and the peak are looked at twice: before the wait for the budget and after it.
- **Why:** The rules about money and the peak stand in one place. During the wait, the peak can begin or the user can give up.
- **An attempt that was stopped halfway is `ungraded`** and stored, not dropped: its first requests can have been billed, and the
  database has to show what was spent.
- **Verdicts** name a place (`first`, `second`) and not an answer, so that a judge cannot prefer a letter. A verdict in another form is
  an error of the judge and is not asked for again: with the same prompt, a judge that is set to repeat itself gives the same.
- **Rejected:** An own path for the judge, as a second place that could forget the budget. Marking an attempt as failed if its judge failed.
- **Trade-off:** One verdict in a wrong form makes the whole run `incomplete`. A judge that does not know `response_format` cannot be used.

## D18. Reports and exit codes of the CLI

- **Decision:** `report/content.ts` says what is in a report, as titles, tables and notes. `toTerminal()` and `toMarkdown()` give it a form, and
  redact and escape every text on the way. `toJson()` takes the values themselves.
- **Why:** A place that has to remember to escape is one that can forget. Terminal and Markdown cannot say different things.
- **Control characters are shown, not taken out.** `sk-test-\u0007secret-…` is no key for `redact()`, but would be one without the character in it.
- **A second redaction in the reports:** the database is redacted already. A variable can have got its value after the run was stored.
- **3 without `--fail-on-regression`:** a comparison that has no verdict must not look like a good one. A regression without the flag is 0,
  because the user has asked for a report and not for a gate.
- **An unexpected error is 3:** Node ends with 1 for it, which would say "regression" in CI.
- **Rejected:** A package for arguments or tables. A summary that is redacted as finished JSON: a key without an end would take the rest with it.
- **Trade-off:** Wide characters, such as Chinese, shift the columns in the terminal. A long list of failed cases is not shortened.

## D19. The web UI

- **Decision:** SolidJS 2.0.6 with async memos, `<Loading>` and `<Errored>`, a router of our own in one file, uPlot 1.6.32 for the charts, one light theme.
  The CSP of the server stays as it is: `script-src 'self'` and `style-src 'self'`.
- **The CSP** (checked in the browser with the built page): uPlot and SolidJS set `element.style` from scripts, which it allows; Tailwind is one
  file; `assetsInlineLimit: 0` keeps Vite from making `data:` URLs. No `style=` in our source, because the compiler could put it into
  the template as an attribute, which is refused. An inline style that was added for a test was refused and reported.
- **uPlot 1.6.32 at least,** because of CVE-2024-21489 in older versions. The advisory was not opened here.
- **Words and formats** of `report/content.ts` are written again in `format.ts`. The only entry of `packages/core` also exports the database, so an import
  could bring Node into the bundle, and the test of the boundaries allows types only.
- **`cases` in `/api/runs`:** the list shows how many cases a run has, and the verdicts do not say it while it is running.
- **Reloading** waits until no answer is on its way. SolidJS drops an answer if its memo is asked again, so a run that writes twice a second could
  otherwise keep a slow page empty.
- **A line has only runs with the same graders,** as in the gate: a stricter `min` would look like a worse model.
- **The address is the state** of the diff. A change starts from the address of the browser and not from its signal, which SolidJS holds back until the
  new data is there: a fast second choice would undo the first (found by the review).
- **Rejected:** A router package, for three addresses. A chart by time: runs that are made one after the other would lie on one point.
- **Trade-off:** Two places with the same words. There is no automated test of the UI: it was checked by hand in a browser, see
  [PROGRESS.md](PROGRESS.md).

## D20. CI

- **Decision:** One workflow with one job on `ubuntu-latest` and `windows-latest`: install, typecheck, lint, tests, build, `--help` and the estimates of both
  examples. It can only read the repository. Nothing in it can fail without failing the job.
- **Versions,** checked on 2026-12-30: `actions/checkout` 7.0.1, `pnpm/action-setup` 6.1.1, `actions/setup-node` 7.2.0. They are pinned by commit, because
  a tag can be moved. pnpm comes from `packageManager`, Node is the newest 26 (`check-latest`), because a runner can have one below 26.11.
- **`node packages/cli/src/index.ts --help`** and not `pnpm --filter @llm-eval/cli exec llm-eval --help`: that one ends with "Command not found", also in a
  fresh clone (checked on Windows with pnpm 11.24.0), because pnpm does not link the `bin` of a package into the package itself.
- **Rejected:** `pnpm/setup`, which can replace two of the actions, but is no better for this. A job for the example with repo-intel: a change there would
  make our CI red. macOS: not asked for yet.
- **Trade-off:** The pinned commits have to be updated by hand. The `bin` as a command and the file mode of `index.ts` (`100644`) are not tested.

## Forbidden packages

`vitest`, `jest`, `eslint`, `prettier`, `better-sqlite3`, `prisma`, `drizzle-orm`, `react`, `next`,
`@modelcontextprotocol/sdk`. A test reads every `package.json`.

## Sources

- DeepSeek: [prices](https://api-docs.deepseek.com/quick_start/pricing),
  [thinking mode](https://api-docs.deepseek.com/guides/thinking_mode),
  [chat completion](https://api-docs.deepseek.com/api/create-chat-completion),
  [JSON output](https://api-docs.deepseek.com/guides/json_mode), [updates](https://api-docs.deepseek.com/updates)
- Holidays: [2026, reprint](https://m.thepaper.cn/newsDetail_forward_31898417),
  [2027, whole text, reprint](https://m.bjnews.com.cn/detail/1793867144129786.html),
  [2027, original, not opened](https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm),
  [2027, summary](https://www.china-briefing.com/news/china-public-holiday-schedule-2027-official-calendar-working-days/)
- promptfoo: [README](https://github.com/promptfoo/promptfoo), [programs](https://www.promptfoo.dev/docs/providers/custom-script/),
  [MCP](https://www.promptfoo.dev/docs/providers/mcp/), [command line](https://www.promptfoo.dev/docs/usage/command-line/),
  [full text](https://www.promptfoo.dev/llms-full.txt), [repeats](https://www.promptfoo.dev/docs/guides/evaluate-llm-temperature/),
  [DeepSeek](https://www.promptfoo.dev/docs/providers/deepseek/), [judges](https://www.promptfoo.dev/docs/guides/llm-as-a-judge/)
- GitHub Actions: [checkout](https://github.com/actions/checkout/releases), [setup-node](https://github.com/actions/setup-node/releases),
  [pnpm/action-setup](https://github.com/pnpm/action-setup)
- Evalite: [repository](https://github.com/mattpocock/evalite)
- Security: [CVE-2026-58041](https://nvd.nist.gov/vuln/detail/cve-2026-58041),
  [CVE-2026-126343](https://advisories.gitlab.com/npm/@hono/node-server/CVE-2026-126343/)
