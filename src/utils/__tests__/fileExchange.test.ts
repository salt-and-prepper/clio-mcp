import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { runWithSessionContext, type SessionContext } from "../sessionContext.js";
import { filesRoot, maxDownloadBytes, newRequestFolder, resolveUploadFile, safeFileName, scopeDir } from "../fileExchange.js";

function ctx(filesScope?: string): SessionContext {
  return {
    sessionId: "s",
    filesScope,
    getAccessToken: async () => "t",
    getTokens: async () => null,
    storeTokens: async () => {},
    clearTokens: async () => {},
  };
}

let root: string;
const saved = { ...process.env };

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "clio-files-")));
  process.env.CLIO_FILES_DIR = root;
});

afterEach(async () => {
  process.env = { ...saved };
  await fs.rm(root, { recursive: true, force: true });
});

describe("file exchange settings", () => {
  it("is off without CLIO_FILES_DIR", () => {
    expect(filesRoot({})).toBeNull();
    expect(filesRoot({ CLIO_FILES_DIR: "  " })).toBeNull();
    expect(filesRoot({ CLIO_FILES_DIR: "/clio-files" })).toBe("/clio-files");
  });

  it("caps downloads at 100 MB unless configured", () => {
    expect(maxDownloadBytes({})).toBe(100 * 1024 * 1024);
    expect(maxDownloadBytes({ CLIO_FILES_MAX_BYTES: "1000" })).toBe(1000);
    expect(maxDownloadBytes({ CLIO_FILES_MAX_BYTES: "nonsense" })).toBe(100 * 1024 * 1024);
  });
});

describe("scope folders", () => {
  it("uses the host's filesScope, else local; rejects unsafe scopes", async () => {
    await runWithSessionContext(ctx("issue-123e4567"), async () => {
      expect(scopeDir(root)).toBe(path.join(root, "issue-123e4567"));
    });
    await runWithSessionContext(ctx(), async () => {
      expect(scopeDir(root)).toBe(path.join(root, "local"));
    });
    for (const bad of ["../escape", "a/b", ".hidden", ""]) {
      await runWithSessionContext(ctx(bad), async () => {
        expect(scopeDir(root)).toBe(path.join(root, "local"));
      });
    }
  });

  it("creates a fresh folder per request, inside the caller's scope", async () => {
    await runWithSessionContext(ctx("issue-a"), async () => {
      const now = new Date("2026-12-19T03:15:00.123Z");
      const a = await newRequestFolder(root, now);
      const b = await newRequestFolder(root, now);
      expect(a).not.toBe(b);
      for (const dir of [a, b]) {
        expect(path.dirname(dir)).toBe(path.join(root, "issue-a"));
        expect(path.basename(dir)).toMatch(/^20261219T031500Z-[0-9a-f]{12}$/);
        expect((await fs.stat(dir)).isDirectory()).toBe(true);
        expect(await fs.readdir(dir)).toEqual([]);
      }
    });
  });
});

describe("resolveUploadFile", () => {
  it("accepts a regular file inside the caller's scope", async () => {
    await runWithSessionContext(ctx("issue-a"), async () => {
      const dir = await newRequestFolder(root);
      const file = path.join(dir, "letter.pdf");
      await fs.writeFile(file, "x");
      expect(await resolveUploadFile(file)).toBe(file);
    });
  });

  it("refuses another caller's folder, the root itself and paths outside", async () => {
    let other = "";
    await runWithSessionContext(ctx("issue-b"), async () => {
      other = path.join(await newRequestFolder(root), "theirs.pdf");
      await fs.writeFile(other, "x");
    });
    await fs.writeFile(path.join(root, "loose.pdf"), "x");
    await runWithSessionContext(ctx("issue-a"), async () => {
      await newRequestFolder(root);
      await expect(resolveUploadFile(other)).rejects.toThrow(/must be inside/);
      await expect(resolveUploadFile(path.join(root, "loose.pdf"))).rejects.toThrow(/must be inside/);
      await expect(resolveUploadFile("/etc/hostname")).rejects.toThrow(/must be inside|not found/);
      await expect(resolveUploadFile("relative/file.pdf")).rejects.toThrow(/absolute path/);
    });
  });

  it("refuses a symlink that points outside the scope", async () => {
    const secret = path.join(root, "outside.txt");
    await fs.writeFile(secret, "x");
    await runWithSessionContext(ctx("issue-a"), async () => {
      const dir = await newRequestFolder(root);
      const link = path.join(dir, "innocent.pdf");
      await fs.symlink(secret, link);
      await expect(resolveUploadFile(link)).rejects.toThrow(/must be inside/);
    });
  });

  it("refuses a directory and a missing file", async () => {
    await runWithSessionContext(ctx("issue-a"), async () => {
      const dir = await newRequestFolder(root);
      await expect(resolveUploadFile(dir)).rejects.toThrow(/not a regular file/);
      await expect(resolveUploadFile(path.join(dir, "nope.pdf"))).rejects.toThrow(/not found/);
    });
  });

  it("uses any path as given when file exchange is off", async () => {
    delete process.env.CLIO_FILES_DIR;
    expect(await resolveUploadFile("relative/file.pdf")).toBe("relative/file.pdf");
  });
});

describe("safeFileName", () => {
  it("strips separators, control characters and leading dots", () => {
    expect(safeFileName("../../etc/passwd", "f")).toBe("_.._etc_passwd");
    expect(safeFileName("a\\b/c.pdf", "f")).toBe("a_b_c.pdf");
    expect(safeFileName("bad\u0000\u001fname.pdf", "f")).toBe("badname.pdf");
    expect(safeFileName("...hidden", "f")).toBe("hidden");
  });

  it("falls back when nothing is left", () => {
    expect(safeFileName("", "document-7")).toBe("document-7");
    expect(safeFileName(null, "document-7")).toBe("document-7");
    expect(safeFileName("..", "document-7")).toBe("document-7");
  });

  it("keeps names under 200 bytes and keeps the extension", () => {
    const long = "é".repeat(300) + ".docx";
    const out = safeFileName(long, "f");
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(200);
    expect(out.endsWith(".docx")).toBe(true);
  });
});
