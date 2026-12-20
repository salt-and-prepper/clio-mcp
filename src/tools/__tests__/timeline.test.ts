import { vi, describe, it, expect, beforeAll, beforeEach } from "vitest";

const { mockClioGet, mockAppendAuditLog, MockClioApiError } = vi.hoisted(() => {
  class MockClioApiError extends Error {
    constructor(public statusCode: number, message: string) { super(message); }
  }
  return { mockClioGet: vi.fn(), mockAppendAuditLog: vi.fn().mockResolvedValue(undefined), MockClioApiError };
});

vi.mock("../../utils/clioClient.js", () => ({ clioGet: mockClioGet, ClioApiError: MockClioApiError }));
vi.mock("../../utils/auditLog.js", () => ({ appendAuditLog: mockAppendAuditLog }));

import { registerTimelineTools } from "../timeline.js";

const handlers: Record<string, Function> = {};
beforeAll(() => registerTimelineTools({ registerTool: (n: string, _s: any, h: Function) => { handlers[n] = h; } } as any));
const json = (r: any) => JSON.parse(r.content[0].text);

const MATTER = { id: 42, display_number: "LMD261208", description: "Malette engagement", status: "Open",
  open_date: "2026-12-08", created_at: "2026-12-08T15:00:00Z", pending_date: null, close_date: null };

function route(overrides: Record<string, any> = {}) {
  const fixtures: Record<string, any> = {
    "/matters/42.json": { data: MATTER },
    "/notes.json": { data: [{ id: 1, subject: "Intake call", date: "2026-12-10", created_at: "2026-12-10T16:00:00Z",
      author: { id: 7, name: "Pat" }, detail: "<p>Client <b>called</b> about the retainer.</p>" }] },
    "/communications.json": { data: [{ id: 2, type: "EmailCommunication", subject: "LOE sent", received_at: "2026-12-18T14:00:00Z",
      senders: [{ id: 7, name: "Pat" }], receivers: [{ id: 9, name: "Malette" }], user: { id: 7, name: "Pat" }, body: "x".repeat(500) }] },
    "/documents.json": { data: [
      { id: 3, name: "LOE.docx", created_at: "2026-12-18T13:00:00Z", parent: { id: 5, type: "Folder" }, creator: { id: 7, name: "Pat" },
        document_category: { id: 4, name: "Letter of Engagement" } },
      { id: 30, name: "later.pdf", created_at: "2026-12-21T09:00:00Z", parent: { id: 5, type: "Folder" } },
    ] },
    "/tasks.json": { data: [{ id: 4, name: "Send LOE", status: "complete", created_at: "2026-12-09T10:00:00Z",
      completed_at: "2026-12-18T15:00:00Z", due_at: "2026-12-19", assignee: { id: 7, name: "Pat" } }] },
    "/calendar_entries.json": { data: [{ id: 5, summary: "Kick-off meeting", start_at: "2026-12-11T15:00:00Z" }] },
    "/activities.json": { data: [
      { id: 6, type: "TimeEntry", date: "2026-12-18", quantity_in_hours: 0.5, total: 150, user: { id: 7, name: "Pat" }, activity_description: { id: 1, name: "Drafting" } },
      { id: 7, type: "HardCostEntry", date: "2026-12-12", total: 25, user: { id: 7, name: "Pat" } },
      { id: 8, type: "FixedFee", date: "2026-12-13", total: 500, user: { id: 7, name: "Pat" } },
    ] },
    "/bills.json": { data: [{ id: 9, number: "INV-1", state: "awaiting_payment", issued_at: "2026-12-19", total: 675, balance: 675 }] },
    "/allocations.json": { data: [{ id: 10, date: "2026-12-19", amount: 100, bill: { id: 9, number: "INV-1" } }] },
    ...overrides,
  };
  mockClioGet.mockImplementation(async (path: string) => {
    const f = fixtures[path];
    if (f instanceof Error) throw f;
    if (!f) throw new Error(`unexpected ${path}`);
    return f;
  });
}
const call = (path: string) => mockClioGet.mock.calls.find(([p]) => p === path);

beforeEach(() => vi.clearAllMocks());

