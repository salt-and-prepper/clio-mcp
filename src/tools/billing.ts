import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import z from "zod";
import { clioGet, clioGetAllPages, clioGetWithFieldFallback, ClioApiError, extractNextPageToken } from "../utils/clioClient.js";
import { encodeCursor, decodeCursor } from "../utils/cursor.js";
import { appendAuditLog } from "../utils/auditLog.js";

const BILL_FIELDS = "id,number,issued_at,due_at,balance,total,state";

// Fields, filters and orders below are from Clio's OpenAPI spec
// (docs.developers.clio.com/openapi.json, 2026-12-19). Each richer selection
// falls back to a base one if Clio rejects a field.
const BILL_LIST_BASE = "id,number,state,issued_at,due_at,total,balance";
const BILL_LIST_FIELDS = `${BILL_LIST_BASE},paid,paid_at,last_sent_at,client{id,name},matters{id,display_number}`;
const BILL_DETAIL_FIELDS = `${BILL_LIST_FIELDS},subject,start_at,end_at,sub_total,tax_sum,total_tax,credits_issued,pending,type,kind`;
const BILL_STATES = ["draft", "awaiting_approval", "awaiting_payment", "paid", "void"] as const;
const BILL_ORDERS = ["due_at(asc)", "due_at(desc)", "issued_at(desc)", "issued_at(asc)", "balance(desc)", "number(desc)", "id(desc)"] as const;
const PAYMENT_BASE = "id,date,amount,payment_type";
const PAYMENT_FIELDS = `${PAYMENT_BASE},description,voided_at,bill{id,number},matter{id,display_number},contact{id,name}`;
const BALANCE_FIELDS = "account_balances{id,name,type,balance,currency_id}";
const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const ISO_TIME = z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/);

/** Whole days past the due date (0 when not yet due or no due date). */
export function daysOverdue(dueAt: string | null | undefined, today: string = new Date().toISOString().slice(0, 10)): number {
  if (!dueAt) return 0;
  const days = Math.floor((Date.parse(today) - Date.parse(dueAt.slice(0, 10))) / 86_400_000);
  return days > 0 ? days : 0;
}

function billSummary(b: any) {
  const balance = b.balance ?? null;
  return {
    id: b.id,
    number: b.number ?? null,
    state: b.state ?? null,
    issued_at: b.issued_at ?? null,
    due_at: b.due_at ?? null,
    total: b.total ?? null,
    balance,
    paid: b.paid ?? null,
    paid_at: b.paid_at ?? null,
    days_overdue: balance ? daysOverdue(b.due_at) : 0,
    last_sent_at: b.last_sent_at ?? null,
    client: b.client ? { id: b.client.id, name: b.client.name } : null,
    matters: (b.matters ?? []).map((m: any) => ({ id: m.id, display_number: m.display_number })),
  };
}

const errorResult = (err: any) => ({ content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true });
const jsonResult = (o: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(o, null, 2) }] });

