import { vi, describe, it, expect, beforeAll, beforeEach } from "vitest";
import { encodeCursor } from "../../utils/cursor.js";

const { mockClioGet, mockClioPost, mockClioPatch, mockFieldFallback, mockAppendAuditLog, mockExtractNextPageToken } = vi.hoisted(() => {
  const mockClioGet = vi.fn();
  return {
    mockClioGet,
    mockClioPost: vi.fn(),
    mockClioPatch: vi.fn(),
    mockFieldFallback: vi.fn(async (path: string, params: any, _fallbackFields?: string) => ({ body: await mockClioGet(path, params) })),
    mockAppendAuditLog: vi.fn().mockResolvedValue(undefined),
    mockExtractNextPageToken: vi.fn((meta: any) => {
      const nextUrl = meta?.paging?.next;
      if (!nextUrl) return null;
      try {
        return new URL(nextUrl).searchParams.get("page_token");
      } catch {
        return null;
      }
    }),
  };
});

vi.mock("../../utils/clioClient.js", () => ({
  clioGet: mockClioGet,
  clioGetWithFieldFallback: mockFieldFallback,
  clioPost: mockClioPost,
  clioPatch: mockClioPatch,
  extractNextPageToken: mockExtractNextPageToken,
}));

vi.mock("../../utils/auditLog.js", () => ({
  appendAuditLog: mockAppendAuditLog,
}));

import { registerCommunicationTools } from "../communications.js";

const handlers: Record<string, Function> = {};
const fakeServer = {
  registerTool: vi.fn((name: string, _schema: any, handler: Function) => {
    handlers[name] = handler;
  }),
};

beforeAll(() => {
  registerCommunicationTools(fakeServer as any);
});

const MOCK_EMAIL = {
  id: 501,
  type: "EmailCommunication",
  subject: "Settlement proposal",
  body: "<p>Please find the <b>revised</b> terms attached.</p>",
  date: "2026-11-02",
  received_at: "2026-11-02T14:05:00Z",
  matter: { id: 42, display_number: "00042-Doe", description: "Doe v. Roe" },
  senders: [{ id: 9, name: "Opposing Counsel", type: "Contact" }],
  receivers: [{ id: 3, name: "Jane Attorney", type: "User" }],
  user: { id: 3, name: "Jane Attorney" },
  documents: [{ id: 77, name: "terms.pdf", content_type: "application/pdf", size: 1024 }],
  communication_eml_file: { id: 88 },
  time_entries_count: 1,
  created_at: "2026-11-02T14:06:00Z",
  updated_at: "2026-11-02T14:06:00Z",
};

const MOCK_CALL = {
  id: 502,
  type: "PhoneCommunication",
  subject: "Call with client",
  body: "x".repeat(600),
  date: "2026-11-03",
  received_at: null,
  matter: null,
  senders: [],
  receivers: [],
  user: null,
  time_entries_count: 0,
  created_at: "2026-11-03T09:00:00Z",
  updated_at: "2026-11-03T09:00:00Z",
};

function parse(result: any) {
  return JSON.parse(result.content[0].text);
}

