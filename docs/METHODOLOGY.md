# Methodology

The formulas `llm-eval` uses. The numbers in the examples were computed with a separate script at Checkpoint 0, and the
tests must reproduce them to 1e-6.

## Terms

- A **case** `i` is run `n_i` times. An **attempt** passes if the target answered and no grader failed it.
- `c_i` is the number of attempts of case `i` that passed.
- A target error (timeout, exit code, HTTP error after the retries) is an attempt that did not pass. A program that
  crashes is a regression, not a gap in the data.
- An attempt that never ran, because the budget ended or the run was interrupted, is no attempt. Such a run is `incomplete`.
- An attempt whose judge failed, or that was stopped halfway, is `ungraded`. It is not part of `n_i`, and its run is `incomplete` too.

## Repeats: pass@k and pass^k

`pass@k`: at least one of `k` attempts passes. `pass^k`: all `k` pass. For `k <= n_i`:

```
pass@k_i = 1 - C(n_i - c_i, k) / C(n_i, k)
pass^k_i =     C(c_i, k)       / C(n_i, k)
```

`C(a, b)` is 0 if `b > a`. The value of a suite is the mean over its cases. For `k > n_i` the value is `null`, not a guess, and so is that
of the suite: the mean of the other cases would be that of a selection.

These estimators are unbiased if the attempts of a case are independent. The obvious alternative `(c_i / n_i)^k` is not:
with a true pass rate of 0.7, `n = 5` and `k = 3`, the true `pass^3` is 0.343. The estimator above has the expected value
0.343, the plug-in 0.427840.

Example, `n = 5`, `c = 3`: `pass@1 = 0.6`, `pass@3 = 1`, `pass^3 = 0.1` (the plug-in would say 0.216).

A comparison of runs with different `k` shows both at the smaller one. With `k = n`, the default report, a case gives only 0 or 1. The mean over cases is still unbiased, but a single case says
little.

The **verdict** of a case is `pass` if `c = n`, `fail` if `c = 0`, and `flaky` otherwise. With one attempt nothing can be
`flaky`.

## Retrieval metrics

Input: the ranked files of an answer and the relevant files `R` of the case, with grades `rel(f)` (1 for each file of
`relevantFiles` without grades, 0 for every other file).

Before scoring, paths are normalized and only the first place of each file counts. A search that returns three chunks of
one file has found one file.

| Metric      | Formula                                                                           |
| ----------- | --------------------------------------------------------------------------------- |
| Recall@K    | relevant files in the first K / number of relevant files                          |
| Precision@K | relevant files in the first K / K, also if fewer than K files came back           |
| Hit@K       | 1 if a relevant file is in the first K, otherwise 0                               |
| RR          | 1 / rank of the first relevant file in the whole answer, 0 if there is none       |
| DCG@K       | sum over ranks r = 1..K of `(2^rel - 1) / log2(r + 1)`                            |
| NDCG@K      | DCG@K / IDCG@K; IDCG is the DCG of all relevant files in the best order, cut at K |

MRR is the mean of RR over cases. A file is relevant if its grade is above 0. A case without relevant files is refused by the
loader if the suite has a retrieval grader, so no metric divides by zero.

**Worked example.** Answer `a b c d e`, grades `b = 3`, `d = 1`, `f = 2` (`f` was not found), `K = 5`:

| Metric      | Value                                        |
| ----------- | -------------------------------------------- |
| Recall@5    | 2/3 = 0.666667                               |
| Precision@5 | 2/5 = 0.4                                    |
| Hit@5       | 1                                            |
| RR          | 1/2 = 0.5                                    |
| DCG@5       | 7/log2(3) + 1/log2(5) = 4.847185             |
| IDCG@5      | 7/log2(2) + 3/log2(3) + 1/log2(4) = 9.392789 |
| NDCG@5      | 0.516054                                     |

With grades of 1 for all three files, NDCG@5 is 1.061606 / 2.130930 = 0.498189.

## Comparing run A with run B

The unit is the case, not the attempt: attempts of one case are not independent of each other. Cases are paired by `caseId`.
A case takes part only if both runs have at least one attempt of it that is not `ungraded`, and its input and expectation are the same in
both. The report names the cases that were left out and why: missing in one run, changed, or without a graded attempt.

For each case, `d_i = value_B(i) - value_A(i)`, where the value is `c_i / n_i` or the mean of a metric over the attempts. An attempt that
ended with an error has no score, so it counts in the pass rate and not in the metrics. Metrics are compared only if both runs
have the same graders. Differences below 10^-9 count as equal: the same scores in another order have another last digit.

