import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";

// Library mode (no export config), as the MCP server's download_document runs it.
vi.mock("../../auth/oauth.js", () => ({ getValidAccessToken: vi.fn().mockResolvedValue("test-token") }));
vi.mock("../../utils/sessionContext.js", () => ({
  getSessionContext: vi.fn().mockReturnValue(undefined),
  requireSessionContext: vi.fn().mockReturnValue(null),
}));
vi.mock("../../utils/clioRegion.js", () => ({ getClioApiBaseUrl: vi.fn().mockReturnValue("https://ca.app.clio.com/api/v4") }));

import { downloadDocument } from "../download.js";

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "clio-dl-"));
  vi.stubGlobal("fetch", vi.fn());
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await fs.rm(dir, { recursive: true, force: true });
});

describe("downloadDocument in library mode", () => {
  it("follows Clio's 303 to storage without the Clio token and saves the file", async () => {
    const storage = "https://clio-manage-prod-ca-a-documents.s3.ca-central-1.amazonaws.com/doc?X-Amz-Signature=abc";
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 303, headers: { Location: storage } }))
      .mockResolvedValueOnce(new Response("PDF", { status: 200 }));
    const destination = path.join(dir, "letter.pdf");
    const { bytes } = await downloadDocument({ documentId: 7, versionUuid: null, destination, expectedSize: 3, signal: new AbortController().signal });
    expect(bytes).toBe(3);
    expect(await fs.readFile(destination, "utf8")).toBe("PDF");
    const [apiUrl, apiInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(apiUrl).toBe("https://ca.app.clio.com/api/v4/documents/7/download");
    expect((apiInit.headers as Record<string, string>).Authorization).toBe("Bearer test-token");
    const [storageUrl, storageInit] = fetchMock.mock.calls[1] as [URL, RequestInit];
    expect(String(storageUrl)).toBe(storage);
    expect(JSON.stringify(storageInit.headers ?? {})).not.toContain("test-token");
  });
});
