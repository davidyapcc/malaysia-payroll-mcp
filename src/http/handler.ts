import { createMcpHandler, type McpServerFactory } from "@modelcontextprotocol/server";
import { SERVER_NAME } from "../mcp/server.js";
import { VERSION } from "../version.js";

/** Path the MCP endpoint is served on. */
export const MCP_PATH = "/mcp";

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

/** The JSON-RPC method and its tool or resource, read from a clone so the body stays readable. */
async function describeRpc(request: Request): Promise<Pick<RequestLog, "rpcMethod" | "target">> {
  if (request.method !== "POST" || new URL(request.url).pathname !== MCP_PATH) return {};
  try {
    const body: unknown = await request.clone().json();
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
      ...(await describeRpc(request)),
      status: 500,
      ms: 0,
    };
    try {
      const response = await inner(request);
      entry.status = response.status;
      return response;
    } finally {
      entry.ms = now() - started;
      log(entry);
    }
  };
}

/**
 * The MCP endpoint itself: stateless HTTP for 2026-07-28 requests, and 2025-era requests through
 * the SDK's stateless fallback. `callerKey` is who the rate limit counts against: the signed-in
 * user, once OAuth has validated the token.
 */
export function createMcpRoute(
  factory: McpServerFactory,
  options: { rateLimiter?: RateLimiter | undefined } = {},
): (request: Request, callerKey: string) => Promise<Response> {
  const mcp = createMcpHandler(factory);
  return async (request, callerKey) => {
    if (options.rateLimiter && !(await options.rateLimiter.limit({ key: callerKey })).success) {
      return json({ error: "Too many requests. Try again in a minute." }, 429, {
        "retry-after": "60",
      });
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
      auth: "OAuth 2.1. Your MCP client asks you to sign in with GitHub.",
      docs: REPO_URL,
      privacy: "Nothing you send is stored, and request bodies are never logged.",
      disclaimer: "Not tax or legal advice, and not verified by KWSP, PERKESO or LHDN.",
    });
  }
  if (pathname === "/health") return json({ status: "ok", version: VERSION });
  return json({ error: "Not found." }, 404);
}
