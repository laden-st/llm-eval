import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import {
  apiKeyNames,
  caseHash,
  compareReport,
  compareSides,
  ConfigError,
  defaultDatabasePath,
  estimateReport,
  estimateSuite,
  lastCompletedRun,
  listRuns,
  loadSuite,
  openDatabase,
  readRun,
  runReport,
  runSuite,
  summarizeRun,
  targetOf,
  toJson,
  toMarkdown,
  toTerminal,
} from "@llm-eval/core";
import type { Comparison, EstimatedRun, LoadedSuite, Report, RunInfo, Store, StoredRun } from "@llm-eval/core";
import type { RunningServer, ServerOptions } from "@llm-eval/server";

import { parseCompare, parseEstimate, parseExport, parseRun, parseServe } from "./args.ts";
import type { Format, Place, PlanArgs } from "./args.ts";
import { explain } from "./output.ts";
import type { Output } from "./output.ts";

/** Every command returns its exit code. */
export type Command = (args: string[], output: Output) => number | Promise<number>;

export const COMMANDS: Record<string, Command> = {
  estimate,
  run,
  compare,
  export: exportRun,
  serve,
};

function estimate(args: string[], output: Output): number {
  const options = parseEstimate(args);
  const loaded = openSuite(options.suite, output);
  const { file } = placeOf(options);
  const plan = (store: Store | null) => {
    const { planned } = planOf(loaded, options, store, output);
    for (const warning of planned.estimate.warnings) output.tell(`Warning: ${warning}`);
    output.print(toTerminal(estimateReport(planned), output.redact));
    return 0;
  };
  // An estimate does not make a database.
  return existsSync(file) ? withDatabase(file, (db) => plan({ db, redact: output.redact })) : plan(null);
}

async function run(args: string[], output: Output): Promise<number> {
  const options = parseRun(args);
  const loaded = openSuite(options.suite, output);
  const { root, file } = placeOf(options);
  // Finds a wrong target or baseline before there is a database.
  if (!existsSync(file)) planOf(loaded, options, null, output);
  const db = openDatabase(file);
  try {
    const store = { db, redact: output.redact };
    const { baselineRunId, planned } = planOf(loaded, options, store, output);
    output.print(`${toTerminal(estimateReport(planned), output.redact)}\n`, process.stderr);

    const { runId, stopReason } = await untilInterrupted(output, (signal) =>
      runSuite(loaded, store, {
        root,
        env: process.env,
        targetId: options.target,
        k: options.k,
        concurrency: options.concurrency,
        maxCostNusd: options.maxCostNusd,
        baselineRunId,
        label: options.label,
        requireOffPeak: options.requireOffPeak,
        readCache: options.readCache,
        signal,
        warn: (message) => output.tell(`Warning: ${message}`),
        progress: everyTenth((done, total) => output.tell(`${done} of ${total} attempts`)),
      }),
    );

    const made = storedRun(db, runId);
    output.print(toTerminal(runReport(made, output.redact), output.redact));
    if (stopReason !== null) output.tell(`Run ${runId} is incomplete: ${STOP_WORDS[stopReason]}`);
    const compared = baselineRunId === null ? null : comparisonOf(storedRun(db, baselineRunId), made);
    if (compared) output.print(`\n${toTerminal(compared.report, output.redact)}`);
    if (stopReason === "interrupted") return 130;
    if (stopReason !== null) return 3;
    return compared ? exitCodeOf(compared.comparison, options.failOnRegression) : 0;
  } finally {
    db.close();
  }
}

const STOP_WORDS = {
  budget: "the next request could have exceeded --max-cost",
  peak: "it is peak time, and --require-off-peak is set",
  ungraded: "a judge gave no verdict",
  interrupted: "it was interrupted",
  crashed: "it crashed",
};

function compare(args: string[], output: Output): number {
  const { a, b, format, failOnRegression, ...place } = parseCompare(args);
  return withDatabase(existingFile(place), (db) => {
    const [before, after] = [storedRun(db, a), storedRun(db, b)];
    output.useKeys([...keysOf(before), ...keysOf(after)]);
    const { comparison, report, json } = comparisonOf(before, after);
    output.print(render(format, report, json, output));
    return exitCodeOf(comparison, failOnRegression);
  });
}

function exportRun(args: string[], output: Output): number {
  const { run: id, format, against, ...place } = parseExport(args);
  return withDatabase(existingFile(place), (db) => {
    const exported = storedRun(db, id);
    const before = against === null ? null : storedRun(db, against);
    output.useKeys([...keysOf(exported), ...(before ? keysOf(before) : [])]);
    const compared = before && comparisonOf(before, exported);
    const report = [...runReport(exported, output.redact), ...(compared?.report ?? [])];
    const json = { run: exported, summary: summarizeRun(exported), ...(compared && { compared: compared.json }) };
    output.print(render(format, report, json, output));
    return 0;
  });
}

async function serve(args: string[], output: Output): Promise<number> {
  const { port, ...place } = parseServe(args);
  const db = openDatabase(existingFile(place));
  try {
    // For what is said on `stderr`. The answers of the server are redacted with the names of their own runs.
    output.useKeys(listRuns(db).flatMap(keysOf));
    const server = await listen({ db, env: process.env, port, onError: (error) => void explain(error, output) });
    output.tell(`llm-eval is at ${server.url} and only reads. Press Ctrl+C to stop`);
    await untilStopped();
    await server.close();
    return 0;
  } finally {
    db.close();
  }
}

