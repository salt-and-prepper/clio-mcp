import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import z from "zod";
import { clioGet, clioPost, extractNextPageToken } from "../utils/clioClient.js";
import { encodeCursor, decodeCursor } from "../utils/cursor.js";
import { appendAuditLog } from "../utils/auditLog.js";

const CALENDAR_FIELDS = "id,summary,description,start_at,end_at,matter{id,display_number},attendees{id,name}";
/** list_calendar_entries also shows the owner, place, all-day flag and recurrence (Clio's CalendarEntry schema). */
const CALENDAR_LIST_FIELDS = `${CALENDAR_FIELDS},calendar_owner{id,name},location,all_day,recurrence_rule,updated_at`;

export function toIso(input: string, endOfDay = false): string {
  if (!/T/.test(input)) {
    return endOfDay ? `${input}T23:59:59` : `${input}T00:00:00`;
  }
  return input.length === 16 ? `${input}:00` : input;
}

export function registerCalendarTools(server: McpServer): void {
  server.registerTool(
    "list_calendar_entries",
    {
      description:
        "List calendar entries in Clio for a given date range, optionally for one matter or one calendar (a person's calendar: see list_calendars), or matching text.",
      inputSchema: {
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("ISO date (YYYY-MM-DD) — range start, inclusive"),
        to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("ISO date (YYYY-MM-DD) — range end, inclusive"),
        matter_id: z.number().int().positive().optional().describe("Only entries for this matter"),
        calendar_id: z.number().int().positive().optional().describe("Only entries on this calendar (see list_calendars)"),
        query: z.string().min(1).optional().describe("Text to look for in the entries"),
        updated_since: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/).optional().describe("Only entries changed at or after this time (YYYY-MM-DD or ISO 8601 date-time)"),
        limit: z.number().int().min(1).max(200).default(25).describe("Max results to return (1-200)"),
        page_token: z.string().optional().describe("next_cursor from a previous list_calendar_entries response, to fetch the next page"),
      },
    },
    async ({ from, to, matter_id, calendar_id, query, updated_since, limit, page_token }) => {
      const auditArgs = { from, to, matter_id, calendar_id, updated_since, limit, page_token };
      try {
        const params: Record<string, string> = {
          from: `${from}T00:00:00Z`,
          to: `${to}T23:59:59Z`,
          fields: CALENDAR_LIST_FIELDS,
          limit: String(limit),
        };
        if (matter_id) params["matter_id"] = String(matter_id);
        if (calendar_id) params["calendar_id"] = String(calendar_id);
        if (query) params["query"] = query;
        if (updated_since) params["updated_since"] = updated_since;
        if (page_token) params["page_token"] = decodeCursor(page_token);

        const data = await clioGet("/calendar_entries.json", params);
        const entries = data.data as any[];
        const nextCursor = entries.length >= limit ? encodeCursor(extractNextPageToken(data.meta)) : null;

        await appendAuditLog({
          tool: "list_calendar_entries",
          args: auditArgs,
          outcome: "success",
          result_count: entries?.length ?? 0,
        });

        const result = {
          entries: entries.map((e) => ({
            id: e.id,
            summary: e.summary,
            description: e.description ?? null,
            start_at: e.start_at,
            end_at: e.end_at,
            all_day: e.all_day ?? null,
            location: e.location ?? null,
            recurrence_rule: e.recurrence_rule ?? null,
            calendar_owner: e.calendar_owner ? { id: e.calendar_owner.id, name: e.calendar_owner.name } : null,
            matter: e.matter ? { id: e.matter.id, display_number: e.matter.display_number } : null,
            attendees: (e.attendees ?? []).map((a: any) => ({ id: a.id, name: a.name })),
          })),
          total_count: data.meta?.records ?? entries.length,
          has_more: nextCursor !== null,
          next_cursor: nextCursor,
        };

        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        await appendAuditLog({ tool: "list_calendar_entries", args: auditArgs, outcome: "error", error_message: err.message });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "list_calendars",
    {
      description: "List calendars available in Clio — use the returned id as calendar_owner_id when creating entries",
      inputSchema: {
        limit: z.number().int().min(1).max(200).default(25).describe("Max results to return (1-200)"),
        page_token: z.string().optional().describe("next_cursor from a previous list_calendars response, to fetch the next page"),
      },
    },
    async ({ limit, page_token }) => {
      try {
        const params: Record<string, string> = { writeable: "true", fields: "id,name,type,color", limit: String(limit) };
        if (page_token) params["page_token"] = decodeCursor(page_token);

        const data = await clioGet("/calendars.json", params);
        const calendars = data.data as any[];
        const nextCursor = calendars.length >= limit ? encodeCursor(extractNextPageToken(data.meta)) : null;

        await appendAuditLog({
          tool: "list_calendars",
          args: { limit, page_token },
          outcome: "success",
          result_count: calendars?.length ?? 0,
        });

        const result = {
          calendars: calendars.map((c) => ({
            id: c.id,
            name: c.name,
            type: c.type ?? null,
            color: c.color ?? null,
          })),
          has_more: nextCursor !== null,
          next_cursor: nextCursor,
        };

        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        await appendAuditLog({ tool: "list_calendars", args: { limit, page_token }, outcome: "error", error_message: err.message });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "create_calendar_entry",
    {
      description: "Create a calendar entry (hearing, deadline, meeting) in Clio",
      inputSchema: {
        summary: z.string().min(1).describe("Short title of the event"),
        start_at: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/).describe("Date or datetime in local time — YYYY-MM-DD, YYYY-MM-DDTHH:MM, or YYYY-MM-DDTHH:MM:SS"),
        end_at: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/).describe("Date or datetime in local time — YYYY-MM-DD, YYYY-MM-DDTHH:MM, or YYYY-MM-DDTHH:MM:SS"),
        calendar_owner_id: z.number().int().positive().describe("Calendar ID to post this entry to — use list_calendars to find available IDs"),
        description: z.string().optional().describe("Detailed description of the event"),
        all_day: z.boolean().optional().describe("Whether the event spans the full day"),
        matter_id: z.number().int().positive().optional().describe("Matter ID to associate this entry with"),
        location: z.string().optional().describe("Geographic location of the event"),
        send_email_notification: z.boolean().optional().describe("Send email notifications to attendees"),
        attendee_ids: z.array(z.number().int().positive()).optional().describe("List of Clio user IDs to invite as attendees"),
        recurrence_rule: z
          .string()
          .regex(/^FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(;[A-Z]+=[A-Za-z0-9,:+-]+)*$/)
          .optional()
          .describe("Repeat the event: an iCalendar RRULE without the RRULE: prefix, e.g. FREQ=WEEKLY;BYDAY=MO;COUNT=10 or FREQ=MONTHLY;BYMONTHDAY=1;UNTIL=20271231T000000Z"),
      },
    },
    async ({ summary, start_at, end_at, calendar_owner_id, description, all_day, matter_id, location, send_email_notification, attendee_ids, recurrence_rule }) => {
      const auditArgs = { start_at, end_at, calendar_owner_id, matter_id, recurrence_rule };
      try {
        const body: Record<string, unknown> = {
          summary,
          start_at: toIso(start_at),
          end_at: toIso(end_at, true),
          calendar_owner: { id: calendar_owner_id },
        };
        if (description !== undefined)               body.description = description;
        if (all_day !== undefined)                   body.all_day = all_day;
        if (matter_id !== undefined)                 body.matter = { id: matter_id };
        if (location !== undefined)                  body.location = location;
        if (send_email_notification !== undefined)   body.send_email_notification = send_email_notification;
        if (attendee_ids?.length)                    body.attendees = attendee_ids.map((id) => ({ id }));
        if (recurrence_rule !== undefined)           body.recurrence_rule = recurrence_rule;

        const data = await clioPost("/calendar_entries.json", { data: body }, { fields: CALENDAR_FIELDS });
        const entry = data.data as any;

        await appendAuditLog({ tool: "create_calendar_entry", args: auditArgs, outcome: "success" });

        const result = {
          id: entry.id,
          summary: entry.summary,
          description: entry.description ?? null,
          start_at: entry.start_at,
          end_at: entry.end_at,
          recurrence_rule: entry.recurrence_rule ?? recurrence_rule ?? null,
          matter: entry.matter ? { id: entry.matter.id, display_number: entry.matter.display_number } : null,
          attendees: (entry.attendees ?? []).map((a: any) => ({ id: a.id, name: a.name })),
        };

        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        await appendAuditLog({ tool: "create_calendar_entry", args: auditArgs, outcome: "error", error_message: err.message });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );
}
