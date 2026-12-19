import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import z from "zod";
import fs from "fs/promises";
import path from "path";
import crypto from "crypto";
import { clioGet, clioPost, clioPut, clioPatch, clioDelete, getClioBaseUrl, ClioApiError, extractNextPageToken } from "../utils/clioClient.js";
import { encodeCursor, decodeCursor } from "../utils/cursor.js";
import { appendAuditLog } from "../utils/auditLog.js";
import { documentPreviewUrl } from "../utils/webLinks.js";
import { filesRoot, maxDownloadBytes, newRequestFolder, resolveUploadFile, safeFileName } from "../utils/fileExchange.js";
import { downloadDocument } from "../export/download.js";

const DOCUMENT_LIST_FIELDS = "id,name,content_type,size,created_at,updated_at,received_at,parent{id,type},matter{id,display_number}";
const DOCUMENT_ORDERS = ["updated_at(desc)", "received_at(desc)", "created_at(desc)", "name(asc)", "id(desc)"] as const;

const DOCUMENT_DETAIL_FIELDS =
  "id,name,content_type,size,created_at,parent{id,type},matter{id,display_number},latest_document_version{uuid,created_at,size}";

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
        "List documents in Clio, filtered by matter, folder, name text or recent changes (e.g. what came in on a matter this week: matter_id plus updated_since, sorted received_at(desc)).",
      inputSchema: {
        matter_id: z.number().int().positive().optional().describe("Filter documents by matter ID"),
        parent_id: z.number().int().positive().optional().describe("Filter documents by parent ID (folder)"),
        query: z.string().optional().describe("Full-text search string for document names"),
        updated_since: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/).optional().describe("Only documents changed at or after this time (YYYY-MM-DD or ISO 8601 date-time)"),
        order: z.enum(DOCUMENT_ORDERS).optional().describe("Sort order, e.g. received_at(desc) for most recently received first"),
        limit: z.number().int().min(1).max(200).default(25).describe("Max results to return (1-200)"),
        page_token: z.string().optional().describe("next_cursor from a previous list_documents response, to fetch the next page"),
      },
    },
    async ({ matter_id, parent_id, query, updated_since, order, limit, page_token }) => {
      if (!matter_id && !parent_id && !query && !updated_since) {
        return {
          content: [{ type: "text", text: "Error: provide at least one of matter_id, parent_id, query or updated_since" }],
          isError: true,
        };
      }

      try {
        const params: Record<string, string> = { fields: DOCUMENT_LIST_FIELDS, limit: String(limit) };
        if (matter_id) params["matter_id"] = String(matter_id);
        if (parent_id) params["parent_id"] = String(parent_id);
        if (query) params["query"] = query;
        if (updated_since) params["updated_since"] = updated_since;
        if (order) params["order"] = order;
        if (page_token) params["page_token"] = decodeCursor(page_token);

        const data = await clioGet("/documents.json", params);
        const docs = data.data as any[];
        const nextCursor = docs.length >= limit ? encodeCursor(extractNextPageToken(data.meta)) : null;

        await appendAuditLog({
          tool: "list_documents",
          args: { matter_id, parent_id, updated_since, order, limit, page_token },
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
            parent: d.parent ? { id: d.parent.id, type: d.parent.type } : null,
            matter: d.matter ? { id: d.matter.id, display_number: d.matter.display_number } : null,
            preview_url: documentPreviewUrl(d.parent, d.id),
          })),
          total_count: data.meta?.records ?? docs.length,
          has_more: nextCursor !== null,
          next_cursor: nextCursor,
        };

        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        await appendAuditLog({
          tool: "list_documents",
          args: { matter_id, parent_id, updated_since, order, limit, page_token },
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
      description: "Get metadata and download URL for a single Clio document",
      inputSchema: {
        document_id: z.number().int().positive().describe("The Clio document ID"),
      },
    },
    async ({ document_id }) => {
      try {
        const data = await clioGet(`/documents/${document_id}.json`, { fields: DOCUMENT_DETAIL_FIELDS });
        const doc = data.data;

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
          parent: doc.parent ? { id: doc.parent.id, type: doc.parent.type } : null,
          matter: doc.matter ? { id: doc.matter.id, display_number: doc.matter.display_number } : null,
          latest_version_uuid: versionUuid,
          download_url,
          preview_url: documentPreviewUrl(doc.parent, doc.id),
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