async function listen(options: ServerOptions): Promise<RunningServer> {
  // Only here, so that the other commands do not wait for the packages of the server.
  const { startServer } = await import("@llm-eval/server");
  try {
    return await startServer(options);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "EADDRINUSE" && code !== "EACCES") throw error;
    const reason = code === "EACCES" ? "this system does not allow it" : "another program uses it";
    throw new ConfigError(`Cannot listen on port ${options.port}: ${reason}. Choose one with --port`, {
      cause: error,
    });
  }
}

/** A second Ctrl+C, while the server closes, ends the process at once. */
async function untilStopped(): Promise<void> {
  const signals = ["SIGINT", "SIGTERM"] as const;
  const { promise, resolve: stop } = Promise.withResolvers<void>();
  for (const signal of signals) process.on(signal, stop);
  await promise;
  for (const signal of signals) process.off(signal, stop);
}

/** 1 only if it was asked for, and 3 always: a comparison without a verdict must not look like a good one. */
function exitCodeOf({ gate }: Comparison, failOnRegression: boolean): number {
  return gate.exitCode === 1 && !failOnRegression ? 0 : gate.exitCode;
}

function comparisonOf(a: StoredRun, b: StoredRun): { comparison: Comparison; report: Report; json: unknown } {
  const json = compareSides(a, b);
  const { comparison } = json;
  return { comparison, report: compareReport(a, b, comparison), json };
}

function render(format: Format, report: Report, json: unknown, { redact }: Output): string {
  if (format === "json") return toJson(json, redact);
  return format === "markdown" ? toMarkdown(report, redact) : toTerminal(report, redact);
}

function openSuite(file: string, output: Output): LoadedSuite {
  const loaded = loadSuite(file);
  output.useKeys(apiKeyNames(loaded.suite));
  for (const warning of loaded.warnings) output.tell(`Warning: ${warning}`);
  return loaded;
}

/** The baseline and the upper bound of a run, before anything is asked. */
function planOf(
  { suite, cases, ...loaded }: LoadedSuite,
  { target: targetId, k, baseline, maxCostNusd }: PlanArgs,
  store: Store | null,
  output: Output,
): { baselineRunId: number | null; planned: EstimatedRun } {
  const target = targetOf(suite, targetId);
  const last = store && lastCompletedRun(store, suite.name, target.id);
  const baselineRunId = baseline === "latest" ? (last?.id ?? null) : baseline;
  if (baseline === "latest" && last === null) {
    throw new ConfigError(`--baseline latest: there is no completed run of ${suite.name} with the target ${target.id}`);
  }
  if (baselineRunId !== null) {
    if (store === null) throw new ConfigError(`There is no run ${baselineRunId}, because there is no database yet`);
    const before = storedRun(store.db, baselineRunId);
    // Said before the run and not only after it, when it has been paid for.
    const reason = whyNoVerdict(before, { cases, gradersHash: loaded.gradersHash }, output);
    if (reason !== null) {
      output.tell(`Warning: the baseline run ${baselineRunId} ${reason}, so the comparison will give no verdict`);
    }
  }
  const estimated = estimateSuite(
    { suite, cases, ...loaded },
    { targetId, k, maxCostNusd, baselineRunId, redact: output.redact, at: new Date() },
  );
  const planned = {
    suiteName: suite.name,
    target,
    cases: cases.length,
    k: k ?? suite.k,
    maxCostNusd,
    estimate: estimated,
    last,
  };
  return { baselineRunId, planned };
}

function whyNoVerdict(
  baseline: StoredRun,
  { cases, gradersHash }: Pick<LoadedSuite, "cases" | "gradersHash">,
  { redact }: Output,
): string | null {
  if (baseline.status !== "completed") return `is ${baseline.status}`;
  if (baseline.gradersHash !== gradersHash) return "has other graders";
  const known = new Map(baseline.cases.map((one) => [one.caseId, one.caseHash]));
  return cases.some((one) => known.get(redact(one.id)) === caseHash(one)) ? null : "has none of these cases";
}

/** Ctrl+C lets `work` come to an end by itself. A second one ends the process at once. */
async function untilInterrupted<T>(output: Output, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const interrupt = new AbortController();
  const stop = () => {
    output.tell("Stopping. Press Ctrl+C again to end at once.");
    interrupt.abort();
  };
  process.once("SIGINT", stop);
  try {
    return await work(interrupt.signal);
  } finally {
    process.off("SIGINT", stop);
  }
}

/** At most ten lines, also for thousands of attempts. */
function everyTenth(say: (done: number, total: number) => void): (done: number, total: number) => void {
  let said = 0;
  return (done, total) => {
    const tenth = Math.floor((done * 10) / total);
    if (tenth === said) return;
    said = tenth;
    say(done, total);
  };
}

function placeOf({ root = ".", db }: Place): { root: string; file: string } {
  const folder = resolve(root);
  // Otherwise the database would make the folder of a mistyped name.
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory())
    throw new ConfigError(`--root is no folder: ${root}`);
  return { root: folder, file: db === undefined ? defaultDatabasePath(folder) : resolve(db) };
}

/** For commands that only read: a mistyped name must not make an empty database. */
function existingFile(place: Place): string {
  const { file } = placeOf(place);
  if (!existsSync(file)) throw new ConfigError(`There is no database ${file}`);
  return file;
}

function withDatabase<T>(file: string, work: (db: DatabaseSync) => T): T {
  const db = openDatabase(file);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

function storedRun(db: DatabaseSync, id: number): StoredRun {
  const stored = readRun(db, id);
  if (stored === null) throw new ConfigError(`There is no run ${id}`);
  return stored;
}

function keysOf({ target, graders }: RunInfo): string[] {
  return apiKeyNames({ targets: [target], graders });
}
