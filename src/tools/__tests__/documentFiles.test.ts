import { vi, describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";

const { mockClioGet, mockClioPost, mockClioPatch, mockClioDelete, mockAppendAuditLog, mockDownload } = vi.hoisted(() => ({
  mockClioGet: vi.fn(),
  mockClioPost: vi.fn(),
  mockClioPatch: vi.fn(),
  mockClioDelete: vi.fn(),
  mockAppendAuditLog: vi.fn().mockResolvedValue(undefined),
  mockDownload: vi.fn(),
}));

vi.mock("../../utils/clioClient.js", () => ({
  clioGet: mockClioGet,
  clioPost: mockClioPost,
  clioPut: vi.fn(),
  clioPatch: mockClioPatch,
  clioDelete: mockClioDelete,
  getClioBaseUrl: () => "https://ca.app.clio.com/api/v4",
  ClioApiError: class extends Error {
    constructor(public statusCode: number, message: string) { super(message); }
  },
  extractNextPageToken: () => null,
}));

vi.mock("../../utils/auditLog.js", () => ({ appendAuditLog: mockAppendAuditLog }));
vi.mock("../../export/download.js", () => ({ downloadDocument: mockDownload }));

import { registerDocumentTools } from "../documents.js";
import { runWithSessionContext, type SessionContext } from "../../utils/sessionContext.js";
import { ClioApiError } from "../../utils/clioClient.js";

const handlers: Record<string, Function> = {};
const fakeServer = { registerTool: vi.fn((name: string, _s: any, h: Function) => { handlers[name] = h; }) };

beforeAll(() => registerDocumentTools(fakeServer as any));

function asTask(scope: string, fn: () => Promise<any>) {
  const ctx: SessionContext = {
    sessionId: "s", filesScope: scope,
    getAccessToken: async () => "t", getTokens: async () => null, storeTokens: async () => {}, clearTokens: async () => {},
  };
  return runWithSessionContext(ctx, fn);
}
const json = (r: any) => JSON.parse(r.content[0].text);
const audited = () => JSON.stringify(mockAppendAuditLog.mock.calls.map(([e]) => e));

let root: string;
const savedEnv = { ...process.env };
const savedFetch = globalThis.fetch;

beforeEach(async () => {
  vi.clearAllMocks();
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "clio-files-")));
  process.env.CLIO_FILES_DIR = root;
  mockDownload.mockImplementation(async ({ destination }: { destination: string }) => {
    await fs.writeFile(destination, "PDFBYTES");
    return { bytes: 8 };
  });
});

afterEach(async () => {
  process.env = { ...savedEnv };
  globalThis.fetch = savedFetch;
  await fs.rm(root, { recursive: true, force: true });
});

describe("get_upload_folder", () => {
  it("returns a new empty folder inside the task's own folder", async () => {
    const out = await asTask("issue-a", async () => json(await handlers["get_upload_folder"]({})));
    expect(path.dirname(out.folder)).toBe(path.join(root, "issue-a"));
    expect(await fs.readdir(out.folder)).toEqual([]);
  });

  it("says so when file exchange is off", async () => {
    delete process.env.CLIO_FILES_DIR;
    const r = await handlers["get_upload_folder"]({});
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("CLIO_FILES_DIR");
  });
});

