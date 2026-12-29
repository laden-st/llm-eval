import { execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import { ConfigError, normalizePath } from "./contracts.ts";
import type { Target } from "./contracts.ts";
import { isSecretName } from "./redact.ts";

const WINDOWS = process.platform === "win32";
/** How long to wait for the rest of the output after the program has ended, and for the end of a program that was killed. */
export const GRACE_MS = 500;
/** For `taskkill` and `ps` themselves. */
const KILL_TIMEOUT_MS = 10_000;
/** The limits of `execFile` itself are only a second line: they would kill the program without its children. */
const SECOND_LINE_MS = 30_000;

export type Env = Record<string, string | undefined>;

/** `PATH`, home, temp and system variables. The MCP SDK always adds some of its own, and all of those are in this list. */
const PASSED_VARIABLES = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USER",
  "USERNAME",
  "LOGNAME",
  "SHELL",
  "TERM",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
]);

/** Windows reads the names of variables without case. */
function plainName(name: string): string {
  return WINDOWS ? name.toUpperCase() : name;
}

/** What a child process gets: an allowlist and the names in `passEnv`, never a key. */
export function childEnv(env: Env, passEnv: string[], keyNames: string[]): Record<string, string> {
  const keys = new Set(keyNames.map((name) => name.toUpperCase()));
  const system = [...keys].find((name) => PASSED_VARIABLES.has(name));
  // Leaving it out is not enough: the MCP SDK would add it again.
  if (system !== undefined) throw new ConfigError(`apiKeyEnv: ${system} is a variable that every program gets`);
  const secret = passEnv.find((name) => isSecretName(name) || keys.has(name.toUpperCase()));
  if (secret !== undefined) throw new ConfigError(`${secret} can hold a secret and is not passed on to a program`);
  const wanted = new Set(passEnv.map(plainName));
  const passed = Object.entries(env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && (PASSED_VARIABLES.has(plainName(entry[0])) || wanted.has(plainName(entry[0]))),
  );
  return Object.fromEntries(passed.map(([name, value]) => [plainName(name), value]));
}

/** The real path of `folder`. It must be `root` or inside it, also after all links are followed. */
export function confinedFolder(root: string, folder: string): string {
  const real = realFolder(folder);
  const way = relative(realFolder(root), real);
  // The way to another drive is an absolute path. A folder can be named `..x`, so the whole first part counts.
  if (isAbsolute(way) || way.split(sep)[0] === "..") {
    throw new ConfigError(`The cwd ${normalizePath(folder)} leads out of ${normalizePath(root)} (--root)`);
  }
  return real;
}

function realFolder(path: string): string {
  let real: string;
  try {
    real = realpathSync.native(path);
  } catch (error) {
    throw new ConfigError(`Cannot open the folder ${normalizePath(path)}: ${(error as NodeJS.ErrnoException).code}`);
  }
  if (!statSync(real).isDirectory()) throw new ConfigError(`${normalizePath(path)} is not a folder`);
  return real;
}

/**
 * The file to start. On Windows it is always the whole path of an `.exe` or `.com`: the system and `cross-spawn` (in the MCP SDK)
 * would look into `cwd` before `PATH`, and `cross-spawn` would start a `.cmd` through `cmd.exe`, that is, through a shell.
 */
export function programFile(program: string, cwd: string, env: Record<string, string>): string {
  if (program === "node") return process.execPath;
  const batch = `${program} is a batch file. They need a shell and are not started. For a script, use program: node and its path in args`;
  if (/\.(?:cmd|bat)[\s.]*$/i.test(program)) throw new ConfigError(batch);
  if (!WINDOWS) return program;

  const folders = /[\\/]/.test(program)
    ? [cwd]
    : (env["PATH"] ?? "").split(delimiter).filter((folder) => isAbsolute(folder));
  const find = (extensions: string[]) =>
    folders.flatMap((folder) => extensions.map((extension) => resolve(folder, program + extension))).find(isFile);
  const file = find(/\.(?:exe|com)$/i.test(program) ? [""] : [".com", ".exe"]);
  if (file !== undefined) return file;
  if (find([".cmd", ".bat"]) !== undefined) throw new ConfigError(batch);
  throw new ConfigError(`Cannot find the program ${program}: on Windows it must be an .exe or .com file`);
}

