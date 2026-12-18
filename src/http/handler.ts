import { createMcpHandler, type McpServerFactory } from "@modelcontextprotocol/server";
import { SERVER_NAME } from "../mcp/server.js";
import { VERSION } from "../version.js";

/** Path the open MCP endpoint is served on: no sign-in, rate-limited per IP (ADR 0010). */
export const MCP_PATH = "/mcp";

/** Path the same server is served on behind OAuth, with GitHub sign-in (ADR 0008, ADR 0010). */
export const MCP_AUTH_PATH = "/mcp/auth";

/** The most of a request body read to find the JSON-RPC method for the log. Real calls are far smaller. */
export const MAX_LOGGED_BODY_BYTES = 64 * 1024;

/**
 * Responses whose request body is never read for the log: no token or a bad one, a missing scope,
 * or over the rate limit. A caller who is turned away costs no parsing.
 */
const UNREAD_STATUSES: ReadonlySet<number> = new Set([401, 403, 429]);

const REPO_URL = "https://github.com/davidyapcc/malaysia-payroll-mcp";

/** The subset of Cloudflare's rate-limit binding the endpoint uses, so tests can pass a fake. */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/**
 * One log line per request. It never holds a request or response body: salary and age are personal
 * data under PDPA even though nothing is stored (docs/architecture.md, "no bodies in logs"). Nor does
 * it hold who called.
 */
export interface RequestLog {
  path: string;
  httpMethod: string;
  /** JSON-RPC method, such as `tools/call`, when the body parsed as one request. */
  rpcMethod?: string;
  /** Tool name for `tools/call`, resource URI for `resources/read`. Never arguments. */
  target?: string;
  status: number;
  ms: number;
}

export type Fetch = (request: Request) => Promise<Response>;