describe("download_document", () => {
  const DOC = {
    id: 7, name: "Expert report: Young/et al.pdf", content_type: "application/pdf", size: 8,
    matter: { id: 42, display_number: "00042-Young" },
    parent: { id: 518097791, type: "Folder" },
    latest_document_version: { uuid: "123e4567-e89b-12d3-a456-426614174000", size: 8 },
  };

  it("saves the latest version into a fresh folder and returns its path", async () => {
    mockClioGet.mockResolvedValue({ data: DOC });
    const out = await asTask("issue-a", async () => json(await handlers["download_document"]({ document_id: 7 })));
    expect(path.dirname(path.dirname(out.path))).toBe(path.join(root, "issue-a"));
    expect(out.file_name).toBe("Expert report: Young_et al.pdf");
    expect(await fs.readFile(out.path, "utf8")).toBe("PDFBYTES");
    expect(out).toMatchObject({ bytes: 8, document_id: 7, version_uuid: DOC.latest_document_version.uuid, content_type: "application/pdf" });
    expect(mockDownload).toHaveBeenCalledWith(expect.objectContaining({ documentId: 7, versionUuid: DOC.latest_document_version.uuid, expectedSize: 8 }));
    expect(out.preview_url).toMatch(/\/document_management\/folders\/518097791\?source=matter_documents&dms_page=matter_documents&preview=7$/);
  });

  it("gives every download its own folder, even for the same document", async () => {
    mockClioGet.mockResolvedValue({ data: DOC });
    const [a, b] = await asTask("issue-a", async () => [
      json(await handlers["download_document"]({ document_id: 7 })),
      json(await handlers["download_document"]({ document_id: 7 })),
    ]);
    expect(path.dirname(a.path)).not.toBe(path.dirname(b.path));
  });

  it("refuses a document over the size cap without creating a folder", async () => {
    process.env.CLIO_FILES_MAX_BYTES = "4";
    mockClioGet.mockResolvedValue({ data: DOC });
    const r = await asTask("issue-a", () => handlers["download_document"]({ document_id: 7 }));
    expect(r.isError).toBe(true);
    expect(mockDownload).not.toHaveBeenCalled();
    await expect(fs.readdir(path.join(root, "issue-a"))).rejects.toThrow();
  });

  it("refuses a document with no uploaded version", async () => {
    mockClioGet.mockResolvedValue({ data: { ...DOC, latest_document_version: null } });
    const r = await asTask("issue-a", () => handlers["download_document"]({ document_id: 7 }));
    expect(r.isError).toBe(true);
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it("reports a missing document plainly", async () => {
    mockClioGet.mockRejectedValue(new (ClioApiError as any)(404, "not found"));
    const r = await asTask("issue-a", () => handlers["download_document"]({ document_id: 9 }));
    expect(r.content[0].text).toBe("Document 9 not found.");
  });

  it("keeps the document name and path out of the audit log", async () => {
    mockClioGet.mockResolvedValue({ data: DOC });
    await asTask("issue-a", () => handlers["download_document"]({ document_id: 7 }));
    expect(audited()).not.toContain("Expert report");
    expect(audited()).not.toContain(root);
  });
});

describe("upload_document with file exchange", () => {
  function stubClio() {
    mockClioPost.mockResolvedValue({ data: { id: 55, parent: { id: 9, type: "Folder" }, latest_document_version: { uuid: "u", multiparts: [{ part_number: 1, put_url: "https://storage.example/p1", put_headers: [] }] } } });
    mockClioPatch.mockResolvedValue({ data: {} });
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 }) as any;
  }

  it("uploads a file from the task's own folder to a matter", async () => {
    stubClio();
    const out = await asTask("issue-a", async () => {
      const { folder } = json(await handlers["get_upload_folder"]({}));
      await fs.writeFile(path.join(folder, "CLIENTLETTER.pdf"), "abc");
      return json(await handlers["upload_document"]({ file_path: path.join(folder, "CLIENTLETTER.pdf"), matter_id: 42 }));
    });
    expect(out).toMatchObject({ document_id: 55, name: "CLIENTLETTER.pdf", parent: { id: 9, type: "Folder" } });
    expect(out.preview_url).toMatch(/\/document_management\/folders\/9\?.*&preview=55$/);
    expect(mockClioPost.mock.calls[0][1].data.parent).toEqual({ id: 42, type: "Matter" });
    expect(audited()).not.toContain("CLIENTLETTER");
  });

  it("files into a Clio folder when folder_id is given", async () => {
    stubClio();
    await asTask("issue-a", async () => {
      const { folder } = json(await handlers["get_upload_folder"]({}));
      await fs.writeFile(path.join(folder, "a.pdf"), "abc");
      await handlers["upload_document"]({ file_path: path.join(folder, "a.pdf"), folder_id: 9 });
    });
    expect(mockClioPost.mock.calls[0][1].data.parent).toEqual({ id: 9, type: "Folder" });
  });

  it("needs exactly one of matter_id or folder_id", async () => {
    for (const args of [{}, { matter_id: 1, folder_id: 2 }]) {
      const r = await asTask("issue-a", () => handlers["upload_document"]({ file_path: "/x", ...args }));
      expect(r.isError).toBe(true);
    }
    expect(mockClioPost).not.toHaveBeenCalled();
  });

  it("refuses another task's file before calling Clio", async () => {
    stubClio();
    const theirs = await asTask("issue-b", async () => {
      const { folder } = json(await handlers["get_upload_folder"]({}));
      await fs.writeFile(path.join(folder, "theirs.pdf"), "abc");
      return path.join(folder, "theirs.pdf");
    });
    const r = await asTask("issue-a", () => handlers["upload_document"]({ file_path: theirs, matter_id: 42 }));
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("must be inside");
    expect(mockClioPost).not.toHaveBeenCalled();
  });

  it("removes the empty Clio document when sending the content fails", async () => {
    stubClio();
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError("fetch failed")) as any;
    mockClioDelete.mockResolvedValue(undefined);
    const r = await asTask("issue-a", async () => {
      const { folder } = json(await handlers["get_upload_folder"]({}));
      await fs.writeFile(path.join(folder, "a.pdf"), "abc");
      return handlers["upload_document"]({ file_path: path.join(folder, "a.pdf"), matter_id: 42 });
    });
    expect(r.isError).toBe(true);
    expect(mockClioDelete).toHaveBeenCalledWith("/documents/55.json");
    expect(r.content[0].text).toContain("the empty Clio document was removed");
    expect(mockClioPatch).not.toHaveBeenCalled();
  });

  it("says which document may remain when it can't remove it", async () => {
    stubClio();
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, status: 403 }) as any;
    mockClioDelete.mockRejectedValue(new Error("Clio API error 403"));
    const r = await asTask("issue-a", async () => {
      const { folder } = json(await handlers["get_upload_folder"]({}));
      await fs.writeFile(path.join(folder, "a.pdf"), "abc");
      return handlers["upload_document"]({ file_path: path.join(folder, "a.pdf"), matter_id: 42 });
    });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("id 55, may remain");
  });

  it("refuses the connector's own files", async () => {
    const r = await asTask("issue-a", () => handlers["upload_document"]({ file_path: "/etc/hostname", matter_id: 42 }));
    expect(r.isError).toBe(true);
    expect(mockClioPost).not.toHaveBeenCalled();
  });
});
