import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import z from "zod";
import { clioGet, ClioApiError } from "../utils/clioClient.js";
import { appendAuditLog } from "../utils/auditLog.js";
import { stripHtml } from "../utils/text.js";
import { documentPreviewUrl } from "../utils/webLinks.js";

/**
 * One matter's history in a single list. Clio's API has no timeline endpoint
 * (the web app's timeline isn't published), so this reads each kind of dated
 * record on the matter and merges them newest first. It can't show field-level
 * changes (who changed a status or a custom field): Clio's API keeps no such log.
 *
 * Cost is bounded: a start date is required; every source is one request (Clio
 * has no batch endpoint), filtered to the window by Clio wherever its API
 * allows, with only the fields the timeline shows; time, expense and fixed-fee
 * entries share one request; long text (note and email bodies) is only fetched
 * when include_text is set. At most 9 requests (8 kinds of record plus the matter), run in parallel.
 */
export const TIMELINE_TYPES = [
  "matter", "note", "communication", "document", "task", "calendar", "time_entry", "expense", "bill", "payment",
] as const;
type TimelineType = (typeof TIMELINE_TYPES)[number];

type TimelineEvent = {
  at: string;
  type: TimelineType;
  event: string;
  title: string | null;
  who: string | null;
  detail: string | null;
  id: number | null;
  link?: string | null;
};

type SourceResult = { events: TimelineEvent[]; capped: boolean };

const DATE_OR_DATETIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const SNIPPET = 200;
const MATTER_FIELDS = "id,display_number,description,status,open_date,pending_date,close_date,created_at";

function snippet(text: unknown): string | null {
  const plain = stripHtml(text);
  if (typeof plain !== "string" || !plain.trim()) return null;
  const flat = plain.replace(/\s+/g, " ").trim();
  return flat.length > SNIPPET ? `${flat.slice(0, SNIPPET - 1)}…` : flat;
}

/** Milliseconds for sorting and windowing; a bare date counts as its UTC midnight. */
function when(value: string): number {
  return Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
}

