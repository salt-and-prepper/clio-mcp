import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import z from "zod";
import { clioGet, clioGetWithFieldFallback, clioPost, clioPatch, ClioApiError, extractNextPageToken } from "../utils/clioClient.js";
import { encodeCursor, decodeCursor } from "../utils/cursor.js";
import { appendAuditLog } from "../utils/auditLog.js";
import {
  CUSTOM_FIELD_VALUE_FIELDS,
  CUSTOM_FIELD_STRIPPED_WARNING,
  MappedCustomField,
  mapCustomFieldValues,
  resolvePicklistLabelsFor,
  hasStrippedCustomFieldValues,
  buildCustomFieldWrites,
  customFieldIdsForAudit,
} from "../utils/customFields.js";

/**
 * Everything the connector asked for before 2.2.0's custom field work, which is
 * what a rejected `fields` selection falls back to. `matter_stage` is
 * deliberately NOT in here: it is a newer association name that has not been
 * exercised against a live account, so if Clio does not know it the fallback has
 * somewhere safe to land.
 */
const MATTER_LIST_BASE_FIELDS =
  "id,display_number,description,status,client{id,name},practice_area{id,name},open_date,close_date";
/**
 * Who owns a matter. Asked for outside the base set: `responsible_staff` is a
 * newer association than the attorney ones, so if Clio rejects any of these the
 * read falls back to the base fields with a warning instead of failing.
 */
const MATTER_PEOPLE_FIELDS =
  "responsible_attorney{id,name},originating_attorney{id,name},responsible_staff{id,name}";
const MATTER_LIST_FIELDS =
  `${MATTER_LIST_BASE_FIELDS},matter_stage{id,name},${MATTER_PEOPLE_FIELDS},${CUSTOM_FIELD_VALUE_FIELDS}`;

const MATTER_DETAIL_BASE_FIELDS =
  "id,display_number,description,status,client{id,name},practice_area{id,name},open_date,close_date,billable,maildrop_address";
const MATTER_DETAIL_FIELDS =
  `${MATTER_DETAIL_BASE_FIELDS},matter_stage{id,name},${MATTER_PEOPLE_FIELDS},${CUSTOM_FIELD_VALUE_FIELDS}`;

/** What search_matters returns per matter: enough to pick one, no custom fields. */
const MATTER_SEARCH_FIELDS = `${MATTER_LIST_BASE_FIELDS},responsible_attorney{id,name},updated_at`;

const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** A user reference on a matter, or null when the role is unassigned or was not returned. */
function person(u: any): { id: number; name: string } | null {
  return u ? { id: u.id, name: u.name } : null;
}

/** Warnings that belong on a matter response, given what came back on it. */
async function customFieldNotes(groups: MappedCustomField[][]): Promise<Record<string, string>> {
  await resolvePicklistLabelsFor(groups, "Matter");
  return groups.some(hasStrippedCustomFieldValues)
    ? { custom_fields_warning: CUSTOM_FIELD_STRIPPED_WARNING }
    : {};
}

const CUSTOM_FIELD_VALUE_SCHEMA = z.object({
  custom_field_id: z.number().int().positive().describe("Clio custom field definition ID (see list_custom_fields)"),
  value: z
    .union([z.string().min(1), z.number().finite(), z.boolean()])
    .optional()
    .describe("Value to set. For a picklist field this is the option ID, which list_custom_fields returns under picklist_options."),
  clear: z
    .boolean()
    .optional()
    .describe(
      "Remove this field's existing value instead of setting one. This deletes the value record " +
        "entirely (not just blanks it), so the field will no longer appear at all in Clio's UI or in " +
        "this tool's output until a new value is set - unlike a field that was simply never touched, " +
        "which Clio may still show with an empty placeholder."
    ),
});

const CUSTOM_FIELD_VALUES_SCHEMA = z
  .array(CUSTOM_FIELD_VALUE_SCHEMA)
  .optional()
  .describe(
    'Custom fields to set, e.g. [{ "custom_field_id": 123, "value": "Foo" }]. Call list_custom_fields to discover IDs, types and picklist options. The connector works out whether each field needs to be created or updated.'
  );

