import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { HTTPException } from "hono/http-exception";
import { getMimeType } from "hono/utils/mime";

export interface WebFile {
  body: Uint8Array<ArrayBuffer>;
  type: string;
}

/**
 * The file of the built UI for the path of a URL. A path that is no file gets `index.html`, because the UI has routes of its own,
 * but not below `/assets/`: a tab from before a new build would get a page where it wants a script. What lies outside of
 * `webRoot`, also behind a link, is refused.
 */
export async function webFile(webRoot: string, urlPath: string): Promise<WebFile> {
  const index = await realFile(join(webRoot, "index.html"));
  if (index === null) {
    throw new HTTPException(503, {
      message: "The web UI is not built, so there is nothing to show. The API is under /api/",
    });
  }
  const root = await realpath(webRoot);
  const wanted = resolve(root, `.${decoded(urlPath)}`);
  const found = isInside(root, wanted) ? await realFile(wanted) : null;
  const assets = join(root, "assets");
  if (found === null && wanted !== assets && isInside(assets, wanted)) {
    throw new HTTPException(404, { message: "The web UI has no such file. Reload the page if the UI was built again" });
  }
  const file = isInside(root, wanted) ? (found ?? index) : null;
  if (file === null || !isInside(root, file))
    throw new HTTPException(403, { message: "This path leads out of the web UI" });
  return { body: await readFile(file), type: getMimeType(file) ?? "application/octet-stream" };
}

function decoded(urlPath: string): string {
  try {
    return decodeURIComponent(urlPath);
  } catch {
    throw new HTTPException(400, { message: "The path is not encoded correctly" });
  }
}

/** What the file system says about a path that is no file. One of the UI can also be too long for it or have a `\0`. */
const NOT_THERE = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG", "EINVAL", "ERR_INVALID_ARG_VALUE"]);

/** Without links. `null` if it is no file. */
async function realFile(path: string): Promise<string | null> {
  try {
    const real = await realpath(path);
    return (await stat(real)).isFile() ? real : null;
  } catch (error) {
    if (NOT_THERE.has((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

function isInside(root: string, path: string): boolean {
  const way = relative(root, path);
  return way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}
