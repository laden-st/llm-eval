import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";

const CORE = resolve(import.meta.dirname, "..");
const ROOT = resolve(CORE, "../..");

/** The list under "Forbidden packages" in docs/DECISIONS.md. */
const FORBIDDEN = [
  "vitest",
  "jest",
  "eslint",
  "prettier",
  "better-sqlite3",
  "prisma",
  "drizzle-orm",
  "react",
  "next",
  "@modelcontextprotocol/sdk",
];

function importsOf(source: string): string[] {
  const pattern = /\b(?:from|import|require)\s*\(?\s*["'`]([^"'`]+)["'`]/g;
  return [...source.matchAll(pattern)].map((match) => match[1] ?? "");
}

function allowedInCore(file: string, specifier: string): boolean {
  if (specifier.startsWith(".")) return !relative(CORE, resolve(dirname(file), specifier)).startsWith("..");
  return !specifier.startsWith("@llm-eval/");
}

test("core imports none of the other packages", () => {
  const src = join(CORE, "src");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts"));
  const imports = files.flatMap((name) => {
    const file = join(src, name);
    return importsOf(readFileSync(file, "utf8")).map((specifier) => ({ file, specifier }));
  });
  assert.ok(
    imports.some(({ specifier }) => specifier === "zod"),
    "the search finds imports",
  );
  assert.deepEqual(
    imports.filter(({ file, specifier }) => !allowedInCore(file, specifier)),
    [],
  );
  assert.deepEqual(
    dependenciesOf(join(CORE, "package.json")).filter((name) => name.startsWith("@llm-eval/")),
    [],
  );
});

test("the check above sees every form of an import", () => {
  const file = join(CORE, "src", "x.ts");
  const forms = [
    'import { a } from "@llm-eval/server";',
    "import type { A } from '@llm-eval/web';",
    'import "@llm-eval/cli";',
    'export * from "../../server/src/index.ts";',
    'const x = await import("../../cli/src/index.ts");',
  ];
  for (const form of forms) {
    const [specifier] = importsOf(form);
    assert.ok(specifier !== undefined && !allowedInCore(file, specifier), form);
  }
  assert.ok(allowedInCore(file, "./db/open.ts"));
  assert.ok(!allowedInCore(file, "../../web/src/main.tsx"));
});

function dependenciesOf(manifest: string): string[] {
  const parsed = JSON.parse(readFileSync(manifest, "utf8")) as Record<string, Record<string, string> | undefined>;
  const fields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
  // `"x": "npm:react@19"` installs react under another name.
  return fields.flatMap((field) =>
    Object.entries(parsed[field] ?? {}).flatMap(([name, version]) => [
      name,
      /^npm:(.+?)(?:@[^/]*)?$/.exec(version)?.[1] ?? name,
    ]),
  );
}

test("cli needs only our own packages", () => {
  const names = dependenciesOf(join(ROOT, "packages", "cli", "package.json"));
  assert.ok(names.includes("@llm-eval/core"));
  assert.deepEqual(
    names.filter((name) => !["@llm-eval/core", "@llm-eval/server"].includes(name)),
    [],
  );
});

test("server needs only core and hono, and imports nothing else", () => {
  const manifest = join(ROOT, "packages", "server", "package.json");
  const allowed = ["@hono/node-server", "@llm-eval/core", "hono"];
  assert.deepEqual([...new Set(dependenciesOf(manifest))], allowed);
  // A release candidate is no version to depend on.
  const { dependencies } = JSON.parse(readFileSync(manifest, "utf8")) as { dependencies: Record<string, string> };
  for (const name of ["@hono/node-server", "hono"]) assert.match(dependencies[name] ?? "", /^\^\d+\.\d+\.\d+$/, name);

  const src = join(ROOT, "packages", "server", "src");
  const names = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts"));
  const imports = names.flatMap((name) => importsOf(readFileSync(join(src, name), "utf8")));
  assert.ok(imports.includes("hono"), "the search finds imports");
  const isAllowed = (specifier: string) =>
    /^\.\/[^/]+\.ts$/.test(specifier) ||
    specifier.startsWith("node:") ||
    allowed.some((name) => specifier === name || (name !== "@llm-eval/core" && specifier.startsWith(`${name}/`)));
  assert.deepEqual(
    imports.filter((specifier) => !isAllowed(specifier)),
    [],
  );
});

test("web takes only types from server, and nothing of Node, React or Solid 1", () => {
  const manifest = join(ROOT, "packages", "web", "package.json");
  const { dependencies } = JSON.parse(readFileSync(manifest, "utf8")) as { dependencies: Record<string, string> };
  assert.deepEqual(Object.keys(dependencies), ["@solidjs/web", "hono", "solid-js", "uplot"]);
  assert.deepEqual(
    [...new Set(dependenciesOf(manifest))].filter((name) => name.startsWith("@llm-eval/")),
    ["@llm-eval/server"],
  );

  const src = join(ROOT, "packages", "web", "src");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((name) => /\.tsx?$/.test(name));
  assert.ok(files.includes("main.tsx"));
  const packages = new Set(["@solidjs/web", "hono/client", "solid-js", "uplot"]);
  for (const name of files) {
    const source = readFileSync(join(src, name), "utf8");
    // Without the imports of types, which are not in the bundle.
    const imports = importsOf(source.replaceAll(/\bimport type\b[^;]*;/g, ""));
    const others = imports.filter((one) => !one.startsWith("./") && !one.startsWith("../") && !packages.has(one));
    assert.deepEqual(others, [], name);
    assert.ok(!imports.some((one) => one.startsWith("../../")), `${name} stays in its folder`);
    // An answer of a model is only ever text, and the CSP has no inline styles.
    assert.doesNotMatch(
      source,
      /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|\bstyle=/,
      name,
    );
  }
});

test("the forbidden packages are in no package.json", () => {
  const packages = readdirSync(join(ROOT, "packages")).map((name) => join(ROOT, "packages", name, "package.json"));
  const manifests = [join(ROOT, "package.json"), ...packages.filter((file) => existsSync(file))];
  for (const name of ["core", "cli", "server", "web"])
    assert.ok(manifests.includes(join(ROOT, "packages", name, "package.json")), name);
  for (const manifest of manifests) {
    const found = dependenciesOf(manifest).filter((name) => FORBIDDEN.includes(name));
    assert.deepEqual(found, [], relative(ROOT, manifest));
  }
  const decisions = readFileSync(join(ROOT, "docs", "DECISIONS.md"), "utf8");
  for (const name of FORBIDDEN) assert.ok(decisions.includes(`\`${name}\``), `${name} is in DECISIONS.md`);
});