| Class         | Condition                |
| ------------- | ------------------------ |
| `regression`  | `pass` in A, `fail` in B |
| `improvement` | `fail` in A, `pass` in B |
| `flaky`       | `flaky` in A or in B     |
| `unchanged`   | the rest                 |

### Sign test

`w` cases with `d_i > 0`, `l` cases with `d_i < 0`, equal ones are left out, `m = w + l`:

```
p = min(1, 2 * sum for i = 0..min(w, l) of C(m, i) / 2^m)        p = 1 if m = 0
```

With one attempt per case this is the exact McNemar test. Examples: 1 against 7 gives 0.070313, 0 against 5 gives 0.0625,
0 against 6 gives 0.03125. So with fewer than 6 changed cases no result of this test can be below 0.05, however clear it looks.

### Paired bootstrap

Used for the size of a change. `B = 10000` resamples of the `N` differences, drawn from a seeded generator, so the same two
runs give the same numbers.

- Confidence interval: the 2.5 % and 97.5 % percentiles of the resampled means, by the nearest rank.
- With fewer than 10 cases, or if all differences are equal, interval and p-value are `null`. Centring would leave only zeros, and one
  single changed case would get p = 0.0001.
- p-value: the differences are centred, `d_i - mean(d)`, and resampled.
  `p = (1 + number of resampled means m* with |m*| >= |mean(d)|) / (B + 1)`.

### How far to trust them

A simulation at Checkpoint 0 (one attempt per case, pass rate 0.7 in A, 1500 repetitions, 400 resamples) gave the share of
comparisons with `p < 0.05`:

| Cases | True change | Bootstrap | Sign test |
| ----- | ----------- | --------- | --------- |
| 10    | none        | 0.063     | 0.005     |
| 24    | none        | 0.055     | 0.028     |
| 10    | -0.20       | 0.158     | 0.043     |
| 24    | -0.20       | 0.291     | 0.184     |

- The bootstrap is slightly too eager with 10 to 24 cases, the sign test is careful. The CI gate therefore uses the sign test.
- With 24 cases, both miss a drop of 20 points more often than they find it. "Not significant" does not mean "no change".
- Several metrics are tested at once and the p-values are not corrected for that. The pass rate is the main result, the
  rest is for looking closer.

### `--fail-on-regression`

Exit code 1 if at least one case is a `regression`, or if the mean pass rate fell, more cases fell than rose (`l > w`) and the
sign test gives `p < 0.05`. The second rule finds a drift where many cases go from `pass` to `flaky`.

It needs `l > w`, because the test is two-sided. If 14 cases rise by 0.1 and 3 fall by 0.8, the mean falls by 0.059, but p = 0.012726
speaks for the rise. The gate gives 0 then, and the comparison still has the mean that fell.

Exit code 3, no verdict, if a run is incomplete, if the graders of the two runs differ (a stricter `min` is not a worse model),
or if no case could be paired. Cases that are missing or changed do not fail the gate, but are always named.

How often the first rule is wrong or blind, for a model whose cases pass with the probability `p` (computed, 24 cases):

| Rule for B, after `pass` in A   | False alarm, p = 0.9, k = 1 | k = 3 | k = 5 | One case falls from 1.0 to 0.3: found, k = 3 | k = 5 |
| ------------------------------- | --------------------------- | ----- | ----- | -------------------------------------------- | ----- |
| no attempt passes (used)        | 0.896                       | 0.017 | 0.000 | 0.343                                        | 0.168 |
| fewer than half pass (rejected) | 0.896                       | 0.390 | 0.115 | 0.784                                        | 0.837 |

- For a model, `k = 1` makes the gate useless; use at least 3. For a program that always answers the same, 1 is right.
- The rule is quiet, and pays for it: 3 of 3 to 1 of 3 is `flaky` and does not fail the gate by itself, and up to five such cases
  are not significant either. The report therefore sorts the flaky cases by their change, the worst first.

## LLM judge

- **Rubric:** a list of criteria, each answered with yes or no. The score is the share of yes. The grade passes at `min`, by
  default 1.
- **Pairwise:** the answer against the same case and attempt of the baseline run, or against `expected.reference`. The judge is
  asked twice, in the orders (A, B) and (B, A). If both calls name the same answer, or both say `tie`, that is the result. Anything
  else is `inconsistent`.
