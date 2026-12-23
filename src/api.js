// @ts-check
// The QuillShield API calls the action makes: start a pull request check, then read it until it ends.
import { InputError } from "./util.js";

/** Statuses after which a check never changes again. */
export const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

/** Answers worth retrying: rate limited, or the API briefly unavailable. */
const RETRY_STATUSES = new Set([429, 502, 503, 504]);

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** An error answer from the QuillShield API, or no answer at all (status 0). */
export class ApiError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {unknown} [details]
   */
  constructor(status, code, message, details) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * Check `api-url` and return it without trailing slashes or a trailing /v1. It must be
 * https, except for a local API during development. There is deliberately no default.
 * @param {string} raw
 */
export function normalizeApiUrl(raw) {
  if (!raw) {
    throw new InputError(
      "Input api-url is required. Set it to your QuillShield API, for example https://api-production-7027.up.railway.app.",
    );
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new InputError(`Input api-url is not a URL: "${raw}".`);
  }
  const local = url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !local) throw new InputError("Input api-url must start with https://.");
  if (url.username || url.password || url.search || url.hash) {
    throw new InputError("Input api-url must be a plain address, with no credentials, query or fragment.");
  }
  const path = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
  return `${url.origin}${path}`;
}

/**
 * @typedef {{ id: string, status: string, security_conclusion?: string | null,
 *   coverage_status?: string | null, fail_on_severity?: string | null, pull_request_number?: number | null,
 *   head_sha?: string | null, full_audit_recommended?: boolean, full_audit_recommend_message?: string | null,
 *   error?: string | null, progress?: { phase?: string, pct?: number } | null }} Scan
 */

/**
 * @param {{ apiUrl: string, apiKey: string, orgId?: string, fetchImpl?: typeof fetch,
 *   sleep: (ms: number) => Promise<void>, retries?: number, retryDelayMs?: number, userAgent?: string }} options
 */
export function createQuillShieldClient({
  apiUrl,
  apiKey,
  orgId,
  fetchImpl = globalThis.fetch,
  sleep,
  retries = 5,
  retryDelayMs = 5000,
  userAgent = "quillshield-action",
}) {
  /**
   * @param {"GET" | "POST"} method
   * @param {string} path
   * @param {unknown} [body]
   */
  async function request(method, path, body) {
    /** @type {Record<string, string>} */
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
      "X-QuillShield-Client": "ci",
      "User-Agent": userAgent,
    };
    if (orgId) headers["X-Org-Id"] = orgId;
    if (body !== undefined) headers["Content-Type"] = "application/json";

    for (let attempt = 0; ; attempt += 1) {
      let response;
      try {
        response = await fetchImpl(`${apiUrl}/v1${path}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(120_000),
        });
      } catch (error) {
        if (attempt < retries) {
          await sleep(retryDelayMs);
          continue;
        }
        const reason = error instanceof Error ? error.message : String(error);
        throw new ApiError(0, "network_error", `Could not reach the QuillShield API at ${apiUrl}: ${reason}`);
      }

      if (RETRY_STATUSES.has(response.status) && attempt < retries) {
        const retryAfter = Number(response.headers?.get?.("retry-after"));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 60) * 1000 : retryDelayMs);
        continue;
      }

      const text = await response.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      if (!response.ok) {
        const error = data && typeof data === "object" ? data.error : null;
        throw new ApiError(
          response.status,
          typeof error?.code === "string" ? error.code : `http_${response.status}`,
          typeof error?.message === "string" ? error.message : text.slice(0, 300) || `HTTP ${response.status}`,
          error?.details,
        );
      }
      return data;
    }
  }

  return {
    /**
     * POST /v1/ci/scans/trigger. The API dedupes: the same pull request head returns the
     * existing check without another charge.
     * @param {{ project_id: string, pull_request_number: number, head_sha: string, fail_on?: string }} body
     * @returns {Promise<Scan>}
     */
    triggerScan: (body) => request("POST", "/ci/scans/trigger", body),
    /**
     * @param {string} id
     * @returns {Promise<Scan>}
     */
    getScan: (id) => request("GET", `/audits/${encodeURIComponent(id)}`),
  };
}

/**
 * Read the check until it reaches a terminal status or the time runs out.
 * @param {{ getScan: (id: string) => Promise<Scan> }} client
 * @param {Scan} scan
 * @param {{ timeoutMs: number, intervalMs?: number, now?: () => number,
 *   sleep: (ms: number) => Promise<void>, onProgress?: (scan: Scan) => void }} options
 * @returns {Promise<{ scan: Scan, timedOut: boolean }>}
 */
export async function waitForScan(client, scan, { timeoutMs, intervalMs = 10_000, now = Date.now, sleep, onProgress }) {
  const deadline = now() + timeoutMs;
  let current = scan;
  while (!TERMINAL_STATUSES.has(current.status)) {
    if (now() >= deadline) return { scan: current, timedOut: true };
    await sleep(intervalMs);
    current = await client.getScan(current.id);
    onProgress?.(current);
  }
  return { scan: current, timedOut: false };
}
