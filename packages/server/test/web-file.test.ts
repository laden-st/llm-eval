import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { ask, forAll, newStore, serve, tempFolder } from "./helpers.ts";

const PAGE = "<!doctype html><title>ui</title>";
const SECRET = "not for the browser";

/** `dist` with a page and a script, and a secret beside it and behind a link. */
function builtUi(t: TestContext): string {
  const folder = tempFolder(t);
  const dist = join(folder, "dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  mkdirSync(join(folder, "outside"));
  mkdirSync(join(folder, "dist-old"));
  writeFileSync(join(dist, "index.html"), PAGE);
  writeFileSync(join(dist, "assets", "app-1a2b.js"), "export {};");
  writeFileSync(join(dist, "assets", "style.css"), "body {}");
  writeFileSync(join(dist, "assets", "with space.svg"), "<svg/>");
  writeFileSync(join(dist, "data.unknown"), "?");
  for (const place of ["", "outside", "dist-old"]) writeFileSync(join(folder, place, "secret.txt"), SECRET);
  // A junction needs no rights on Windows. Elsewhere the type is ignored.
  symlinkSync(join(folder, "outside"), join(dist, "link"), "junction");
  return dist;
}

test("files have their type, and every other path is the page of the UI", async (t) => {
  const { url } = await serve(t, { db: newStore(t).db, webRoot: builtUi(t) });
  const files: [string, string, string][] = [
    ["/", "text/html; charset=utf-8", PAGE],
    ["/index.html", "text/html; charset=utf-8", PAGE],
    ["/assets/app-1a2b.js", "text/javascript; charset=utf-8", "export {};"],
    ["/assets/app-1a2b.js?v=1", "text/javascript; charset=utf-8", "export {};"],
    ["/assets/style.css", "text/css; charset=utf-8", "body {}"],
    ["/assets/with%20space.svg", "image/svg+xml; charset=utf-8", "<svg/>"],
    ["/data.unknown", "application/octet-stream", "?"],
    ["/runs/1", "text/html; charset=utf-8", PAGE],
    ["/runs/1/cases/src%2Fauth%2Flogin.ts", "text/html; charset=utf-8", PAGE],
    ["/assets", "text/html; charset=utf-8", PAGE],
    ["/apis", "text/html; charset=utf-8", PAGE],
    [`/${"long".repeat(500)}`, "text/html; charset=utf-8", PAGE],
    ["/zero%00byte", "text/html; charset=utf-8", PAGE],
    ["/con", "text/html; charset=utf-8", PAGE],
    ["/nul", "text/html; charset=utf-8", PAGE],
  ];
  await forAll(files, async ([path, type, body]) => {
    const answer = await ask(url, path);
    assert.deepEqual([answer.status, answer.headers["content-type"], answer.body], [200, type, body], path);
    assert.equal(answer.headers["cache-control"], "no-cache", path);
    assert.match(String(answer.headers["content-security-policy"]), /script-src 'self'/, path);
  });
  const unknown = await ask(url, "/api/unknown");
  assert.deepEqual([unknown.status, unknown.headers["content-type"]], [404, "application/json"]);
});

test("a missing file below /assets/ is 404 and not the page of the UI", async (t) => {
  const { url } = await serve(t, { db: newStore(t).db, webRoot: builtUi(t) });
  const missing = ["/assets/missing.js", "/assets/app-old.js?v=1", "/assets/deep/x.css", "/assets/..%2fassets%2fx.js"];
  await forAll(missing, async (path) => {
    const answer = await ask(url, path);
    assert.deepEqual([answer.status, answer.headers["content-type"]], [404, "application/json"], path);
    assert.match(answer.body, /has no such file/, path);
  });
  assert.equal((await ask(url, "/assets-of-mine/x.js")).status, 200, "another folder is a route of the UI");
});

test("no path leads out of the folder of the UI", async (t) => {
  const { url } = await serve(t, { db: newStore(t).db, webRoot: builtUi(t) });
  const refused: [string, number][] = [
    ["/%2e%2e/secret.txt", 400],
    ["/assets/%2E%2E/%2e%2e/secret.txt", 400],
    ["/.%2e/secret.txt", 400],
    ["/..\\secret.txt", 400],
    ["/%zz", 400],
    ["/%ff", 400],
    ["/..%2fsecret.txt", 403],
    ["/..%2Fdist-old%2Fsecret.txt", 403],
    ["/assets/..%2f..%2fsecret.txt", 403],
    ["/..%2f", 403],
    ["/link/secret.txt", 403],
  ];
  // Elsewhere, a backslash is a letter like any other, and there is no such file.
  if (process.platform === "win32") refused.push(["/..%5csecret.txt", 403], ["/assets%5c..%5c..%5csecret.txt", 403]);
  await forAll(refused, async ([path, status]) => {
    const answer = await ask(url, path);
    assert.equal(answer.status, status, `${path}: ${answer.body}`);
    assert.ok(!answer.body.includes(SECRET), path);
  });
  // Tidied up before we see it, as a browser does, so it stays inside.
  await forAll(
    ["/../secret.txt", "/assets/../../secret.txt", "//secret.txt", "/%252e%252e/secret.txt"],
    async (path) => {
      const answer = await ask(url, path);
      assert.deepEqual([answer.status, answer.body], [200, PAGE], path);
    },
  );
});

test("without a built UI, a page is 503 and says why, and the API works", async (t) => {
  const webRoot = builtUi(t);
  const { url } = await serve(t, { db: newStore(t).db, webRoot });
  assert.equal((await ask(url, "/")).status, 200);
  rmSync(join(webRoot, "index.html"));
  const missing = await serve(t, { db: newStore(t).db });
  const paths = ["/", "/index.html", "/runs/1", "/assets/app-1a2b.js", "/..%2fsecret.txt"];
  await forAll([url, missing.url], async (place) => {
    await forAll(paths, async (path) => {
      const answer = await ask(place, path);
      assert.equal(answer.status, 503, path);
      assert.equal(answer.headers["content-type"], "application/json", path);
      assert.match(answer.body, /The web UI is not built/, path);
    });
    assert.equal((await ask(place, "/api/runs")).body, "[]");
  });
});
