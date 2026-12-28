import { TargetError } from "../contracts.ts";
import type { Case, Target, TargetOutput } from "../contracts.ts";
import { runProgram } from "../process.ts";
import type { PreparedProgram } from "../process.ts";
import type { Redact } from "../redact.ts";
import { commandOf, fillTarget } from "../template.ts";
import { finishedLines, quoteEnd, readText } from "./answer.ts";

export interface CliContext {
  /** From `prepareProgram()`, once for a run. */
  program: PreparedProgram;
  redact: Redact;
  signal?: AbortSignal | undefined;
}

/** Runs the program of a `cli` target once for a case. The answer is its `stdout`. */
export async function callCli(
  target: Extract<Target, { type: "cli" }>,
  input: Case["input"],
  { program, redact, signal }: CliContext,
): Promise<TargetOutput> {
  const { timeoutMs, maxOutputBytes } = target;
  const end = await runProgram(program, fillTarget(target, input), { timeoutMs, maxOutputBytes, signal });

  const problem = end.killProblem === null ? "" : `, but ${redact(end.killProblem)}`;
  if (end.reason === "aborted") throw new TargetError("aborted", `The program was stopped${problem}`);
  if (end.reason === "timeout") {
    const stderr = quoteEnd(finishedLines(end.stderr), redact);
    throw new TargetError("timeout", `The program was stopped after ${timeoutMs} ms${problem}${stderr}`);
  }
  if (end.reason === "output_limit") {
    throw new TargetError("output_limit", `The program was stopped after ${maxOutputBytes} bytes of output${problem}`);
  }
  if (end.exitCode !== 0) {
    throw new TargetError(
      "exit_code",
      `The program ended with ${end.exitCode ?? end.killedBy}${quoteEnd(end.stderr, redact)}`,
    );
  }

  const answer = readText(end.stdout, redact);
  if (answer.json === undefined && commandOf(target, input).files) {
    throw new TargetError("invalid_json", `The program did not print JSON${quoteEnd(end.stdout, redact)}`);
  }
  return { ...answer, latencyMs: end.latencyMs };
}