export interface RequestLogOptions {
  /** Receives one entry per request. Defaults to `console.log` of the entry as JSON. */
  log?: (entry: RequestLog) => void;
  /** Clock for latency, in milliseconds. */
  now?: () => number;
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

/** Reads a body as text, or gives up (`undefined`) once it passes `maxBytes`. */
async function readTextUpTo(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<string | undefined> {
  if (!body) return undefined;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > maxBytes) {
      // Not awaited: a cloned body's cancel settles only once the other copy is done. allSettled
      // keeps a failed cancel from becoming an unhandled rejection; a broken source still
      // reaches the caller through the other copy.
      void Promise.allSettled([reader.cancel()]);
      return undefined;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * The JSON-RPC method and its tool or resource, from a copy of the request taken before the Worker
 * read it. A body over `MAX_LOGGED_BODY_BYTES` is not read to the end: the SDK applies its own cap.
 */
async function describeRpc(copy: Request): Promise<Pick<RequestLog, "rpcMethod" | "target">> {
  try {
    const text = await readTextUpTo(copy.body, MAX_LOGGED_BODY_BYTES);
    if (text === undefined) return {};
    const body: unknown = JSON.parse(text);
    if (typeof body !== "object" || body === null || Array.isArray(body)) return {};
    const { method, params } = body as {
      method?: unknown;
      params?: { name?: unknown; uri?: unknown };
    };
    if (typeof method !== "string") return {};
    const target =
      method === "tools/call"
        ? params?.name
        : method === "resources/read"
          ? params?.uri
          : undefined;
    return typeof target === "string" ? { rpcMethod: method, target } : { rpcMethod: method };
  } catch {
    return {};
  }
}

function tooManyRequests(): Response {
  return json({ error: "Too many requests. Try again in a minute." }, 429, { "retry-after": "60" });
}

/** The rate-limit key for a caller with no token: their IP, as Cloudflare reports it. */
export function ipKey(request: Request): string {
  return `ip:${request.headers.get("cf-connecting-ip") ?? "unknown"}`;
}

/**
 * Any origin may call: nothing here is authenticated by cookie (ADR 0007). "*" doesn't cover
 * Authorization, which a client that once signed in on this path may still send.
 */
const CORS_HEADERS: Readonly<Record<string, string>> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "*",
  "access-control-allow-headers": "authorization, *",
  "access-control-expose-headers": "*",
  "access-control-max-age": "86400",
};

/**
 * Lets browser-based clients such as MCP Inspector use the open path: answers the preflight
 * (`OPTIONS`) itself and adds CORS headers to every response, a 429 included. The OAuth library
 * does this for the routes it guards, and the open path never reaches it (ADR 0010).
 */
export function withCors(inner: Fetch): Fetch {
  return async (request) => {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    const response = await inner(request);
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(CORS_HEADERS)) headers.set(name, value);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };
}

/**
 * Limits, per IP, the requests named in `limited` (as "METHOD /path"): the ones that make the OAuth
 * library write to KV before anyone has signed in. It slows one caller down. It can't protect a
 * daily quota, because the limiter's longest window is a minute (ADR 0008).
 */
export function withIpRateLimit(
  inner: Fetch,
  rateLimiter: RateLimiter | undefined,
  limited: ReadonlySet<string>,
): Fetch {
  return async (request) => {
    if (rateLimiter && limited.has(`${request.method} ${new URL(request.url).pathname}`)) {
      if (!(await rateLimiter.limit({ key: ipKey(request) })).success) return tooManyRequests();
    }
    return inner(request);
  };
}

function isMcpPost(request: Request): boolean {
  if (request.method !== "POST") return false;
  const { pathname } = new URL(request.url);
  return pathname === MCP_PATH || pathname === MCP_AUTH_PATH;
}

/**
 * Wraps the whole Worker, OAuth included, so every response is logged once: the 401 challenges
 * and token requests the OAuth library answers as well as the MCP calls behind it.
 */
export function withRequestLog(inner: Fetch, options: RequestLogOptions = {}): Fetch {
  const log = options.log ?? ((entry: RequestLog) => console.log(JSON.stringify(entry)));
  const now = options.now ?? (() => Date.now());
  return async (request) => {
    const started = now();
    const entry: RequestLog = {
      path: new URL(request.url).pathname,
      httpMethod: request.method,
      status: 500,
      ms: 0,
    };
    // Copied before the Worker reads the body, and read only once the request was let through.
    const copy = isMcpPost(request) ? request.clone() : undefined;
    let isServed = false;
    try {
      const response = await inner(request);
      entry.status = response.status;
      isServed = !UNREAD_STATUSES.has(response.status);
      return response;
    } finally {
      if (copy !== undefined) {
        if (isServed) Object.assign(entry, await describeRpc(copy));
        else void Promise.allSettled([copy.body?.cancel()]);
      }
      entry.ms = now() - started;
      log(entry);
    }
  };
}

/**
 * The MCP endpoint itself: stateless HTTP for 2026-07-28 requests, and 2025-era requests through
 * the SDK's stateless fallback. `callerKey` is who the rate limit counts against: the caller's IP on
 * the open path (`ipKey`), or the signed-in user once OAuth has validated the token.
 */
export function createMcpRoute(
  factory: McpServerFactory,
  options: { rateLimiter?: RateLimiter | undefined } = {},
): (request: Request, callerKey: string) => Promise<Response> {
  const mcp = createMcpHandler(factory);
  return async (request, callerKey) => {
    if (options.rateLimiter && !(await options.rateLimiter.limit({ key: callerKey })).success) {
      return tooManyRequests();
    }
    return mcp.fetch(request);
  };
}

/** `GET /` describes the server and `GET /health` reports the version. Anything else is a 404 or 405. */
export function siteRoute(request: Request): Response {
  if (request.method !== "GET")
    return json({ error: "Method not allowed." }, 405, { allow: "GET" });
  const { pathname } = new URL(request.url);
  if (pathname === "/") {
    return json({
      name: SERVER_NAME,
      version: VERSION,
      description:
        "MCP server for Malaysian statutory payroll deductions (EPF, SOCSO, SKBBK, EIS, MTD/PCB), with a citation behind every number.",
      mcpEndpoint: MCP_PATH,
      mcpAuthEndpoint: MCP_AUTH_PATH,
      auth: `None on ${MCP_PATH}, which is rate-limited per IP. ${MCP_AUTH_PATH} is the same server behind OAuth 2.1: your MCP client asks you to sign in with GitHub.`,
      docs: REPO_URL,
      privacy: "Nothing you send is stored, and request bodies are never logged.",
      disclaimer: "Not tax or legal advice, and not verified by KWSP, PERKESO or LHDN.",
    });
  }
  if (pathname === "/health") return json({ status: "ok", version: VERSION });
  return json({ error: "Not found." }, 404);
}
