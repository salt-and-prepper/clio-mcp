import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import z from "zod";
import fs from "fs/promises";
import path from "path";
import crypto from "crypto";
import { clioGet, clioGetWithFieldFallback, clioPost, clioPut, clioPatch, clioDelete, getClioBaseUrl, ClioApiError, extractNextPageToken } from "../utils/clioClient.js";
import { encodeCursor, decodeCursor } from "../utils/cursor.js";
import { appendAuditLog } from "../utils/auditLog.js";
import { documentPreviewUrl } from "../utils/webLinks.js";
import { filesRoot, maxDownloadBytes, newRequestFolder, resolveUploadFile, safeFileName } from "../utils/fileExchange.js";
import { downloadDocument } from "../export/download.js";

const DOCUMENT_LIST_FIELDS = "id,name,content_type,size,created_at,updated_at,received_at,locked,parent{id,type},matter{id,display_number}";
/**
 * The firm's labels and who added the document. Asked for separately so a Clio
 * app without access to one of them still gets the base fields.
 */
const DOCUMENT_METADATA_FIELDS =
  "document_category{id,name},external_properties{id,name,value},creator{id,name,type},contact{id,name}";
const DOCUMENT_LIST_RICH_FIELDS = `${DOCUMENT_LIST_FIELDS},deleted_at,${DOCUMENT_METADATA_FIELDS},latest_document_version{version_number}`;
const DOCUMENT_ORDERS = [
  "updated_at(desc)", "updated_at(asc)", "received_at(desc)", "received_at(asc)",
  "created_at(desc)", "created_at(asc)", "name(asc)", "name(desc)",
  "document_number(asc)", "document_number(desc)", "id(desc)", "id(asc)",
] as const;

const DOCUMENT_DETAIL_FIELDS =
  "id,name,content_type,size,created_at,updated_at,received_at,locked,parent{id,type},matter{id,display_number},latest_document_version{uuid,created_at,size}";
const DOCUMENT_DETAIL_RICH_FIELDS =
  "id,name,content_type,size,created_at,updated_at,received_at,locked,deleted_at,parent{id,type},matter{id,display_number}," +
  `${DOCUMENT_METADATA_FIELDS},latest_document_version{uuid,version_number,filename,size,created_at,received_at}`;

const DOCUMENT_VERSION_FIELDS = "id,uuid,version_number,filename,size,content_type,created_at,received_at,fully_uploaded";
const DOCUMENT_CATEGORY_FIELDS = "id,name";

const DATE_OR_DATETIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** The labels and people on a document, in the shape every document tool returns. */
function documentMetadata(d: any) {
  const ref = (x: any) => (x && x.id !== undefined ? { id: x.id, name: x.name ?? null } : null);
  return {
    category: ref(d.document_category),
    external_properties: Array.isArray(d.external_properties)
      ? d.external_properties.map((p: any) => ({ name: p.name ?? null, value: p.value ?? null }))
      : [],
    creator: d.creator ? { id: d.creator.id ?? null, name: d.creator.name ?? null, type: d.creator.type ?? null } : null,
    contact: ref(d.contact),
    locked: d.locked ?? null,
  };
}

const DOWNLOAD_FIELDS =
  "id,name,content_type,size,parent{id,type},matter{id,display_number},latest_document_version{uuid,size}";

const PART_SIZE = 10 * 1024 * 1024; // 10 MB — above S3's 5 MB minimum
const MAX_PARTS_PER_REQUEST = 50;

const MIME_MAP: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  txt: "text/plain",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
};

function guessMime(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  return MIME_MAP[ext] ?? "application/octet-stream";
}

async function partMd5(filePath: string, start: number, length: number): Promise<string> {
  const buf = Buffer.alloc(length);
  const fh = await fs.open(filePath, "r");
  try {
    await fh.read(buf, 0, length, start);
  } finally {
    await fh.close();
  }
  return crypto.createHash("md5").update(buf).digest("base64");
}

