import { vi, describe, it, expect, beforeAll, beforeEach } from "vitest";

const { mockFallbackGet, mockAppendAuditLog } = vi.hoisted(() => ({
  mockFallbackGet: vi.fn(),
  mockAppendAuditLog: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../utils/clioClient.js", () => ({
  clioGetWithFieldFallback: mockFallbackGet,
  extractNextPageToken: (meta: any) => {
    const next = meta?.paging?.next;
    return next ? new URL(next).searchParams.get("page_token") : null;
  },
}));
vi.mock("../../utils/auditLog.js", () => ({ appendAuditLog: mockAppendAuditLog }));

import { registerLookupTools } from "../lookups.js";
import { encodeCursor } from "../../utils/cursor.js";

const handlers: Record<string, Function> = {};
beforeAll(() => registerLookupTools({ registerTool: (n: string, _s: any, h: Function) => { handlers[n] = h; } } as any));
const json = (r: any) => JSON.parse(r.content[0].text);

describe("list_practice_areas", () => {
  beforeEach(() => vi.clearAllMocks());

  it("lists practice areas with ids and codes, with a reduced fallback selection", async () => {
    mockFallbackGet.mockResolvedValue({ body: { data: [{ id: 3, name: "Litigation", code: "LIT" }], meta: { records: 1 } } });
    const out = json(await handlers["list_practice_areas"]({ limit: 200 }));
    expect(out.practice_areas).toEqual([{ id: 3, name: "Litigation", code: "LIT", category: null }]);
    expect(out.has_more).toBe(false);
    const [path, params, reduced] = mockFallbackGet.mock.calls[0];
    expect(path).toBe("/practice_areas.json");
    expect(params.fields).toContain("code");
    expect(reduced).toBe("id,name");
    expect(params.order).toBe("name(asc)");
  });

  it("pages with next_cursor and decodes it back", async () => {
    mockFallbackGet.mockResolvedValue({ body: { data: [{ id: 1, name: "A" }], meta: { records: 9, paging: { next: "https://x/api/v4/practice_areas.json?page_token=P2" } } } });
    const out = json(await handlers["list_practice_areas"]({ limit: 1 }));
    expect(out.next_cursor).toBe(encodeCursor("P2"));
    await handlers["list_practice_areas"]({ limit: 1, page_token: out.next_cursor });
    expect(mockFallbackGet.mock.calls[1][1].page_token).toBe("P2");
  });

  it("passes a field warning through", async () => {
    mockFallbackGet.mockResolvedValue({ body: { data: [], meta: {} }, fields_warning: "category not available" });
    expect(json(await handlers["list_practice_areas"]({ limit: 200 })).fields_warning).toBe("category not available");
  });
});

describe("list_activity_descriptions", () => {
  beforeEach(() => vi.clearAllMocks());

  it("lists billing codes with ids and rates", async () => {
    mockFallbackGet.mockResolvedValue({ body: { data: [{ id: 8, name: "Research", type: "clio", category_type: "Hourly", default: false, accessible_to_user: true }], meta: { records: 1 } } });
    const out = json(await handlers["list_activity_descriptions"]({ limit: 200 }));
    expect(out.activity_descriptions).toEqual([{ id: 8, name: "Research", type: "clio", category_type: "Hourly", default: false, accessible_to_user: true, utbms_task_name: null }]);
    expect(mockFallbackGet.mock.calls[0][0]).toBe("/activity_descriptions.json");
  });

  it("returns an error and audits it when Clio fails", async () => {
    mockFallbackGet.mockRejectedValue(new Error("Clio API error 403: forbidden"));
    const r = await handlers["list_activity_descriptions"]({ limit: 200 });
    expect(r.isError).toBe(true);
    expect(mockAppendAuditLog.mock.calls[0][0]).toMatchObject({ tool: "list_activity_descriptions", outcome: "error" });
  });
});