describe("get_matter_timeline", () => {
  it("sends one windowed request per kind of record, without long text by default", async () => {
    route();
    await handlers["get_matter_timeline"]({ matter_id: 42, since: "2026-12-01", until: "2026-12-19", limit: 100 });
    expect(mockClioGet).toHaveBeenCalledTimes(9);
    const S = "2026-12-01T00:00:00Z", U = "2026-12-19T23:59:59Z";
    expect(call("/notes.json")![1]).toMatchObject({ matter_id: "42", type: "Matter", created_since: S, limit: "100" });
    expect(call("/communications.json")![1]).toMatchObject({ received_since: S, received_before: U });
    expect(call("/documents.json")![1]).toMatchObject({ created_since: S, order: "created_at(desc)" });
    expect(call("/tasks.json")![1]).toMatchObject({ updated_since: S });
    expect(call("/calendar_entries.json")![1]).toMatchObject({ from: S, to: U });
    expect(call("/activities.json")![1]).toMatchObject({ start_date: "2026-12-01", end_date: "2026-12-19" });
    expect(call("/activities.json")![1].type).toBeUndefined();
    expect(call("/bills.json")![1]).toMatchObject({ issued_after: "2026-12-01", issued_before: "2026-12-19" });
    expect(call("/allocations.json")![1]).toMatchObject({ created_since: S, status: "valid" });
    // The matter's description is its title; every other request leaves long text out.
    for (const [path, params] of mockClioGet.mock.calls.filter(([p]) => p !== "/matters/42.json")) {
      expect(params.fields, path).not.toMatch(/\b(body|detail|description|note)\b(?!_)/);
    }
  });

  it("merges everything newest first inside the window, the end date counting its whole day", async () => {
    route();
    const out = json(await handlers["get_matter_timeline"]({ matter_id: 42, since: "2026-12-01", until: "2026-12-19", limit: 100 }));
    const ats = out.events.map((e: any) => e.at);
    expect(ats).toEqual([...ats].sort((a: string, b: string) => Date.parse(b.length === 10 ? b + "T00:00:00Z" : b) - Date.parse(a.length === 10 ? a + "T00:00:00Z" : a)));
    expect(out.events.map((e: any) => e.event)).toEqual(expect.arrayContaining([
      "matter_created", "matter_opened", "note", "email", "document_added", "task_created", "task_completed",
      "calendar_entry", "time_entry", "expense", "fixed_fee", "bill_issued", "payment",
    ]));
    // later.pdf (12-21) is outside the window; the 12-19 bill and payment are inside it.
    expect(out.events.find((e: any) => e.title === "later.pdf")).toBeUndefined();
    expect(out.events.find((e: any) => e.event === "bill_issued")).toBeTruthy();
    expect(out.events.find((e: any) => e.event === "expense")).toMatchObject({ type: "expense", detail: "total 25" });
    expect(out.events.find((e: any) => e.event === "fixed_fee")).toMatchObject({ type: "time_entry", title: "Fixed fee" });
    expect(out.events.find((e: any) => e.event === "document_added")).toMatchObject({ who: "Pat", detail: "category: Letter of Engagement" });
    expect(out.events.find((e: any) => e.event === "email").detail).toBe("from Pat to Malette");
    expect(out.requests).toBe(9);
    expect(out.truncated_sources).toBeUndefined();
    expect(out.next_until).toBeNull();
  });

  it("only asks for the kinds requested", async () => {
    route();
    const out = json(await handlers["get_matter_timeline"]({ matter_id: 42, since: "2026-12-01", types: ["note", "time_entry"], limit: 50 }));
    expect(mockClioGet.mock.calls.map(([p]) => p).sort()).toEqual(["/activities.json", "/matters/42.json", "/notes.json"]);
    expect(call("/activities.json")![1].type).toBe("TimeEntry");
    expect(new Set(out.events.map((e: any) => e.type))).toEqual(new Set(["note", "time_entry"]));
    expect(out.requests).toBe(3);
  });

  it("adds short plain-text snippets only when include_text is set", async () => {
    route();
    const out = json(await handlers["get_matter_timeline"]({ matter_id: 42, since: "2026-12-01", until: "2026-12-19", include_text: true, limit: 100 }));
    expect(call("/notes.json")![1].fields).toContain("detail");
    expect(call("/communications.json")![1].fields).toContain("body");
    expect(out.events.find((e: any) => e.event === "note").detail).toBe("Client called about the retainer.");
    const email = out.events.find((e: any) => e.event === "email").detail;
    expect(email.startsWith("from Pat to Malette: ")).toBe(true);
    expect(email.length).toBeLessThanOrEqual("from Pat to Malette: ".length + 200);
  });

  it("flags a kind that filled its quota and says where to continue", async () => {
    route({ "/documents.json": { data: [
      { id: 3, name: "a.pdf", created_at: "2026-12-18T13:00:00Z" }, { id: 31, name: "b.pdf", created_at: "2026-12-17T13:00:00Z" },
    ] } });
    const out = json(await handlers["get_matter_timeline"]({ matter_id: 42, since: "2026-12-01", until: "2026-12-19", types: ["document"], limit: 2 }));
    expect(out.truncated_sources).toEqual(["document"]);
    expect(out.next_until).toBe("2026-12-17T13:00:00Z");
  });

  it("reports a kind Clio refused and still returns the rest", async () => {
    route({ "/bills.json": new MockClioApiError(403, "forbidden") });
    const out = json(await handlers["get_matter_timeline"]({ matter_id: 42, since: "2026-12-01", until: "2026-12-19", limit: 100 }));
    expect(out.unavailable_sources).toEqual([{ type: "bill", error: "HTTP 403" }]);
    expect(out.events.some((e: any) => e.type === "note")).toBe(true);
  });

  it("says so when the matter doesn't exist", async () => {
    route({ "/matters/42.json": new MockClioApiError(404, "not found") });
    const r = await handlers["get_matter_timeline"]({ matter_id: 42, since: "2026-12-01", limit: 100 });
    expect(r.content[0].text).toBe("Matter 42 not found.");
  });

  it("refuses a window that ends before it starts, before calling Clio", async () => {
    const r = await handlers["get_matter_timeline"]({ matter_id: 42, since: "2026-12-19", until: "2026-12-01", limit: 100 });
    expect(r.isError).toBe(true);
    expect(mockClioGet).not.toHaveBeenCalled();
  });

  it("audits ids, dates and counts only", async () => {
    route();
    await handlers["get_matter_timeline"]({ matter_id: 42, since: "2026-12-01", include_text: true, limit: 100 });
    const entry = mockAppendAuditLog.mock.calls[0][0];
    expect(entry).toMatchObject({ tool: "get_matter_timeline", outcome: "success", matter_id: 42 });
    expect(JSON.stringify(entry)).not.toMatch(/retainer|Malette|Intake/);
  });
});
