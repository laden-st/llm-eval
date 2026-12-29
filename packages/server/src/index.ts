import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { getRequestListener } from "@hono/node-server";

import { createApp } from "./app.ts";
import type { AppOptions } from "./app.ts";
import { watchChanges } from "./changes.ts";

export type { AppType, ListedRun } from "./app.ts";

const WEB_ROOT = join(import.meta.dirname, "..", "..", "web", "dist");
const LOOK_EVERY_MS = 500;

const SECURITY_HEADERS = {
  "Content-Security-Policy": [
    "default-src 'none'",
    ...["script-src", "style-src", "img-src", "font-src", "connect-src"].map((name) => `${name} 'self'`),
    ...["base-uri", "form-action", "frame-ancestors"].map((name) => `${name} 'none'`),
  ].join("; "),
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

export interface ServerOptions extends Pick<AppOptions, "db" | "env" | "onError"> {
  /** 0 takes any free one. */
  port: number;
  /** The built UI, by default that of `packages/web`. */
  webRoot?: string;
}

export interface RunningServer {
  url: string;
  /** Ends all connections, also the open event streams. The database stays open, but is not used any more. */
  close(): Promise<void>;
}

/** Serves the API and the UI on 127.0.0.1. From then on, `db` refuses to write. Throws if the port cannot be used. */
export async function startServer({
  db,
  env,
  onError,
  port,
  webRoot = WEB_ROOT,
}: ServerOptions): Promise<RunningServer> {
  const server = createServer();
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const { port: actual } = server.address() as AddressInfo;
  db.exec("PRAGMA query_only = ON");

  const changes = watchChanges(db, LOOK_EVERY_MS, onError);
  const app = createApp({ db, env, port: actual, webRoot, changes, onError });
  const answer = getRequestListener(app.fetch, { overrideGlobalObjects: false });
  server.on("request", (request, response) => {
    // Here and not in the app: the adapter answers some broken requests by itself.
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);
    void answer(request, response);
  });

  return {
    url: `http://127.0.0.1:${actual}/`,
    async close() {
      changes.stop();
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
