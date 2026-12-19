import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import z from "zod";
import { clioGetWithFieldFallback, clioPatch, clioPost, extractNextPageToken } from "../utils/clioClient.js";
import { encodeCursor, decodeCursor } from "../utils/cursor.js";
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
/** What create/update read back: enough to confirm the write, never the body. */
const COMMUNICATION_WRITE_FIELDS = "id,type,subject,date,received_at,matter{id,display_number}";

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

const partySchema = z.object({
  id: z.number().int().positive().describe("Clio user or contact ID"),
  type: z.enum(["user", "contact"]).describe("user (someone at the firm) or contact"),
});

function toClioParties(parties: { id: number; type: "user" | "contact" }[] | undefined) {
  return parties?.map((p) => ({ id: p.id, type: p.type === "user" ? "User" : "Contact" }));
}

function writtenSummary(c: any, matterFallback?: number) {
  return {
    id: c?.id ?? null,
    type: shortType(c?.type),
    subject: c?.subject ?? null,
    date: c?.date ?? null,
    received_at: c?.received_at ?? null,
    matter: c?.matter ? { id: c.matter.id, display_number: c.matter.display_number } : (matterFallback ? { id: matterFallback } : null),
  };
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
        page_token: z.string().optional().describe("next_cursor from a previous list_communications response, to fetch the next page"),
      },
    },
    async ({ matter_id, contact_id, type, query, received_since, received_before, limit, page_token }) => {
      // Never the query: it is search text over email and call contents.
      const auditArgs = { matter_id, contact_id, type, received_since, received_before, limit, page_token };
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
        if (page_token) params["page_token"] = decodeCursor(page_token);

        const { body: data, fields_warning } = await clioGetWithFieldFallback(
          "/communications.json",
          params,
          COMMUNICATION_BASE_FIELDS
        );
        const communications = (data.data ?? []) as any[];
        const nextCursor = communications.length >= limit ? encodeCursor(extractNextPageToken(data.meta)) : null;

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
          has_more: nextCursor !== null,
          next_cursor: nextCursor,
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

  server.registerTool(
    "create_communication",
    {
      description:
        "Log a communication in Clio: an email or phone call (or meeting minutes recorded as one), usually against a " +
        "matter. Senders and receivers are optional Clio users or contacts. received_at defaults to now.",
      inputSchema: {
        type: z.enum(["email", "phone"]).describe("email or phone"),
        subject: z.string().min(1).describe("Subject line"),
        body: z.string().min(1).describe("The text: the email, the call notes or the minutes"),
        received_at: z.string().optional().describe("ISO-8601 date-time the email or call happened; defaults to now"),
        matter_id: z.number().int().positive().optional().describe("Matter to file it on"),
        senders: z.array(partySchema).max(50).optional().describe("Who it was from"),
        receivers: z.array(partySchema).max(50).optional().describe("Who it was to"),
      },
    },
    async ({ type, subject, body, received_at, matter_id, senders, receivers }) => {
      // Never the subject or body.
      const auditArgs = { type, received_at, matter_id, senders, receivers };
      try {
        const payload: Record<string, unknown> = {
          type: CLIO_TYPES[type],
          subject,
          body,
          received_at: received_at ?? new Date().toISOString(),
        };
        if (matter_id) payload["matter"] = { id: matter_id };
        if (senders?.length) payload["senders"] = toClioParties(senders);
        if (receivers?.length) payload["receivers"] = toClioParties(receivers);

        const data = await clioPost("/communications.json", { data: payload }, { fields: COMMUNICATION_WRITE_FIELDS });

        await appendAuditLog({
          tool: "create_communication",
          args: auditArgs,
          outcome: "success",
          ...(matter_id && { matter_id }),
        });

        return {
          content: [{
            type: "text",
            text: JSON.stringify({ success: true, communication: writtenSummary(data.data, matter_id) }, null, 2),
          }],
        };
      } catch (err: any) {
        await appendAuditLog({
          tool: "create_communication",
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
    "update_communication",
    {
      description:
        "Correct a logged communication in Clio: its subject, body, type, date or matter. Only the fields given " +
        "are changed; senders, receivers and attachments are left alone.",
      inputSchema: {
        communication_id: z.number().int().positive().describe("ID of the communication to update"),
        subject: z.string().min(1).optional().describe("New subject line"),
        body: z.string().min(1).optional().describe("New text"),
        type: z.enum(["email", "phone"]).optional().describe("New type"),
        received_at: z.string().optional().describe("New ISO-8601 date-time"),
        matter_id: z.number().int().positive().optional().describe("File it on this matter instead"),
      },
    },
    async ({ communication_id, subject, body, type, received_at, matter_id }) => {
      const changed = Object.entries({ subject, body, type, received_at, matter_id })
        .filter(([, v]) => v !== undefined)
        .map(([k]) => k);
      // Which text fields were changed, never their content.
      const auditArgs = {
        communication_id, type, received_at, matter_id,
        ...(subject !== undefined && { subject: "[redacted]" }),
        ...(body !== undefined && { body: "[redacted]" }),
      };
      if (changed.length === 0) {
        return { content: [{ type: "text", text: "Error: at least one field to update must be provided" }], isError: true };
      }
      try {
        const payload: Record<string, unknown> = {};
        if (subject !== undefined) payload["subject"] = subject;
        if (body !== undefined) payload["body"] = body;
        if (type !== undefined) payload["type"] = CLIO_TYPES[type];
        if (received_at !== undefined) payload["received_at"] = received_at;
        if (matter_id !== undefined) payload["matter"] = { id: matter_id };

        const data = await clioPatch(
          `/communications/${communication_id}.json`,
          { data: payload },
          { fields: COMMUNICATION_WRITE_FIELDS }
        );
        const c = data.data;
        const matterId: number | undefined = c?.matter?.id ?? matter_id;

        await appendAuditLog({
          tool: "update_communication",
          args: auditArgs,
          outcome: "success",
          ...(matterId && { matter_id: matterId }),
        });

        return {
          content: [{
            type: "text",
            text: JSON.stringify({ success: true, updated_fields: changed, communication: writtenSummary(c, matter_id) }, null, 2),
          }],
        };
      } catch (err: any) {
        await appendAuditLog({
          tool: "update_communication",
          args: auditArgs,
          outcome: "error",
          error_message: err.message,
          ...(matter_id && { matter_id }),
        });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );
}
