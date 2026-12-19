import { vi, describe, it, expect, beforeAll, beforeEach } from "vitest";

const { mockClioGet, mockGetAllPages, mockAppendAuditLog, MockClioApiError } = vi.hoisted(() => {
  class MockClioApiError extends Error {
    constructor(public statusCode: number, message: string) { super(message); }
  }
  return {
    mockClioGet: vi.fn(),
    mockGetAllPages: vi.fn(),
    mockAppendAuditLog: vi.fn().mockResolvedValue(undefined),
    MockClioApiError,
  };
});

vi.mock("../../utils/clioClient.js", () => ({
  clioGet: mockClioGet,
  clioGetAllPages: mockGetAllPages,
  clioGetWithFieldFallback: async (path: string, params: any, base: string) => ({ body: await mockClioGet(path, params, base) }),
  ClioApiError: MockClioApiError,
  extractNextPageToken: (meta: any) => (meta?.paging?.next ? new URL(meta.paging.next).searchParams.get("page_token") : null),
}));
vi.mock("../../utils/auditLog.js", () => ({ appendAuditLog: mockAppendAuditLog }));

import { registerBillingTools, daysOverdue } from "../billing.js";
import { encodeCursor } from "../../utils/cursor.js";

const handlers: Record<string, Function> = {};
beforeAll(() => registerBillingTools({ registerTool: (n: string, _s: any, h: Function) => { handlers[n] = h; } } as any));
const json = (r: any) => JSON.parse(r.content[0].text);
const today = new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.parse(today) - n * 86_400_000).toISOString().slice(0, 10);

beforeEach(() => vi.clearAllMocks());

describe("daysOverdue", () => {
  it("counts whole days past due, never negative", () => {
    expect(daysOverdue("2026-12-01", "2026-12-19")).toBe(18);
    expect(daysOverdue("2026-12-30", "2026-12-19")).toBe(0);
    expect(daysOverdue(null, "2026-12-19")).toBe(0);
  });
});

describe("list_bills", () => {
  it("maps the filters and returns balances with days overdue", async () => {
    mockClioGet.mockResolvedValue({
      data: [{ id: 1, number: "INV-7", state: "awaiting_payment", due_at: daysAgo(40), total: 500, balance: 200, client: { id: 3, name: "Young" }, matters: [{ id: 42, display_number: "LMD261208" }] }],
      meta: { records: 1, paging: { next: "https://x/api/v4/bills.json?page_token=P2" } },
    });
    const out = json(await handlers["list_bills"]({ state: "awaiting_payment", overdue_only: true, client_id: 3, due_before: "2026-12-31", order: "due_at(asc)", limit: 1 }));
    const [path, params, base] = mockClioGet.mock.calls[0];
    expect(path).toBe("/bills.json");
    expect(params).toMatchObject({ state: "awaiting_payment", overdue_only: "true", client_id: "3", due_before: "2026-12-31", order: "due_at(asc)" });
    expect(base).toBe("id,number,state,issued_at,due_at,total,balance");
    expect(out.bills[0]).toMatchObject({ number: "INV-7", balance: 200, days_overdue: 40, client: { id: 3, name: "Young" }, matters: [{ id: 42, display_number: "LMD261208" }] });
    expect(out.next_cursor).toBe(encodeCursor("P2"));
  });
});

describe("get_bill", () => {
  it("returns one bill's details", async () => {
    mockClioGet.mockResolvedValue({ data: { id: 9, number: "INV-9", state: "paid", balance: 0, total: 100, sub_total: 90, total_tax: 10, start_at: "2026-11-01", end_at: "2026-11-30" } });
    const out = json(await handlers["get_bill"]({ bill_id: 9 }));
    expect(mockClioGet.mock.calls[0][0]).toBe("/bills/9.json");
    expect(out).toMatchObject({ id: 9, state: "paid", sub_total: 90, tax: 10, days_overdue: 0, period: { start_at: "2026-11-01", end_at: "2026-11-30" } });
  });

  it("says so when the bill doesn't exist", async () => {
    mockClioGet.mockRejectedValue(new MockClioApiError(404, "not found"));
    expect((await handlers["get_bill"]({ bill_id: 1 })).content[0].text).toBe("Bill 1 not found.");
  });
});

