import { ConfigError, createRedactor, visible } from "@llm-eval/core";
import type { Redact } from "@llm-eval/core";

export interface Output {
  /** Knows the variables with a secret-like name. After `useKeys()` also those that a suite or a run names. */
  redact: Redact;
  useKeys(names: string[]): void;
  /** What comes from a reporter, which has redacted and escaped it. Results go to `stdout`. */
  print(report: string, stream?: NodeJS.WritableStream): void;
  /**
   * Progress, a warning or an error, for `stderr`. Redacted here, and its control characters are made visible. All lines but the first
   * are indented: the id of a case can have a line break, and must not look like a message of ours.
   */
  tell(message: string): void;
}

export function createOutput(): Output {
  const output: Output = {
    redact: createRedactor(process.env, []),
    useKeys(names) {
      output.redact = createRedactor(process.env, names);
    },
    print(report, stream = process.stdout) {
      stream.write(report);
    },
    tell(message) {
      const lines = output.redact(message).trimEnd().split("\n").map(visible);
      process.stderr.write(`${lines.join("\n  ")}\n`);
    },
  };
  return output;
}

/** Says what went wrong. Returns the exit code. */
export function explain(error: unknown, { tell }: Output): number {
  if (error instanceof ConfigError) {
    tell(`Error: ${error.message}`);
    return 2;
  }
  // Never 1, which Node would use: that means a regression.
  tell(`Unexpected error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  return 3;
}
