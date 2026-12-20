/**
 * Tool registry: the single place that knows every tool this connector ships,
 * which ones write to Clio, and how they are annotated for MCP clients.
 *
 * `registerAllTools` is used by the stdio entry point, the built-in HTTP
 * transport, and by hosts that embed the connector as a library. It wraps the
 * McpServer in a thin facade so the individual `register*Tools` modules stay
 * untouched: the facade decides whether a tool is registered at all (READ_ONLY,
 * auth mode, explicit exclusions) and injects `title` + `annotations` for every
 * tool that is.
 *
 * Fail-closed rule: a tool name that is missing from TOOL_META is treated as a
 * write tool. Add every new tool here; `registry.test.ts` enforces it.
 */
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAuthTools } from "../auth/authTools.js";
import { registerResources } from "../resources/index.js";
import { registerMatterTools } from "./matters.js";
import { registerContactTools } from "./contacts.js";
import { registerDocumentTools } from "./documents.js";
import { registerFolderTools } from "./folders.js";
import { registerCustomFieldTools } from "./customFields.js";
import { registerMatterStageTools } from "./matterStages.js";
import { registerRelationshipTools } from "./relationships.js";
import { registerActivitySummaryTools } from "./activitySummary.js";
import { registerTimelineTools } from "./timeline.js";
import { registerTaskTools } from "./tasks.js";
import { registerCalendarTools } from "./calendar.js";
import { registerActivityTools } from "./activities.js";
import { registerBillingTools } from "./billing.js";
import { registerNoteTools } from "./notes.js";
import { registerCommunicationTools } from "./communications.js";
import { registerUserTools } from "./users.js";
import { registerLookupTools } from "./lookups.js";
import { registerAuditExportTool } from "./auditExport.js";

export interface ToolMeta {
  /** Human-readable name shown by MCP clients. */
  title: string;
  /** True when the tool never changes Clio data or local auth state. */
  readOnly: boolean;
  /**
   * True when the tool can change or remove existing data. Defaults to !readOnly. Tools that only
   * add records (a note, a task, a time entry) set false: hosts such as Paperclip then treat them as
   * ordinary writes, whose approval cards can offer "always allow", instead of destructive ones.
   */
  destructive?: boolean;
  /** True when repeating the call with the same args has no extra effect. Defaults to readOnly. */
  idempotent?: boolean;
}

/** Tools that write to Clio. Hidden entirely when READ_ONLY is on. */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  "create_matter",
  "create_custom_field",
  "upload_document",
  "create_task",
  "update_task",
  "complete_task",
  "create_calendar_entry",
  "log_time_entry",
  "create_activity",
  "create_note",
  "update_matter",
  "create_folder",
  "create_communication",
  "update_communication",
]);

/** Tools that manage the connector's own Clio login rather than Clio data. */
export const AUTH_TOOLS: ReadonlySet<string> = new Set(["auth_status", "authenticate", "logout"]);

/** The two auth tools that only make sense when the connector owns the login flow. */
const AUTH_FLOW_TOOLS: ReadonlySet<string> = new Set(["authenticate", "logout"]);

export const TOOL_META: Readonly<Record<string, ToolMeta>> = {
  // auth
  auth_status: { title: "Auth status", readOnly: true },
  authenticate: { title: "Authenticate with Clio", readOnly: false, destructive: false, idempotent: true },
  logout: { title: "Log out of Clio", readOnly: false, destructive: false, idempotent: true },
  // matters
  list_matters: { title: "List matters", readOnly: true },
  search_matters: { title: "Search matters", readOnly: true },
  get_matter: { title: "Get matter", readOnly: true },
  create_matter: { title: "Create matter", readOnly: false },
  update_matter: { title: "Update matter", readOnly: false, idempotent: true },
  matter_activity_summary: { title: "Matter activity summary", readOnly: true },
  get_matter_timeline: { title: "Matter timeline", readOnly: true },
  // custom fields
  list_custom_fields: { title: "List custom fields", readOnly: true },
  create_custom_field: { title: "Create custom field", readOnly: false },
  // matter stages
  list_matter_stages: { title: "List matter stages", readOnly: true },
  // relationships
  list_matter_relationships: { title: "List matter relationships", readOnly: true },
  // contacts
  search_contacts: { title: "Search contacts", readOnly: true },
  get_contact: { title: "Get contact", readOnly: true },
  // documents
  list_documents: { title: "List documents", readOnly: true },
  get_document: { title: "Get document", readOnly: true },
  list_document_versions: { title: "List document versions", readOnly: true },
  list_document_categories: { title: "List document categories", readOnly: true },
  get_upload_folder: { title: "Get upload folder", readOnly: true },
  download_document: { title: "Download document", readOnly: true },
  upload_document: { title: "Upload document", readOnly: false },
  // folders
  list_folders: { title: "List folders", readOnly: true },
  folder_exists: { title: "Check whether a folder exists", readOnly: true },
  create_folder: { title: "Create folder", readOnly: false, idempotent: true },
  // tasks
  list_tasks: { title: "List tasks", readOnly: true },
  create_task: { title: "Create task", readOnly: false, destructive: false },
  update_task: { title: "Update task", readOnly: false, idempotent: true },
  complete_task: { title: "Complete task", readOnly: false, destructive: false, idempotent: true },
  // calendar
  list_calendar_entries: { title: "List calendar entries", readOnly: true },
  list_calendars: { title: "List calendars", readOnly: true },
  create_calendar_entry: { title: "Create calendar entry", readOnly: false, destructive: false },
  // activities
  list_time_entries: { title: "List time entries", readOnly: true },
  list_expenses: { title: "List expenses", readOnly: true },
  log_time_entry: { title: "Log time entry", readOnly: false, destructive: false },
  create_activity: { title: "Create activity", readOnly: false, destructive: false },
  // billing
  get_billing_summary: { title: "Get billing summary", readOnly: true },
  list_bills: { title: "List bills", readOnly: true },
  get_bill: { title: "Get bill", readOnly: true },
  unpaid_bills_by_age: { title: "Unpaid bills by age", readOnly: true },
  get_trust_balances: { title: "Get trust balances", readOnly: true },
  list_payments: { title: "List payments", readOnly: true },
  // notes
  create_note: { title: "Create note", readOnly: false, destructive: false },
  list_notes: { title: "List notes", readOnly: true },
  // communications (logged emails and phone calls)
  list_communications: { title: "List communications", readOnly: true },
  get_communication: { title: "Get communication", readOnly: true },
  create_communication: { title: "Create communication", readOnly: false },
  update_communication: { title: "Update communication", readOnly: false, idempotent: true },
  // users
  list_users: { title: "List users", readOnly: true },
  list_practice_areas: { title: "List practice areas", readOnly: true },
  list_activity_descriptions: { title: "List activity descriptions", readOnly: true },
  get_user: { title: "Get user", readOnly: true },
  get_current_user: { title: "Who am I (current Clio user)", readOnly: true },
  // audit
  export_audit_log: { title: "Export audit log", readOnly: true },
};

