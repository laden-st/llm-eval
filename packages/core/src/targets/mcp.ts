import type { ChildProcess } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

import {
  Client,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

import { ConfigError, TargetError } from "../contracts.ts";
import type { Case, Target, TargetOutput } from "../contracts.ts";
import { GRACE_MS, killTree } from "../process.ts";
import type { Env, PreparedProgram } from "../process.ts";
import type { Redact } from "../redact.ts";
import { fillTarget } from "../template.ts";
import { finishedLines, limitedFetch, quoteEnd, readText, redactJson } from "./answer.ts";

type McpTarget = Extract<Target, { type: "mcp" }>;

const MAX_STDERR_BYTES = 64 * 1024;
/** For the polite end of a session over HTTP. */
const GOODBYE_MS = 2000;

export interface McpContext {
  /** From `prepareProgram()`; `null` for a server over HTTP. */
  program: PreparedProgram | null;
  env: Env;
  redact: Redact;
  signal?: AbortSignal | undefined;
}

/** One connection for the whole run. */
export interface McpSession {
  call(input: Case["input"], signal?: AbortSignal): Promise<TargetOutput>;
  /**
   * Also kills the server, if we started it, with everything it has started. Rejects if that did not work. What was started by a server
   * that has ended by itself cannot be found any more and stays alive, as with a program.
   */
  close(): Promise<void>;
}

/** Connects to the server of an `mcp` target, and starts it first if it speaks over stdio. */
export async function openMcp(target: McpTarget, context: McpContext): Promise<McpSession> {
  const { redact } = context;
  if (context.signal?.aborted) throw stopped();
  const { transport, stderr, goodbye } =
    target.transport === "stdio" ? startServer(target, context) : connectTo(target, context);
  const client = new Client(
    { name: "llm-eval", version: "0.0.0" },
    {
      // By default the SDK writes to our console, where nothing is redacted.
      logger: {},
      // Over HTTP we also understand servers that speak only the protocol of 2026-07-28. Over stdio, the question for it would be the
      // first message, and there are servers that end when they do not know it.
      versionNegotiation: { mode: target.transport === "http" ? "auto" : "legacy" },
    },
  );
  let lastProblem: { error: Error; at: number } | undefined;
  // It says why the SDK has closed the connection, for example after a message that was too long, and it is the only one that hears of a
  // broken stream over HTTP: the call itself waits until its timeout.
  Object.assign(client, {
    onerror: (error: Error) => {
      lastProblem = { error, at: performance.now() };
    },
  });

  let closing: Promise<void> | undefined;
  const closeAll = async () => {
    await goodbye();
    await client.close();
    // The client forgets the transport if the connection could not be made.
    await transport.close();
    if (transport instanceof ServerProcess && transport.killProblem !== null) {
      throw new Error(`The MCP server was stopped, but ${transport.killProblem}`);
    }
  };
  const close = () => (closing ??= closeAll());

  const errorFrom = (error: unknown, startedAt: number, signal: AbortSignal | undefined): TargetError => {
    // First, because the SDK gives an abort the code of a timeout.
    if (signal?.aborted) return stopped();
    const causes = causesOf(error);
    const tooLong = causes.find((cause) => cause instanceof TargetError);
    if (tooLong) return tooLong;
    if (error instanceof SdkHttpError) {
      const { status, text } = error.data;
      const reason = typeof text === "string" ? text : error.message;
      return new TargetError("http_status", `HTTP ${status}${quoteEnd(reason, redact)}`);
    }
    if (error instanceof ProtocolError) {
      return new TargetError("tool_error", `The MCP server refused the call${quoteEnd(error.message, redact)}`);
    }
    if (causes.some(isUnreadable)) return new TargetError("invalid_json", UNREADABLE);
    const isTimeout = error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout;
    // With several calls at the same time it can be the problem of another one, so it changes only the message and not the code.
    const heard = lastProblem !== undefined && lastProblem.at >= startedAt ? causesOf(lastProblem.error) : [];
    const reasons = [...(isTimeout ? [] : causes), ...heard];
    const texts = new Set(reasons.map((cause) => (isUnreadable(cause) ? UNREADABLE : cause.message)));
    const why = `${quoteEnd([...texts].join(": "), redact)}${quoteEnd(stderr(), redact)}`;
    return isTimeout
      ? new TargetError("timeout", `No answer after ${target.timeoutMs} ms${why}`)
      : new TargetError("network", `The MCP connection failed${why}`);
  };

  const connectedAt = performance.now();
  // The SDK does not give the signal to its first question over HTTP.
  const stop = () => void transport.close();
  context.signal?.addEventListener("abort", stop, { once: true });
  try {
    await client.connect(transport, { timeout: target.timeoutMs });
  } catch (error) {
    // Not `ConfigError` for a server that ends at once: its `stderr` says why, and a server can also be down for a moment.
    const problem = isStartProblem(error)
      ? new ConfigError(`Cannot start the server of the target ${target.id}: ${error.code}`)
      : errorFrom(error, connectedAt, context.signal);
    await close().catch((left: Error) => {
      problem.message += `. ${redact(left.message)}`;
    });
    throw problem;
  } finally {
    context.signal?.removeEventListener("abort", stop);
  }

  return {
    async call(input, signal) {
      const startedAt = performance.now();
      let result: CallToolResult;
      try {
        result = await client.callTool(
          { name: target.tool, arguments: fillTarget(target, input) },
          { timeout: target.timeoutMs, maxTotalTimeout: target.timeoutMs, ...(signal && { signal }) },
        );
      } catch (error) {
        throw errorFrom(error, startedAt, signal);
      }
      return readResult(result, performance.now() - startedAt, target, redact);
    },
    close,
  };
}

const stopped = () => new TargetError("aborted", "The call was stopped");
const UNREADABLE = "The answer is not one of the MCP protocol";

interface Connection {
  transport: StdioClientTransport | StreamableHTTPClientTransport;
  stderr: () => string;
  goodbye: () => Promise<void>;
}

/** The transport of the SDK, which starts the server but does not look after it well enough. */
class ServerProcess extends StdioClientTransport {
  /** Why processes of the server may still be running. */
  killProblem: string | null = null;
  #exited = false;
  #closing: Promise<void> | undefined;

  override async start(): Promise<void> {
    await super.start();
    const child: ChildProcess | undefined = this["_process"];
    if (!child?.stdout) throw new Error("This version of the MCP SDK does not keep its process in _process");
    const { stdin, stdout, stderr } = child;
    // One part of the output at a time. Otherwise a server that writes faster than the SDK reads keeps our process so busy that no
    // timer and no Ctrl+C comes through.
    stdout.on("data", () => {
      stdout.pause();
      setImmediate(() => stdout.resume());
    });
    child.once("exit", () => {
      this.#exited = true;
      // The SDK waits for the end of the pipes, and a child of the server can hold them open.
      setTimeout(() => {
        for (const pipe of [stdin, stdout, stderr]) pipe?.destroy();
      }, GRACE_MS);
    });
  }

  /** The SDK calls it too, after a failed start and after a message that is too long. */
  override close(): Promise<void> {
    this.#closing ??= this.#killAndClose();
    return this.#closing;
  }

  async #killAndClose(): Promise<void> {
    try {
      // First: the children of a server that has ended cannot be found any more, and its id can belong to another program.
      if (this.pid !== null && !this.#exited) await killTree(this.pid);
    } catch (error) {
      // Not thrown: the SDK does not wait for this promise.
      this.killProblem = (error as Error).message;
    }
    await super.close();
  }
}

function startServer(target: Extract<McpTarget, { transport: "stdio" }>, { program }: McpContext): Connection {
  if (!program) throw new Error("A server over stdio needs prepareProgram()");
  const { file, cwd, env } = program;
  const transport = new ServerProcess({ command: file, args: target.args, cwd, env, stderr: "pipe" });
  let kept = Buffer.alloc(0);
  let isCut = false;
  let isComplete = false;
  // It has to be read, or the server waits as soon as the pipe is full.
  transport.stderr?.on("data", (chunk: Buffer) => {
    isCut ||= kept.length + chunk.length > MAX_STDERR_BYTES;
    kept = Buffer.concat([kept, chunk]).subarray(-MAX_STDERR_BYTES);
  });
  transport.stderr?.once("end", () => {
    isComplete = true;
  });
  return {
    transport,
    // Only whole lines: a key that is there only in part would not be redacted.
    stderr: () => {
      const text = kept.toString("utf8");
      const whole = isCut ? text.slice(text.indexOf("\n") + 1 || text.length) : text;
      return isComplete ? whole : finishedLines(whole);
    },
    goodbye: async () => {},
  };
}

function connectTo({ url, apiKeyEnv }: Extract<McpTarget, { transport: "http" }>, { env }: McpContext): Connection {
  const key = apiKeyEnv === undefined ? undefined : env[apiKeyEnv]?.trim();
  if (apiKeyEnv !== undefined && !key) throw new ConfigError(`The variable ${apiKeyEnv} is not set`);
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    fetch: limitedFetch,
    // Another host must not get the key.
    requestInit: { redirect: "error", headers: key === undefined ? {} : { authorization: `Bearer ${key}` } },
  });
  return {
    transport,
    stderr: () => "",
    // A server may refuse this or be gone. It ends old sessions by itself, and no answer depends on it.
    goodbye: () =>
      Promise.race([transport.terminateSession().catch(() => {}), sleep(GOODBYE_MS, undefined, { ref: false })]),
  };
}