function isFile(path: string): boolean {
  try {
    // Not `stat`: it fails for the links of the Microsoft Store, which can be started.
    return !lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

export interface PreparedProgram {
  file: string;
  cwd: string;
  env: Record<string, string>;
}

/** Everything that is checked before a program of a `cli` target or a server of an `mcp` target is started. */
export function prepareProgram(
  target: Pick<Extract<Target, { type: "cli" }>, "program" | "cwd" | "passEnv">,
  place: {
    /** `--root` */
    root: string;
    /** The folder of the suite, which `cwd` is relative to. */
    dir: string;
    env: Env;
    /** Every `apiKeyEnv` of the suite, see `apiKeyNames()`. */
    keyNames: string[];
  },
): PreparedProgram {
  const env = childEnv(place.env, target.passEnv, place.keyNames);
  const cwd = confinedFolder(place.root, resolve(place.dir, target.cwd));
  return { file: programFile(target.program, cwd, env), cwd, env };
}

/**
 * Kills a process and everything below it. Rejects if that did not work or if the process has ended by itself, because its children
 * cannot be found any more then; the message can stand after "but". For the same reason it does not find, and does not say so, what was
 * started by a process in the middle of the tree that has already ended.
 */
export async function killTree(pid: number): Promise<void> {
  try {
    if (WINDOWS) await killTreeOnWindows(pid);
    else await killTreeOnPosix(pid);
  } catch (error) {
    if (error instanceof EndedByItself) throw error;
    killOne(pid);
    const reason = String((error as { code?: unknown }).code);
    throw new Error(`its child processes may still be running (${WINDOWS ? "taskkill" : "ps"}: ${reason})`, {
      cause: error,
    });
  }
}

class EndedByItself extends Error {
  constructor() {
    super("it ended by itself at that moment, and what it had started may still be running");
  }
}

async function killTreeOnWindows(pid: number): Promise<void> {
  const taskkill = join(process.env["SystemRoot"] ?? String.raw`C:\Windows`, "System32", "taskkill.exe");
  try {
    await promisify(execFile)(taskkill, ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true,
      timeout: KILL_TIMEOUT_MS,
    });
  } catch (error) {
    const { code, stdout = "", stderr = "" } = error as { code?: unknown; stdout?: string; stderr?: string };
    if (code === 128) throw new EndedByItself();
    if (code !== 255 || !(await areGone([pid, ...idsIn(`${stdout} ${stderr}`)], 20))) throw error;
  }
}

/** `process.kill` takes 0 and negative numbers for whole groups of processes, among them our own. */
const isProcessId = (id: number | undefined): id is number => id !== undefined && id > 0;

/**
 * The processes that `taskkill` names. It answers 255 also if one of them ended by itself in the meantime, for example a shell whose
 * program was just killed. Its text is in the language of the system, but the ids can be read. Our own is there as the parent.
 */
export function idsIn(output: string): number[] {
  return [...new Set((output.match(/\d+/g) ?? []).map(Number))].filter(
    (pid) => isProcessId(pid) && pid !== process.pid,
  );
}

/** Asks up to `tries` times more, because a process needs a moment to end. */
export async function areGone(pids: number[], tries: number): Promise<boolean> {
  const left = pids.filter(isAlive);
  if (left.length === 0 || tries === 0) return left.length === 0;
  await sleep(50);
  return areGone(left, tries - 1);
}

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    // Without the right to touch it, it is there.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function killTreeOnPosix(pid: number): Promise<void> {
  const { stdout } = await promisify(execFile)("ps", ["-A", "-o", "pid=,ppid="], {
    timeout: KILL_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  const tree = processTree(stdout, pid);
  if (tree.length === 0) throw new EndedByItself();
  for (const one of tree) killOne(one);
}

/** The process and all below it, from lines with the ids of a process and of its parent. Parents come first. Empty if it is not there. */
export function processTree(lines: string, root: number): number[] {
  // An empty line would be the process 0.
  const rows = lines
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid]) => isProcessId(pid));
  const tree = rows.some(([pid]) => pid === root) ? [root] : [];
  // The list grows while it is read, until the last ones have no children.
  for (const parent of tree) {
    for (const [pid, ppid] of rows) {
      if (ppid === parent && pid !== undefined && !tree.includes(pid)) tree.push(pid);
    }
  }
  return tree;
}