export function registerBillingTools(server: McpServer): void {
  server.registerTool(
    "get_billing_summary",
    {
      description: "Get a billing summary for a matter — total billed, outstanding balance, and last invoice date",
      inputSchema: {
        matter_id: z.number().int().positive().describe("The Clio matter ID"),
      },
    },
    async ({ matter_id }) => {
      try {
        const bills = await clioGetAllPages("/bills.json", {
          matter_id: String(matter_id),
          fields: BILL_FIELDS,
        });

        const activeBills = bills.filter((b) => b.state !== "draft" && b.state !== "void");
        const total_billed = activeBills.reduce((s: number, b: any) => s + (b.total ?? 0), 0);
        const total_outstanding = activeBills.reduce((s: number, b: any) => s + (b.balance ?? 0), 0);
        const last_invoice_date =
          activeBills
            .map((b: any) => b.issued_at)
            .filter(Boolean)
            .sort()
            .at(-1) ?? null;

        const result = {
          matter_id,
          bill_count: activeBills.length,
          total_billed,
          total_outstanding,
          last_invoice_date,
        };

        await appendAuditLog({ tool: "get_billing_summary", args: { matter_id }, outcome: "success", matter_id });

        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        await appendAuditLog({ tool: "get_billing_summary", args: { matter_id }, outcome: "error", error_message: err.message, matter_id });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "list_bills",
    {
      description:
        "List bills (invoices) firm-wide or for a client or matter, by state (e.g. awaiting_payment), overdue, issue or due dates. Each bill carries its balance and days overdue.",
      inputSchema: {
        state: z.enum(BILL_STATES).optional().describe("Bill state, e.g. awaiting_payment for unpaid issued bills, draft for drafts"),
        overdue_only: z.boolean().optional().describe("Only bills past their due date"),
        client_id: z.number().int().positive().optional().describe("Only this client's bills (a contact id)"),
        matter_id: z.number().int().positive().optional().describe("Only bills for this matter"),
        issued_after: ISO_DATE.optional().describe("Issued on or after (YYYY-MM-DD)"),
        issued_before: ISO_DATE.optional().describe("Issued on or before (YYYY-MM-DD)"),
        due_after: ISO_DATE.optional().describe("Due on or after (YYYY-MM-DD)"),
        due_before: ISO_DATE.optional().describe("Due on or before (YYYY-MM-DD)"),
        order: z.enum(BILL_ORDERS).optional().describe("Sort order, e.g. due_at(asc) for oldest due first"),
        limit: z.number().int().min(1).max(200).default(25).describe("Max results to return (1-200)"),
        page_token: z.string().optional().describe("next_cursor from a previous list_bills response, to fetch the next page"),
      },
    },
    async ({ state, overdue_only, client_id, matter_id, issued_after, issued_before, due_after, due_before, order, limit, page_token }) => {
      const args = { state, overdue_only, client_id, matter_id, issued_after, issued_before, due_after, due_before, order, limit, page_token };
      try {
        const params: Record<string, string> = { fields: BILL_LIST_FIELDS, limit: String(limit) };
        if (state) params.state = state;
        if (overdue_only) params.overdue_only = "true";
        if (client_id) params.client_id = String(client_id);
        if (matter_id) params.matter_id = String(matter_id);
        if (issued_after) params.issued_after = issued_after;
        if (issued_before) params.issued_before = issued_before;
        if (due_after) params.due_after = due_after;
        if (due_before) params.due_before = due_before;
        if (order) params.order = order;
        if (page_token) params.page_token = decodeCursor(page_token);
        const { body: data, fields_warning } = await clioGetWithFieldFallback("/bills.json", params, BILL_LIST_BASE);
        const bills = (data.data ?? []) as any[];
        const nextCursor = bills.length >= limit ? encodeCursor(extractNextPageToken(data.meta)) : null;
        await appendAuditLog({ tool: "list_bills", args, outcome: "success", result_count: bills.length, ...(matter_id && { matter_id }) });
        return jsonResult({
          bills: bills.map(billSummary),
          total_count: data.meta?.records ?? bills.length,
          has_more: nextCursor !== null,
          next_cursor: nextCursor,
          ...(fields_warning ? { fields_warning } : {}),
        });
      } catch (err: any) {
        await appendAuditLog({ tool: "list_bills", args, outcome: "error", error_message: err.message, ...(matter_id && { matter_id }) });
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "get_bill",
    {
      description: "Get one bill (invoice): state, dates, totals, tax, balance, days overdue, client and matters.",
      inputSchema: { bill_id: z.number().int().positive().describe("The Clio bill ID") },
    },
    async ({ bill_id }) => {
      try {
        const { body: data, fields_warning } = await clioGetWithFieldFallback(`/bills/${bill_id}.json`, { fields: BILL_DETAIL_FIELDS }, BILL_LIST_BASE);
        const b = data.data;
        await appendAuditLog({ tool: "get_bill", args: { bill_id }, outcome: "success" });
        return jsonResult({
          ...billSummary(b),
          subject: b.subject ?? null,
          type: b.type ?? null,
          kind: b.kind ?? null,
          period: { start_at: b.start_at ?? null, end_at: b.end_at ?? null },
          sub_total: b.sub_total ?? null,
          tax: b.total_tax ?? b.tax_sum ?? null,
          credits_issued: b.credits_issued ?? null,
          pending: b.pending ?? null,
          ...(fields_warning ? { fields_warning } : {}),
        });
      } catch (err: any) {
        if (err instanceof ClioApiError && err.statusCode === 404) {
          await appendAuditLog({ tool: "get_bill", args: { bill_id }, outcome: "success" });
          return { content: [{ type: "text" as const, text: `Bill ${bill_id} not found.` }] };
        }
        await appendAuditLog({ tool: "get_bill", args: { bill_id }, outcome: "error", error_message: err.message });
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "unpaid_bills_by_age",
    {
      description:
        "Firm-wide (or one client's, matter's or attorney's) unpaid bills grouped by age: not yet due, 1-30, 31-60, 61-90 and over 90 days overdue, with totals per group and the clients owing most.",
      inputSchema: {
        client_id: z.number().int().positive().optional().describe("Only this client's bills"),
        matter_id: z.number().int().positive().optional().describe("Only this matter's bills"),
        responsible_attorney_id: z.number().int().positive().optional().describe("Only bills on matters this user is responsible for"),
        top_clients: z.number().int().min(0).max(50).default(10).describe("How many of the clients owing most to list"),
      },
    },
    async ({ client_id, matter_id, responsible_attorney_id, top_clients }) => {
      const args = { client_id, matter_id, responsible_attorney_id, top_clients };
      try {
        const params: Record<string, string> = { fields: "id,due_at,balance,client{id,name}", state: "awaiting_payment", limit: "200" };
        if (client_id) params.client_id = String(client_id);
        if (matter_id) params.matter_id = String(matter_id);
        if (responsible_attorney_id) params.responsible_attorney_id = String(responsible_attorney_id);
        const bills = (await clioGetAllPages("/bills.json", params)).filter((b: any) => (b.balance ?? 0) > 0);
        const buckets = [
          { label: "not_yet_due", min: -Infinity, max: 0 },
          { label: "1_30", min: 1, max: 30 },
          { label: "31_60", min: 31, max: 60 },
          { label: "61_90", min: 61, max: 90 },
          { label: "over_90", min: 91, max: Infinity },
        ].map((x) => ({ ...x, bill_count: 0, balance: 0 }));
        const byClient = new Map<string, { id: number | null; name: string | null; balance: number; bill_count: number; oldest_due_at: string | null }>();
        for (const b of bills) {
          const days = b.due_at ? Math.floor((Date.parse(new Date().toISOString().slice(0, 10)) - Date.parse(String(b.due_at).slice(0, 10))) / 86_400_000) : 0;
          const bucket = buckets.find((x) => days >= x.min && days <= x.max)!;
          bucket.bill_count++;
          bucket.balance += b.balance;
          const key = String(b.client?.id ?? "none");
          const c = byClient.get(key) ?? { id: b.client?.id ?? null, name: b.client?.name ?? null, balance: 0, bill_count: 0, oldest_due_at: null };
          c.balance += b.balance;
          c.bill_count++;
          if (b.due_at && (!c.oldest_due_at || b.due_at < c.oldest_due_at)) c.oldest_due_at = b.due_at;
          byClient.set(key, c);
        }
        const round = (n: number) => Math.round(n * 100) / 100;
        await appendAuditLog({ tool: "unpaid_bills_by_age", args, outcome: "success", result_count: bills.length, ...(matter_id && { matter_id }) });
        return jsonResult({
          as_of: new Date().toISOString().slice(0, 10),
          unpaid_bill_count: bills.length,
          total_outstanding: round(bills.reduce((n: number, b: any) => n + b.balance, 0)),
          by_age: buckets.map(({ label, bill_count, balance }) => ({ age: label, bill_count, balance: round(balance) })),
          top_clients: [...byClient.values()].sort((a, b) => b.balance - a.balance).slice(0, top_clients).map((c) => ({ ...c, balance: round(c.balance) })),
        });
      } catch (err: any) {
        await appendAuditLog({ tool: "unpaid_bills_by_age", args, outcome: "error", error_message: err.message, ...(matter_id && { matter_id }) });
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "get_trust_balances",
    {
      description:
        "Trust (and operating) account balances for one matter or one client (contact). Clio's API can't list trust requests; use list_payments and list_bills for money in and out.",
      inputSchema: {
        matter_id: z.number().int().positive().optional().describe("The matter; give this or contact_id"),
        contact_id: z.number().int().positive().optional().describe("The client (contact); give this or matter_id"),
      },
    },
    async ({ matter_id, contact_id }) => {
      if (!matter_id === !contact_id) return errorResult(new Error("give exactly one of matter_id or contact_id"));
      const args = { matter_id, contact_id };
      try {
        const path = matter_id ? `/matters/${matter_id}.json` : `/contacts/${contact_id}.json`;
        const data = await clioGet(path, { fields: `id,${matter_id ? "display_number" : "name"},${BALANCE_FIELDS}` });
        const rec = data.data ?? {};
        const balances = (rec.account_balances ?? []).map((a: any) => ({ account_id: a.id, account_name: a.name ?? null, type: a.type ?? null, balance: a.balance ?? null, currency_id: a.currency_id ?? null }));
        await appendAuditLog({ tool: "get_trust_balances", args, outcome: "success", result_count: balances.length, ...(matter_id && { matter_id }) });
        return jsonResult({
          ...(matter_id ? { matter: { id: rec.id, display_number: rec.display_number ?? null } } : { contact: { id: rec.id, name: rec.name ?? null } }),
          trust_total: Math.round(balances.filter((b: any) => /trust/i.test(String(b.type))).reduce((n: number, b: any) => n + (b.balance ?? 0), 0) * 100) / 100,
          account_balances: balances,
        });
      } catch (err: any) {
        await appendAuditLog({ tool: "get_trust_balances", args, outcome: "error", error_message: err.message, ...(matter_id && { matter_id }) });
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "list_payments",
    {
      description: "List payments applied to bills (Clio allocations), by bill, client, matter or recent changes, newest first by default.",
      inputSchema: {
        bill_id: z.number().int().positive().optional().describe("Only payments on this bill"),
        contact_id: z.number().int().positive().optional().describe("Only payments from this client"),
        matter_id: z.number().int().positive().optional().describe("Only payments for this matter"),
        updated_since: ISO_TIME.optional().describe("Only payments changed at or after this time (YYYY-MM-DD or ISO 8601 date-time)"),
        order: z.enum(["date(desc)", "date(asc)", "id(desc)"]).default("date(desc)").describe("Sort order"),
        limit: z.number().int().min(1).max(200).default(25).describe("Max results to return (1-200)"),
        page_token: z.string().optional().describe("next_cursor from a previous list_payments response, to fetch the next page"),
      },
    },
    async ({ bill_id, contact_id, matter_id, updated_since, order, limit, page_token }) => {
      const args = { bill_id, contact_id, matter_id, updated_since, order, limit, page_token };
      try {
        const params: Record<string, string> = { fields: PAYMENT_FIELDS, limit: String(limit), order, status: "valid" };
        if (bill_id) params.bill_id = String(bill_id);
        if (contact_id) params.contact_id = String(contact_id);
        if (matter_id) params.matter_id = String(matter_id);
        if (updated_since) params.updated_since = updated_since;
        if (page_token) params.page_token = decodeCursor(page_token);
        const { body: data, fields_warning } = await clioGetWithFieldFallback("/allocations.json", params, PAYMENT_BASE);
        const rows = (data.data ?? []) as any[];
        const nextCursor = rows.length >= limit ? encodeCursor(extractNextPageToken(data.meta)) : null;
        await appendAuditLog({ tool: "list_payments", args, outcome: "success", result_count: rows.length, ...(matter_id && { matter_id }) });
        return jsonResult({
          payments: rows.map((a) => ({
            id: a.id,
            date: a.date ?? null,
            amount: a.amount ?? null,
            payment_type: a.payment_type ?? null,
            description: a.description ?? null,
            voided_at: a.voided_at ?? null,
            bill: a.bill ? { id: a.bill.id, number: a.bill.number ?? null } : null,
            matter: a.matter ? { id: a.matter.id, display_number: a.matter.display_number ?? null } : null,
            contact: a.contact ? { id: a.contact.id, name: a.contact.name ?? null } : null,
          })),
          total_count: data.meta?.records ?? rows.length,
          has_more: nextCursor !== null,
          next_cursor: nextCursor,
          ...(fields_warning ? { fields_warning } : {}),
        });
      } catch (err: any) {
        await appendAuditLog({ tool: "list_payments", args, outcome: "error", error_message: err.message, ...(matter_id && { matter_id }) });
        return errorResult(err);
      }
    }
  );
}
