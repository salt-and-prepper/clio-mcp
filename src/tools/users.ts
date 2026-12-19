import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import z from "zod";
import { clioGet, clioGetWithFieldFallback, ClioApiError, extractNextPageToken } from "../utils/clioClient.js";
import { encodeCursor, decodeCursor } from "../utils/cursor.js";
import { appendAuditLog } from "../utils/auditLog.js";

const USER_LIST_FIELDS = "id,name,email,enabled,subscription_type,initials";
const USER_DETAIL_FIELDS = "id,name,email,enabled,subscription_type,initials,created_at,updated_at";
/** The signed-in user. The expansions are asked for separately, so a Clio app without access to them still gets the rest. */
const CURRENT_USER_BASE_FIELDS =
  "id,name,first_name,last_name,initials,email,enabled,account_owner,subscription_type,roles,time_zone,default_calendar_id";
const CURRENT_USER_FIELDS =
  `${CURRENT_USER_BASE_FIELDS},account{id,name},job_title{id,name},groups{id,name,type},default_activity_description{id,name}`;

const ATTRIBUTION =
  "Clio saves this user on what you create through this connection: the author of notes, the user of " +
  "communications, the assigner of tasks, the creator of documents, and the user of time entries and " +
  "expenses (log_time_entry, create_activity) unless you pass user_id. It is not set automatically as a " +
  "matter's responsible or originating attorney, a task's assignee, or a calendar entry's calendar: pass " +
  "this id (or default_calendar_id for create_calendar_entry's calendar_owner_id) when the work is this user's.";

export function registerUserTools(server: McpServer): void {
  server.registerTool(
    "list_users",
    {
      description:
        "List Clio firm users (attorneys and staff) with their IDs. Use this to look up user IDs needed for create_matter (responsible_attorney_id, originating_attorney_id) and other tools.",
      inputSchema: {
        name: z.string().optional().describe("Filter by name (partial match)"),
        subscription_type: z
          .enum(["attorney", "nonattorney"])
          .optional()
          .describe("Filter to attorneys only or non-attorneys only"),
        enabled: z
          .boolean()
          .optional()
          .describe("Return only enabled (active) accounts (omit to return all)"),
        limit: z.number().int().min(1).max(2000).default(200).describe("Max results to return (1-2000)"),
        page_token: z.string().optional().describe("next_cursor from a previous list_users response, to fetch the next page"),
      },
    },
    async ({ name, subscription_type, enabled, limit, page_token }) => {
      try {
        const params: Record<string, string> = {
          fields: USER_LIST_FIELDS,
          limit: String(limit),
        };
        if (enabled !== undefined) params.enabled = String(enabled);
        if (name) params.name = name;
        if (subscription_type) params.subscription_type = subscription_type;
        if (page_token) params.page_token = decodeCursor(page_token);

        const data = await clioGet("/users.json", params);
        const users = data.data as any[];
        const nextCursor = users.length >= limit ? encodeCursor(extractNextPageToken(data.meta)) : null;

        await appendAuditLog({
          tool: "list_users",
          args: { name, subscription_type, enabled, limit, page_token },
          outcome: "success",
          result_count: users?.length ?? 0,
        });

        const result = {
          users: users.map((u) => ({
            id: u.id,
            name: u.name,
            email: u.email ?? null,
            initials: u.initials ?? null,
            subscription_type: u.subscription_type ?? null,
            enabled: u.enabled,
          })),
          total_count: data.meta?.records ?? users.length,
          has_more: nextCursor !== null,
          next_cursor: nextCursor,
        };

        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        await appendAuditLog({
          tool: "list_users",
          args: { name, subscription_type, enabled, limit, page_token },
          outcome: "error",
          error_message: err.message,
        });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "get_current_user",
    {
      description:
        "Which Clio user this connection is signed in as: id, name, email, initials, attorney or " +
        "non-attorney, roles, groups, time zone, default calendar and the firm account. Call it before " +
        "creating anything, to know who Clio will record as the author and to fill fields such as " +
        "responsible_attorney_id, assignee_id or calendar_owner_id with this user's ids. Read-only.",
      inputSchema: {},
    },
    async () => {
      try {
        const { body, fields_warning } = await clioGetWithFieldFallback(
          "/users/who_am_i.json",
          { fields: CURRENT_USER_FIELDS },
          CURRENT_USER_BASE_FIELDS
        );
        const u = body.data ?? {};
        const ref = (x: any) => (x && x.id !== undefined ? { id: x.id, name: x.name ?? null } : null);

        const result = {
          user: {
            id: u.id,
            name: u.name ?? null,
            first_name: u.first_name ?? null,
            last_name: u.last_name ?? null,
            initials: u.initials ?? null,
            email: u.email ?? null,
            subscription_type: u.subscription_type ?? null,
            roles: Array.isArray(u.roles) ? u.roles : [],
            account_owner: u.account_owner ?? null,
            enabled: u.enabled ?? null,
            time_zone: u.time_zone ?? null,
            default_calendar_id: u.default_calendar_id ?? null,
            job_title: ref(u.job_title),
            groups: Array.isArray(u.groups) ? u.groups.map((g: any) => ({ id: g.id, name: g.name ?? null, type: g.type ?? null })) : [],
            default_activity_description: ref(u.default_activity_description),
          },
          account: ref(u.account),
          attribution: ATTRIBUTION,
          ...(fields_warning && { fields_warning }),
        };

        await appendAuditLog({ tool: "get_current_user", args: {}, outcome: "success", clio_user_id: u.id !== undefined ? String(u.id) : undefined });

        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        await appendAuditLog({ tool: "get_current_user", args: {}, outcome: "error", error_message: err.message });
        const hint =
          err instanceof ClioApiError && err.statusCode === 403
            ? " The Clio app may lack permission to read users."
            : "";
        return { content: [{ type: "text", text: `Error: ${err.message}${hint}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "get_user",
    {
      description: "Get details for a single Clio user by their user ID",
      inputSchema: {
        user_id: z.number().int().positive().describe("The Clio user ID"),
      },
    },
    async ({ user_id }) => {
      try {
        const data = await clioGet(`/users/${user_id}.json`, { fields: USER_DETAIL_FIELDS });
        const u = data.data;

        const result = {
          id: u.id,
          name: u.name,
          email: u.email ?? null,
          initials: u.initials ?? null,
          subscription_type: u.subscription_type ?? null,
          enabled: u.enabled,
          created_at: u.created_at,
          updated_at: u.updated_at,
        };

        await appendAuditLog({ tool: "get_user", args: { user_id }, outcome: "success" });

        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        if (err instanceof ClioApiError && err.statusCode === 404) {
          await appendAuditLog({ tool: "get_user", args: { user_id }, outcome: "not_found", result_count: 0 });
          return { content: [{ type: "text", text: `User ${user_id} not found.` }] };
        }
        await appendAuditLog({ tool: "get_user", args: { user_id }, outcome: "error", error_message: err.message });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );
}
