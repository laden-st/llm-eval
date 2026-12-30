import type { DatabaseSync } from "node:sqlite";

import {
  apiKeyNames,
  compareSides,
  createRedactor,
  listRuns,
  overviewOf,
  readAttempts,
  readRun,
  redactDeep,
} from "@llm-eval/core";
import type { Env, Redact, RunInfo, RunSummary, StoredRun } from "@llm-eval/core";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";

import type { Changes } from "./changes.ts";
import { webFile } from "./web-file.ts";

export interface AppOptions {
  db: DatabaseSync;
  /** Where the values of secrets are taken from, so that they can be redacted. */
  env: Env;
  /** The port that the server really has: `Host` and `Origin` must name it. */
  port: number;
  /** The folder with the built UI. */
  webRoot: string;
  changes: Changes;
  /** Gets every error that nobody expected. The client only learns that there was one. */
  onError(error: unknown): void;
}

/** A run in the list. The cases are left out of its summary, because they would be most of the answer. */
export interface ListedRun {
  run: RunInfo;
  /** The number of its cases, also of those that have not run yet. */
  cases: number;
  summary: Omit<RunSummary, "cases">;
}

/**
 * The type of the routes, for `hc<AppType>()` of `hono/client`. An answer that is not 200 is `{ error: string }`. The client puts
 * parameters into the path as they are, so `caseId` needs `encodeURIComponent()` first.
 */
export type AppType = ReturnType<typeof createApp>;

/** Keeps the form of a value, except for a number that is itself a secret: it becomes a text. */
function redacted<T>(redact: Redact, value: T): T {
  return redactDeep(redact, value) as T;
}

export function createApp({ db, env, port, webRoot, changes, onError }: AppOptions) {
  // Through `URL`, because a browser leaves out port 80.
  const own = ["127.0.0.1", "localhost", "[::1]"].map((name) => new URL(`http://${name}:${port}`));
  const hosts = new Set(own.map(({ host }) => host));
  const origins = new Set(own.map(({ origin }) => origin));

  /** Again, although the database is redacted: a variable can have got its value after the run was stored (D18). */
  const redactorFor = (runs: RunInfo[]): Redact =>
    createRedactor(
      env,
      runs.flatMap(({ target, graders }) => apiKeyNames({ targets: [target], graders })),
    );

  const storedRun = (name: string, id: string | undefined): StoredRun => {
    if (id === undefined || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) {
      throw new HTTPException(400, { message: `${name} must be the id of a run, a whole number from 1` });
    }
    const run = readRun(db, Number(id));
    if (run === null) throw new HTTPException(404, { message: `There is no run ${id}` });
    return run;
  };

  // A finished run never changes. Reading 200 runs of 300 attempts takes about a second, and the UI asks after each change.
  const finished = new Map<number, ListedRun>();
  const listed = (info: RunInfo): ListedRun[] => {
    const known = finished.get(info.id);
    // SQLite gives the id of a deleted run to the next one.
    if (known?.run.startedAt === info.startedAt && known.run.finishedAt === info.finishedAt) {
      return [{ ...known, run: info }];
    }
    const stored = readRun(db, info.id);
    if (stored === null) return [];
    const { run, summary } = overviewOf(stored);
    const { cases, ...rest } = summary;
    const one = { run, cases: cases.length, summary: rest };
    if (run.status !== "running") finished.set(run.id, one);
    return [one];
  };

  const app = new Hono();
  app.use("/api/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });
  app.use(async (c, next) => {
    // Against DNS rebinding: the page of another site can reach this port under the name of that site.
    if (!hosts.has(c.req.header("Host") ?? "")) throw new HTTPException(403, { message: "Unknown Host" });
    const origin = c.req.header("Origin");
    if (origin !== undefined && !origins.has(origin)) throw new HTTPException(403, { message: "Foreign Origin" });
    if (c.req.method !== "GET") return c.json({ error: "Only GET: the server only reads" }, 405, { Allow: "GET" });
    return next();
  });
  app.use("/api/*", (c, next) => {
    // A browser sends no `Origin` for `<img>` or `no-cors`. The other site could not read the answer, but could keep us busy.
    const site = c.req.header("Sec-Fetch-Site") ?? "none";
    if (site !== "same-origin" && site !== "none") throw new HTTPException(403, { message: "Foreign site" });
    return next();
  });
  app.onError((error, c) => {
    if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
    onError(error);
    return c.json({ error: "Unexpected error. The terminal of llm-eval serve says more" }, 500);
  });

  const routes = app
    .get("/api/runs", (c) => {
      const runs = listRuns(db).flatMap(listed);
      return c.json(redacted(redactorFor(runs.map(({ run }) => run)), runs));
    })
    .get("/api/runs/:id", (c) => {
      const run = storedRun(":id", c.req.param("id"));
      return c.json(redacted(redactorFor([run]), overviewOf(run)));
    })
    .get("/api/runs/:id/cases/:caseId", (c) => {
      const stored = storedRun(":id", c.req.param("id"));
      const redact = redactorFor([stored]);
      const wanted = c.req.param("caseId");
      // The other answers show the ids redacted, so a client knows them only in this form.
      const found = stored.cases.find(({ caseId }) => redact(caseId) === wanted);
      if (!found) throw new HTTPException(404, { message: `Run ${stored.id} has no such case` });
      const { cases: _cases, ...run } = stored;
      const { caseId } = found;
      return c.json(redacted(redact, { run, caseId, attempts: readAttempts(db, stored.id, caseId) }));
    })
    .get("/api/compare", (c) => {
      const a = storedRun("a", c.req.query("a"));
      const b = storedRun("b", c.req.query("b"));
      return c.json(redacted(redactorFor([a, b]), compareSides(a, b)));
    })
    .get("/api/events", (c) =>
      streamSSE(c, async (stream) => {
        // A client that has already gone is no error. Hono 5.0.6 takes care of that itself, both here and in `write()`.
        const unsubscribe = changes.subscribe((version) => {
          stream.writeSSE({ event: "change", data: String(version) }).catch(() => {});
        });
        if (!stream.aborted) await new Promise<void>((resolve) => stream.onAbort(resolve));
        unsubscribe();
      }),
    );

  app.get("*", async (c) => {
    if (/^\/api(?:\/|$)/.test(c.req.path)) throw new HTTPException(404, { message: "There is no such route" });
    const { body, type } = await webFile(webRoot, new URL(c.req.url).pathname);
    return c.body(body, 200, { "Content-Type": type, "Cache-Control": "no-cache" });
  });
  return routes;
}
