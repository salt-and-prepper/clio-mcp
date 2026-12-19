import { getValidAccessToken } from "../auth/oauth.js";
import { requireSessionContext, getSessionContext } from "./sessionContext.js";
import { getClioApiBaseUrl } from "./clioRegion.js";

/**
 * Inside a session the context supplies the token. Outside one, only stdio
 * mode may read the shared token file; requireSessionContext() throws
 * everywhere else so a missing context can never leak another user's identity.
 */
async function resolveAccessToken(): Promise<string> {
  const ctx = requireSessionContext();
  try {
    if (ctx) return await ctx.getAccessToken();
    return await getValidAccessToken();
  } catch (err) {
    if (activeConfig) throw new ClioAuthExpiredError();
    throw err;
  }
}

export async function getAccessToken(): Promise<string> {
  return resolveAccessToken();
}

export class ClioApiError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    super(message);
    this.name = "ClioApiError";
  }
}

/** Clio API base. The session's region wins (hosted, one process serving several regions); otherwise CLIO_REGION / CLIO_API_BASE. See utils/clioRegion.ts. */
function getBase() {
  const region = getSessionContext()?.region;
  return region ? getClioApiBaseUrl(region) : getClioApiBaseUrl();
}
export function getClioBaseUrl(): string {
  return getBase();
}

const MAX_RETRY_ATTEMPTS = 6;
const BASE_DELAY_MS = 1000;
const MAX_SINGLE_DELAY_MS = 30_000;
const MAX_TOTAL_WAIT_MS = 90_000;
const RATE_LIMIT_THROTTLE_THRESHOLD = 3;

/** Full-jitter exponential backoff (upper-half jitter avoids retry storms across sessions). */
function jitteredDelay(attempt: number): number {
  const exp = Math.min((activeConfig?.baseDelayMs ?? BASE_DELAY_MS) * 2 ** attempt, MAX_SINGLE_DELAY_MS);
  return exp / 2 + Math.random() * (exp / 2);
}

/**
 * Parses a Retry-After header per RFC 7231: either delta-seconds (all digits)
 * or an HTTP-date. Returns null when the value is neither, so the caller can
 * fall back to jittered backoff instead of propagating a NaN delay.
 */
function parseRetryAfterMs(value: string): number | null {
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return parseInt(trimmed, 10) * 1000;
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

export interface ClioClientConfig {
  requestsPerSecond: number;
  maxAttempts: number;
  timeoutMs: number;
  signal?: AbortSignal;
  baseDelayMs?: number;
}

export type ClioFailureKind = "rate_limit" | "server" | "network" | "timeout";

export class ClioAuthExpiredError extends Error {
  constructor() {
    super("The Clio login expired or was revoked");
    this.name = "ClioAuthExpiredError";
  }
}

export class ClioAbortedError extends Error {
  constructor() {
    super("The request was aborted");
    this.name = "ClioAbortedError";
  }
}

export class ClioRequestFailure extends Error {
  constructor(
    public readonly status: number | null,
    public readonly kind: ClioFailureKind,
    public readonly attempts: number
  ) {
    super(`Clio request failed (${kind}${status ? ` ${status}` : ""}) after ${attempts} attempt(s)`);
    this.name = "ClioRequestFailure";
  }
}

let activeConfig: ClioClientConfig | null = null;
let nextSlotAt = 0;
let pausedUntil = 0;

/**
 * Opt-in hardening for long-running readers (the export). With no config the client behaves
 * exactly as before; with one, every request waits for a rate slot and failed GETs are retried.
 */
export function configureClioClient(config: ClioClientConfig | null): void {
  activeConfig = config;
  nextSlotAt = 0;
  pausedUntil = 0;
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ClioAbortedError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ClioAbortedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function acquireRequestSlot(): Promise<void> {
  const config = activeConfig;
  if (!config) return;
  const interval = 1000 / config.requestsPerSecond;
  const now = Date.now();
  const start = Math.max(now, nextSlotAt, pausedUntil);
  nextSlotAt = start + interval;
  if (start > now) await sleepAbortable(start - now, config.signal);
}

export function pauseRequests(ms: number): void {
  pausedUntil = Math.max(pausedUntil, Date.now() + ms);
}

export function retryDelayMs(attempt: number, retryAfterHeader: string | null): number {
  const retryAfterMs = retryAfterHeader ? parseRetryAfterMs(retryAfterHeader) : null;
  return retryAfterMs !== null ? Math.min(retryAfterMs, MAX_SINGLE_DELAY_MS) : jitteredDelay(attempt);
}

function attemptGuard(config: ClioClientConfig, extra: AbortSignal | null | undefined) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, config.timeoutMs);
  const forward = () => controller.abort();
  const sources = [config.signal, extra ?? undefined].filter((s): s is AbortSignal => s !== undefined);
  for (const source of sources) {
    if (source.aborted) controller.abort();
    else source.addEventListener("abort", forward, { once: true });
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    externallyAborted: () => sources.some((s) => s.aborted),
    dispose: () => {
      clearTimeout(timer);
      for (const source of sources) source.removeEventListener("abort", forward);
    },
  };
}