export function registerMatterTools(server: McpServer): void {
  server.registerTool(
    "list_matters",
    {
      description: "List matters from the connected Clio account, with responsible attorney, responsible staff and originating attorney on each (null when unassigned). Group by those to see who carries which open matters.",
      inputSchema: {
        status: z.enum(["open", "pending", "closed"]).optional().describe("Filter by matter status"),
        limit: z.number().int().min(1).max(200).default(25).describe("Max results to return (1-200)"),
        page_token: z.string().optional().describe("next_cursor from a previous list_matters response, to fetch the next page"),
      },
    },
    async ({ status, limit, page_token }) => {
      try {
        const params: Record<string, string> = {
          fields: MATTER_LIST_FIELDS,
          limit: String(limit),
        };
        if (status) params["status"] = status;
        if (page_token) params["page_token"] = decodeCursor(page_token);

        const { body: data, fields_warning } = await clioGetWithFieldFallback(
          "/matters.json",
          params,
          MATTER_LIST_BASE_FIELDS
        );
        const matters = data.data as any[];
        const nextCursor = matters.length >= limit ? encodeCursor(extractNextPageToken(data.meta)) : null;

        await appendAuditLog({ tool: "list_matters", args: { status, limit, page_token }, outcome: "success", result_count: matters?.length ?? 0 });

        const customFields = matters.map((m) => mapCustomFieldValues(m.custom_field_values));
        const notes = await customFieldNotes(customFields);

        const result = {
          matters: matters.map((m, i) => ({
            id: m.id,
            display_number: m.display_number,
            description: m.description,
            status: m.status,
            client: m.client?.name ?? null,
            practice_area: m.practice_area?.name ?? null,
            matter_stage: m.matter_stage?.name ?? null,
            responsible_attorney: person(m.responsible_attorney),
            responsible_staff: person(m.responsible_staff),
            originating_attorney: person(m.originating_attorney),
            open_date: m.open_date,
            close_date: m.close_date ?? null,
            custom_fields: customFields[i],
          })),
          total_count: data.meta?.records ?? matters.length,
          has_more: nextCursor !== null,
          next_cursor: nextCursor,
          ...notes,
          ...(fields_warning && { fields_warning }),
        };

        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err: any) {
        await appendAuditLog({ tool: "list_matters", args: { status, limit, page_token }, outcome: "error", error_message: err.message });
        return {
          content: [{ type: "text", text: `Error: ${err.message}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "search_matters",
    {
      description:
        "Find matters without paging through the whole matter list: text matched against the matter number, " +
        "description and the client's name, and/or filters by client, practice area, responsible or originating " +
        "attorney, status, and open, close or last-update dates. Returns a short record per matter, most recently " +
        "updated first; use get_matter for the full detail of one. Give at least one criterion (list_matters " +
        "pages through everything).",
      inputSchema: {
        query: z.string().min(1).optional().describe("Text to match against the matter number, description or client name"),
        client_id: z.number().int().positive().optional().describe("Only this client's matters (a Clio contact ID)"),
        practice_area_id: z.number().int().positive().optional().describe("Only this practice area"),
        responsible_attorney_id: z.number().int().positive().optional().describe("Only matters this Clio user is responsible for"),
        originating_attorney_id: z.number().int().positive().optional().describe("Only matters this Clio user originated"),
        status: z.array(z.enum(["open", "pending", "closed"])).min(1).optional().describe("Only these statuses"),
        opened_after: ISO_DATE.optional().describe("YYYY-MM-DD; opened on or after"),
        opened_before: ISO_DATE.optional().describe("YYYY-MM-DD; opened on or before"),
        closed_after: ISO_DATE.optional().describe("YYYY-MM-DD; closed on or after"),
        closed_before: ISO_DATE.optional().describe("YYYY-MM-DD; closed on or before"),
        updated_since: z.string().optional().describe("ISO-8601 date-time; only matters changed at or after it"),
        limit: z.number().int().min(1).max(200).default(25).describe("Max results to return (1-200)"),
        page_token: z.string().optional().describe("next_cursor from a previous search_matters response, to fetch the next page"),
      },
    },
    async (args) => {
      const {
        query, client_id, practice_area_id, responsible_attorney_id, originating_attorney_id, status,
        opened_after, opened_before, closed_after, closed_before, updated_since, limit, page_token,
      } = args;
      // Never the query: it is usually a client name.
      const auditArgs = {
        client_id, practice_area_id, responsible_attorney_id, originating_attorney_id, status,
        opened_after, opened_before, closed_after, closed_before, updated_since, limit, page_token,
      };
      const criteria = [
        query, client_id, practice_area_id, responsible_attorney_id, originating_attorney_id, status,
        opened_after, opened_before, closed_after, closed_before, updated_since,
      ];
      if (criteria.every((v) => v === undefined)) {
        return {
          content: [{ type: "text", text: "Error: give a query or at least one filter (list_matters pages through every matter)" }],
          isError: true,
        };
      }
      try {
        const params: Record<string, string> = {
          fields: MATTER_SEARCH_FIELDS,
          limit: String(limit),
          order: "updated_at(desc)",
        };
        if (query) params["query"] = query;
        if (client_id) params["client_id"] = String(client_id);
        if (practice_area_id) params["practice_area_id"] = String(practice_area_id);
        if (responsible_attorney_id) params["responsible_attorney_id"] = String(responsible_attorney_id);
        if (originating_attorney_id) params["originating_attorney_id"] = String(originating_attorney_id);
        if (status) params["status"] = [...new Set(status)].join(",");
        if (updated_since) params["updated_since"] = updated_since;
        if (page_token) params["page_token"] = decodeCursor(page_token);

        // Date bounds are repeated `open_date[]`/`close_date[]` parameters, which a
        // single-valued params map can't carry, so they ride on the path's query.
        const bounds = new URLSearchParams();
        if (opened_after) bounds.append("open_date[]", `>=${opened_after}`);
        if (opened_before) bounds.append("open_date[]", `<=${opened_before}`);
        if (closed_after) bounds.append("close_date[]", `>=${closed_after}`);
        if (closed_before) bounds.append("close_date[]", `<=${closed_before}`);
        const path = bounds.size ? `/matters.json?${bounds.toString()}` : "/matters.json";

        const { body: data, fields_warning } = await clioGetWithFieldFallback(path, params, MATTER_LIST_BASE_FIELDS);
        const matters = (data.data ?? []) as any[];
        const nextCursor = matters.length >= limit ? encodeCursor(extractNextPageToken(data.meta)) : null;

        await appendAuditLog({ tool: "search_matters", args: auditArgs, outcome: "success", result_count: matters.length });

        if (matters.length === 0) {
          return { content: [{ type: "text", text: "No matters found." }] };
        }

        const result = {
          matters: matters.map((m) => ({
            id: m.id,
            display_number: m.display_number,
            description: m.description,
            status: m.status,
            client: m.client ? { id: m.client.id, name: m.client.name } : null,
            practice_area: m.practice_area?.name ?? null,
            responsible_attorney: person(m.responsible_attorney),
            open_date: m.open_date ?? null,
            close_date: m.close_date ?? null,
            updated_at: m.updated_at ?? null,
          })),
          total_count: data.meta?.records ?? matters.length,
          has_more: nextCursor !== null,
          next_cursor: nextCursor,
          ...(fields_warning && { fields_warning }),
        };

        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        await appendAuditLog({ tool: "search_matters", args: auditArgs, outcome: "error", error_message: err.message });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "get_matter",
    {
      description: "Get full detail for a single matter by ID",
      inputSchema: {
        matter_id: z.number().int().describe("The Clio matter ID"),
      },
    },
    async ({ matter_id }) => {
      try {
        const { body: data, fields_warning } = await clioGetWithFieldFallback(
          `/matters/${matter_id}.json`,
          { fields: MATTER_DETAIL_FIELDS },
          MATTER_DETAIL_BASE_FIELDS
        );
        const m = data.data;

        const customFields = mapCustomFieldValues(m.custom_field_values);
        const notes = await customFieldNotes([customFields]);

        const result = {
          id: m.id,
          display_number: m.display_number,
          description: m.description,
          status: m.status,
          client: m.client ? { id: m.client.id, name: m.client.name } : null,
          practice_area: m.practice_area ? { id: m.practice_area.id, name: m.practice_area.name } : null,
          matter_stage: m.matter_stage ? { id: m.matter_stage.id, name: m.matter_stage.name } : null,
          responsible_attorney: person(m.responsible_attorney),
          responsible_staff: person(m.responsible_staff),
          originating_attorney: person(m.originating_attorney),
          open_date: m.open_date,
          close_date: m.close_date ?? null,
          billable: m.billable,
          maildrop_address: m.maildrop_address ?? null,
          custom_fields: customFields,
          ...notes,
          ...(fields_warning && { fields_warning }),
        };

        await appendAuditLog({ tool: "get_matter", args: { matter_id }, outcome: "success", matter_id });

        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err: any) {
        if (err instanceof ClioApiError && err.statusCode === 404) {
          await appendAuditLog({ tool: "get_matter", args: { matter_id }, outcome: "success", matter_id });
          return { content: [{ type: "text", text: `Matter ${matter_id} not found.` }] };
        }
        await appendAuditLog({ tool: "get_matter", args: { matter_id }, outcome: "error", error_message: err.message, matter_id });
        return {
          content: [{ type: "text", text: `Error: ${err.message}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "create_matter",
    {
      description: "Create a new matter in the connected Clio account. Requires numeric IDs: look up client_id via search_contacts, attorney IDs via list_users or get_user.",
      inputSchema: {
        client_id: z.number().int().positive().describe("Clio contact ID of the client for this matter"),
        description: z.string().min(1).describe("Matter subject / description"),
        practice_area_id: z.number().int().positive().optional().describe("Clio practice area ID"),
        matter_stage_id: z.number().int().positive().optional().describe("Clio matter stage ID (see list_matter_stages). Whether setting this through the API fires the Clio workflows and tasks attached to that stage is unverified; confirm on one matter before relying on it"),
        status: z.enum(["open", "pending", "closed"]).default("open").describe("Initial matter status"),
        open_date: z.string().date().optional().describe("Open date (YYYY-MM-DD); defaults to today if omitted"),
        billable: z.boolean().default(true).describe("Whether this matter is billable (default true)"),
        responsible_attorney_id: z.number().int().positive().optional().describe("Clio user ID of the responsible attorney"),
        originating_attorney_id: z.number().int().positive().optional().describe("Clio user ID of the originating attorney"),
        client_reference: z.string().optional().describe("External reference string for cross-linking with other systems"),
        custom_field_values: CUSTOM_FIELD_VALUES_SCHEMA,
      },
    },
    async ({ client_id, description, practice_area_id, matter_stage_id, status, open_date,
             billable, responsible_attorney_id, originating_attorney_id, client_reference, custom_field_values }) => {
      try {
        const _d = new Date();
        const todayLocal = `${_d.getFullYear()}-${String(_d.getMonth() + 1).padStart(2, '0')}-${String(_d.getDate()).padStart(2, '0')}`;
        const matterData: Record<string, unknown> = {
          client: { id: client_id },
          description,
          status,
          billable,
          open_date: open_date ?? todayLocal,
        };
        if (practice_area_id) matterData["practice_area"] = { id: practice_area_id };
        if (matter_stage_id) matterData["matter_stage"] = { id: matter_stage_id };
        if (responsible_attorney_id) matterData["responsible_attorney"] = { id: responsible_attorney_id };
        if (originating_attorney_id) matterData["originating_attorney"] = { id: originating_attorney_id };
        if (client_reference) matterData["client_reference"] = client_reference;
        // A matter being created has no existing values, so every write is a create.
        if (custom_field_values) matterData["custom_field_values"] = buildCustomFieldWrites(custom_field_values, []);

        const data = await clioPost("/matters.json", { data: matterData }, { fields: MATTER_DETAIL_FIELDS });
        const m = data.data;

        await appendAuditLog({
          tool: "create_matter",
          args: { client_id, practice_area_id, matter_stage_id, status, open_date,
                  billable, responsible_attorney_id, originating_attorney_id,
                  custom_field_ids: customFieldIdsForAudit(custom_field_values) },
          outcome: "success",
          matter_id: m.id,
        });

        const customFields = mapCustomFieldValues(m.custom_field_values);
        const notes = await customFieldNotes([customFields]);

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              success: true,
              matter: {
                id: m.id,
                display_number: m.display_number,
                description: m.description,
                status: m.status,
                billable: m.billable ?? billable,
                client: m.client ? { id: m.client.id, name: m.client.name } : null,
                practice_area: m.practice_area ? { id: m.practice_area.id, name: m.practice_area.name } : null,
                matter_stage: m.matter_stage ? { id: m.matter_stage.id, name: m.matter_stage.name } : null,
                responsible_attorney: m.responsible_attorney ? { id: m.responsible_attorney.id, name: m.responsible_attorney.name } : null,
                originating_attorney: m.originating_attorney ? { id: m.originating_attorney.id, name: m.originating_attorney.name } : null,
                client_reference: m.client_reference ?? client_reference ?? null,
                open_date: m.open_date,
                custom_fields: customFields,
                ...notes,
              },
            }, null, 2),
          }],
        };
      } catch (err: any) {
        const auditArgs = { client_id, practice_area_id, matter_stage_id, status, open_date,
                            billable, responsible_attorney_id, originating_attorney_id,
                            custom_field_ids: customFieldIdsForAudit(custom_field_values) };
        if (err instanceof ClioApiError && err.statusCode === 422) {
          await appendAuditLog({ tool: "create_matter", args: auditArgs, outcome: "error", error_message: err.message });
          return {
            content: [{ type: "text", text: `Validation error: ${err.message}` }],
            isError: true,
          };
        }
        await appendAuditLog({ tool: "create_matter", args: auditArgs, outcome: "error", error_message: err.message });
        return {
          content: [{ type: "text", text: `Error: ${err.message}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "update_matter",
    {
      description: "Update one or more fields on an existing Clio matter",
      inputSchema: {
        matter_id: z.number().int().positive().describe("ID of the matter to update"),
        client_id: z.number().int().positive().optional().describe("Clio contact ID of the client for this matter"),
        description: z.string().min(1).optional().describe("Matter subject / description"),
        practice_area_id: z.number().int().positive().optional().describe("Clio practice area ID"),
        matter_stage_id: z.number().int().positive().optional().describe("Clio matter stage ID (see list_matter_stages). Whether setting this through the API fires the Clio workflows and tasks attached to that stage is unverified; confirm on one matter before relying on it"),
        status: z.enum(["open", "pending", "closed"]).optional().describe("New matter status"),
        open_date: z.string().date().optional().describe("Open date (YYYY-MM-DD)"),
        billable: z.boolean().optional().describe("Whether this matter is billable"),
        responsible_attorney_id: z.number().int().positive().optional().describe("Clio user ID of the responsible attorney"),
        originating_attorney_id: z.number().int().positive().optional().describe("Clio user ID of the originating attorney"),
        client_reference: z.string().optional().describe("External reference string for cross-linking with other systems"),
        custom_field_values: CUSTOM_FIELD_VALUES_SCHEMA,
      },
    },
    async ({ matter_id, client_id, description, practice_area_id, matter_stage_id, status, open_date,
             billable, responsible_attorney_id, originating_attorney_id, client_reference, custom_field_values }) => {
      if ([client_id, description, practice_area_id, matter_stage_id, status, open_date, billable,
           responsible_attorney_id, originating_attorney_id, client_reference, custom_field_values]
            .every((v) => v === undefined)) {
        return {
          content: [{ type: "text", text: "Error: at least one field to update must be provided" }],
          isError: true,
        };
      }
      try {
        const matterData: Record<string, unknown> = {};
        if (client_id !== undefined) matterData["client"] = { id: client_id };
        if (description !== undefined) matterData["description"] = description;
        if (practice_area_id !== undefined) matterData["practice_area"] = { id: practice_area_id };
        if (matter_stage_id !== undefined) matterData["matter_stage"] = { id: matter_stage_id };
        if (status !== undefined) matterData["status"] = status;
        if (open_date !== undefined) matterData["open_date"] = open_date;
        if (billable !== undefined) matterData["billable"] = billable;
        if (responsible_attorney_id !== undefined) matterData["responsible_attorney"] = { id: responsible_attorney_id };
        if (originating_attorney_id !== undefined) matterData["originating_attorney"] = { id: originating_attorney_id };
        if (client_reference !== undefined) matterData["client_reference"] = client_reference;

        if (custom_field_values !== undefined) {
          // Clio addresses an existing custom field value by its own composite id
          // and a brand-new one by the field definition id. Which shape applies is
          // a property of the record, not of the request, so read before writing.
          //
          // Plain clioGet on purpose: clioGetWithFieldFallback would answer a
          // rejected field selection by dropping the custom field expansion, and
          // then every field here would look new and be written with the wrong
          // shape. A read that decides a write has to fail loudly.
          const current = await clioGet(`/matters/${matter_id}.json`, { fields: `id,${CUSTOM_FIELD_VALUE_FIELDS}` });
          matterData["custom_field_values"] = buildCustomFieldWrites(
            custom_field_values,
            mapCustomFieldValues(current?.data?.custom_field_values)
          );
        }

        const data = await clioPatch(`/matters/${matter_id}.json`, { data: matterData }, { fields: MATTER_DETAIL_FIELDS });
        const m = data.data;

        await appendAuditLog({
          tool: "update_matter",
          args: { matter_id, client_id, practice_area_id, matter_stage_id, status, open_date,
                  billable, responsible_attorney_id, originating_attorney_id,
                  custom_field_ids: customFieldIdsForAudit(custom_field_values) },
          outcome: "success",
          matter_id,
        });

        const customFields = mapCustomFieldValues(m.custom_field_values);
        const notes = await customFieldNotes([customFields]);

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              success: true,
              matter: {
                id: m.id,
                display_number: m.display_number,
                description: m.description,
                status: m.status,
                billable: m.billable,
                client: m.client ? { id: m.client.id, name: m.client.name } : null,
                practice_area: m.practice_area ? { id: m.practice_area.id, name: m.practice_area.name } : null,
                matter_stage: m.matter_stage ? { id: m.matter_stage.id, name: m.matter_stage.name } : null,
                responsible_attorney: m.responsible_attorney ? { id: m.responsible_attorney.id, name: m.responsible_attorney.name } : null,
                originating_attorney: m.originating_attorney ? { id: m.originating_attorney.id, name: m.originating_attorney.name } : null,
                client_reference: m.client_reference ?? null,
                open_date: m.open_date,
                custom_fields: customFields,
                ...notes,
              },
            }, null, 2),
          }],
        };
      } catch (err: any) {
        const auditArgs = { matter_id, client_id, practice_area_id, matter_stage_id, status, open_date,
                             billable, responsible_attorney_id, originating_attorney_id,
                             custom_field_ids: customFieldIdsForAudit(custom_field_values) };
        if (err instanceof ClioApiError && err.statusCode === 422) {
          await appendAuditLog({ tool: "update_matter", args: auditArgs, outcome: "error", error_message: err.message, matter_id });
          return {
            content: [{ type: "text", text: `Validation error: ${err.message}` }],
            isError: true,
          };
        }
        await appendAuditLog({ tool: "update_matter", args: auditArgs, outcome: "error", error_message: err.message, matter_id });
        return {
          content: [{ type: "text", text: `Error: ${err.message}` }],
          isError: true,
        };
      }
    }
  );
}
