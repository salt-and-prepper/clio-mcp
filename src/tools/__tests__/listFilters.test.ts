import { vi, describe, it, expect, beforeAll, beforeEach } from "vitest";

const { mockClioGet, mockClioPost, mockAppendAuditLog } = vi.hoisted(() => ({
  mockClioGet: vi.fn(),
  mockClioPost: vi.fn(),
  mockAppendAuditLog: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../utils/clioClient.js", () => ({
  clioGet: mockClioGet,
  clioPost: mockClioPost,
  clioPut: vi.fn(),
  clioPatch: vi.fn(),
  clioDelete: vi.fn(),
  clioGetWithFieldFallback: async (path: string, params: any) => ({ body: await mockClioGet(path, params) }),
  getClioBaseUrl: () => "https://ca.app.clio.com/api/v4",
  ClioApiError: class extends Error {},
  extractNextPageToken: () => null,
}));
vi.mock("../../utils/auditLog.js", () => ({ appendAuditLog: mockAppendAuditLog }));

import { registerTaskTools } from "../tasks.js";
import { registerActivityTools } from "../activities.js";
import { registerCalendarTools } from "../calendar.js";
import { registerDocumentTools } from "../documents.js";

const handlers: Record<string, Function> = {};
const schemas: Record<string, any> = {};
beforeAll(() => {
  const server = { registerTool: (n: string, s: any, h: Function) => { handlers[n] = h; schemas[n] = s; } } as any;
  registerTaskTools(server);
  registerActivityTools(server);
  registerCalendarTools(server);
  registerDocumentTools(server);
});
const json = (r: any) => JSON.parse(r.content[0].text);
const audited = () => JSON.stringify(mockAppendAuditLog.mock.calls.map(([e]) => e.args));

beforeEach(() => {
  vi.clearAllMocks();
  mockClioGet.mockResolvedValue({ data: [], meta: { records: 0 } });
});

describe("list_tasks filters", () => {
  it("maps assignee, priority, completion, text, timestamps and order to Clio's parameters", async () => {
    await handlers["list_tasks"]({
      assignee_id: 11, priority: "High", complete: false, query: "CANARYTASKTEXT",
      updated_since: "2026-12-01T00:00:00Z", created_since: "2026-11-01", order: "due_at(asc)", limit: 10,
    });
    const [path, params] = mockClioGet.mock.calls[0];
    expect(path).toBe("/tasks.json");
    expect(params).toMatchObject({
      assignee_id: "11", assignee_type: "user", priority: "high", complete: "false", query: "CANARYTASKTEXT",
      updated_since: "2026-12-01T00:00:00Z", created_since: "2026-11-01", order: "due_at(asc)",
    });
    expect(params.fields).toContain("updated_at");
    expect(audited()).not.toContain("CANARYTASKTEXT");
  });

  it("returns created, updated and completed times", async () => {
    mockClioGet.mockResolvedValue({ data: [{ id: 1, name: "t", priority: "Normal", status: "pending", created_at: "c", updated_at: "u", completed_at: null }], meta: { records: 1 } });
    const t = json(await handlers["list_tasks"]({ limit: 25 })).tasks[0];
    expect(t).toMatchObject({ created_at: "c", updated_at: "u", completed_at: null });
  });

  it("offers only sort orders Clio's /tasks supports (none by update time)", () => {
    const order = schemas["list_tasks"].inputSchema.order;
    expect(order.safeParse("due_at(asc)").success).toBe(true);
    expect(order.safeParse("updated_at(desc)").success).toBe(false);
  });
});

describe("list_time_entries filters", () => {
  it("filters by person, billing state, billing code, change time and order", async () => {
    await handlers["list_time_entries"]({ user_id: 5, status: "unbilled", activity_description_id: 8, updated_since: "2026-12-14", order: "date(desc)", limit: 25 });
    const [path, params] = mockClioGet.mock.calls[0];
    expect(path).toBe("/activities.json");
    expect(params).toMatchObject({ type: "TimeEntry", user_id: "5", status: "unbilled", activity_description_id: "8", updated_since: "2026-12-14", order: "date(desc)" });
    expect(params.fields).toContain("billed");
  });

  it("returns the billing state and code of each entry", async () => {
    mockClioGet.mockResolvedValue({ data: [{ id: 1, date: "2026-12-18", quantity_in_hours: 1, total: 100, billed: false, non_billable: false, activity_description: { id: 8, name: "Research" } }], meta: { records: 1 } });
    const e = json(await handlers["list_time_entries"]({ limit: 25 })).time_entries[0];
    expect(e).toMatchObject({ billed: false, non_billable: false, activity_description: { id: 8, name: "Research" } });
  });
});

describe("list_calendar_entries filters", () => {
  it("filters by matter, calendar, text and change time; keeps the text out of the audit log", async () => {
    await handlers["list_calendar_entries"]({ from: "2026-12-19", to: "2026-12-19", matter_id: 42, calendar_id: 7, query: "CANARYEVENTTEXT", updated_since: "2026-12-01", limit: 25 });
    const [path, params] = mockClioGet.mock.calls[0];
    expect(path).toBe("/calendar_entries.json");
    expect(params).toMatchObject({ matter_id: "42", calendar_id: "7", query: "CANARYEVENTTEXT", updated_since: "2026-12-01" });
    expect(params.fields).toContain("calendar_owner{id,name}");
    expect(audited()).not.toContain("CANARYEVENTTEXT");
  });
});

describe("list_documents filters", () => {
  it("accepts updated_since alone and sorts by received date", async () => {
    await handlers["list_documents"]({ updated_since: "2026-12-14", order: "received_at(desc)", limit: 25 });
    const [, params] = mockClioGet.mock.calls[0];
    expect(params).toMatchObject({ updated_since: "2026-12-14", order: "received_at(desc)" });
    expect(params.fields).toContain("received_at");
  });

  it("still needs some criterion", async () => {
    const r = await handlers["list_documents"]({ limit: 25 });
    expect(r.isError).toBe(true);
    expect(mockClioGet).not.toHaveBeenCalled();
  });

  it("keeps the name search out of the audit log", async () => {
    await handlers["list_documents"]({ matter_id: 42, query: "CANARYDOCNAME", limit: 25 });
    expect(audited()).not.toContain("CANARYDOCNAME");
  });
});

describe("create_calendar_entry recurrence", () => {
  it("sends the recurrence rule and keeps the title out of the audit log", async () => {
    mockClioPost.mockResolvedValue({ data: { id: 9, summary: "CANARYTITLE", start_at: "s", end_at: "e", recurrence_rule: "FREQ=WEEKLY;BYDAY=MO;COUNT=10" } });
    const out = json(await handlers["create_calendar_entry"]({
      summary: "CANARYTITLE", start_at: "2026-12-21T09:00", end_at: "2026-12-21T10:00", calendar_owner_id: 7,
      recurrence_rule: "FREQ=WEEKLY;BYDAY=MO;COUNT=10",
    }));
    expect(mockClioPost.mock.calls[0][1].data.recurrence_rule).toBe("FREQ=WEEKLY;BYDAY=MO;COUNT=10");
    expect(out.recurrence_rule).toBe("FREQ=WEEKLY;BYDAY=MO;COUNT=10");
    expect(audited()).not.toContain("CANARYTITLE");
  });
});