function errorMessageFromBody(raw: string): string {
  let msg = raw;
  try {
    const json = JSON.parse(raw);
    if (typeof json.message === "string") {
      msg = json.message;
    } else if (typeof json.error === "string") {
      msg = json.error;
    } else if (json.error && typeof json.error === "object") {
      msg = json.error.message ?? JSON.stringify(json.error);
    } else if (Array.isArray(json.errors)) {
      msg = json.errors.map((e: any) => (typeof e === "string" ? e : e.message ?? JSON.stringify(e))).join("; ");
    } else {
      msg = JSON.stringify(json);
    }
  } catch { /* use raw text */ }
  return msg;
}

async function clioFetchConfigured(url: string, init: RequestInit): Promise<Response> {
  const config = activeConfig!;
  const retryable = (init.method ?? "GET").toUpperCase() === "GET";
  const manualRedirect = init.redirect === "manual";
  let lastStatus: number | null = null;
  let lastKind: ClioFailureKind = "network";

  for (let attempt = 1; attempt <= config.maxAttempts; attempt++) {
    await acquireRequestSlot();
    if (config.signal?.aborted || init.signal?.aborted) throw new ClioAbortedError();
    const guard = attemptGuard(config, init.signal);
    let waitMs = 0;
    try {
      const res = await fetch(url, { ...init, signal: guard.signal });
      if (manualRedirect && res.ok) return res;
      const body = [204, 205, 304].includes(res.status) ? null : await res.arrayBuffer();
      const buffered = new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });

      if (res.status === 401) throw new ClioAuthExpiredError();
      if (res.ok || (manualRedirect && res.status >= 300 && res.status < 400)) return buffered;

      if (res.status === 429) {
        lastStatus = 429;
        lastKind = "rate_limit";
        pauseRequests(retryDelayMs(attempt - 1, res.headers.get("Retry-After")));
      } else if (res.status >= 500 && retryable) {
        lastStatus = res.status;
        lastKind = "server";
        waitMs = retryDelayMs(attempt - 1, res.headers.get("Retry-After"));
      } else {
        const message = errorMessageFromBody(new TextDecoder().decode(body ?? new ArrayBuffer(0)));
        throw new ClioApiError(res.status, `Clio API error ${res.status}: ${message}`);
      }
    } catch (err) {
      if (err instanceof ClioApiError || err instanceof ClioAuthExpiredError) throw err;
      if (guard.externallyAborted()) throw new ClioAbortedError();
      lastStatus = null;
      lastKind = guard.timedOut() ? "timeout" : "network";
      if (!retryable) throw new ClioRequestFailure(null, lastKind, attempt);
      waitMs = retryDelayMs(attempt - 1, null);
    } finally {
      guard.dispose();
    }

    if (attempt < config.maxAttempts && waitMs > 0) {
      await sleepAbortable(waitMs, config.signal);
    }
  }
  throw new ClioRequestFailure(lastStatus, lastKind, config.maxAttempts);
}

