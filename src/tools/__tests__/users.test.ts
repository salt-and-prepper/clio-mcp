import { vi, describe, it, expect, beforeEach } from "vitest";
import { encodeCursor } from "../../utils/cursor.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const { mockClioGet, mockAppendAuditLog } = vi.hoisted(() => ({
  mockClioGet: vi.fn(),
  mockAppendAuditLog: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../utils/clioClient.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/clioClient.js")>();
  return {
    ...actual,
    clioGet: mockClioGet,
    // The real helper calls the module's own clioGet; this one mirrors it on the mock.
    clioGetWithFieldFallback: async (path: string, params: Record<string, string>, fallback: string) => {
      try {
        return { body: await mockClioGet(path, params) };
      } catch (err: any) {
        if (!(err instanceof actual.ClioApiError && err.statusCode === 400 && /is not a valid field/i.test(err.message))) throw err;
        return { body: await mockClioGet(path, { ...params, fields: fallback }), fields_warning: "retried without expansions" };
      }
    },
  };
});

vi.mock("../../utils/auditLog.js", () => ({
  appendAuditLog: mockAppendAuditLog,
}));

import { ClioApiError } from "../../utils/clioClient.js";
import { registerUserTools } from "../users.js";

function buildHandlers(): Record<string, Function> {
  const handlers: Record<string, Function> = {};
  const mockServer = {
    registerTool: vi.fn((name: string, _schema: unknown, handler: Function) => {
      handlers[name] = handler;
    }),
  } as unknown as McpServer;
  registerUserTools(mockServer);
  return handlers;
}

describe("list_users", () => {
  let handlers: Record<string, Function>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAppendAuditLog.mockResolvedValue(undefined);
    handlers = buildHandlers();
  });

  it("converts boolean enabled=true to string 'true' in API params", async () => {
    mockClioGet.mockResolvedValue({ data: [] });
    await handlers["list_users"]({ enabled: true, limit: 10 });
    expect(mockClioGet).toHaveBeenCalledWith(
      "/users.json",
      expect.objectContaining({ enabled: "true" })
    );
  });

  it("converts boolean enabled=false to string 'false' in API params", async () => {
    mockClioGet.mockResolvedValue({ data: [] });
    await handlers["list_users"]({ enabled: false, limit: 10 });
    expect(mockClioGet).toHaveBeenCalledWith(
      "/users.json",
      expect.objectContaining({ enabled: "false" })
    );
  });

  it("does NOT send enabled in API params when enabled is undefined", async () => {
    mockClioGet.mockResolvedValue({ data: [] });
    await handlers["list_users"]({ limit: 10 });
    const calledParams = mockClioGet.mock.calls[0][1] as Record<string, string>;
    expect(calledParams).not.toHaveProperty("enabled");
  });

  it("passes name filter to API params when provided", async () => {
    mockClioGet.mockResolvedValue({ data: [] });
    await handlers["list_users"]({ name: "Jane", limit: 10 });
    expect(mockClioGet).toHaveBeenCalledWith(
      "/users.json",
      expect.objectContaining({ name: "Jane" })
    );
  });

  it("passes subscription_type filter to API params when provided", async () => {
    mockClioGet.mockResolvedValue({ data: [] });
    await handlers["list_users"]({ subscription_type: "attorney", limit: 10 });
    expect(mockClioGet).toHaveBeenCalledWith(
      "/users.json",
      expect.objectContaining({ subscription_type: "attorney" })
    );
  });

  it("omits name and subscription_type from params when not provided", async () => {
    mockClioGet.mockResolvedValue({ data: [] });
    await handlers["list_users"]({ limit: 10 });
    const calledParams = mockClioGet.mock.calls[0][1] as Record<string, string>;
    expect(calledParams).not.toHaveProperty("name");
    expect(calledParams).not.toHaveProperty("subscription_type");
  });

  it("logs outcome 'success' with correct result_count on successful fetch", async () => {
    const fakeUsers = [
      { id: 1, name: "Alice", email: "a@x.com", initials: "A", subscription_type: "attorney", enabled: true },
      { id: 2, name: "Bob", email: "b@x.com", initials: "B", subscription_type: "nonattorney", enabled: true },
    ];
    mockClioGet.mockResolvedValue({ data: fakeUsers });
    await handlers["list_users"]({ limit: 50 });
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ tool: "list_users", outcome: "success", result_count: 2 })
    );
  });

  it("returns a JSON result with has_more: false and logs result_count 0 when API returns empty array", async () => {
    mockClioGet.mockResolvedValue({ data: [] });
    const result = await handlers["list_users"]({ limit: 10 });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.users).toEqual([]);
    expect(parsed.has_more).toBe(false);
    expect(parsed.next_cursor).toBeNull();
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "success", result_count: 0 })
    );
  });

  it("logs outcome 'error' with error_message on API failure", async () => {
    mockClioGet.mockRejectedValue(new Error("Network timeout"));
    const result = await handlers["list_users"]({ limit: 10 });
    expect(result.isError).toBe(true);
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ tool: "list_users", outcome: "error", error_message: "Network timeout" })
    );
  });

  it("returns has_more: false and next_cursor: null on a short final page", async () => {
    mockClioGet.mockResolvedValue({ data: [{ id: 1, name: "Alice" }], meta: { records: 1, paging: {} } });
    const result = await handlers["list_users"]({ limit: 25 }) as any;
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.has_more).toBe(false);
    expect(parsed.next_cursor).toBeNull();
  });

  it("returns has_more: true and the extracted token when a next page cursor is present", async () => {
    mockClioGet.mockResolvedValue({
      data: [{ id: 1, name: "Alice" }, { id: 2, name: "Bob" }],
      meta: { records: 10, paging: { next: "https://app.clio.com/api/v4/users.json?page_token=abc123" } },
    });
    const result = await handlers["list_users"]({ limit: 2 }) as any;
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.has_more).toBe(true);
    expect(parsed.next_cursor).toBe(encodeCursor("abc123"));
  });

  it("forwards page_token into the outgoing request params when supplied", async () => {
    mockClioGet.mockResolvedValue({ data: [{ id: 1, name: "Alice" }], meta: { records: 1 } });
    await handlers["list_users"]({ limit: 25, page_token: "xyz" });
    expect(mockClioGet).toHaveBeenCalledWith(
      "/users.json",
      expect.objectContaining({ page_token: "xyz" }),
    );
  });
});