describe("unpaid_bills_by_age", () => {
  it("groups unpaid bills by age and lists the clients owing most", async () => {
    mockGetAllPages.mockResolvedValue([
      { id: 1, due_at: daysAgo(-5), balance: 100, client: { id: 1, name: "A" } },
      { id: 2, due_at: daysAgo(10), balance: 200, client: { id: 1, name: "A" } },
      { id: 3, due_at: daysAgo(45), balance: 300, client: { id: 2, name: "B" } },
      { id: 4, due_at: daysAgo(75), balance: 50, client: { id: 2, name: "B" } },
      { id: 5, due_at: daysAgo(120), balance: 1000, client: { id: 3, name: "C" } },
      { id: 6, due_at: daysAgo(120), balance: 0, client: { id: 4, name: "D" } },
    ]);
    const out = json(await handlers["unpaid_bills_by_age"]({ top_clients: 2 }));
    const [path, params] = mockGetAllPages.mock.calls[0];
    expect(path).toBe("/bills.json");
    expect(params.state).toBe("awaiting_payment");
    expect(out.unpaid_bill_count).toBe(5);
    expect(out.total_outstanding).toBe(1650);
    expect(out.by_age).toEqual([
      { age: "not_yet_due", bill_count: 1, balance: 100 },
      { age: "1_30", bill_count: 1, balance: 200 },
      { age: "31_60", bill_count: 1, balance: 300 },
      { age: "61_90", bill_count: 1, balance: 50 },
      { age: "over_90", bill_count: 1, balance: 1000 },
    ]);
    expect(out.top_clients.map((c: any) => c.name)).toEqual(["C", "B"]);
    expect(out.top_clients[1]).toMatchObject({ balance: 350, bill_count: 2, oldest_due_at: daysAgo(75) });
  });
});

describe("get_trust_balances", () => {
  it("needs exactly one of matter_id or contact_id", async () => {
    expect((await handlers["get_trust_balances"]({})).isError).toBe(true);
    expect((await handlers["get_trust_balances"]({ matter_id: 1, contact_id: 2 })).isError).toBe(true);
    expect(mockClioGet).not.toHaveBeenCalled();
  });

  it("reads a matter's account balances and totals the trust ones", async () => {
    mockClioGet.mockResolvedValue({ data: { id: 42, display_number: "LMD261208", account_balances: [
      { id: 1, name: "Trust", type: "TrustAccount", balance: 1500.5 },
      { id: 2, name: "Operating", type: "OperatingAccount", balance: 20 },
    ] } });
    const out = json(await handlers["get_trust_balances"]({ matter_id: 42 }));
    const [path, params] = mockClioGet.mock.calls[0];
    expect(path).toBe("/matters/42.json");
    expect(params.fields).toContain("account_balances{");
    expect(out.trust_total).toBe(1500.5);
    expect(out.matter).toEqual({ id: 42, display_number: "LMD261208" });
  });

  it("reads a client's balances from the contact", async () => {
    mockClioGet.mockResolvedValue({ data: { id: 7, name: "Young", account_balances: [] } });
    const out = json(await handlers["get_trust_balances"]({ contact_id: 7 }));
    expect(mockClioGet.mock.calls[0][0]).toBe("/contacts/7.json");
    expect(out).toMatchObject({ contact: { id: 7, name: "Young" }, trust_total: 0 });
  });
});

describe("list_payments", () => {
  it("lists valid payments newest first by default", async () => {
    mockClioGet.mockResolvedValue({ data: [{ id: 5, date: "2026-12-18", amount: 250, payment_type: "Cheque", bill: { id: 9, number: "INV-9" }, contact: { id: 7, name: "Young" } }], meta: { records: 1 } });
    const out = json(await handlers["list_payments"]({ contact_id: 7, order: "date(desc)", limit: 25 }));
    const [path, params] = mockClioGet.mock.calls[0];
    expect(path).toBe("/allocations.json");
    expect(params).toMatchObject({ contact_id: "7", order: "date(desc)", status: "valid" });
    expect(out.payments[0]).toMatchObject({ amount: 250, bill: { id: 9, number: "INV-9" }, contact: { id: 7, name: "Young" } });
  });
});
