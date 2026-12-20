import { vi, describe, it, expect, beforeAll, beforeEach } from "vitest";
import { encodeCursor } from "../../utils/cursor.js";

const { mockClioGet, mockAppendAuditLog, MockClioApiError } = vi.hoisted(() => {
  class MockClioApiError extends Error {
    constructor(public statusCode: number, message: string) { super(message); }
  }
  return { mockClioGet: vi.fn(), mockAppendAuditLog: vi.fn().mockResolvedValue(undefined), MockClioApiError };
});

vi.mock("../../utils/clioClient.js", () => ({
  clioGet: mockClioGet,
  // Mirrors the real helper on the mock: a rejected field list is retried with the base fields.
  clioGetWithFieldFallback: async (path: string, params: Record<string, string>, fallback: string) => {
    try {
      return { body: await mockClioGet(path, params) };
    } catch (err: any) {
      if (!(err instanceof MockClioApiError && err.statusCode === 400 && /is not a valid field/i.test(err.message))) throw err;
      return { body: await mockClioGet(path, { ...params, fields: fallback }), fields_warning: "retried without expansions" };
    }
  },
  clioPost: vi.fn(), clioPut: vi.fn(), clioPatch: vi.fn(), clioDelete: vi.fn(),
  getClioBaseUrl: () => "https://ca.app.clio.com/api/v4",
  ClioApiError: MockClioApiError,
  extractNextPageToken: (meta: any) => (meta?.paging?.next ? new URL(meta.paging.next).searchParams.get("page_token") : null),
}));
vi.mock("../../utils/auditLog.js", () => ({ appendAuditLog: mockAppendAuditLog }));
vi.mock("../../export/download.js", () => ({ downloadDocument: vi.fn() }));

import { registerDocumentTools } from "../documents.js";

const handlers: Record<string, Function> = {};
beforeAll(() => registerDocumentTools({ registerTool: (n: string, _s: any, h: Function) => { handlers[n] = h; } } as any));
beforeEach(() => vi.clearAllMocks());
const json = (r: any) => JSON.parse(r.content[0].text);
const audited = () => JSON.stringify(mockAppendAuditLog.mock.calls.map(([e]) => e));

const DOC = {
  id: 77, name: "LOE Malette 261218.docx", content_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  size: 4096, created_at: "2026-12-18T10:00:00Z", updated_at: "2026-12-19T09:00:00Z", received_at: "2026-12-18T10:00:00Z",
  locked: true, parent: { id: 5, type: "Folder" }, matter: { id: 42, display_number: "LMD261208" },
  document_category: { id: 3, name: "Letter of Engagement" },
  external_properties: [{ id: 1, name: "status", value: "signed" }, { id: 2, name: "letter_date", value: "261218" }],
  creator: { id: 345, name: "Pat Lawyer", type: "User", rate: 300, email: "pat@example.com" },
  contact: { id: 9, name: "Malette" },
  latest_document_version: { uuid: "0d6f0f7e-6c8a-4c55-9c1f-3a1b2c3d4e5f", version_number: 3, filename: "loe.docx", size: 4096,
    created_at: "2026-12-19T09:00:00Z", received_at: "2026-12-19T09:00:00Z" },
};

