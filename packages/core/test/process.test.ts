import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { DEFAULT_INHERITED_ENV_VARS } from "@modelcontextprotocol/client/stdio";

import {
  areGone,
  childEnv,
  idsIn,
  killTree,
  prepareProgram,
  processTree,
  programFile,
  runProgram,
} from "../src/process.ts";
import type { PreparedProgram, ProgramLimits } from "../src/process.ts";
import { cleanUp, folderWith, hideKillTools, tempFolder } from "./helpers.ts";

const WINDOWS = process.platform === "win32";
const env = childEnv(process.env, [], []);
const limits: ProgramLimits = { timeoutMs: 20_000, maxOutputBytes: 1_000_000 };

function script(t: TestContext, source: string): PreparedProgram {
  return { file: process.execPath, cwd: folderWith(t, { "main.mjs": source }), env };
}

const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

async function until(happened: () => boolean, tries: number): Promise<void> {
  if (happened() || tries === 0) return;
  await sleep(50);
  await until(happened, tries - 1);
}

/** Kills it too, so that a failing test leaves nothing behind. */
async function isGone(pid: number): Promise<boolean> {
  await until(() => !isAlive(pid), 40);
  const gone = !isAlive(pid);
  if (!gone) process.kill(pid, "SIGKILL");
  return gone;
}

async function pidIn(file: string): Promise<number> {
  await until(() => existsSync(file) && readFileSync(file, "utf8").endsWith("\n"), 200);
  return Number(readFileSync(file, "utf8"));
}

test("arguments arrive as they are, without a shell, and both outputs are read", async (t) => {
  const program = script(
    t,
    "console.log(JSON.stringify(process.argv.slice(2))); console.error('x'); process.exitCode = 3;",
  );
  const args = ["main.mjs", "; echo PWNED", 'a "b" & c', "%PATH%", "$HOME", "", "ü\n"];
  const end = await runProgram(program, args, limits);
  assert.deepEqual(JSON.parse(end.stdout), args.slice(1));
  assert.deepEqual([end.reason, end.exitCode, end.stderr], ["exit", 3, "x\n"]);
});

test("a program that waits for its input gets the end of it", async (t) => {
  const program = script(t, "for await (const _ of process.stdin); console.log('end');");
  assert.equal((await runProgram(program, ["main.mjs"], limits)).stdout, "end\n");
});

/**
 * A shell that starts Node, which writes its pid and stays. With Node as the parent this would prove nothing: there the
 * grandchild ends together with its parent.
 */
function behindShell(t: TestContext, source: string): { program: PreparedProgram; args: string[]; pidFile: string } {
  const cwd = folderWith(t, {
    "grandchild.mjs": `import { writeFileSync } from "node:fs"; writeFileSync("pid", process.pid + "\\n"); ${source}`,
  });
  const PATH = [dirname(process.execPath), env["PATH"]].join(delimiter);
  // `; true`, because a shell replaces itself with its last command.
  const args = WINDOWS ? ["/d", "/c", "node grandchild.mjs"] : ["-c", "node grandchild.mjs; true"];
  const file = programFile(WINDOWS ? "cmd" : "sh", cwd, env);
  return { program: { file, cwd, env: { ...env, PATH } }, args, pidFile: join(cwd, "pid") };
}

test("after a timeout the grandchild behind a shell is gone", async (t) => {
  const { program, args, pidFile } = behindShell(t, "setInterval(() => {}, 1000);");
  const end = await runProgram(program, args, { ...limits, timeoutMs: 1500 });
  assert.deepEqual([end.reason, end.killProblem], ["timeout", null]);
  assert.ok(end.latencyMs >= 1490 && end.latencyMs < 6000, `ended after ${end.latencyMs} ms`);
  assert.ok(await isGone(await pidIn(pidFile)));
});

test("after too much output, on stdout or stderr, the grandchild behind a shell is gone", async (t) => {
  await Promise.all(
    ["stdout", "stderr"].map(async (stream) => {
      const flood = `const more = () => process.${stream}.write("x".repeat(65536), more); more();`;
      const { program, args, pidFile } = behindShell(t, flood);
      const end = await runProgram(program, args, { ...limits, maxOutputBytes: 100_000 });
      assert.deepEqual([end.reason, end.killProblem], ["output_limit", null]);
      assert.ok(end.stdout.length + end.stderr.length <= 100_000);
      assert.ok(await isGone(await pidIn(pidFile)));
    }),
  );
});

