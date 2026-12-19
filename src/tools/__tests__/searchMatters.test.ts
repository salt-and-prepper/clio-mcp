import { vi, describe, it, expect, beforeAll, beforeEach } from "vitest";
import { encodeCursor } from "../../utils/cursor.js";

const { mockClioGet, mockAppendAuditLog } = vi.hoisted(() => ({
  mockClioGet: vi.fn(),
  mockAppendAuditLog: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../utils/clioClient.js", () => ({
  clioGet: mockClioGet,
  clioPost: vi.fn(),
  clioPatch: vi.fn(),
  clioGetAllPages: vi.fn().mockResolvedValue([]),
  clioGetWithFieldFallback: async (path: string, params: any) => ({ body: await mockClioGet(path, params) }),
  ClioApiError: class extends Error {},
  extractNextPageToken: (meta: any) => {
    const nextUrl = meta?.paging?.next;
    if (!nextUrl) return null;
    try { return new URL(nextUrl).searchParams.get("page_token"); }
    catch { return null; }
  },
}));

vi.mock("../../utils/auditLog.js", () => ({
  appendAuditLog: mockAppendAuditLog,
}));

import { registerMatterTools } from "../matters.js";

const handlers: Record<string, Function> = {};
const fakeServer = {
  registerTool: vi.fn((name: string, _schema: any, handler: Function) => {
    handlers[name] = handler;
  }),
};

beforeAll(() => {
  registerMatterTools(fakeServer as any);
});

const MATTER = {
  id: 42,
  display_number: "00042-Doe",
  description: "Doe v. Roe",
  status: "Open",
  client: { id: 7, name: "Jane Doe" },
  practice_area: { id: 3, name: "Litigation" },
  responsible_attorney: { id: 11, name: "Sam Lawyer" },
  open_date: "2026-03-01",
  close_date: null,
  updated_at: "2026-12-01T10:00:00Z",
  custom_field_values: [{ id: 1, value: "should not be returned" }],
};

function parse(result: any) {
  return JSON.parse(result.content[0].text);
}

describe("search_matters", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClioGet.mockResolvedValue({ data: [MATTER], meta: { records: 1 } });
  });

  it("refuses a search with no criterion, without calling Clio", async () => {
    const result = await handlers["search_matters"]({ limit: 25 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("list_matters");
    expect(mockClioGet).not.toHaveBeenCalled();
  });

  it("sends the query and filters, newest update first", async () => {
    await handlers["search_matters"]({
      query: "Doe",
      client_id: 7,
      practice_area_id: 3,
      responsible_attorney_id: 11,
      originating_attorney_id: 12,
      status: ["open", "pending", "open"],
      updated_since: "2026-11-01T00:00:00Z",
      limit: 10,
      page_token: "tok",
    });
    const [path, params] = mockClioGet.mock.calls[0];
    expect(path).toBe("/matters.json");
    expect(params).toMatchObject({
      query: "Doe",
      client_id: "7",
      practice_area_id: "3",
      responsible_attorney_id: "11",
      originating_attorney_id: "12",
      status: "open,pending",
      updated_since: "2026-11-01T00:00:00Z",
      limit: "10",
      page_token: "tok",
      order: "updated_at(desc)",
    });
    expect(params.fields).toContain("responsible_attorney{id,name}");
    expect(params.fields).not.toContain("custom_field_values");
  });

  it("carries date ranges as repeated open_date[] and close_date[] bounds", async () => {
    await handlers["search_matters"]({
      opened_after: "2026-01-01",
      opened_before: "2026-06-30",
      closed_after: "2026-07-01",
      closed_before: "2026-12-31",
      limit: 25,
    });
    const [path] = mockClioGet.mock.calls[0];
    const qs = new URL(`https://x${path}`).searchParams;
    expect(new URL(`https://x${path}`).pathname).toBe("/matters.json");
    expect(qs.getAll("open_date[]")).toEqual([">=2026-01-01", "<=2026-06-30"]);
    expect(qs.getAll("close_date[]")).toEqual([">=2026-07-01", "<=2026-12-31"]);
  });

  it("sends no filter it was not given", async () => {
    await handlers["search_matters"]({ query: "Doe", limit: 25 });
    const [path, params] = mockClioGet.mock.calls[0];
    expect(path).toBe("/matters.json");
    for (const key of ["client_id", "practice_area_id", "responsible_attorney_id", "originating_attorney_id", "status", "updated_since", "page_token"]) {
      expect(params, key).not.toHaveProperty(key);
    }
  });

  it("returns a short record per matter, without custom fields", async () => {
    const out = parse(await handlers["search_matters"]({ query: "Doe", limit: 25 }));
    expect(out.matters).toEqual([{
      id: 42,
      display_number: "00042-Doe",
      description: "Doe v. Roe",
      status: "Open",
      client: { id: 7, name: "Jane Doe" },
      practice_area: "Litigation",
      responsible_attorney: { id: 11, name: "Sam Lawyer" },
      open_date: "2026-03-01",
      close_date: null,
      updated_at: "2026-12-01T10:00:00Z",
    }]);
    expect(out.total_count).toBe(1);
    expect(out.has_more).toBe(false);
  });

  it("returns the next page token only when the page is full", async () => {
    mockClioGet.mockResolvedValue({
      data: [MATTER],
      meta: { records: 30, paging: { next: "https://app.clio.com/api/v4/matters.json?page_token=NEXT" } },
    });
    const out = parse(await handlers["search_matters"]({ query: "Doe", limit: 1 }));
    expect(out.has_more).toBe(true);
    expect(out.next_cursor).toBe(encodeCursor("NEXT"));
  });

  it("decodes a cursor it handed out back into Clio's page_token", async () => {
    await handlers["search_matters"]({ query: "Doe", limit: 25, page_token: encodeCursor("RAWTOKEN")! });
    const [, params] = mockClioGet.mock.calls[0];
    expect(params.page_token).toBe("RAWTOKEN");
  });

  it("says so when nothing matches", async () => {
    mockClioGet.mockResolvedValue({ data: [], meta: { records: 0 } });
    const result = await handlers["search_matters"]({ query: "Nobody", limit: 25 });
    expect(result.content[0].text).toBe("No matters found.");
  });

  it("audits the search with its count", async () => {
    await handlers["search_matters"]({ query: "Doe", client_id: 7, limit: 25 });
    const entry = mockAppendAuditLog.mock.calls[0][0];
    expect(entry).toMatchObject({ tool: "search_matters", outcome: "success", result_count: 1 });
  });

  it("returns an error and audits it when Clio fails", async () => {
    mockClioGet.mockRejectedValue(new Error("Clio API error 403: forbidden"));
    const result = await handlers["search_matters"]({ query: "Doe", limit: 25 });
    expect(result.isError).toBe(true);
    expect(mockAppendAuditLog.mock.calls[0][0].outcome).toBe("error");
  });
});
