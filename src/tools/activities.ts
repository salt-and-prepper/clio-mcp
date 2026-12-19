import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import z from "zod";
import { clioGet, clioGetWithFieldFallback, clioPost, extractNextPageToken } from "../utils/clioClient.js";
import { encodeCursor, decodeCursor } from "../utils/cursor.js";
import { appendAuditLog } from "../utils/auditLog.js";

const ACTIVITY_FIELDS = "id,date,quantity_in_hours,price,total,note,matter{id,display_number},user{id,name}";
/** list_time_entries adds billing state, the billing code and timestamps (all in Clio's Activity schema). */
const TIME_ENTRY_LIST_FIELDS = `${ACTIVITY_FIELDS},billed,non_billable,activity_description{id,name},created_at,updated_at`;
const TIME_ENTRY_STATUSES = ["unbilled", "billed", "billable", "non_billable", "draft", "written_off"] as const;
const TIME_ENTRY_ORDERS = ["date(desc)", "date(asc)", "updated_at(desc)", "id(desc)", "total(desc)"] as const;

/** Expense reads. Category and quantity are optional expansions; a rejection falls back to the base set. */
const EXPENSE_BASE_FIELDS = "id,type,date,price,total,note,matter{id,display_number},user{id,name}";
const EXPENSE_FIELDS = `${EXPENSE_BASE_FIELDS},quantity,expense_category{id,name}`;