describe("list_documents metadata and filters", () => {
  it("maps every new filter and asks for the labels", async () => {
    mockClioGet.mockResolvedValue({ data: [DOC], meta: { records: 1 } });
    await handlers["list_documents"]({
      parent_id: 5, include_subfolders: true, contact_id: 9, document_category_id: 3,
      external_property_name: "status", external_property_value: "signed", locked: false,
      created_since: "2026-12-01", include_deleted: true, order: "created_at(asc)", limit: 25,
    });
    const [path, params] = mockClioGet.mock.calls[0];
    expect(path).toBe("/documents.json");
    expect(params).toMatchObject({
      parent_id: "5", scope: "descendants", contact_id: "9", document_category_id: "3",
      external_property_name: "status", external_property_value: "signed", locked: "false",
      created_since: "2026-12-01", include_deleted: "true", order: "created_at(asc)",
    });
    expect(params.fields).toContain("document_category{id,name}");
    expect(params.fields).toContain("external_properties{id,name,value}");
    expect(params.fields).toContain("creator{id,name,type}");
    expect(params.fields).toContain("latest_document_version{version_number}");
  });

  it("returns the labels, creator, contact, lock state and version number", async () => {
    mockClioGet.mockResolvedValue({ data: [{ ...DOC, deleted_at: "2026-12-19T12:00:00Z" }], meta: { records: 1 } });
    const out = json(await handlers["list_documents"]({ matter_id: 42, limit: 25 }));
    expect(out.documents[0]).toMatchObject({
      id: 77, received_at: DOC.received_at, updated_at: DOC.updated_at, deleted_at: "2026-12-19T12:00:00Z", version_number: 3,
      category: { id: 3, name: "Letter of Engagement" },
      external_properties: [{ name: "status", value: "signed" }, { name: "letter_date", value: "261218" }],
      creator: { id: 345, name: "Pat Lawyer", type: "User" }, contact: { id: 9, name: "Malette" }, locked: true,
    });
    // Only the creator's id, name and type, never the rest of the user record.
    expect(out.documents[0].creator).toEqual({ id: 345, name: "Pat Lawyer", type: "User" });
  });

  it("falls back to the base fields when Clio rejects an expansion", async () => {
    mockClioGet
      .mockRejectedValueOnce(new MockClioApiError(400, "Clio API error 400: document_category is not a valid field"))
      .mockResolvedValueOnce({ data: [{ id: 77, name: "x", locked: false }], meta: { records: 1 } });
    const out = json(await handlers["list_documents"]({ matter_id: 42, limit: 25 }));
    expect(mockClioGet.mock.calls[1][1].fields).not.toContain("document_category");
    expect(out.documents[0]).toMatchObject({ category: null, external_properties: [], creator: null, version_number: null });
    expect(out.fields_warning).toBeTruthy();
  });

  it("refuses unusable filter combinations before calling Clio", async () => {
    expect((await handlers["list_documents"]({ limit: 25 })).isError).toBe(true);
    expect((await handlers["list_documents"]({ matter_id: 1, external_property_value: "x", limit: 25 })).isError).toBe(true);
    expect((await handlers["list_documents"]({ matter_id: 1, include_subfolders: true, limit: 25 })).isError).toBe(true);
    expect(mockClioGet).not.toHaveBeenCalled();
  });

  it("accepts a category or external property alone as the filter", async () => {
    mockClioGet.mockResolvedValue({ data: [], meta: { records: 0 } });
    expect((await handlers["list_documents"]({ document_category_id: 3, limit: 25 })).isError).toBeUndefined();
    expect((await handlers["list_documents"]({ external_property_name: "status", limit: 25 })).isError).toBeUndefined();
  });

  it("never audits the name query or external property names and values", async () => {
    mockClioGet.mockResolvedValue({ data: [DOC], meta: { records: 1 } });
    await handlers["list_documents"]({ query: "Malette", external_property_name: "status", external_property_value: "signed", limit: 25 });
    const entry = mockAppendAuditLog.mock.calls[0][0];
    expect(entry.args.external_property_filter_count).toBe(1);
    expect(audited()).not.toContain("Malette");
    expect(audited()).not.toContain("signed");
    expect(audited()).not.toContain("\"status\"");
  });
});

describe("get_document", () => {
  it("returns the dates, labels, people and latest version", async () => {
    mockClioGet.mockResolvedValue({ data: DOC });
    const out = json(await handlers["get_document"]({ document_id: 77 }));
    const [path, params] = mockClioGet.mock.calls[0];
    expect(path).toBe("/documents/77.json");
    expect(params.fields).toContain("latest_document_version{uuid,version_number,filename,size,created_at,received_at}");
    expect(out).toMatchObject({
      received_at: DOC.received_at, updated_at: DOC.updated_at, locked: true,
      category: { id: 3, name: "Letter of Engagement" }, contact: { id: 9, name: "Malette" },
      latest_version: { uuid: DOC.latest_document_version.uuid, version_number: 3, filename: "loe.docx" },
      latest_version_uuid: DOC.latest_document_version.uuid,
    });
    expect(out.download_url).toContain(DOC.latest_document_version.uuid);
  });
});

describe("list_document_versions", () => {
  it("lists versions newest first with their uuids", async () => {
    mockClioGet.mockResolvedValue({
      data: [
        { id: 1, uuid: "11111111-1111-4111-8111-111111111111", version_number: 1, filename: "a.docx", size: 10 },
        { id: 3, uuid: "33333333-3333-4333-8333-333333333333", version_number: 3, filename: "c.docx", size: 30 },
        { id: 2, uuid: "22222222-2222-4222-8222-222222222222", version_number: 2, filename: "b.docx", size: 20 },
      ],
      meta: { records: 3, paging: { next: "https://x/api/v4/documents/77/versions.json?page_token=P2" } },
    });
    const out = json(await handlers["list_document_versions"]({ document_id: 77, limit: 3 }));
    expect(mockClioGet.mock.calls[0][0]).toBe("/documents/77/versions.json");
    expect(out.versions.map((v: any) => v.version_number)).toEqual([3, 2, 1]);
    expect(out.versions[0].uuid).toBe("33333333-3333-4333-8333-333333333333");
    expect(out.next_cursor).toBe(encodeCursor("P2"));
  });

  it("says so when the document doesn't exist", async () => {
    mockClioGet.mockRejectedValue(new MockClioApiError(404, "not found"));
    expect((await handlers["list_document_versions"]({ document_id: 1, limit: 50 })).content[0].text).toBe("Document 1 not found.");
  });
});

describe("list_document_categories", () => {
  it("lists the firm's categories by name and keeps the query out of the audit", async () => {
    mockClioGet.mockResolvedValue({ data: [{ id: 3, name: "Letter of Engagement" }, { id: 4, name: "Receipts" }], meta: { records: 2 } });
    const out = json(await handlers["list_document_categories"]({ query: "Letter", limit: 200 }));
    const [path, params] = mockClioGet.mock.calls[0];
    expect(path).toBe("/document_categories.json");
    expect(params).toMatchObject({ fields: "id,name", order: "name(asc)", query: "Letter" });
    expect(out.categories).toEqual([{ id: 3, name: "Letter of Engagement" }, { id: 4, name: "Receipts" }]);
    expect(audited()).not.toContain("Letter");
  });
});
