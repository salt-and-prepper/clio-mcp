import { getSessionContext } from "./sessionContext.js";
import { getClioApiBaseUrl } from "./clioRegion.js";

/**
 * Links into Clio's web app for the caller to click, on the same region host
 * the API calls use (e.g. https://ca.app.clio.com). These are Clio's web UI
 * paths, not its API: they open a folder in Documents, or a document in the
 * full-page preview within its folder. Best effort: they don't affect any
 * tool's behaviour.
 */
export function clioWebOrigin(): string {
  const region = getSessionContext()?.region;
  return new URL(region ? getClioApiBaseUrl(region) : getClioApiBaseUrl()).origin;
}

export function folderWebUrl(folderId: number | string): string {
  return `${clioWebOrigin()}/document_management/folders/${encodeURIComponent(String(folderId))}?source=matter_documents&dms_page=matter_documents`;
}

/** The preview link for a document, or null when its parent folder isn't known. */
export function documentPreviewUrl(parent: { id?: number | string; type?: string } | null | undefined, documentId: number | string): string | null {
  if (!parent?.id || (parent.type && parent.type !== "Folder")) return null;
  return `${folderWebUrl(parent.id)}&preview=${encodeURIComponent(String(documentId))}`;
}
