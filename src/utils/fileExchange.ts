import fs from "fs/promises";
import path from "path";
import crypto from "crypto";
import { getSessionContext } from "./sessionContext.js";

/**
 * A folder the connector shares with its caller (CLIO_FILES_DIR), for moving
 * documents between Clio and an agent that runs on another machine or in
 * another container. The host mounts the same directory at the same path on
 * both sides, so a path one side returns is a path the other side can open.
 *
 * Layout: <root>/<scope>/<UTC stamp>-<random>/<file>. The scope is one per
 * caller (the host sets SessionContext.filesScope, e.g. one per task), and
 * every request gets its own fresh folder, so callers working at the same time
 * never share or overwrite a file. Clean-up of old folders is the host's job.
 */

/** The shared folder's root, or null when file exchange is off (CLIO_FILES_DIR unset). */
export function filesRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env.CLIO_FILES_DIR?.trim();
  return v ? path.resolve(v) : null;
}

/** Largest document download_document saves (CLIO_FILES_MAX_BYTES, default 100 MB). */
export function maxDownloadBytes(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.CLIO_FILES_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? n : 100 * 1024 * 1024;
}

const SCOPE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The caller's own folder under the root: the host's filesScope, or "local" without one. */
export function scopeDir(root: string): string {
  const scope = getSessionContext()?.filesScope;
  return path.join(root, scope && SCOPE_RE.test(scope) ? scope : "local");
}

/** Creates and returns a new, empty folder for one request. */
export async function newRequestFolder(root: string, now: Date = new Date()): Promise<string> {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const dir = path.join(scopeDir(root), `${stamp}-${crypto.randomBytes(6).toString("hex")}`);
  await fs.mkdir(dir, { recursive: true, mode: 0o770 });
  return dir;
}

function inside(child: string, parent: string): boolean {
  return child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

/**
 * The file upload_document should read. With file exchange on, it must be a
 * regular file inside the caller's own scope folder (after resolving symlinks),
 * so one caller can't upload another's files or the connector's own. Without
 * it, the path is used as given (a desktop user uploading a local file).
 */
export async function resolveUploadFile(filePath: string): Promise<string> {
  const root = filesRoot();
  if (!root) return filePath;
  const scope = scopeDir(root);
  if (!path.isAbsolute(filePath)) {
    throw new Error(`file_path must be an absolute path inside ${scope} (get_upload_folder gives you a folder there)`);
  }
  let real: string;
  try {
    real = await fs.realpath(filePath);
  } catch {
    throw new Error(`file_path not found: put the file in a folder from get_upload_folder first`);
  }
  const realScope = await fs.realpath(scope).catch(() => scope);
  if (!inside(real, realScope)) {
    throw new Error(`file_path must be inside ${scope} (get_upload_folder gives you a folder there)`);
  }
  if (!(await fs.stat(real)).isFile()) throw new Error("file_path is not a regular file");
  return real;
}

/** A local file name for a Clio document name: no path separators or control characters, at most 200 bytes. */
export function safeFileName(name: string | null | undefined, fallback: string): string {
  let n = (name ?? "").normalize("NFC").replace(/[/\\]/g, "_").replace(/[\x00-\x1f\x7f]/g, "").trim().replace(/^\.+/, "");
  if (!n) n = fallback;
  if (Buffer.byteLength(n) <= 200) return n;
  const ext = path.extname(n);
  const keepExt = ext.length > 0 && Buffer.byteLength(ext) <= 16 ? ext : "";
  let stem = n.slice(0, n.length - keepExt.length);
  while (Buffer.byteLength(stem + keepExt) > 200) stem = stem.slice(0, -1);
  return stem + keepExt;
}