function killOne(pid: number): void {
  if (!isProcessId(pid)) throw new RangeError(`Not the id of a process: ${pid}`);
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export interface ProgramLimits {
  timeoutMs: number;
  /** For `stdout` and `stderr` together. */
  maxOutputBytes: number;
  signal?: AbortSignal | undefined;
}

export interface ProgramEnd {
  /** `exit` if the program ended by itself, otherwise what stopped it. */
  reason: "exit" | "timeout" | "output_limit" | "aborted";
  exitCode: number | null;
  killedBy: NodeJS.Signals | null;
  /** As the program wrote it: not redacted. */
  stdout: string;
  stderr: string;
  /** Until the program ended, without the wait for its pipes. */
  latencyMs: number;
  /** Why child processes may still be running. */
  killProblem: string | null;
}

/** Runs a program without a shell. A program that cannot be started is a `ConfigError`; every other end is a result. */
export function runProgram(program: PreparedProgram, args: string[], limits: ProgramLimits): Promise<ProgramEnd> {
  const { timeoutMs, maxOutputBytes, signal } = limits;
  return new Promise((answer, fail) => {
    const startedAt = performance.now();
    const end: ProgramEnd = {
      reason: "exit",
      exitCode: null,
      killedBy: null,
      stdout: "",
      stderr: "",
      latencyMs: 0,
      killProblem: null,
    };
    if (signal?.aborted) {
      answer({ ...end, reason: "aborted" });
      return;
    }

    let child: ChildProcess;
    try {
      child = execFile(program.file, args, {
        cwd: program.cwd,
        env: program.env,
        shell: false,
        windowsHide: true,
        encoding: "buffer",
        timeout: timeoutMs + SECOND_LINE_MS,
        killSignal: "SIGKILL",
        maxBuffer: 2 * maxOutputBytes + 1024 * 1024,
      });
    } catch (error) {
      fail(cannotStart(program.file, error));
      return;
    }

    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    let bytes = 0;
    let exited = false;
    let finished = false;
    let killing: Promise<void> = Promise.resolve();
    let grace: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    const abort = () => stop("aborted");
    signal?.addEventListener("abort", abort, { once: true });

    function finish(): void {
      if (finished) return;
      finished = true;
      cleanUp();
      // A detached child can hold the pipes open, and they would keep our process alive.
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (!exited) {
        end.latencyMs = performance.now() - startedAt;
        child.unref();
      }
      void killing.then(() => answer({ ...end, stdout: textOf(output.stdout), stderr: textOf(output.stderr) }));
    }

    function cleanUp(): void {
      clearTimeout(timer);
      clearTimeout(grace);
      signal?.removeEventListener("abort", abort);
    }

    function finishSoon(): void {
      // Not at once: if our process was busy all the time, what is in the pipes is read only after the timers.
      if (!finished) grace ??= setTimeout(() => setImmediate(finish), GRACE_MS);
    }

    function stop(reason: ProgramEnd["reason"]): void {
      if (finished || end.reason !== "exit" || child.pid === undefined) return;
      end.reason = reason;
      if (exited) {
        finish();
        return;
      }
      // Without a reader the program waits. More output would reach the limit of `execFile`, which kills only the parent.
      child.stdout?.pause();
      child.stderr?.pause();
      killing = killTree(child.pid)
        .catch((error: Error) => {
          end.killProblem = error.message;
        })
        .finally(finishSoon);
    }

    for (const name of ["stdout", "stderr"] as const) {
      child[name]?.on("data", (chunk: Buffer) => {
        if (end.reason !== "exit") return;
        bytes += chunk.length;
        if (bytes > maxOutputBytes) stop("output_limit");
        else output[name].push(chunk);
      });
    }
    child.on("error", (error) => {
      if (child.pid !== undefined) return;
      cleanUp();
      fail(cannotStart(program.file, error));
    });
    child.on("exit", (exitCode, killedBy) => {
      exited = true;
      Object.assign(end, { exitCode, killedBy, latencyMs: performance.now() - startedAt });
      // From here on it is not a timeout any more, however long a child holds the pipes.
      clearTimeout(timer);
      if (end.reason === "exit") finishSoon();
      else finish();
    });
    child.on("close", finish);
    // A program that reads its input would wait for it until the timeout.
    child.stdin?.end();
  });
}

/** Without a byte order mark, which JSON.parse does not accept. */
function textOf(chunks: Buffer[]): string {
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Only the code: the message of Node can quote an argument. */
function cannotStart(file: string, error: unknown): ConfigError {
  return new ConfigError(`Cannot start ${normalizePath(file)}: ${(error as NodeJS.ErrnoException).code}`);
}