describe("list_communications", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClioGet.mockResolvedValue({ data: [MOCK_EMAIL, MOCK_CALL], meta: { records: 2 } });
  });

  it("asks Clio for newest first with a curated field selection and a fallback", async () => {
    await handlers["list_communications"]({ limit: 25 });
    expect(mockFieldFallback).toHaveBeenCalledTimes(1);
    const [path, params, fallback] = mockFieldFallback.mock.calls[0];
    expect(path).toBe("/communications.json");
    expect(params.order).toBe("date(desc)");
    expect(params.limit).toBe("25");
    expect(params.fields).toContain("senders{id,name,type}");
    expect(params.fields).toContain("matter{id,display_number}");
    expect(params.fields).toContain("body");
    expect(fallback).not.toContain("{");
  });

  it("passes every filter through and maps type to Clio's class names", async () => {
    await handlers["list_communications"]({
      matter_id: 42,
      contact_id: 9,
      type: "phone",
      query: "settlement",
      received_since: "2026-11-01T00:00:00Z",
      received_before: "2026-11-30T23:59:59Z",
      limit: 10,
      page_token: "tok",
    });
    const params = mockFieldFallback.mock.calls[0][1];
    expect(params).toMatchObject({
      matter_id: "42",
      contact_id: "9",
      type: "PhoneCommunication",
      query: "settlement",
      received_since: "2026-11-01T00:00:00Z",
      received_before: "2026-11-30T23:59:59Z",
      limit: "10",
      page_token: "tok",
    });
  });

  it("sends no filter it was not given", async () => {
    await handlers["list_communications"]({ limit: 25 });
    const params = mockFieldFallback.mock.calls[0][1];
    for (const key of ["matter_id", "contact_id", "type", "query", "received_since", "received_before", "page_token"]) {
      expect(params, key).not.toHaveProperty(key);
    }
  });

  it("returns short types, parties, and a plain-text body preview", async () => {
    const out = parse(await handlers["list_communications"]({ limit: 25 }));
    const [email, call] = out.communications;
    expect(email.type).toBe("email");
    expect(email.senders).toEqual([{ id: 9, name: "Opposing Counsel", type: "Contact" }]);
    expect(email.receivers).toEqual([{ id: 3, name: "Jane Attorney", type: "User" }]);
    expect(email.matter).toEqual({ id: 42, display_number: "00042-Doe" });
    expect(email.logged_by).toEqual({ id: 3, name: "Jane Attorney" });
    expect(email.body_preview).not.toContain("<");
    expect(email.body_preview).toContain("revised");
    expect(email.body_truncated).toBe(false);
    expect(email).not.toHaveProperty("body");
    expect(call.type).toBe("phone");
    expect(call.body_preview).toHaveLength(500);
    expect(call.body_truncated).toBe(true);
    expect(call.matter).toBeNull();
    expect(out.total_count).toBe(2);
    expect(out.has_more).toBe(false);
  });

  it("returns the next page token only when the page is full", async () => {
    mockClioGet.mockResolvedValue({
      data: [MOCK_EMAIL],
      meta: { records: 9, paging: { next: "https://app.clio.com/api/v4/communications.json?page_token=NEXT" } },
    });
    const out = parse(await handlers["list_communications"]({ limit: 1 }));
    expect(out.has_more).toBe(true);
    expect(out.next_cursor).toBe(encodeCursor("NEXT"));
  });

  it("says so when nothing matches", async () => {
    mockClioGet.mockResolvedValue({ data: [], meta: { records: 0 } });
    const result = await handlers["list_communications"]({ limit: 25 });
    expect(result.content[0].text).toBe("No communications found.");
  });

  it("carries a field-selection warning through to the caller", async () => {
    mockFieldFallback.mockResolvedValueOnce({ body: { data: [MOCK_CALL], meta: {} }, fields_warning: "dropped expansions" } as any);
    const out = parse(await handlers["list_communications"]({ limit: 25 }));
    expect(out.fields_warning).toBe("dropped expansions");
  });

  it("audits the call with its count and matter", async () => {
    await handlers["list_communications"]({ matter_id: 42, limit: 25 });
    const entry = mockAppendAuditLog.mock.calls[0][0];
    expect(entry.tool).toBe("list_communications");
    expect(entry.outcome).toBe("success");
    expect(entry.result_count).toBe(2);
    expect(entry.matter_id).toBe(42);
  });

  it("returns an error and audits it when Clio fails", async () => {
    mockClioGet.mockRejectedValue(new Error("Clio API error 403: forbidden"));
    const result = await handlers["list_communications"]({ limit: 25 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("403");
    expect(mockAppendAuditLog.mock.calls[0][0].outcome).toBe("error");
  });
});

describe("get_communication", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClioGet.mockResolvedValue({ data: MOCK_EMAIL });
  });

  it("fetches one communication with the detail selection", async () => {
    await handlers["get_communication"]({ communication_id: 501 });
    const [path, params, fallback] = mockFieldFallback.mock.calls[0];
    expect(path).toBe("/communications/501.json");
    expect(params.fields).toContain("documents{id,name,content_type,size}");
    expect(params.fields).toContain("communication_eml_file{id}");
    expect(fallback).not.toContain("{");
  });

  it("returns the full plain-text body, documents and the email file id", async () => {
    const out = parse(await handlers["get_communication"]({ communication_id: 501 }));
    expect(out.id).toBe(501);
    expect(out.type).toBe("email");
    expect(out.body).toContain("revised");
    expect(out.body).not.toContain("<");
    expect(out.matter).toEqual({ id: 42, display_number: "00042-Doe", description: "Doe v. Roe" });
    expect(out.documents).toEqual([{ id: 77, name: "terms.pdf", content_type: "application/pdf", size: 1024 }]);
    expect(out.eml_file_id).toBe(88);
  });

  it("does not shorten a long body", async () => {
    mockClioGet.mockResolvedValue({ data: MOCK_CALL });
    const out = parse(await handlers["get_communication"]({ communication_id: 502 }));
    expect(out.body).toHaveLength(600);
    expect(out.documents).toEqual([]);
    expect(out.eml_file_id).toBeNull();
  });

  it("audits the communication id and the matter it belongs to", async () => {
    await handlers["get_communication"]({ communication_id: 501 });
    const entry = mockAppendAuditLog.mock.calls[0][0];
    expect(entry.tool).toBe("get_communication");
    expect(entry.args).toEqual({ communication_id: 501 });
    expect(entry.matter_id).toBe(42);
  });

  it("returns an error and audits it when Clio fails", async () => {
    mockClioGet.mockRejectedValue(new Error("Clio API error 404: not found"));
    const result = await handlers["get_communication"]({ communication_id: 9 });
    expect(result.isError).toBe(true);
    expect(mockAppendAuditLog.mock.calls[0][0]).toMatchObject({ tool: "get_communication", outcome: "error" });
  });
});

