# llm-eval

Regression tests for prompts, models, command-line programs and MCP tools, on your own machine. A suite of cases runs against one
target, every answer is graded, and two runs are compared case by case with statistics. Everything is in one SQLite file: no
Docker, no cloud, no account.

[Русская версия](README.ru.md)

## What it does

- **Targets:** an OpenAI-compatible API, a local program, or an MCP tool over stdio or HTTP.
- **Graders:** exact text, `contains`, regular expression, JSON Schema, latency, cost, tokens; for search results `recall`,
  `precision`, `hit`, `mrr` and `ndcg`; citations such as `[src/a.ts:10-20]`; an LLM judge with a rubric or in pairs.
- **Repeats:** `k` attempts for each case, with `pass@k` and `pass^k`.
- **Comparison:** regressions, improvements and flaky cases, a sign test and a paired bootstrap, and an exit code for CI.
- **Cost:** an upper bound before the run, and `--max-cost`, which reserves the bound of each request before it is sent. DeepSeek
  prices with peak and off-peak hours are built in; other models need a [price file](docs/ARCHITECTURE.md#packages).
- **Web UI:** runs and trends, two runs side by side, every attempt of a case. It only reads.

## Status and requirements

- **From a clone, not from npm.** Node runs the TypeScript sources directly, which it does not do inside `node_modules`. All
  packages are `private: true`.
- **Node.js 26.11 or newer** and pnpm 11 (`package.json` names the exact version). Older Node versions are refused by `pnpm install`.
  Only Node 26.15.1 with pnpm 11.24.0 was used so far.
- **MIT licence.** The text is in [LICENSE](LICENSE).
- Developed on Windows. CI passed on `ubuntu-latest` and `windows-latest` with Node 26.15.1. What was not checked is
  [listed below](#not-checked).

## Quick start

The [user guide](docs/USAGE.md) starts from zero: setup, suites, targets, graders, costs, CI and error messages. The short form, in a clone of this repository:

```sh
node -v                          # must print v26.11 or newer
pnpm install --frozen-lockfile
pnpm build                       # builds the web UI; only `serve` needs it
```

The first example needs no key and no network. Its first two targets print fixed answers, and the second one cites lines that do not exist:

```sh
node packages/cli/src/index.ts estimate examples/citation-check.yaml
node packages/cli/src/index.ts run examples/citation-check.yaml
node packages/cli/src/index.ts run examples/citation-check.yaml --target canned-worse
node packages/cli/src/index.ts compare 1 2 --fail-on-regression
```

In a new database these are the runs 1 and 2. The last command names the case `retry-count` as a regression and ends with exit code 1. Then:

```sh
node packages/cli/src/index.ts export 2 --against 1 --format markdown
node packages/cli/src/index.ts serve
```

`serve` shows the runs at `http://127.0.0.1:4173/` until Ctrl+C. The database is `.llm-eval/llm-eval.db` in the current directory, or in
the one that `--root` names.

## Commands

| Command            | What it does                                                             |
| ------------------ | ------------------------------------------------------------------------ |
| `estimate <suite>` | The most that the API requests of a run can cost. Nothing is asked       |
| `run <suite>`      | Runs a suite, stores the run and shows it; `--baseline` also compares it |
| `compare <a> <b>`  | Run `b` against run `a`                                                  |
| `export <run>`     | A stored run as text, Markdown or JSON                                   |
| `serve`            | The web UI, on this machine only                                         |

| Exit code | Meaning                                                                                             |
| --------- | --------------------------------------------------------------------------------------------------- |
| 0         | Done                                                                                                |
| 1         | Regression, only with `--fail-on-regression`                                                        |
| 2         | Wrong arguments, suite or dataset                                                                   |
| 3         | No verdict: the run is incomplete, or the gate has nothing it may compare. Also an unexpected error |
| 130       | Interrupted                                                                                         |

`--help` lists the flags, and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#cli) explains them.

## Examples

Neither example is a benchmark: both are small, and their cases were written by hand.

### `examples/citation-check.yaml`

Checks whether every place that an answer cites exists in a [manifest](examples/citation-manifest.json) of files and their numbers of lines. The
files, questions and answers are invented. The grader finds places that do not exist. It does not know whether a place supports the statement.

A third target, `deepseek`, asks a real API and costs money. Its upper bound costs nothing to see:

```sh
node packages/cli/src/index.ts estimate examples/citation-check.yaml --target deepseek --k 3
```

On 2026-12-30 this printed 0.0169398 USD: a bound that the tool computed for the peak prices, from the size of the requests, `maxTokens`
and up to 3 tries of each request. It is not a measured cost. To run it, set `DEEPSEEK_API_KEY`, and use `run` with `--max-cost 0.02`. No real API was asked so far.

### `examples/repo-intel-retrieval.yaml`

Asks the commands `search` and `impact` of [repo-intel](https://github.com/laden-st/repo-intel), an index of TypeScript repositories, and grades the
files that they name. **repo-intel has no `fixtures/golden-queries.json` of its own yet,** so there is no real golden file to run against. The
[six cases](examples/repo-intel-queries.json) here are for the small repository in its fixtures and only show the format.

It needs a clone of repo-intel beside the clone of llm-eval, and Node 26.15.1 or newer. In that clone, once:

```sh
pnpm install --frozen-lockfile
node packages/cli/src/index.ts index --repo fixtures/sample-ts-repo --no-vectors
```

Then in the clone of llm-eval. `--root ..` is there because a program may only be started inside the root:

```sh
node packages/cli/src/index.ts run examples/repo-intel-retrieval.yaml --root .. --db .llm-eval/llm-eval.db
```

## Compared with promptfoo and Evalite

Checked on 2026-12-30: promptfoo 0.128.0 and Evalite 0.19.0, by their documentation and not by running them. "Not found" means that a search through the
[full text of the promptfoo documentation](https://www.promptfoo.dev/llms-full.txt) and the pages linked here gave nothing. It does not mean
that the feature does not exist.

[promptfoo](https://github.com/promptfoo/promptfoo) is active, under the MIT licence, and "now part of OpenAI". **It is the better choice for most
projects:**

- It can be installed from npm and has many more [assertions](https://www.promptfoo.dev/docs/configuration/expected-outputs/) and providers.
- It has [red teaming](https://www.promptfoo.dev/docs/red-team/), guides for [several CI systems](https://www.promptfoo.dev/docs/integrations/ci-cd/), and
  [results that can be shared](https://www.promptfoo.dev/docs/usage/command-line/).
- It also runs [local programs](https://www.promptfoo.dev/docs/providers/custom-script/) and calls [MCP tools](https://www.promptfoo.dev/docs/providers/mcp/)
  directly, so that is no difference.
- It has users, and a team behind it. This project has neither.

What llm-eval was made for:

| Topic              | promptfoo                                                                                                                                                                                                                                                                                                                                                                                       | llm-eval                                                                                                                          |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Ranked retrieval   | Model-graded `context-recall` and others. NDCG and MRR as ready assertions: not found; [your own JavaScript or Python](https://www.promptfoo.dev/docs/configuration/expected-outputs/javascript/) can compute them                                                                                                                                                                              | NDCG, MRR, recall, precision and hit from a golden file                                                                           |
| Repeats            | `--repeat` flags groups with mixed results and gives a [Wilson 95 % interval](https://www.promptfoo.dev/docs/guides/evaluate-llm-temperature/) for each group without cached answers. `pass^k`: not found                                                                                                                                                                                       | Unbiased `pass@k` and `pass^k` over the suite                                                                                     |
| Two runs           | The [web viewer](https://www.promptfoo.dev/docs/usage/web-ui/) compares an evaluation with another one. A paired test: not found                                                                                                                                                                                                                                                                | Sign test and paired bootstrap over cases; the gate uses the first                                                                |
| DeepSeek prices    | [Peak rates](https://www.promptfoo.dev/docs/providers/deepseek/); off-peak prices are set by hand                                                                                                                                                                                                                                                                                               | What was spent: peak or off-peak by the start of the request, with Chinese holidays. The cost for comparing runs: also peak rates |
| Limit of the costs | A `cost` assertion for each answer. Some providers have a limit of their own, such as the [Claude Agent SDK](https://www.promptfoo.dev/docs/providers/claude-agent-sdk/), [Claude Managed Agents](https://www.promptfoo.dev/docs/providers/claude-managed-agents/) and [Codex Security](https://www.promptfoo.dev/docs/providers/openai-codex-security/). One for a whole evaluation: not found | `--max-cost` for a run, reserved before each request                                                                              |
| Judge in pairs     | [`select-best`](https://www.promptfoo.dev/docs/configuration/expected-outputs/model-graded/select-best/) picks one of several outputs. Its [guide](https://www.promptfoo.dev/docs/guides/llm-as-a-judge/) advises a random order in pairs; that `select-best` does it by itself: not found                                                                                                      | Asks in both orders; a contradiction is `inconsistent` and not a win                                                              |

[Evalite](https://github.com/mattpocock/evalite) was a local TypeScript tool on top of Vitest. Its repository was archived on 2026-11-09, it is deprecated,
and it recommends [Langfuse](https://langfuse.com).

## How the numbers are made

[docs/METHODOLOGY.md](docs/METHODOLOGY.md) has all formulas with worked examples. These examples are calculations, not measurements:

- A case with 5 attempts, of which 3 passed: `pass^3` is 0.1. The simple `(3/5)^3` gives 0.216, which is too high on average.
- If 5 cases got worse and none got better, the sign test gives `p = 0.0625`, with 6 cases 0.03125. So with fewer than 6 changed
  cases this test cannot be below 0.05. The bootstrap can, but with few cases it finds changes too easily, so the gate does not use it.
- With few cases, only large changes are found. "Not significant" does not mean "no change".

For a model, use `--k 3` or more: with one attempt, a flaky answer looks like a regression.

## Limits and threats

A suite starts programs, so it is as powerful as a script in `package.json`. **Do not run a suite from a stranger.**

**Programs**

- `--root` only limits the directory in which a program starts. It is no sandbox: the program can open every file that you can.
- A program that ends by itself and leaves a detached child behind: the child stays alive. The same is true after a timeout for what was started by a
  process in between that has already ended.
- What a program or an MCP server spends by itself is not seen by `--max-cost`.

**Secrets**

- Known keys and the values of secret-like variables are replaced with `[REDACTED]` before anything is stored. This does not find a secret that is
  encoded, split or shorter than 8 characters. A `sk-` or `Bearer` token without a digit is found only if it is the value of such a variable.
- Everything else in questions and answers is stored as it is, in a database without encryption.

**Judge and gate**

- An answer stands between tags with a random nonce when a judge reads it. That makes prompt injection harder and does not make a judge immune.
- One verdict in a wrong form makes the whole run `incomplete`, with exit code 3.
- The gate fails if a case falls from "always" to "never", or if the pass rate falls significantly over all cases. One case that goes from 3 of 3 to 1 of 3
  is `flaky` and does not fail it.

**Costs**

- The upper bound is far above the real cost, above all with a judge, so a run can stop although the rest would have fitted.
- Prices and holidays are files in this repository. They have to be updated by hand; the holidays end with 2027.

**Server and database**

- `serve` has no login. It listens on `127.0.0.1` only, but every user and program of this machine can read all runs while it runs.
- `compare`, `export`, `estimate` and `serve` open an existing database for writing: they bring an old one up to date, and `-wal` and `-shm` files can
  appear beside it.
- `serve --port 0` can get a port that browsers refuse, such as 6000. The default port is not one of them.
- A case whose id has `../` in it opens with a click in the UI, but a reload of its page can be a 403.
- The UI has no automated tests. It was checked by hand in one browser.

More of them, by milestone, are in [docs/PROGRESS.md](docs/PROGRESS.md).

## Not checked

- **CI:** the workflow in `.github/workflows/ci.yml` passed on Linux (`ubuntu-latest`) and Windows (`windows-latest`) on 2026-12-30, with
  `pnpm install --frozen-lockfile` and the `pnpm` scripts for types, lint, tests and build. It does not open the web UI in a browser.
- **macOS:** nothing, and it is not in the workflow.
- **A real API,** for the target and for the judge: all tests use a mock on this machine.
- Browsers that are not based on Chromium, a screen reader, a telephone.
- Node 26.11 to 26.14, and runs with thousands of cases.

## Development

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

No test calls a real API. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) has the packages, contracts, database and threat model,
[docs/DECISIONS.md](docs/DECISIONS.md) the reasons and checked versions, and [docs/PROGRESS.md](docs/PROGRESS.md) the state of the work.
