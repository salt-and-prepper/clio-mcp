import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import z from "zod";
import { clioGetWithFieldFallback, extractNextPageToken } from "../utils/clioClient.js";
import { encodeCursor, decodeCursor } from "../utils/cursor.js";
import { appendAuditLog } from "../utils/auditLog.js";

// Lookups for the IDs other tools ask for (fields and order checked against Clio's
// OpenAPI spec, docs.developers.clio.com/openapi.json, 2026-12-19): practice_area_id on create_matter and
// update_matter, activity_description_id on log_time_entry and create_activity.
const PRACTICE_AREA_FIELDS = "id,name,code,category";
const PRACTICE_AREA_BASE_FIELDS = "id,name";
const ACTIVITY_DESCRIPTION_FIELDS = "id,name,type,category_type,default,visible_to_co_counsel,accessible_to_user,utbms_task_name";
const ACTIVITY_DESCRIPTION_BASE_FIELDS = "id,name";

function pageEnvelope(rows: any[], limit: number, meta: any) {
  const nextCursor = rows.length >= limit ? encodeCursor(extractNextPageToken(meta)) : null;
  return { total_count: meta?.records ?? rows.length, has_more: nextCursor !== null, next_cursor: nextCursor };
}

export function registerLookupTools(server: McpServer): void {
  server.registerTool(
    "list_practice_areas",
    {
      description:
        "List the firm's practice areas with their IDs, for practice_area_id on create_matter, update_matter and search_matters.",
      inputSchema: {
        limit: z.number().int().min(1).max(200).default(200).describe("Max results to return (1-200)"),
        page_token: z.string().optional().describe("next_cursor from a previous list_practice_areas response, to fetch the next page"),
      },
    },
    async ({ limit, page_token }) => {
      const args = { limit, page_token };
      try {
        const params: Record<string, string> = { fields: PRACTICE_AREA_FIELDS, limit: String(limit), order: "name(asc)" };
        if (page_token) params.page_token = decodeCursor(page_token);
        const { body: data, fields_warning } = await clioGetWithFieldFallback("/practice_areas.json", params, PRACTICE_AREA_BASE_FIELDS);
        const rows = (data.data ?? []) as any[];
        await appendAuditLog({ tool: "list_practice_areas", args, outcome: "success", result_count: rows.length });
        const result = {
          practice_areas: rows.map((p) => ({ id: p.id, name: p.name, code: p.code ?? null, category: p.category ?? null })),
          ...pageEnvelope(rows, limit, data.meta),
          ...(fields_warning ? { fields_warning } : {}),
        };
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        await appendAuditLog({ tool: "list_practice_areas", args, outcome: "error", error_message: err.message });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "list_activity_descriptions",
    {
      description:
        "List the firm's activity descriptions (billing codes) with their IDs, for activity_description_id on log_time_entry and create_activity.",
      inputSchema: {
        limit: z.number().int().min(1).max(200).default(200).describe("Max results to return (1-200)"),
        page_token: z.string().optional().describe("next_cursor from a previous list_activity_descriptions response, to fetch the next page"),
      },
    },
    async ({ limit, page_token }) => {
      const args = { limit, page_token };
      try {
        const params: Record<string, string> = { fields: ACTIVITY_DESCRIPTION_FIELDS, limit: String(limit) };
        if (page_token) params.page_token = decodeCursor(page_token);
        const { body: data, fields_warning } = await clioGetWithFieldFallback("/activity_descriptions.json", params, ACTIVITY_DESCRIPTION_BASE_FIELDS);
        const rows = (data.data ?? []) as any[];
        await appendAuditLog({ tool: "list_activity_descriptions", args, outcome: "success", result_count: rows.length });
        const result = {
          activity_descriptions: rows.map((a) => ({
            id: a.id,
            name: a.name,
            type: a.type ?? null,
            category_type: a.category_type ?? null,
            default: a.default ?? null,
            accessible_to_user: a.accessible_to_user ?? null,
            utbms_task_name: a.utbms_task_name ?? null,
          })),
          ...pageEnvelope(rows, limit, data.meta),
          ...(fields_warning ? { fields_warning } : {}),
        };
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        await appendAuditLog({ tool: "list_activity_descriptions", args, outcome: "error", error_message: err.message });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );
}