/** Registration order is stable so tool lists are deterministic across transports. */
export const REGISTRARS: ReadonlyArray<(server: McpServer) => void> = [
  registerMatterTools,
  registerContactTools,
  registerDocumentTools,
  registerFolderTools,
  registerCustomFieldTools,
  registerMatterStageTools,
  registerRelationshipTools,
  registerActivitySummaryTools,
  registerTimelineTools,
  registerTaskTools,
  registerCalendarTools,
  registerActivityTools,
  registerBillingTools,
  registerNoteTools,
  registerCommunicationTools,
  registerUserTools,
  registerLookupTools,
  registerAuditExportTool,
];

export interface RegisterAllToolsOptions {
  /** Hide every tool in WRITE_TOOLS. Same effect as READ_ONLY=true. */
  readOnly?: boolean;
  /**
   * "full" (default): auth_status, authenticate, logout.
   * "status": auth_status only; for hosts that run their own login flow.
   * "none": no auth tools at all.
   */
  auth?: "full" | "status" | "none";
  /** Register the compliance-notice and auth-status resources. Default true. */
  resources?: boolean;
  /** Extra tool names to leave unregistered, whatever their meta says. */
  exclude?: readonly string[];
  /** Replace the compliance-notice resource text (hosts say where their audit log lives). */
  complianceNotice?: string;
}

/** READ_ONLY=true|1|yes turns the read-only gate on. Anything else leaves it off. */
export function isReadOnlyEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.READ_ONLY ?? "").trim().toLowerCase();
  return raw === "true" || raw === "1" || raw === "yes";
}

/**
 * Register every tool (subject to the options) on `server` and return the
 * handles keyed by tool name. Tools that are skipped are simply never
 * registered, so they do not appear in tools/list and tools/call rejects them.
 */
export function registerAllTools(
  server: McpServer,
  opts: RegisterAllToolsOptions = {}
): Map<string, RegisteredTool> {
  const registered = new Map<string, RegisteredTool>();
  const excluded = new Set(opts.exclude ?? []);
  const authMode = opts.auth ?? "full";

  const shouldSkip = (name: string, isWrite: boolean): boolean => {
    if (excluded.has(name)) return true;
    if (opts.readOnly && isWrite) return true;
    if (authMode === "status" && AUTH_FLOW_TOOLS.has(name)) return true;
    return false;
  };

  const intercept = (name: string, config: any, cb: any): RegisteredTool | undefined => {
    const meta = TOOL_META[name];
    if (!meta) {
      console.error(`[registry] tool "${name}" is missing from TOOL_META; treating it as a write tool`);
    }
    const isWrite = WRITE_TOOLS.has(name) || (!meta ? true : false);
    if (shouldSkip(name, isWrite)) return undefined;

    const annotations = {
      readOnlyHint: meta?.readOnly ?? false,
      destructiveHint: meta?.destructive ?? isWrite,
      idempotentHint: meta?.idempotent ?? (meta?.readOnly ?? false),
      openWorldHint: true,
      ...(config?.annotations ?? {}),
    };
    const tool = server.registerTool(name, { title: meta?.title ?? name, ...config, annotations }, cb);
    registered.set(name, tool);
    return tool;
  };

  const facade = new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "registerTool") return intercept;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  if (authMode !== "none") registerAuthTools(facade);
  if (opts.resources !== false) registerResources(facade, { complianceNotice: opts.complianceNotice });
  for (const registrar of REGISTRARS) registrar(facade);

  return registered;
}
