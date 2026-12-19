import { describe, it, expect, afterEach } from "vitest";
import { runWithSessionContext, type SessionContext } from "../sessionContext.js";
import { clioWebOrigin, folderWebUrl, documentPreviewUrl } from "../webLinks.js";

const saved = process.env.CLIO_REGION;
afterEach(() => { if (saved === undefined) delete process.env.CLIO_REGION; else process.env.CLIO_REGION = saved; });

const ctx = (region: any): SessionContext => ({
  sessionId: "s", region, getAccessToken: async () => "t", getTokens: async () => null, storeTokens: async () => {}, clearTokens: async () => {},
});

describe("Clio web links", () => {
  it("use the configured region's host", () => {
    process.env.CLIO_REGION = "ca";
    expect(clioWebOrigin()).toBe("https://ca.app.clio.com");
    process.env.CLIO_REGION = "us";
    expect(clioWebOrigin()).toBe("https://app.clio.com");
  });

  it("prefer the session's region", async () => {
    process.env.CLIO_REGION = "us";
    await runWithSessionContext(ctx("eu"), async () => {
      expect(clioWebOrigin()).toBe("https://eu.app.clio.com");
    });
  });

  it("open a folder, and a document's preview within its folder", () => {
    process.env.CLIO_REGION = "ca";
    expect(folderWebUrl(518097791)).toBe("https://ca.app.clio.com/document_management/folders/518097791?source=matter_documents&dms_page=matter_documents");
    expect(documentPreviewUrl({ id: 518097791, type: "Folder" }, 518455169)).toBe(
      "https://ca.app.clio.com/document_management/folders/518097791?source=matter_documents&dms_page=matter_documents&preview=518455169");
  });

  it("give no preview link without a folder parent", () => {
    expect(documentPreviewUrl(null, 1)).toBeNull();
    expect(documentPreviewUrl({ id: 5, type: "Matter" }, 1)).toBeNull();
  });
});