describe("get_user", () => {
  let handlers: Record<string, Function>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAppendAuditLog.mockResolvedValue(undefined);
    handlers = buildHandlers();
  });

  it("returns user data and logs outcome 'success' on found user", async () => {
    const fakeUser = {
      id: 42, name: "Alice", email: "a@x.com", initials: "A",
      subscription_type: "attorney", enabled: true,
      created_at: "2024-01-01T00:00:00Z", updated_at: "2024-01-02T00:00:00Z",
    };
    mockClioGet.mockResolvedValue({ data: fakeUser });
    const result = await handlers["get_user"]({ user_id: 42 });
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ tool: "get_user", args: { user_id: 42 }, outcome: "success" })
    );
    expect(result.content[0].text).toContain("Alice");
  });

  it("logs outcome 'not_found' with result_count 0 and returns not-found message on 404", async () => {
    mockClioGet.mockRejectedValue(new ClioApiError(404, "Not Found"));
    const result = await handlers["get_user"]({ user_id: 99 });
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: "get_user",
        args: { user_id: 99 },
        outcome: "not_found",
        result_count: 0,
      })
    );
    expect(result.content[0].text).toBe("User 99 not found.");
    expect(result.isError).toBeUndefined();
  });

  it("logs outcome 'error' on non-404 ClioApiError", async () => {
    mockClioGet.mockRejectedValue(new ClioApiError(500, "Internal Server Error"));
    const result = await handlers["get_user"]({ user_id: 99 });
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: "get_user",
        outcome: "error",
        error_message: "Internal Server Error",
      })
    );
    expect(result.isError).toBe(true);
  });

  it("logs outcome 'error' on generic non-ClioApiError failure", async () => {
    mockClioGet.mockRejectedValue(new Error("Connection refused"));
    const result = await handlers["get_user"]({ user_id: 99 });
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ tool: "get_user", outcome: "error", error_message: "Connection refused" })
    );
    expect(result.isError).toBe(true);
  });
});

describe("get_current_user", () => {
  let handlers: Record<string, Function>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAppendAuditLog.mockResolvedValue(undefined);
    handlers = buildHandlers();
  });

  const WHO = {
    id: 345, name: "Pat Lawyer", first_name: "Pat", last_name: "Lawyer", initials: "PL",
    email: "pat@example.com", enabled: true, account_owner: false, subscription_type: "Attorney",
    roles: ["admin"], time_zone: "Eastern Time (US & Canada)", default_calendar_id: 901,
    account: { id: 77, name: "Example LLP" }, job_title: { id: 3, name: "Associate" },
    groups: [{ id: 5, name: "Litigation", type: "user_group" }],
    default_activity_description: { id: 8, name: "Research" },
  };

  it("asks who_am_i with the expansions and returns the user, account and attribution", async () => {
    mockClioGet.mockResolvedValue({ data: WHO });
    const res = await handlers["get_current_user"]({});
    const [path, params] = mockClioGet.mock.calls[0];
    expect(path).toBe("/users/who_am_i.json");
    expect(params.fields).toContain("account{id,name}");
    expect(params.fields).toContain("default_calendar_id");
    const out = JSON.parse(res.content[0].text);
    expect(out.user).toMatchObject({ id: 345, name: "Pat Lawyer", initials: "PL", subscription_type: "Attorney",
      roles: ["admin"], default_calendar_id: 901, job_title: { id: 3, name: "Associate" },
      groups: [{ id: 5, name: "Litigation", type: "user_group" }], default_activity_description: { id: 8, name: "Research" } });
    expect(out.account).toEqual({ id: 77, name: "Example LLP" });
    expect(out.attribution).toContain("author of notes");
    expect(out.attribution).toContain("calendar_owner_id");
    expect(out.fields_warning).toBeUndefined();
    expect(mockAppendAuditLog).toHaveBeenCalledWith({ tool: "get_current_user", args: {}, outcome: "success", clio_user_id: "345" });
  });

  it("falls back to the base fields when Clio rejects an expansion", async () => {
    mockClioGet
      .mockRejectedValueOnce(new ClioApiError(400, "Clio API error 400: account is not a valid field"))
      .mockResolvedValueOnce({ data: { id: 345, name: "Pat Lawyer" } });
    const res = await handlers["get_current_user"]({});
    expect(mockClioGet).toHaveBeenCalledTimes(2);
    expect(mockClioGet.mock.calls[1][1].fields).not.toContain("account{");
    const out = JSON.parse(res.content[0].text);
    expect(out.user.id).toBe(345);
    expect(out.account).toBeNull();
    expect(out.user.groups).toEqual([]);
    expect(out.fields_warning).toBeTruthy();
  });

  it("explains a 403", async () => {
    mockClioGet.mockRejectedValue(new ClioApiError(403, "Forbidden"));
    const res = await handlers["get_current_user"]({});
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("may lack permission to read users");
  });
});