- Scores: win 1, tie 0.5, `inconsistent` 0.5, loss 0.
- Against `expected.reference`, both runs of a comparison meet the same opponent. The grade passes at `min`, by default 0.5 ("not
  worse"). An `inconsistent` pair proves nothing in either direction, so it does not fail an attempt by itself, but it is always
  shown. A `min` above 0.5 asks for a win, so there a tie and an `inconsistent` pair fail.
- Against the baseline, the grade never passes or fails an attempt. Only the new run can lose there, so chance alone would look like
  a regression. Wins and losses are reported on their own, with a sign test over cases (sign of the mean score minus 0.5).
- Without an opponent (no baseline, its attempt is missing, an error or `ungraded`, or the case has changed), the grade has no score and
  says why.
- Two answers with the same text are a `tie` without a call. In both orders it would be the same prompt, so the judge could only contradict
  itself.
- An answer longer than `maxAnswerBytes` is cut for the judge, and the grade says so. The other answer of a pair is cut in the same way.
- `judgeConsistency` = consistent pairs / all pairs, `null` without pairs. A low value means the judge should not be believed.

## Cost, tokens and latency

Money is counted in whole nUSD (10^-9 USD). 1 USD per million tokens is 1000 nUSD per token.

```
cost = hit * price_hit + (prompt - hit) * price_miss + completion * price_output      rounded up to a whole nUSD
```

Prices have up to six decimals in USD per million tokens, so a token can cost a fraction of a nUSD. The sum of a call is computed
exactly, in whole 10^-12 USD, and only this sum is rounded up: 3 tokens at 0.0375 USD per million cost 112.5 and count as 113 nUSD.

Reasoning tokens are part of `completion` and are not added again. If a provider does not report cache hits, `hit` is 0; if it
reports more hits than prompt tokens, `hit` is `prompt`. The grader `max-tokens` compares its `max` with `prompt + completion`. The
price is peak or off-peak by the moment the request starts; DeepSeek does not say which moment it uses.

Every answer has two amounts. **Cost** is always at the peak price, so that two runs can be compared although one ran at night.
**Spent** is what this run paid: at the price of that moment, with all retries, and 0 for an answer from the local cache. A model without
a price has `null` for both, not 0. So has a program or an MCP tool. A request that ended without its tokens (a timeout, a 5xx) has the cost
`null` too, but its whole reservation as spending; one that was refused with 4xx has 0 for both.

Example, `deepseek-flash`, 8000 hit, 2000 miss, 500 output: 0.001248 USD at peak, 0.000624 off-peak.

**Upper bound of a request:** `bytes of the request body * price_miss + max_tokens * price_output`, with the higher rate if any
moment from now until the timeout is at peak. A token of a byte-level tokenizer covers at least one byte, so the body has at
least as many bytes as the prompt has tokens. If a provider reports more, the run shows a warning.
`maxTokens` is at most 1,000,000, so that this sum can be counted exactly (D4).

| Metric                 | Formula                                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------------------------------- |
| `totalCostUsd`         | sum of cost over all answers and judge calls, with the number of calls without a known cost next to it          |
| `totalSpentUsd`        | sum of spent, in the same way; this is what `--max-cost` limits                                                 |
| `costPerPass`          | `totalCostUsd` / cases with the verdict `pass`; `null` if there are none, or if the cost of a call is not known |
| `promptCacheHitRate`   | sum of hit tokens / sum of prompt tokens, of answers and judge calls; `null` without tokens                     |
| `responseCacheHitRate` | answers from the local cache / all answers, without the judge calls                                             |
| `peakShare`            | answers and judge calls at peak / those with a price, without the ones from the local cache                     |

If there are answers or judge calls and none of them has a known amount, `totalCostUsd` or `totalSpentUsd` is `null`: 0 would look free.

`promptCacheHitRate` is about the cache of the provider, but it also counts answers and judge calls from the local `response_cache`, with the
tokens that were stored when they were made. So a run that takes everything from the local cache shows the rate of the requests that
once filled it, although it has sent none itself.

`costPerPass` and `max-cost-usd` use the cost and not the spending, because otherwise a repeated run would look free and a run at
peak would look like a regression.

**Latency** of an answer is the time of the request, program or call that gave it, without the retries before it and the waits between them.
Its percentiles use the nearest rank: the value at place `ceil(q * n)` of the sorted list. Only answers count that were
made in this run, not cached ones. With fewer than 20 of them, p95 is the maximum, and with fewer than 100, p99 is.
