import { describe, it, expect } from "vitest";
import { encodeCursor, decodeCursor } from "../cursor.js";

// A JWT-shaped page token: the worst case for hosts that scrub credential-looking values.
const JWT_LIKE = "eyJhbGciOiJIUzI1NiJ9.eyJwYWdlIjoyfQ.c2lnbmF0dXJl";

describe("page cursors", () => {
  it("round-trips Clio page tokens", () => {
    for (const token of ["abc123", JWT_LIKE, "a+b/c==", "x".repeat(500)]) {
      const cursor = encodeCursor(token)!;
      expect(cursor.startsWith("c1_")).toBe(true);
      expect(decodeCursor(cursor)).toBe(token);
    }
  });

  it("returns null when there is no next page", () => {
    expect(encodeCursor(null)).toBeNull();
    expect(encodeCursor(undefined)).toBeNull();
    expect(encodeCursor("")).toBeNull();
  });

  it("still accepts a raw page token", () => {
    expect(decodeCursor("abc123")).toBe("abc123");
  });

  it("never looks like a JWT or carries base64 padding", () => {
    const cursor = encodeCursor(JWT_LIKE)!;
    expect(cursor).not.toContain(".");
    expect(cursor).not.toContain("=");
    expect(cursor).toMatch(/^c1_[A-Za-z0-9_-]+$/);
  });
});