async function putPartToS3(
  filePath: string,
  offset: number,
  length: number,
  putUrl: string,
  headers: Array<{ name: string; value: string }>
): Promise<void> {
  const buf = Buffer.alloc(length);
  const fh = await fs.open(filePath, "r");
  try {
    await fh.read(buf, 0, length, offset);
  } finally {
    await fh.close();
  }
  const hdrs: Record<string, string> = {};
  for (const h of headers) hdrs[h.name] = h.value;
  const res = await fetch(putUrl, { method: "PUT", headers: hdrs, body: buf });
  if (!res.ok) {
    throw new Error(`S3 upload failed for part at offset ${offset}: HTTP ${res.status}`);
  }
}

export function registerDocumentTools(server: McpServer): void {
  server.registerTool(
    "list_documents",
    {
      description:
        "List documents in Clio, filtered by matter, folder (optionally with its subfolders), contact, category, " +
        "external property, locked state, name, or when they were added or changed, in any of Clio's sort orders " +
        "(e.g. what came in on a matter this week: matter_id plus updated_since, sorted received_at(desc)). Each " +
        "document shows its category, external properties, creator, contact, lock state and version number.",
      inputSchema: {
        matter_id: z.number().int().positive().optional().describe("Filter documents by matter ID"),
        parent_id: z.number().int().positive().optional().describe("Filter documents by parent ID (folder)"),
        include_subfolders: z.boolean().optional().describe("With parent_id: also documents in its subfolders, at any depth (default: that folder only)"),
        contact_id: z.number().int().positive().optional().describe("Only documents filed on this contact"),
        document_category_id: z.number().int().positive().optional().describe("Only documents in this category (see list_document_categories)"),
        external_property_name: z.string().min(1).optional().describe("Only documents that have an external property with this name"),
        external_property_value: z.string().optional().describe("With external_property_name: only documents where that property has exactly this value"),
        locked: z.boolean().optional().describe("true: only locked documents; false: only unlocked ones"),
        query: z.string().optional().describe("Search document names (Clio matches names only, not the text inside documents)"),
        created_since: z.string().regex(DATE_OR_DATETIME).optional().describe("Only documents added at or after this time (YYYY-MM-DD or ISO 8601 date-time)"),
        updated_since: z.string().regex(DATE_OR_DATETIME).optional().describe("Only documents changed at or after this time (YYYY-MM-DD or ISO 8601 date-time)"),
        include_deleted: z.boolean().optional().describe("Also list documents in Clio's trash (they show deleted_at)"),
        order: z.enum(DOCUMENT_ORDERS).optional().describe("Sort order, e.g. received_at(desc) for most recently received first, or created_at(asc) for oldest first"),
        limit: z.number().int().min(1).max(200).default(25).describe("Max results to return (1-200)"),
        page_token: z.string().optional().describe("next_cursor from a previous list_documents response, to fetch the next page"),
      },
    },
    async ({ matter_id, parent_id, include_subfolders, contact_id, document_category_id, external_property_name,
             external_property_value, locked, query, created_since, updated_since, include_deleted, order, limit, page_token }) => {
      if (!matter_id && !parent_id && !contact_id && !document_category_id && !external_property_name && !query && !updated_since && !created_since) {
        return {
          content: [{ type: "text", text: "Error: provide at least one of matter_id, parent_id, contact_id, document_category_id, external_property_name, query, created_since or updated_since" }],
          isError: true,
        };
      }
      if (external_property_value !== undefined && !external_property_name) {
        return { content: [{ type: "text", text: "Error: external_property_value needs external_property_name" }], isError: true };
      }
      if (include_subfolders && !parent_id) {
        return { content: [{ type: "text", text: "Error: include_subfolders needs parent_id (the folder to search under)" }], isError: true };
      }
      const auditArgs = {
        matter_id, parent_id, include_subfolders, contact_id, document_category_id, locked, created_since, updated_since,
        include_deleted, order, limit, page_token, external_property_filter_count: external_property_name ? 1 : 0,
      };

      try {
        const params: Record<string, string> = { fields: DOCUMENT_LIST_RICH_FIELDS, limit: String(limit) };
        if (matter_id) params["matter_id"] = String(matter_id);
        if (parent_id) params["parent_id"] = String(parent_id);
        if (include_subfolders) params["scope"] = "descendants";
        if (contact_id) params["contact_id"] = String(contact_id);
        if (document_category_id) params["document_category_id"] = String(document_category_id);
        if (external_property_name) params["external_property_name"] = external_property_name;
        if (external_property_value !== undefined) params["external_property_value"] = external_property_value;
        if (locked !== undefined) params["locked"] = String(locked);
        if (query) params["query"] = query;
        if (created_since) params["created_since"] = created_since;
        if (updated_since) params["updated_since"] = updated_since;
        if (include_deleted) params["include_deleted"] = "true";
        if (order) params["order"] = order;
        if (page_token) params["page_token"] = decodeCursor(page_token);

        const { body: data, fields_warning } = await clioGetWithFieldFallback("/documents.json", params, DOCUMENT_LIST_FIELDS);
        const docs = data.data as any[];
        const nextCursor = docs.length >= limit ? encodeCursor(extractNextPageToken(data.meta)) : null;

        await appendAuditLog({
          tool: "list_documents",
          args: auditArgs,
          outcome: "success",
          result_count: docs?.length ?? 0,
          ...(matter_id && { matter_id }),
        });

        if (!docs || docs.length === 0) {
          return { content: [{ type: "text", text: "No documents found." }] };
        }

        const result = {
          documents: docs.map((d) => ({
            id: d.id,
            name: d.name,
            content_type: d.content_type,
            size: d.size,
            created_at: d.created_at,
            updated_at: d.updated_at ?? null,
            received_at: d.received_at ?? null,
            ...(d.deleted_at ? { deleted_at: d.deleted_at } : {}),
            version_number: d.latest_document_version?.version_number ?? null,
            ...documentMetadata(d),
            parent: d.parent ? { id: d.parent.id, type: d.parent.type } : null,
            matter: d.matter ? { id: d.matter.id, display_number: d.matter.display_number } : null,
            preview_url: documentPreviewUrl(d.parent, d.id),
          })),
          total_count: data.meta?.records ?? docs.length,
          has_more: nextCursor !== null,
          next_cursor: nextCursor,
          ...(fields_warning && { fields_warning }),
        };

        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        await appendAuditLog({
          tool: "list_documents",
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
    "get_document",
    {
      description:
        "Get one Clio document's details: name, type, size, when it was added, received and last changed, its " +
        "category, external properties, creator, contact, lock state, latest version, and download and preview links.",
      inputSchema: {
        document_id: z.number().int().positive().describe("The Clio document ID"),
      },
    },
    async ({ document_id }) => {
      try {
        const { body: data, fields_warning } = await clioGetWithFieldFallback(
          `/documents/${document_id}.json`, { fields: DOCUMENT_DETAIL_RICH_FIELDS }, DOCUMENT_DETAIL_FIELDS);
        const doc = data.data;
        const latest = doc.latest_document_version ?? null;

        const versionUuid = doc.latest_document_version?.uuid ?? null;
        const download_url = versionUuid
          ? `${getClioBaseUrl()}/documents/${doc.id}/download?version_uuid=${versionUuid}`
          : null;

        const result = {
          id: doc.id,
          name: doc.name,
          content_type: doc.content_type,
          size: doc.size,
          created_at: doc.created_at,
          updated_at: doc.updated_at ?? null,
          received_at: doc.received_at ?? null,
          ...(doc.deleted_at ? { deleted_at: doc.deleted_at } : {}),
          ...documentMetadata(doc),
          parent: doc.parent ? { id: doc.parent.id, type: doc.parent.type } : null,
          matter: doc.matter ? { id: doc.matter.id, display_number: doc.matter.display_number } : null,
          latest_version: latest
            ? {
                uuid: latest.uuid ?? null,
                version_number: latest.version_number ?? null,
                filename: latest.filename ?? null,
                size: latest.size ?? null,
                created_at: latest.created_at ?? null,
                received_at: latest.received_at ?? null,
              }
            : null,
          latest_version_uuid: versionUuid,
          download_url,
          preview_url: documentPreviewUrl(doc.parent, doc.id),
          ...(fields_warning && { fields_warning }),
        };

        await appendAuditLog({ tool: "get_document", args: { document_id }, outcome: "success" });

        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        if (err instanceof ClioApiError && err.statusCode === 404) {
          await appendAuditLog({ tool: "get_document", args: { document_id }, outcome: "success" });
          return { content: [{ type: "text", text: `Document ${document_id} not found.` }] };
        }
        await appendAuditLog({ tool: "get_document", args: { document_id }, outcome: "error", error_message: err.message });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "list_document_versions",
    {
      description:
        "List the versions of one Clio document, newest first: version number, file name, size, type and when each " +
        "was added and received. Pass a version's uuid to download_document's version_uuid to fetch that version.",
      inputSchema: {
        document_id: z.number().int().positive().describe("The Clio document ID"),
        limit: z.number().int().min(1).max(200).default(50).describe("Max versions to return (1-200)"),
        page_token: z.string().optional().describe("next_cursor from a previous list_document_versions response"),
      },
    },
    async ({ document_id, limit, page_token }) => {
      const auditArgs = { document_id, limit, page_token };
      try {
        const params: Record<string, string> = { fields: DOCUMENT_VERSION_FIELDS, limit: String(limit) };
        if (page_token) params["page_token"] = decodeCursor(page_token);
        const data = await clioGet(`/documents/${document_id}/versions.json`, params);
        const versions = (data.data as any[]) ?? [];
        const nextCursor = versions.length >= limit ? encodeCursor(extractNextPageToken(data.meta)) : null;
        await appendAuditLog({ tool: "list_document_versions", args: auditArgs, outcome: "success", result_count: versions.length });
        const result = {
          document_id,
          versions: versions
            .map((v) => ({
              uuid: v.uuid ?? null,
              version_number: v.version_number ?? null,
              filename: v.filename ?? null,
              size: v.size ?? null,
              content_type: v.content_type ?? null,
              created_at: v.created_at ?? null,
              received_at: v.received_at ?? null,
              fully_uploaded: v.fully_uploaded ?? null,
            }))
            .sort((a, b) => (b.version_number ?? 0) - (a.version_number ?? 0)),
          total_count: data.meta?.records ?? versions.length,
          has_more: nextCursor !== null,
          next_cursor: nextCursor,
        };
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        if (err instanceof ClioApiError && err.statusCode === 404) {
          await appendAuditLog({ tool: "list_document_versions", args: auditArgs, outcome: "not_found", result_count: 0 });
          return { content: [{ type: "text", text: `Document ${document_id} not found.` }] };
        }
        await appendAuditLog({ tool: "list_document_versions", args: auditArgs, outcome: "error", error_message: err.message });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "list_document_categories",
    {
      description:
        "List the firm's document categories in Clio (id and name), for list_documents' document_category_id. " +
        "An empty list means the firm doesn't use categories.",
      inputSchema: {
        query: z.string().optional().describe("Only categories whose name contains this text"),
        limit: z.number().int().min(1).max(200).default(200).describe("Max categories to return (1-200)"),
        page_token: z.string().optional().describe("next_cursor from a previous list_document_categories response"),
      },
    },
    async ({ query, limit, page_token }) => {
      const auditArgs = { limit, page_token };
      try {
        const params: Record<string, string> = { fields: DOCUMENT_CATEGORY_FIELDS, limit: String(limit), order: "name(asc)" };
        if (query) params["query"] = query;
        if (page_token) params["page_token"] = decodeCursor(page_token);
        const data = await clioGet("/document_categories.json", params);
        const categories = (data.data as any[]) ?? [];
        const nextCursor = categories.length >= limit ? encodeCursor(extractNextPageToken(data.meta)) : null;
        await appendAuditLog({ tool: "list_document_categories", args: auditArgs, outcome: "success", result_count: categories.length });
        const result = {
          categories: categories.map((c) => ({ id: c.id, name: c.name ?? null })),
          total_count: data.meta?.records ?? categories.length,
          has_more: nextCursor !== null,
          next_cursor: nextCursor,
        };
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        await appendAuditLog({ tool: "list_document_categories", args: auditArgs, outcome: "error", error_message: err.message });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "get_upload_folder",
    {
      description:
        "Get a new, empty folder for a file you want to upload to Clio. Put the file in it (for example with a shell copy), then call upload_document with the file's full path. Only works when the connector shares a files folder with you.",
      inputSchema: {},
    },
    async () => {
      const root = filesRoot();
      if (!root) {
        return { content: [{ type: "text", text: "Error: file exchange is not set up on this connector (CLIO_FILES_DIR)" }], isError: true };
      }
      try {
        const folder = await newRequestFolder(root);
        await appendAuditLog({ tool: "get_upload_folder", args: {}, outcome: "success" });
        return { content: [{ type: "text", text: JSON.stringify({ folder }, null, 2) }] };
      } catch (err: any) {
        await appendAuditLog({ tool: "get_upload_folder", args: {}, outcome: "error", error_message: err.message });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "download_document",
    {
      description:
        "Download a Clio document into a new folder shared with you, and return the file's path so you can open, read or attach it. Saves the latest version unless version_uuid is given. Only works when the connector shares a files folder with you.",
      inputSchema: {
        document_id: z.number().int().positive().describe("The Clio document ID"),
        version_uuid: z.string().uuid().optional().describe("A specific document version (default: the latest)"),
      },
    },
    async ({ document_id, version_uuid }) => {
      const root = filesRoot();
      if (!root) {
        return { content: [{ type: "text", text: "Error: file exchange is not set up on this connector (CLIO_FILES_DIR)" }], isError: true };
      }
      try {
        const data = await clioGet(`/documents/${document_id}.json`, { fields: DOWNLOAD_FIELDS });
        const doc = data.data;
        const versionUuid: string | null = version_uuid ?? doc.latest_document_version?.uuid ?? null;
        if (!versionUuid) {
          await appendAuditLog({ tool: "download_document", args: { document_id }, outcome: "error", error_message: "no uploaded version" });
          return { content: [{ type: "text", text: `Error: document ${document_id} has no uploaded version to download` }], isError: true };
        }
        const expected = version_uuid ? null : (doc.latest_document_version?.size ?? doc.size ?? null);
        const cap = maxDownloadBytes();
        if (expected !== null && expected > cap) {
          await appendAuditLog({ tool: "download_document", args: { document_id }, outcome: "error", error_message: "too large" });
          return { content: [{ type: "text", text: `Error: document ${document_id} is ${expected} bytes, over this connector's ${cap}-byte limit` }], isError: true };
        }
        const folder = await newRequestFolder(root);
        const fileName = safeFileName(doc.name, `document-${document_id}`);
        const destination = path.join(folder, fileName);
        const { bytes } = await downloadDocument({
          documentId: document_id,
          versionUuid,
          destination,
          expectedSize: expected,
          signal: AbortSignal.timeout(10 * 60 * 1000),
        });
        await appendAuditLog({ tool: "download_document", args: { document_id, version_uuid }, outcome: "success" });
        const result = {
          path: destination,
          file_name: fileName,
          bytes,
          content_type: doc.content_type ?? null,
          document_id,
          version_uuid: versionUuid,
          matter: doc.matter ? { id: doc.matter.id, display_number: doc.matter.display_number } : null,
          preview_url: documentPreviewUrl(doc.parent, document_id),
        };
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        if (err instanceof ClioApiError && err.statusCode === 404) {
          await appendAuditLog({ tool: "download_document", args: { document_id }, outcome: "success" });
          return { content: [{ type: "text", text: `Document ${document_id} not found.` }] };
        }
        await appendAuditLog({ tool: "download_document", args: { document_id }, outcome: "error", error_message: err.message });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "upload_document",
    {
      description:
        "Upload a file to a Clio matter or folder as a document. When the connector shares a files folder with you, the file must be inside it: call get_upload_folder, put the file in the folder it returns, then pass the file's full path here.",
      inputSchema: {
        file_path: z.string().describe("Absolute path to the file to upload (inside a folder from get_upload_folder when file exchange is on)"),
        matter_id: z.number().int().positive().optional().describe("Clio matter to file the document in; give this or folder_id"),
        folder_id: z.number().int().positive().optional().describe("Clio folder to file the document in; give this or matter_id"),
        name: z.string().optional().describe("Document name in Clio; defaults to the file's basename"),
        content_type: z.string().optional().describe("MIME type; auto-detected from extension if omitted"),
      },
    },
    async ({ file_path: requestedPath, matter_id, folder_id, name, content_type }) => {
      if (!matter_id === !folder_id) {
        return { content: [{ type: "text", text: "Error: give exactly one of matter_id or folder_id" }], isError: true };
      }
      const parent = matter_id ? { id: matter_id, type: "Matter" } : { id: folder_id!, type: "Folder" };
      try {
        const file_path = await resolveUploadFile(requestedPath);
        const stats = await fs.stat(file_path);
        const totalSize = stats.size;
        const originalExt = path.extname(file_path);
        const docName = name
          ? (path.extname(name) ? name : name + originalExt)
          : path.basename(file_path);
        const mime = content_type ?? guessMime(docName);

        type PartDescriptor = { part_number: number; content_length: number; content_md5: string; offset: number };
        const allParts: PartDescriptor[] = [];
        let offset = 0;
        let partNumber = 1;
        while (offset < totalSize) {
          const length = Math.min(PART_SIZE, totalSize - offset);
          const md5 = await partMd5(file_path, offset, length);
          allParts.push({ part_number: partNumber, content_length: length, content_md5: md5, offset });
          offset += length;
          partNumber++;
        }

        const firstBatch = allParts.slice(0, MAX_PARTS_PER_REQUEST);
        const createResp = await clioPost(
          "/documents.json?fields=id,parent{id,type},latest_document_version{uuid,put_headers,multiparts}",
          {
            data: {
              name: docName,
              parent,
              content_type: mime,
              multiparts: firstBatch.map(({ part_number, content_length, content_md5 }) => ({
                part_number, content_length, content_md5,
              })),
            },
          }
        );

        const docId: number = createResp.data.id;
        const version = createResp.data.latest_document_version;
        const uuid: string = version.uuid;

        // Clio creates the document record before the content arrives. If sending the
        // content fails, remove that record so a failed upload leaves no empty document.
        try {
          for (const multipart of version.multiparts as any[]) {
            const desc = firstBatch.find((p) => p.part_number === multipart.part_number)!;
            const partHeaders = multipart.put_headers ?? [];
            await putPartToS3(file_path, desc.offset, desc.content_length, multipart.put_url, partHeaders);
          }

          let batchStart = MAX_PARTS_PER_REQUEST;
          while (batchStart < allParts.length) {
            const batch = allParts.slice(batchStart, batchStart + MAX_PARTS_PER_REQUEST);
            const batchResp = await clioPut(
              `/document_versions/${uuid}.json?fields=uuid,put_headers,multiparts`,
              {
                data: {
                  uuid,
                  fully_uploaded: false,
                  multiparts: batch.map(({ part_number, content_length, content_md5 }) => ({
                    part_number, content_length, content_md5,
                  })),
                },
              }
            );
            for (const multipart of batchResp.data.multiparts as any[]) {
              const desc = batch.find((p) => p.part_number === multipart.part_number)!;
              const partHeaders = multipart.put_headers ?? [];
              await putPartToS3(file_path, desc.offset, desc.content_length, multipart.put_url, partHeaders);
            }
            batchStart += MAX_PARTS_PER_REQUEST;
          }

          await clioPatch(`/documents/${docId}.json?fields=id,latest_document_version{fully_uploaded}`, {
            data: { uuid, fully_uploaded: "true" },
          });
        } catch (sendErr: any) {
          const removed = await clioDelete(`/documents/${docId}.json`).then(() => true, () => false);
          throw new Error(
            `${sendErr?.message ?? sendErr}` +
              (removed ? " (the empty Clio document was removed)" : ` (an empty Clio document, id ${docId}, may remain)`),
          );
        }

        await appendAuditLog({
          tool: "upload_document",
          args: { matter_id, folder_id, content_type: mime },
          outcome: "success",
          ...(matter_id && { matter_id }),
        });

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              document_id: docId,
              name: docName,
              uuid,
              parts: allParts.length,
              parent: createResp.data.parent ? { id: createResp.data.parent.id, type: createResp.data.parent.type } : null,
              preview_url: documentPreviewUrl(createResp.data.parent, docId),
            }, null, 2),
          }],
        };
      } catch (err: any) {
        await appendAuditLog({
          tool: "upload_document",
          args: { matter_id, folder_id },
          outcome: "error",
          error_message: err.message,
          ...(matter_id && { matter_id }),
        });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );
}