test("an abort stops the program with its children, and one before the start starts nothing", async (t) => {
  const { program, args, pidFile } = behindShell(t, "setInterval(() => {}, 1000);");
  const controller = new AbortController();
  const running = runProgram(program, args, { ...limits, signal: controller.signal });
  const pid = await pidIn(pidFile);
  controller.abort();
  assert.equal((await running).reason, "aborted");
  assert.ok(await isGone(pid));

  const never = script(t, `import { writeFileSync } from "node:fs"; writeFileSync("started", "");`);
  assert.equal((await runProgram(never, ["main.mjs"], { ...limits, signal: controller.signal })).reason, "aborted");
  assert.ok(!existsSync(join(never.cwd, "started")));
});

test("a program that leaves its pipes to a detached child is finished within 1 s after its end", async (t) => {
  const program = script(
    t,
    `import { spawn } from "node:child_process";
     const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "inherit" });
     child.unref();
     while (Date.now() < Number(process.argv[2]));
     console.log(JSON.stringify({ pid: child.pid, endedAt: Date.now() }));`,
  );
  // It ends just before the timeout, which comes during the wait for the pipes and must not count any more.
  const timeoutMs = 2500;
  const end = await runProgram(program, ["main.mjs", String(Date.now() + timeoutMs - 250)], { ...limits, timeoutMs });
  const finishedAt = Date.now();
  const { pid, endedAt } = JSON.parse(end.stdout) as { pid: number; endedAt: number };
  try {
    assert.deepEqual([end.reason, end.exitCode], ["exit", 0]);
    assert.ok(finishedAt - endedAt < 1000, `finished ${finishedAt - endedAt} ms after the end`);
    // If the child did not hold the pipes, this test would prove nothing.
    assert.ok(finishedAt - endedAt >= 450 && isAlive(pid));
  } finally {
    process.kill(pid, "SIGKILL");
  }
});

test("the child gets the allowlist and passEnv, and no key", async (t) => {
  const all = {
    ...process.env,
    DEEPSEEK_API_KEY: "sk-test-secret-123456",
    MY_LANG: "de",
    OTHER: "x",
    MCP: "key-value-1",
  };
  const program = {
    ...script(t, "console.log(JSON.stringify(process.env));"),
    env: childEnv(all, ["MY_LANG"], ["mcp"]),
  };
  const { stdout } = await runProgram(program, ["main.mjs"], limits);
  const seen = JSON.parse(stdout) as Record<string, string>;
  assert.equal(seen["MY_LANG"], "de");
  assert.ok(Object.keys(seen).some((name) => name.toUpperCase() === "PATH"));
  for (const name of ["DEEPSEEK_API_KEY", "OTHER", "MCP"]) assert.ok(!(name in seen), name);
  assert.doesNotMatch(stdout, /sk-test|key-value/);

  assert.throws(() => childEnv(all, ["GITHUB_TOKEN"], []), /GITHUB_TOKEN can hold a secret/);
  assert.throws(() => childEnv(all, ["MCP"], ["Mcp"]), /MCP can hold a secret/);
  assert.throws(() => childEnv(all, [], ["Path"]), /apiKeyEnv: PATH is a variable that every program gets/);
  const passed = childEnv(Object.fromEntries(DEFAULT_INHERITED_ENV_VARS.map((name) => [name, "x"])), [], []);
  assert.deepEqual(Object.keys(passed), DEFAULT_INHERITED_ENV_VARS, "the MCP SDK adds nothing that is not on our list");
});

test("cwd stays inside the root, also through .., another drive and a link", (t) => {
  const outside = tempFolder(t);
  const root = tempFolder(t);
  mkdirSync(join(root, "sub"));
  mkdirSync(join(root, "..x"));
  writeFileSync(join(root, "file"), "");
  symlinkSync(outside, join(root, "link"), "junction");
  symlinkSync(join(root, "sub"), join(root, "inner"), "junction");
  const cwd = (path: string) =>
    prepareProgram({ program: "node", cwd: path, passEnv: [] }, { root, dir: join(root, "sub"), env, keyNames: [] })
      .cwd;

  assert.equal(basename(cwd("../..x")), "..x", "this name does not lead out");
  assert.equal(cwd(".."), cwd("../sub/.."));
  assert.equal(cwd("../inner"), cwd("."), "a link that stays inside is allowed");
  for (const out of ["../..", outside, "../link", `../../${basename(outside)}`]) {
    assert.throws(() => cwd(out), { name: "ConfigError", message: /leads out of .* \(--root\)/ }, out);
  }
  if (WINDOWS) assert.throws(() => cwd(String.raw`\\localhost\C$`), { name: "ConfigError" });
  assert.throws(() => cwd("nothing"), /Cannot open the folder .*: ENOENT/);
  assert.throws(() => cwd("../file"), /is not a folder/);
});

test("a cwd on another drive is refused", { skip: !WINDOWS || !existsSync("D:\\") || !existsSync("C:\\") }, (t) => {
  const root = tempFolder(t);
  const other = root.toUpperCase().startsWith("C") ? "D:\\" : "C:\\";
  const place = { root, dir: root, env, keyNames: [] };
  assert.throws(() => prepareProgram({ program: "node", cwd: other, passEnv: [] }, place), /leads out of/);
});

