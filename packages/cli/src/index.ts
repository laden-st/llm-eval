#!/usr/bin/env node
import { ConfigError } from "@llm-eval/core";

import { USAGE } from "./args.ts";
import { COMMANDS } from "./commands.ts";
import { createOutput, explain } from "./output.ts";

const output = createOutput();

// Whoever closes `stderr` early does not want to read more. That must not end a run that is being paid for.
process.stderr.on("error", () => {});

// For example a closed `stdout`, as in `llm-eval export 1 | head`. Node would end with 1, which means a regression.
process.on("uncaughtException", (error) => {
  process.exit(explain(error, output));
});

try {
  // Not `process.exit()`: it could cut off what is still on its way into a pipe.
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.exitCode = explain(error, output);
}

async function main([name, ...args]: string[]): Promise<number> {
  if ([name, ...args].some((arg) => arg === "--help" || arg === "-h")) {
    output.print(USAGE);
    return 0;
  }
  if (name === undefined) throw new ConfigError(`A command is missing\n\n${USAGE}`);
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!command) throw new ConfigError(`There is no command ${name}. See llm-eval --help`);
  return command(args, output);
}