describe("create_communication", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClioPost.mockResolvedValue({
      data: { id: 900, type: "PhoneCommunication", subject: "Call with client", date: "2026-12-18", received_at: "2026-12-18T15:00:00Z", matter: { id: 42, display_number: "00042-Doe" } },
    });
  });

  it("posts Clio's shape: class-name type, matter and typed parties", async () => {
    await handlers["create_communication"]({
      type: "phone",
      subject: "Call with client",
      body: "Discussed next steps.",
      received_at: "2026-12-18T15:00:00Z",
      matter_id: 42,
      senders: [{ id: 3, type: "user" }],
      receivers: [{ id: 9, type: "contact" }],
    });
    const [path, body, params] = mockClioPost.mock.calls[0];
    expect(path).toBe("/communications.json");
    expect(body).toEqual({
      data: {
        type: "PhoneCommunication",
        subject: "Call with client",
        body: "Discussed next steps.",
        received_at: "2026-12-18T15:00:00Z",
        matter: { id: 42 },
        senders: [{ id: 3, type: "User" }],
        receivers: [{ id: 9, type: "Contact" }],
      },
    });
    expect(params.fields).not.toContain("body");
  });

  it("defaults received_at to now and leaves out what was not given", async () => {
    const before = Date.now();
    await handlers["create_communication"]({ type: "email", subject: "Minutes", body: "Notes." });
    const data = mockClioPost.mock.calls[0][1].data;
    expect(Date.parse(data.received_at)).toBeGreaterThanOrEqual(before - 1000);
    expect(data.type).toBe("EmailCommunication");
    for (const key of ["matter", "senders", "receivers"]) expect(data, key).not.toHaveProperty(key);
  });

  it("confirms the write without echoing the body", async () => {
    const result = await handlers["create_communication"]({ type: "phone", subject: "Call with client", body: "Discussed next steps.", matter_id: 42 });
    const out = parse(result);
    expect(out.success).toBe(true);
    expect(out.communication).toMatchObject({ id: 900, type: "phone", matter: { id: 42, display_number: "00042-Doe" } });
    expect(result.content[0].text).not.toContain("Discussed next steps");
  });

  it("audits the write with its matter", async () => {
    await handlers["create_communication"]({ type: "phone", subject: "s", body: "b", matter_id: 42 });
    const entry = mockAppendAuditLog.mock.calls[0][0];
    expect(entry).toMatchObject({ tool: "create_communication", outcome: "success", matter_id: 42 });
  });

  it("returns an error and audits it when Clio refuses", async () => {
    mockClioPost.mockRejectedValue(new Error("Clio API error 403: forbidden"));
    const result = await handlers["create_communication"]({ type: "email", subject: "s", body: "b" });
    expect(result.isError).toBe(true);
    expect(mockAppendAuditLog.mock.calls[0][0].outcome).toBe("error");
  });
});

describe("update_communication", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClioPatch.mockResolvedValue({
      data: { id: 501, type: "EmailCommunication", subject: "Settlement proposal (revised)", date: "2026-11-02", received_at: "2026-11-02T14:05:00Z", matter: { id: 43, display_number: "00043-Doe" } },
    });
  });

  it("refuses a call that changes nothing, without calling Clio", async () => {
    const result = await handlers["update_communication"]({ communication_id: 501 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("at least one field");
    expect(mockClioPatch).not.toHaveBeenCalled();
  });

  it("patches only the fields given", async () => {
    await handlers["update_communication"]({ communication_id: 501, subject: "Settlement proposal (revised)", matter_id: 43, type: "email" });
    const [path, body] = mockClioPatch.mock.calls[0];
    expect(path).toBe("/communications/501.json");
    expect(body).toEqual({ data: { subject: "Settlement proposal (revised)", type: "EmailCommunication", matter: { id: 43 } } });
  });

  it("reports which fields changed and audits the call with its matter", async () => {
    const out = parse(await handlers["update_communication"]({ communication_id: 501, body: "New text", received_at: "2026-11-02T15:00:00Z" }));
    expect(out.updated_fields).toEqual(["body", "received_at"]);
    const entry = mockAppendAuditLog.mock.calls[0][0];
    expect(entry.tool).toBe("update_communication");
    expect(entry.args.communication_id).toBe(501);
    expect(entry.matter_id).toBe(43);
  });

  it("returns an error and audits it when Clio refuses", async () => {
    mockClioPatch.mockRejectedValue(new Error("Clio API error 404: not found"));
    const result = await handlers["update_communication"]({ communication_id: 9, subject: "x" });
    expect(result.isError).toBe(true);
    expect(mockAppendAuditLog.mock.calls[0][0]).toMatchObject({ tool: "update_communication", outcome: "error" });
  });
});