test("batch files are refused, and the message names the way out", (t) => {
  const cwd = folderWith(t, { "tool.cmd": "@echo PWNED", "fake.exe": "" });
  for (const program of ["tool.cmd", "x.BAT", "tool.cmd.", "tool.bat ", "./tool.cmd"]) {
    assert.throws(() => programFile(program, cwd, env), { name: "ConfigError", message: /program: node/ }, program);
  }
  assert.equal(programFile("node", cwd, env), process.execPath);
});

test("on Windows a program is found by its whole path, never in cwd first", { skip: !WINDOWS }, (t) => {
  const cwd = folderWith(t, { "tool.cmd": "@echo PWNED", "cmd.exe": "", "script.ps1": "" });
  const found = programFile("cmd", cwd, env);
  assert.match(found, /\\system32\\cmd\.exe$/i, "not the one in cwd");
  assert.equal(programFile("./cmd", cwd, env), join(cwd, "cmd.exe"));
  const PATH = cwd;
  const before = process.cwd();
  cleanUp(t, () => process.chdir(before));
  process.chdir(cwd);
  assert.throws(() => programFile("cmd", cwd, { PATH: "." }), /Cannot find/, "a relative folder in PATH is left out");
  assert.throws(() => programFile("tool", cwd, { PATH }), /tool is a batch file/);
  assert.throws(() => programFile("script.ps1", cwd, { PATH }), /must be an \.exe or \.com/);
  assert.throws(() => programFile("nothing", cwd, { PATH }), /Cannot find the program nothing/);
});

test("a program that cannot be started is a ConfigError that does not quote an argument", async (t) => {
  const cwd = folderWith(t, { "broken.exe": "this is not a program" });
  const broken = { file: join(cwd, "broken.exe"), cwd, env };
  await assert.rejects(runProgram(broken, [], limits), {
    name: "ConfigError",
    message: /^Cannot start .*broken\.exe: /,
  });
  await assert.rejects(runProgram({ ...broken, file: process.execPath }, ["secret\0text"], limits), (error: Error) => {
    assert.equal(error.name, "ConfigError");
    return !error.message.includes("secret");
  });
});

test("the tree of a process is read from the output of ps", () => {
  // As `ps -A -o pid=,ppid=` printed it on Ubuntu, with a loop added that must not hang.
  const lines =
    "      1       0\n    607       1\n    609     607\n    662     609\n    667     609\n    638     562\n    607     667\n";
  assert.deepEqual(processTree(lines, 607), [607, 609, 662, 667]);
  assert.deepEqual(processTree(lines, 638), [638]);
  assert.deepEqual(processTree(lines, 5), [], "it is not there any more");
});

test("0 and negative numbers are no process and never reach process.kill", async (t) => {
  assert.deepEqual(processTree("      0       0\n    -1       0\n      1       0\n\n", 0), []);
  assert.deepEqual(processTree("      7       0\n      0       7\n     -1       7\n      8       7\n\n", 7), [7, 8]);
  assert.deepEqual(idsIn("ERROR 0: PID 0, PID 4242"), [4242]);

  hideKillTools(t);
  const kill = t.mock.method(process, "kill", () => true);
  await Promise.all([0, -1].map((pid) => assert.rejects(killTree(pid), /^RangeError: Not the id of a process/)));
  assert.equal(kill.mock.callCount(), 0);
});

test("the processes that taskkill names have to be gone, whatever language it speaks", async (t) => {
  const says = `ERROR: The process with PID 4242 (child process of PID ${process.pid}) could not be terminated.
    Процесс с идентификатором 4343, дочерний процесс 4242, завершен.`;
  assert.deepEqual(idsIn(says), [4242, 4343]);
  const stays = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => stays.kill("SIGKILL"));
  const pid = stays.pid ?? 0;
  assert.equal(await areGone([2 ** 22 + 4, pid], 2), false);
  stays.kill("SIGKILL");
  assert.equal(await areGone([2 ** 22 + 4, pid], 40), true);
});

test("killing says when it cannot be sure: the process had ended, or its children cannot be found", async (t) => {
  await assert.rejects(killTree(2 ** 22 + 4), /^Error: it ended by itself at that moment, and what it had started may/);
  hideKillTools(t);
  const { program, args, pidFile } = behindShell(t, "setInterval(() => {}, 1000);");
  const end = await runProgram(program, args, { ...limits, timeoutMs: 1500 });
  assert.match(end.killProblem ?? "", /^its child processes may still be running \((?:taskkill|ps): ENOENT\)$/);
  assert.equal(await isGone(await pidIn(pidFile)), false, "the grandchild is really still there");
});