/** Authenticated GET to the Clio API host only; the bearer token never leaves that host. */
export async function clioRawGet(target: string, opts: { redirect?: RequestInit["redirect"] } = {}): Promise<Response> {
  const apiBase = getBase();
  const url = target.startsWith("http") ? target : `${apiBase}${target}`;
  if (new URL(url).host !== new URL(apiBase).host) {
    throw new Error("Refusing to send the Clio login to a host other than the Clio API.");
  }
  const token = await resolveAccessToken();
  return clioFetch(url, { method: "GET", redirect: opts.redirect, headers: { Authorization: `Bearer ${token}` } });
}

async function clioFetch(url: string, init: RequestInit): Promise<Response> {
  if (activeConfig) return clioFetchConfigured(url, init);
  let totalWaited = 0;
  for (let attempt = 0; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
    const res = await fetch(url, init);

    const remaining = res.headers.get("X-RateLimit-Remaining");
    if (remaining !== null) {
      const remainingNum = parseInt(remaining);
      if (remainingNum < 5)
        console.error(`[rate-limit] Warning: only ${remaining} requests remaining`);
      // Proactively slow down before Clio actually 429s us, so a long sequence of
      // tool calls (e.g. bulk folder creation) doesn't burn through the reactive
      // retry budget below.
      if (remainingNum >= 0 && remainingNum <= RATE_LIMIT_THROTTLE_THRESHOLD) {
        const pause = 500 + Math.random() * 500;
        if (totalWaited + pause <= MAX_TOTAL_WAIT_MS) {
          await new Promise<void>((resolve) => setTimeout(resolve, pause));
          totalWaited += pause;
        }
      }
    }

    if (res.status === 429) {
      const retryAfter = res.headers.get("Retry-After");
      const retryAfterMs = retryAfter ? parseRetryAfterMs(retryAfter) : null;
      const delay = retryAfterMs !== null ? Math.min(retryAfterMs, MAX_SINGLE_DELAY_MS) : jitteredDelay(attempt);
      if (attempt < MAX_RETRY_ATTEMPTS && totalWaited + delay <= MAX_TOTAL_WAIT_MS) {
        console.error(`[rate-limit] 429 received, retrying in ${Math.round(delay)}ms (attempt ${attempt + 1}/${MAX_RETRY_ATTEMPTS})`);
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
        totalWaited += delay;
        continue;
      }
      throw new Error(`Clio rate limit exceeded after ${attempt} retries (${Math.round(totalWaited)}ms total wait).`);
    }

    // A caller that asked for redirect: "manual" (document downloads) follows the
    // redirect itself, without the bearer token; hand it the 3xx response.
    if (init.redirect === "manual" && res.status >= 300 && res.status < 400) return res;

    if (!res.ok) {
      const msg = errorMessageFromBody(await res.text());
      throw new ClioApiError(res.status, `Clio API error ${res.status} on ${url}: ${msg}`);
    }
    return res;
  }
  throw new Error("clioFetch: unexpected loop exit");
}