/** The errors of `spawn` have the name of the system call. */
function isStartProblem(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && (error as NodeJS.ErrnoException).syscall?.startsWith("spawn") === true;
}

/** The SDK wraps the errors of `fetch`, which has the reason in `cause` too. */
function causesOf(error: unknown): Error[] {
  return error instanceof Error ? [error, ...causesOf(error.cause)] : [];
}

/**
 * The server has answered with something else than the protocol asks for. The message is not passed on: that of `JSON.parse` quotes a few
 * characters of the text, which can be the start of a key and would not be redacted.
 */
function isUnreadable(error: Error): boolean {
  return (
    error instanceof SyntaxError ||
    error.name === "ZodError" ||
    error.message.includes("is not valid JSON") ||
    (error instanceof SdkError &&
      (error.code === SdkErrorCode.InvalidResult || error.code === SdkErrorCode.ClientHttpUnexpectedContent))
  );
}

function readResult(result: CallToolResult, latencyMs: number, target: McpTarget, redact: Redact): TargetOutput {
  const texts = result.content.flatMap((block) => {
    if (block.type === "text") return [block.text];
    return block.type === "resource" && "text" in block.resource ? [block.resource.text] : [];
  });
  const said = texts.join("\n");
  if (result.isError) throw new TargetError("tool_error", `The tool reported an error${quoteEnd(said, redact)}`);
  const { structuredContent } = result;
  if (texts.length === 0 && structuredContent === undefined && result.content.length > 0) {
    const kinds = [...new Set(result.content.map((block) => block.type))].join(", ");
    throw new TargetError("blank_output", `The tool answered without a text, only with: ${kinds}`);
  }
  const read = readText(said, redact);
  const json = structuredContent === undefined ? read.json : redactJson(structuredContent, redact);
  if (json === undefined && target.files) {
    throw new TargetError("invalid_json", `The tool did not answer with JSON${quoteEnd(said, redact)}`);
  }
  // A server should also give structured content as text, but it does not have to.
  const text = said === "" && json !== undefined ? JSON.stringify(json) : read.text;
  return { text, ...(json !== undefined && { json }), latencyMs };
}
