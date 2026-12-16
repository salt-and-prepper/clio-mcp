import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import z from "zod";
import { clioGetWithFieldFallback, extractNextPageToken } from "../utils/clioClient.js";
import { appendAuditLog } from "../utils/auditLog.js";
import { stripHtml } from "../utils/text.js";

/**
 * Communications are Clio's log of emails and phone calls
 * (`EmailCommunication`, `PhoneCommunication`): who wrote or called whom, when,
 * about which matter, and what was said. Firms use them for email text, call
 * logs and meeting minutes, so for many matters this is where the history is.
 */
const PARTY_FIELDS = "id,name,type";
const COMMUNICATION_LIST_FIELDS =
  "id,type,subject,body,date,received_at,matter{id,display_number}," +
  `senders{${PARTY_FIELDS}},receivers{${PARTY_FIELDS}},user{id,name},time_entries_count,created_at,updated_at`;
const COMMUNICATION_DETAIL_FIELDS =
  "id,type,subject,body,date,received_at,matter{id,display_number,description}," +
  `senders{${PARTY_FIELDS}},receivers{${PARTY_FIELDS}},user{id,name},` +
  "documents{id,name,content_type,size},communication_eml_file{id},time_entries_count,created_at,updated_at";
/** Used only when Clio rejects part of a selection: the communication's own columns, no expansions. */
const COMMUNICATION_BASE_FIELDS = "id,type,subject,body,date,received_at,time_entries_count,created_at,updated_at";

const CLIO_TYPES = { email: "EmailCommunication", phone: "PhoneCommunication" } as const;
/** A list shows enough of each body to recognise it; get_communication returns the whole text. */
const BODY_PREVIEW_CHARS = 500;

function shortType(type: unknown): string | null {
  if (type === CLIO_TYPES.email) return "email";
  if (type === CLIO_TYPES.phone) return "phone";
  return typeof type === "string" ? type : null;
}

function party(p: any) {
  return { id: p?.id ?? null, name: p?.name ?? null, type: p?.type ?? null };
}

function bodyText(body: unknown): string {
  const text = stripHtml(body);
  return typeof text === "string" ? text : "";
}

function summarize(c: any) {
  return {
    id: c.id,
    type: shortType(c.type),
    subject: c.subject ?? null,
    // `date` is when the email or call happened; `created_at` is when it was logged.
    date: c.date ?? null,
    received_at: c.received_at ?? null,
    matter: c.matter ? { id: c.matter.id, display_number: c.matter.display_number } : null,
    senders: (c.senders ?? []).map(party),
    receivers: (c.receivers ?? []).map(party),
    logged_by: c.user ? { id: c.user.id, name: c.user.name } : null,
    time_entries_count: c.time_entries_count ?? null,
    created_at: c.created_at ?? null,
    updated_at: c.updated_at ?? null,
  };
}

export function registerCommunicationTools(server: McpServer): void {
  server.registerTool(
    "list_communications",
    {
      description:
        "List communications in Clio: logged emails and phone calls, newest first. Filter by matter, contact, type, " +
        "text in the subject or body, or a received date range. Each body is shortened to a preview; use " +
        "get_communication for the full text.",
      inputSchema: {
        matter_id: z.number().int().positive().optional().describe("Only communications filed on this matter"),
        contact_id: z.number().int().positive().optional().describe("Only communications with this contact"),
        type: z.enum(["email", "phone"]).optional().describe("Only emails or only phone calls; omit for both"),
        query: z.string().min(1).optional().describe("Text to look for in the subject or body"),
        received_since: z.string().optional().describe("ISO-8601 date-time; only communications on or after it"),
        received_before: z.string().optional().describe("ISO-8601 date-time; only communications on or before it"),
        limit: z.number().int().min(1).max(200).default(25).describe("Max results to return (1-200)"),
        page_token: z.string().optional().describe("Cursor from a previous list_communications response to fetch the next page"),
      },
    },
    async ({ matter_id, contact_id, type, query, received_since, received_before, limit, page_token }) => {
      const auditArgs = { matter_id, contact_id, type, query, received_since, received_before, limit, page_token };
      try {
        const params: Record<string, string> = {
          fields: COMMUNICATION_LIST_FIELDS,
          limit: String(limit),
          order: "date(desc)",
        };
        if (matter_id) params["matter_id"] = String(matter_id);
        if (contact_id) params["contact_id"] = String(contact_id);
        if (type) params["type"] = CLIO_TYPES[type];
        if (query) params["query"] = query;
        if (received_since) params["received_since"] = received_since;
        if (received_before) params["received_before"] = received_before;
        if (page_token) params["page_token"] = page_token;

        const { body: data, fields_warning } = await clioGetWithFieldFallback(
          "/communications.json",
          params,
          COMMUNICATION_BASE_FIELDS
        );
        const communications = (data.data ?? []) as any[];
        const nextPageToken = communications.length >= limit ? extractNextPageToken(data.meta) : null;

        await appendAuditLog({
          tool: "list_communications",
          args: auditArgs,
          outcome: "success",
          result_count: communications.length,
          ...(matter_id && { matter_id }),
        });

        if (communications.length === 0) {
          return { content: [{ type: "text", text: "No communications found." }] };
        }

        const result = {
          communications: communications.map((c) => {
            const text = bodyText(c.body);
            return {
              ...summarize(c),
              body_preview: text.slice(0, BODY_PREVIEW_CHARS),
              body_truncated: text.length > BODY_PREVIEW_CHARS,
            };
          }),
          total_count: data.meta?.records ?? communications.length,
          has_more: nextPageToken !== null,
          next_page_token: nextPageToken,
          ...(fields_warning && { fields_warning }),
        };

        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        await appendAuditLog({
          tool: "list_communications",
          args: auditArgs,
          outcome: "error",
          error_message: err.message,
          ...(matter_id && { matter_id }),
        });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "get_communication",
    {
      description:
        "Get one communication (a logged email or phone call) by ID: the full body as plain text, who it was " +
        "between, the matter it is filed on, and any attached documents.",
      inputSchema: {
        communication_id: z.number().int().positive().describe("Communication ID"),
      },
    },
    async ({ communication_id }) => {
      try {
        const { body: data, fields_warning } = await clioGetWithFieldFallback(
          `/communications/${communication_id}.json`,
          { fields: COMMUNICATION_DETAIL_FIELDS },
          COMMUNICATION_BASE_FIELDS
        );
        const c = data.data;
        const matterId: number | undefined = c?.matter?.id ?? undefined;

        await appendAuditLog({
          tool: "get_communication",
          args: { communication_id },
          outcome: "success",
          ...(matterId && { matter_id: matterId }),
        });

        const result = {
          ...summarize(c),
          matter: c.matter
            ? { id: c.matter.id, display_number: c.matter.display_number, description: c.matter.description ?? null }
            : null,
          body: bodyText(c.body),
          documents: (c.documents ?? []).map((d: any) => ({
            id: d.id,
            name: d.name ?? null,
            content_type: d.content_type ?? null,
            size: d.size ?? null,
          })),
          eml_file_id: c.communication_eml_file?.id ?? null,
          ...(fields_warning && { fields_warning }),
        };

        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        await appendAuditLog({
          tool: "get_communication",
          args: { communication_id },
          outcome: "error",
          error_message: err.message,
        });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );
}