function dateOnly(value: string): string {
  return value.slice(0, 10);
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** A bare start date means the start of that day; a bare end date, its last second (UTC). */
function windowBounds(since: string, until: string | undefined): { since: string; until: string } {
  return {
    since: DATE_ONLY.test(since) ? `${since}T00:00:00Z` : since,
    until: until === undefined ? new Date().toISOString() : DATE_ONLY.test(until) ? `${until}T23:59:59Z` : until,
  };
}

const name = (x: any): string | null => (x && typeof x.name === "string" ? x.name : null);
const names = (xs: any): string => (Array.isArray(xs) ? xs.map(name).filter(Boolean).join(", ") : "");

type Window = { since: string; until: string; cap: number; text: boolean };

async function list(path: string, params: Record<string, string>, cap: number): Promise<{ rows: any[]; capped: boolean }> {
  const data = await clioGet(path, { ...params, limit: String(cap) });
  const rows = (data?.data as any[]) ?? [];
  return { rows, capped: rows.length >= cap };
}

type SourceKey = "note" | "communication" | "document" | "task" | "calendar" | "activity" | "bill" | "payment";

/** Which timeline types each request serves. */
const SOURCE_TYPES: Record<SourceKey, TimelineType[]> = {
  note: ["note"], communication: ["communication"], document: ["document"], task: ["task"], calendar: ["calendar"],
  activity: ["time_entry", "expense"], bill: ["bill"], payment: ["payment"],
};

const SOURCES: Record<SourceKey, (matterId: number, w: Window, wanted: Set<TimelineType>) => Promise<SourceResult>> = {
  async note(matterId, w) {
    // Clio filters notes by creation time only; the note's own date is windowed below.
    const { rows, capped } = await list("/notes.json", {
      matter_id: String(matterId), type: "Matter", order: "date(desc)", created_since: w.since,
      fields: `id,subject,date,created_at,author{id,name}${w.text ? ",detail" : ""}`,
    }, w.cap);
    return {
      capped,
      events: rows.map((n) => ({
        at: n.date ?? n.created_at, type: "note", event: "note", title: n.subject ?? null,
        who: name(n.author), detail: w.text ? snippet(n.detail) : null, id: n.id ?? null,
      })),
    };
  },

  async communication(matterId, w) {
    const params: Record<string, string> = {
      matter_id: String(matterId), order: "received_at(desc)", received_since: w.since, received_before: w.until,
      fields: `id,type,subject,date,received_at,senders{id,name},receivers{id,name},user{id,name}${w.text ? ",body" : ""}`,
    };
    const { rows, capped } = await list("/communications.json", params, w.cap);
    return {
      capped,
      events: rows.map((c) => {
        const from = names(c.senders);
        const to = names(c.receivers);
        const parties = [from && `from ${from}`, to && `to ${to}`].filter(Boolean).join(" ");
        const body = w.text ? snippet(c.body) : null;
        return {
          at: c.received_at ?? c.date, type: "communication",
          event: c.type === "PhoneCommunication" ? "phone_call" : c.type === "EmailCommunication" ? "email" : "communication",
          title: c.subject ?? null, who: name(c.user),
          detail: [parties, body].filter(Boolean).join(": ") || null, id: c.id ?? null,
        };
      }),
    };
  },

  async document(matterId, w) {
    // Clio has no "created before" filter for documents; until is applied below.
    const params: Record<string, string> = {
      matter_id: String(matterId), order: "created_at(desc)", created_since: w.since,
      fields: "id,name,created_at,parent{id,type},creator{id,name},document_category{id,name}",
    };
    const { rows, capped } = await list("/documents.json", params, w.cap);
    return {
      capped,
      events: rows.map((d) => ({
        at: d.created_at, type: "document", event: "document_added", title: d.name ?? null,
        who: name(d.creator), detail: d.document_category?.name ? `category: ${d.document_category.name}` : null,
        id: d.id ?? null, link: documentPreviewUrl(d.parent, d.id),
      })),
    };
  },

  async task(matterId, w) {
    // updated_since catches tasks created in the window and older tasks completed in it.
    const params: Record<string, string> = {
      matter_id: String(matterId), order: "id(desc)", updated_since: w.since,
      fields: "id,name,status,priority,due_at,created_at,completed_at,assignee{id,name}",
    };
    const { rows, capped } = await list("/tasks.json", params, w.cap);
    const events: TimelineEvent[] = [];
    for (const t of rows) {
      const due = t.due_at ? `due ${dateOnly(t.due_at)}` : null;
      events.push({
        at: t.created_at, type: "task", event: "task_created", title: t.name ?? null, who: name(t.assignee),
        detail: [t.status && `status ${t.status}`, due].filter(Boolean).join(", ") || null, id: t.id ?? null,
      });
      if (t.completed_at) {
        events.push({ at: t.completed_at, type: "task", event: "task_completed", title: t.name ?? null, who: name(t.assignee), detail: null, id: t.id ?? null });
      }
    }
    return { capped, events };
  },

  async calendar(matterId, w) {
    const params: Record<string, string> = {
      matter_id: String(matterId), from: w.since, to: w.until,
      fields: `id,summary,start_at,end_at,all_day${w.text ? ",description" : ""}`,
    };
    const { rows, capped } = await list("/calendar_entries.json", params, w.cap);
    return {
      capped,
      events: rows.map((e) => ({
        at: e.start_at, type: "calendar", event: "calendar_entry", title: e.summary ?? null, who: null,
        detail: w.text ? snippet(e.description) : null, id: e.id ?? null,
      })),
    };
  },


  activity: (matterId, w, wanted) => activities(matterId, w, wanted),

  async bill(matterId, w) {
    const params: Record<string, string> = {
      matter_id: String(matterId), order: "issued_at(desc)", fields: "id,number,state,issued_at,due_at,total,balance",
      issued_after: dateOnly(w.since), issued_before: dateOnly(w.until),
    };
    const { rows, capped } = await list("/bills.json", params, w.cap);
    return {
      capped,
      events: rows.filter((b) => b.issued_at).map((b) => ({
        at: b.issued_at, type: "bill", event: "bill_issued", title: b.number ? `Bill ${b.number}` : "Bill", who: null,
        detail: [b.state, b.total != null && `total ${b.total}`, b.balance != null && `balance ${b.balance}`].filter(Boolean).join(", ") || null,
        id: b.id ?? null,
      })),
    };
  },

  async payment(matterId, w) {
    // Clio filters payments by creation time only; the payment date is windowed below.
    const { rows, capped } = await list("/allocations.json", {
      matter_id: String(matterId), status: "valid", order: "date(desc)", created_since: w.since,
      fields: "id,date,amount,bill{id,number}",
    }, w.cap);
    return {
      capped,
      events: rows.map((a) => ({
        at: a.date, type: "payment", event: "payment", title: a.amount != null ? `Payment ${a.amount}` : "Payment", who: null,
        detail: a.bill?.number ? `on bill ${a.bill.number}` : null, id: a.id ?? null,
      })),
    };
  },
};

const EXPENSE_TYPES = new Set(["ExpenseEntry", "HardCostEntry", "SoftCostEntry"]);

/** Time, expense and fixed-fee entries in one request; split into the timeline's types afterwards. */
async function activities(matterId: number, w: Window, wanted: Set<TimelineType>): Promise<SourceResult> {
  const params: Record<string, string> = {
    matter_id: String(matterId), order: "date(desc)", start_date: dateOnly(w.since), end_date: dateOnly(w.until),
    fields: `id,type,date,quantity_in_hours,total,user{id,name},activity_description{id,name}${w.text ? ",note" : ""}`,
  };
  // Only one of the two kinds wanted: let Clio filter, so no rows are fetched to be dropped.
  if (wanted.has("time_entry") && !wanted.has("expense")) params["type"] = "TimeEntry";
  const { rows, capped } = await list("/activities.json", params, w.cap);
  const events: TimelineEvent[] = [];
  for (const a of rows) {
    const kind: TimelineType = EXPENSE_TYPES.has(a.type) ? "expense" : "time_entry";
    if (!wanted.has(kind)) continue;
    const note = w.text ? snippet(a.note) : null;
    events.push({
      at: a.date, type: kind,
      event: a.type === "FixedFee" ? "fixed_fee" : kind,
      title: name(a.activity_description) ?? note ?? (kind === "expense" ? "Expense" : a.type === "FixedFee" ? "Fixed fee" : "Time entry"),
      who: name(a.user),
      detail: [
        a.type === "TimeEntry" && a.quantity_in_hours != null ? `${a.quantity_in_hours} h` : null,
        a.total != null ? `total ${a.total}` : null,
        name(a.activity_description) ? note : null,
      ].filter(Boolean).join(", ") || null,
      id: a.id ?? null,
    });
  }
  return { capped, events };
}

function matterEvents(m: any): TimelineEvent[] {
  const out: TimelineEvent[] = [];
  const add = (at: unknown, event: string) => {
    if (typeof at === "string" && at) out.push({ at, type: "matter", event, title: m.display_number ?? null, who: null, detail: null, id: m.id ?? null });
  };
  add(m.created_at, "matter_created");
  add(m.open_date, "matter_opened");
  add(m.pending_date, "matter_pending");
  add(m.close_date, "matter_closed");
  return out;
}

export function registerTimelineTools(server: McpServer): void {
  server.registerTool(
    "get_matter_timeline",
    {
      description:
        "One matter's history in a single list, newest first: when it was opened, pended or closed, and its notes, " +
        "emails and calls, documents added, tasks created and completed, calendar entries, time and expense entries, " +
        "bills issued and payments received, between since (required) and until (default now; a future until also " +
        "shows upcoming calendar entries). Ask for a short window and only the types you need: each kind of record is " +
        "one Clio request. Titles only by default; include_text adds the first 200 characters of notes, emails and " +
        "entries. It can't show field-level changes, such as who changed a status or custom field: Clio's API keeps no " +
        "such history. If a kind of record filled its quota (truncated_sources), call again with until set to next_until.",
      inputSchema: {
        matter_id: z.number().int().positive().describe("The Clio matter ID"),
        since: z.string().regex(DATE_OR_DATETIME).describe("Start of the window (YYYY-MM-DD or ISO 8601). Required"),
        until: z.string().regex(DATE_OR_DATETIME).optional().describe("End of the window (YYYY-MM-DD or ISO 8601; default now)"),
        types: z.array(z.enum(TIMELINE_TYPES)).min(1).optional().describe("Only these kinds of events (default: all). Each kind left out saves a Clio request"),
        include_text: z.boolean().optional().describe("Add the first 200 characters of notes, emails, calendar descriptions and entry notes (default: titles only)"),
        limit: z.number().int().min(1).max(200).default(100).describe("Max events to return, and the most each kind of record may fetch (1-200)"),
      },
    },
    async ({ matter_id, since, until, types, include_text, limit }) => {
      const bounds = windowBounds(since, until);
      const auditArgs = { matter_id, since, until, types, include_text, limit };
      if (when(bounds.since) > when(bounds.until)) {
        return { content: [{ type: "text", text: "Error: since is after until" }], isError: true };
      }
      const wanted = new Set<TimelineType>(types ?? TIMELINE_TYPES);
      const w: Window = { since: bounds.since, until: bounds.until, cap: limit, text: include_text === true };

      // Every request goes out at once; the matter's own record also confirms it exists.
      const kinds = (Object.keys(SOURCES) as SourceKey[]).filter((k) => SOURCE_TYPES[k].some((t) => wanted.has(t)));
      const settledP = Promise.allSettled(kinds.map((k) => SOURCES[k](matter_id, w, wanted)));

      let matter: any;
      try {
        matter = (await clioGet(`/matters/${matter_id}.json`, { fields: MATTER_FIELDS })).data;
      } catch (err: any) {
        await settledP;
        if (err instanceof ClioApiError && err.statusCode === 404) {
          await appendAuditLog({ tool: "get_matter_timeline", args: auditArgs, outcome: "not_found", result_count: 0, matter_id });
          return { content: [{ type: "text", text: `Matter ${matter_id} not found.` }] };
        }
        await appendAuditLog({ tool: "get_matter_timeline", args: auditArgs, outcome: "error", error_message: err.message, matter_id });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }

      const settled = await settledP;

      let events: TimelineEvent[] = wanted.has("matter") ? matterEvents(matter) : [];
      const truncated: string[] = [];
      const unavailable: Array<{ type: string; error: string }> = [];
      settled.forEach((r, i) => {
        if (r.status === "fulfilled") {
          events.push(...r.value.events);
          if (r.value.capped) truncated.push(...SOURCE_TYPES[kinds[i]].filter((t) => wanted.has(t)));
        } else {
          const e: any = r.reason;
          unavailable.push({
            type: SOURCE_TYPES[kinds[i]].filter((t) => wanted.has(t)).join(","),
            error: e instanceof ClioApiError ? `HTTP ${e.statusCode}` : String(e?.message ?? e).slice(0, 120),
          });
        }
      });

      const lo = when(w.since);
      const hi = when(w.until);
      events = events
        .filter((e) => typeof e.at === "string" && !Number.isNaN(when(e.at)))
        .filter((e) => when(e.at) >= lo && when(e.at) <= hi)
        .sort((a, b) => when(b.at) - when(a.at));
      const more = events.length > limit || truncated.length > 0;
      events = events.slice(0, limit);

      const counts: Record<string, number> = {};
      for (const e of events) counts[e.type] = (counts[e.type] ?? 0) + 1;

      await appendAuditLog({ tool: "get_matter_timeline", args: auditArgs, outcome: "success", result_count: events.length, matter_id });

      const result = {
        matter: { id: matter.id, display_number: matter.display_number ?? null, description: matter.description ?? null, status: matter.status ?? null },
        window: { since: w.since, until: w.until },
        requests: kinds.length + 1,
        events,
        counts,
        ...(truncated.length ? { truncated_sources: truncated } : {}),
        ...(unavailable.length ? { unavailable_sources: unavailable } : {}),
        next_until: more && events.length ? events[events.length - 1].at : null,
      };
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );
}