export async function clioGet(path: string, params?: Record<string, string>): Promise<any> {
  const token = await resolveAccessToken();
  const url = new URL(`${getBase()}${path}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  }
  const res = await clioFetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  });
  return res.json();
}

const DEFAULT_MAX_PAGES = 100;

/**
 * Follows Clio cursor pagination to completion and returns the concatenated `data` array.
 * Use for correctness-critical reads (existence checks, dedup) — not for interactive
 * "browse" tools, where returning a single manual page keeps LLM payloads small.
 */
export async function clioGetAllPages(
  path: string,
  params: Record<string, string>,
  opts?: { maxPages?: number }
): Promise<any[]> {
  const maxPages = opts?.maxPages ?? DEFAULT_MAX_PAGES;
  const out: any[] = [];
  let pageToken: string | null = null;
  let pages = 0;
  do {
    const pageParams = pageToken ? { ...params, page_token: pageToken } : params;
    const data = await clioGet(path, pageParams);
    out.push(...(data.data ?? []));
    pageToken = extractNextPageToken(data.meta);
    pages++;
    if (pages >= maxPages && pageToken !== null) {
      throw new Error(
        `clioGetAllPages: exceeded maxPages (${maxPages}) fetching ${path} — refine filters (e.g. add a name/query param) or raise the cap explicitly.`
      );
    }
  } while (pageToken !== null);
  return out;
}

export async function clioPost(path: string, body: unknown, params?: Record<string, string>): Promise<any> {
  const token = await resolveAccessToken();
  const url = new URL(`${getBase()}${path}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  }
  const res = await clioFetch(url.toString(), {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

export async function clioPatch(path: string, body: unknown, params?: Record<string, string>): Promise<any> {
  const token = await resolveAccessToken();
  const url = new URL(`${getBase()}${path}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  }
  const res = await clioFetch(url.toString(), {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return text.trim() ? JSON.parse(text) : {};
}

export async function clioDelete(path: string): Promise<void> {
  const token = await resolveAccessToken();
  const url = new URL(`${getBase()}${path}`);
  await clioFetch(url.toString(), {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
}

export function extractNextPageToken(meta: any): string | null {
  const nextUrl = meta?.paging?.next;
  if (!nextUrl) return null;
  try { return new URL(nextUrl).searchParams.get("page_token"); }
  catch { return null; }
}

export async function clioPut(path: string, body: unknown): Promise<any> {
  const token = await resolveAccessToken();
  const url = new URL(`${getBase()}${path}`);
  const res = await clioFetch(url.toString(), {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return text.trim() ? JSON.parse(text) : {};
}

/** Result of a read that may have had to drop optional field expansions. */
export interface FieldFallbackResult {
  body: any;
  /** Present only when the first attempt was rejected and the reduced selection was used. */
  fields_warning?: string;
}

const INVALID_FIELD_MESSAGE = /is not a valid field/i;

/**
 * GET with one retry on Clio rejecting the `fields` selection.
 *
 * Clio validates `fields` strictly and answers an unknown or badly nested entry
 * with a 400 for the whole request. Because one shared field string is embedded
 * in every matter and contact read, a single wrong association name takes out
 * all of them at once — which is exactly what 2.2.0 shipped. This turns that
 * class of mistake into a degraded response with a warning attached, so a bad
 * field selection costs one column instead of the connector.
 *
 * Only used for reads whose result is displayed. Reads whose result feeds a
 * WRITE must not use it: silently dropping expansions there would change what
 * gets written, so those keep failing loudly.
 */
export async function clioGetWithFieldFallback(
  path: string,
  params: Record<string, string>,
  fallbackFields: string
): Promise<FieldFallbackResult> {
  try {
    return { body: await clioGet(path, params) };
  } catch (err: any) {
    const rejectedFields =
      err instanceof ClioApiError && err.statusCode === 400 && INVALID_FIELD_MESSAGE.test(err.message);
    if (!rejectedFields) throw err;

    const body = await clioGet(path, { ...params, fields: fallbackFields });
    return {
      body,
      fields_warning:
        "Clio rejected part of this request's field selection, so it was retried without the " +
        "optional expansions. Some fields, custom fields among them, are missing from this " +
        "response and are not necessarily empty in Clio. Please report this at " +
        `https://github.com/oktopeak/clio-mcp/issues quoting: ${err.message}`,
    };
  }
}