export function registerActivityTools(server: McpServer): void {
  server.registerTool(
    "list_expenses",
    {
      description:
        "List expenses (disbursements and costs) from Clio, the counterpart to list_time_entries. " +
        "Filter by matter, user and date range. Defaults to ExpenseEntry; pass HardCostEntry or SoftCostEntry for firms that record costs that way.",
      inputSchema: {
        matter_id: z.number().int().positive().optional().describe("Filter by matter ID"),
        user_id: z.number().int().positive().optional().describe("Filter by the Clio user who recorded the expense"),
        start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("ISO date (YYYY-MM-DD) — expenses on or after this date"),
        end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("ISO date (YYYY-MM-DD) — expenses on or before this date"),
        expense_type: z.enum(["ExpenseEntry", "HardCostEntry", "SoftCostEntry"]).default("ExpenseEntry").describe("Clio activity type to list"),
        limit: z.number().int().min(1).max(200).default(25).describe("Max results to return (1-200)"),
        page_token: z.string().optional().describe("next_cursor from a previous list_expenses response, to fetch the next page"),
      },
    },
    async ({ matter_id, user_id, start_date, end_date, expense_type, limit, page_token }) => {
      const auditArgs = { matter_id, user_id, start_date, end_date, expense_type, limit, page_token };
      try {
        const params: Record<string, string> = {
          fields: EXPENSE_FIELDS,
          limit: String(limit),
          type: expense_type,
        };
        if (matter_id) params["matter_id"] = String(matter_id);
        if (user_id) params["user_id"] = String(user_id);
        if (start_date) params["start_date"] = start_date;
        if (end_date) params["end_date"] = end_date;
        if (page_token) params["page_token"] = decodeCursor(page_token);

        const { body: data, fields_warning } = await clioGetWithFieldFallback("/activities.json", params, EXPENSE_BASE_FIELDS);
        const entries = data.data as any[];
        const nextCursor = entries.length >= limit ? encodeCursor(extractNextPageToken(data.meta)) : null;

        await appendAuditLog({
          tool: "list_expenses",
          args: auditArgs,
          outcome: "success",
          result_count: entries?.length ?? 0,
          ...(matter_id && { matter_id }),
        });

        const result = {
          expenses: entries.map((e) => ({
            id: e.id,
            type: e.type ?? expense_type,
            date: e.date,
            quantity: e.quantity ?? null,
            price: e.price ?? null,
            total: e.total,
            category: e.expense_category ? { id: e.expense_category.id, name: e.expense_category.name } : null,
            description: e.note ?? null,
            matter: e.matter ? { id: e.matter.id, display_number: e.matter.display_number } : null,
            user: e.user ? { id: e.user.id, name: e.user.name } : null,
          })),
          total_count: data.meta?.records ?? entries.length,
          has_more: nextCursor !== null,
          next_cursor: nextCursor,
          ...(fields_warning && { fields_warning }),
        };

        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        await appendAuditLog({
          tool: "list_expenses",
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
    "list_time_entries",
    {
      description:
        "List time entries (billable hours) from Clio, optionally by person, billing state (e.g. unbilled), billing code, date range or recent changes.",
      inputSchema: {
        matter_id: z.number().int().positive().optional().describe("Filter by matter ID"),
        start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("ISO date (YYYY-MM-DD) — entries on or after this date"),
        end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("ISO date (YYYY-MM-DD) — entries on or before this date"),
        user_id: z.number().int().positive().optional().describe("Only entries recorded for this Clio user (see list_users)"),
        status: z.enum(TIME_ENTRY_STATUSES).optional().describe("Billing state, e.g. unbilled or billed"),
        activity_description_id: z.number().int().positive().optional().describe("Only entries with this billing code (see list_activity_descriptions)"),
        updated_since: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/).optional().describe("Only entries changed at or after this time (YYYY-MM-DD or ISO 8601 date-time)"),
        order: z.enum(TIME_ENTRY_ORDERS).optional().describe("Sort order, e.g. date(desc) for most recent work first"),
        limit: z.number().int().min(1).max(200).default(25).describe("Max results to return (1-200)"),
        page_token: z.string().optional().describe("next_cursor from a previous list_time_entries response, to fetch the next page"),
      },
    },
    async ({ matter_id, start_date, end_date, user_id, status, activity_description_id, updated_since, order, limit, page_token }) => {
      const auditArgs = { matter_id, start_date, end_date, user_id, status, activity_description_id, updated_since, order, limit, page_token };
      try {
        const params: Record<string, string> = {
          fields: TIME_ENTRY_LIST_FIELDS,
          limit: String(limit),
          type: "TimeEntry",
        };
        if (matter_id) params["matter_id"] = String(matter_id);
        if (start_date) params["start_date"] = start_date;
        if (end_date) params["end_date"] = end_date;
        if (user_id) params["user_id"] = String(user_id);
        if (status) params["status"] = status;
        if (activity_description_id) params["activity_description_id"] = String(activity_description_id);
        if (updated_since) params["updated_since"] = updated_since;
        if (order) params["order"] = order;
        if (page_token) params["page_token"] = decodeCursor(page_token);

        const data = await clioGet("/activities.json", params);
        const entries = data.data as any[];
        const nextCursor = entries.length >= limit ? encodeCursor(extractNextPageToken(data.meta)) : null;

        await appendAuditLog({
          tool: "list_time_entries",
          args: auditArgs,
          outcome: "success",
          result_count: entries?.length ?? 0,
          ...(matter_id && { matter_id }),
        });

        const result = {
          time_entries: entries.map((e) => ({
            id: e.id,
            date: e.date,
            quantity_in_hours: e.quantity_in_hours,
            rate: e.price ?? null,
            total: e.total,
            description: e.note ?? null,
            billed: e.billed ?? null,
            non_billable: e.non_billable ?? null,
            activity_description: e.activity_description ? { id: e.activity_description.id, name: e.activity_description.name } : null,
            matter: e.matter ? { id: e.matter.id, display_number: e.matter.display_number } : null,
            user: e.user ? { id: e.user.id, name: e.user.name } : null,
            updated_at: e.updated_at ?? null,
          })),
          total_count: data.meta?.records ?? entries.length,
          has_more: nextCursor !== null,
          next_cursor: nextCursor,
        };

        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        await appendAuditLog({
          tool: "list_time_entries",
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
    "log_time_entry",
    {
      description: "Create a new billable (or non-billable) time entry on a Clio matter. Use for time entries only; for expenses, hard costs, or soft costs use create_activity.",
      inputSchema: {
        matter_id: z.number().int().positive().describe("Matter ID to log time against"),
        date: z.string().date().describe("ISO date (YYYY-MM-DD) when work was performed"),
        quantity_in_hours: z.number().positive().describe("Hours worked (e.g. 1.5 for 90 minutes)"),
        note: z.string().optional().describe("Description of work performed"),
        price: z.number().optional().describe("Hourly rate override; omit to use Clio rate hierarchy"),
        non_billable: z.boolean().optional().describe("Mark entry as non-billable (default: billable)"),
        no_charge: z.boolean().optional().describe("Show non-billable entry on bill anyway"),
        activity_description_id: z.number().int().positive().optional().describe("Clio activity description / billing code ID"),
        user_id: z.number().int().positive().optional().describe("User to log time for; defaults to authenticated user"),
      },
    },
    async ({ matter_id, date, quantity_in_hours, note, price, non_billable, no_charge, activity_description_id, user_id }) => {
      try {
        const activityData: Record<string, unknown> = {
          type: "TimeEntry",
          date,
          quantity: quantity_in_hours * 3600,
          matter: { id: matter_id },
        };
        if (note !== undefined)                  activityData["note"] = note;
        if (price !== undefined)                 activityData["price"] = price;
        if (non_billable !== undefined)           activityData["non_billable"] = non_billable;
        if (no_charge !== undefined)              activityData["no_charge"] = no_charge;
        if (activity_description_id !== undefined) activityData["activity_description"] = { id: activity_description_id };
        if (user_id !== undefined)               activityData["user"] = { id: user_id };

        const data = await clioPost("/activities.json", { data: activityData }, { fields: ACTIVITY_FIELDS });
        const entry = data.data;

        await appendAuditLog({
          tool: "log_time_entry",
          args: { matter_id, date, quantity_in_hours, note, price, non_billable, no_charge, activity_description_id, user_id },
          outcome: "success",
          matter_id,
        });

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              success: true,
              time_entry: {
                id: entry.id,
                date: entry.date,
                quantity_in_hours: entry.quantity_in_hours,
                rate: entry.price ?? null,
                total: entry.total,
                note: entry.note ?? null,
                non_billable: entry.non_billable ?? false,
                matter: entry.matter ? { id: entry.matter.id, display_number: entry.matter.display_number } : null,
                user: entry.user ? { id: entry.user.id, name: entry.user.name } : null,
              },
            }, null, 2),
          }],
        };
      } catch (err: any) {
        await appendAuditLog({
          tool: "log_time_entry",
          args: { matter_id, date, quantity_in_hours, note, price, non_billable, no_charge, activity_description_id, user_id },
          outcome: "error",
          error_message: err.message,
          matter_id,
        });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "create_activity",
    {
      description: "Create a Clio activity — TimeEntry, ExpenseEntry, HardCostEntry, or SoftCostEntry. For time entries on a matter, prefer log_time_entry.",
      inputSchema: {
        type: z.enum(["TimeEntry", "ExpenseEntry", "HardCostEntry", "SoftCostEntry"]).describe("Activity type"),
        date: z.string().date().describe("ISO date (YYYY-MM-DD) when the activity occurred"),
        matter_id: z.number().int().positive().optional().describe("Matter ID to associate with"),
        note: z.string().optional().describe("Description / details"),
        quantity_in_hours: z.number().positive().optional().describe("Hours (TimeEntry only); converted to seconds internally"),
        price: z.number().optional().describe("Hourly rate (TimeEntry) or expense amount (Expense types)"),
        non_billable: z.boolean().optional().describe("Non-billable flag (TimeEntry only)"),
        no_charge: z.boolean().optional().describe("Show non-billable on bill"),
        activity_description_id: z.number().int().positive().optional().describe("Activity description / billing code ID"),
        user_id: z.number().int().positive().optional().describe("User to associate; defaults to authenticated user"),
        reference: z.string().optional().describe("Check reference (HardCostEntry only)"),
        tax_setting: z.enum(["no_tax", "tax_1_only", "tax_2_only", "tax_1_and_tax_2"]).optional().describe("Tax setting (expense entries)"),
      },
    },
    async ({ type, date, matter_id, note, quantity_in_hours, price, non_billable, no_charge, activity_description_id, user_id, reference, tax_setting }) => {
      if (type === "TimeEntry" && quantity_in_hours === undefined) {
        await appendAuditLog({
          tool: "create_activity",
          args: { type, date, matter_id, note, quantity_in_hours, price, non_billable, no_charge, activity_description_id, user_id },
          outcome: "error",
          error_message: "quantity_in_hours is required for TimeEntry",
          ...(matter_id !== undefined && { matter_id }),
        });
        return { content: [{ type: "text", text: "Error: quantity_in_hours is required for TimeEntry" }], isError: true };
      }

      try {
        const activityData: Record<string, unknown> = { type, date };
        if (matter_id !== undefined)               activityData["matter"] = { id: matter_id };
        if (note !== undefined)                    activityData["note"] = note;
        if (quantity_in_hours !== undefined)       activityData["quantity"] = quantity_in_hours * 3600;
        if (price !== undefined)                   activityData["price"] = price;
        if (non_billable !== undefined)            activityData["non_billable"] = non_billable;
        if (no_charge !== undefined)               activityData["no_charge"] = no_charge;
        if (activity_description_id !== undefined) activityData["activity_description"] = { id: activity_description_id };
        if (user_id !== undefined)                 activityData["user"] = { id: user_id };
        if (reference !== undefined)               activityData["reference"] = reference;
        if (tax_setting !== undefined)             activityData["tax_setting"] = tax_setting;

        const data = await clioPost("/activities.json", { data: activityData }, { fields: ACTIVITY_FIELDS });
        const entry = data.data;

        await appendAuditLog({
          tool: "create_activity",
          args: { type, date, matter_id, note, quantity_in_hours, price, non_billable, no_charge, activity_description_id, user_id },
          outcome: "success",
          ...(matter_id !== undefined && { matter_id }),
        });

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              success: true,
              activity: {
                id: entry.id,
                type: entry.type,
                date: entry.date,
                quantity_in_hours: entry.quantity_in_hours ?? null,
                price: entry.price ?? null,
                total: entry.total ?? null,
                note: entry.note ?? null,
                non_billable: entry.non_billable ?? false,
                matter: entry.matter ? { id: entry.matter.id, display_number: entry.matter.display_number } : null,
                user: entry.user ? { id: entry.user.id, name: entry.user.name } : null,
              },
            }, null, 2),
          }],
        };
      } catch (err: any) {
        await appendAuditLog({
          tool: "create_activity",
          args: { type, date, matter_id, note, quantity_in_hours, price, non_billable, no_charge, activity_description_id, user_id },
          outcome: "error",
          error_message: err.message,
          ...(matter_id !== undefined && { matter_id }),
        });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );
}
