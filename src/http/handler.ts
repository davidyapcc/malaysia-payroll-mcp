import { createMcpHandler, type McpServerFactory } from "@modelcontextprotocol/server";
import { SERVER_NAME } from "../mcp/server.js";
import { VERSION } from "../version.js";

/** Path the MCP endpoint is served on. Everything else is the info page, the health check or a 404. */
export const MCP_PATH = "/mcp";

/** The most of a request body read to find the JSON-RPC method for the log. Real calls are far smaller. */
export const MAX_LOGGED_BODY_BYTES = 64 * 1024;

const REPO_URL = "https://github.com/davidyapcc/malaysia-payroll-mcp";

/** The subset of Cloudflare's rate-limit binding the handler uses, so tests can pass a fake. */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/**
 * One log line per request. It never holds a request or response body: salary and age are personal
 * data under PDPA even though nothing is stored (docs/architecture.md, "no bodies in logs").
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
  rateLimited?: boolean;
}

export interface HttpHandlerOptions {
  /** Per-client limiter, keyed by the caller's IP. Without one, nothing is limited. */
  rateLimiter?: RateLimiter | undefined;
  /** Receives one entry per request. Defaults to `console.log` of the entry as JSON. */
  log?: (entry: RequestLog) => void;
  /** Clock for latency, in milliseconds. */
  now?: () => number;
}

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers":
    "authorization, content-type, accept, last-event-id, mcp-protocol-version, mcp-session-id, mcp-method, mcp-name",
  "access-control-expose-headers": "mcp-session-id, mcp-protocol-version, www-authenticate",
  "access-control-max-age": "86400",
};

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(CORS_HEADERS)) headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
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
 * The JSON-RPC method and its tool or resource, read from a clone so the body stays readable.
 * A body over `MAX_LOGGED_BODY_BYTES` is not read to the end: the SDK applies its own cap after this.
 */
async function describeRpc(request: Request): Promise<Pick<RequestLog, "rpcMethod" | "target">> {
  if (request.method !== "POST") return {};
  try {
    const text = await readTextUpTo(request.clone().body, MAX_LOGGED_BODY_BYTES);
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

/** The caller's address as Cloudflare reports it, for the rate-limit key. */
function clientKey(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "unknown";
}

/**
 * The remote entry's whole request handling, kept out of `src/entry/` so it is tested in Node:
 * `GET /` describes the server, `GET /health` reports the version, and `/mcp` serves MCP over
 * stateless HTTP (2026-07-28 requests, and 2025-era requests through the SDK's stateless fallback).
 */
export function createHttpHandler(
  factory: McpServerFactory,
  options: HttpHandlerOptions = {},
): (request: Request) => Promise<Response> {
  const mcp = createMcpHandler(factory);
  const log = options.log ?? ((entry: RequestLog) => console.log(JSON.stringify(entry)));
  const now = options.now ?? (() => Date.now());

  async function route(request: Request, entry: RequestLog): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === MCP_PATH) {
      if (request.method === "OPTIONS") return withCors(new Response(null, { status: 204 }));
      // The limiter runs before the body is read, so a caller over the limit costs no parsing.
      if (
        options.rateLimiter &&
        !(await options.rateLimiter.limit({ key: clientKey(request) })).success
      ) {
        entry.rateLimited = true;
        return withCors(
          json({ error: "Too many requests. Try again in a minute." }, 429, {
            "retry-after": "60",
          }),
        );
      }
      Object.assign(entry, await describeRpc(request));
      return withCors(await mcp.fetch(request));
    }

    if (request.method !== "GET")
      return json({ error: "Method not allowed." }, 405, { allow: "GET" });
    if (pathname === "/") {
      return json({
        name: SERVER_NAME,
        version: VERSION,
        description:
          "MCP server for Malaysian statutory payroll deductions (EPF, SOCSO, SKBBK, EIS, MTD/PCB), with a citation behind every number.",
        mcpEndpoint: MCP_PATH,
        docs: REPO_URL,
        privacy: "Nothing you send is stored, and request bodies are never logged.",
        disclaimer: "Not tax or legal advice, and not verified by KWSP, PERKESO or LHDN.",
      });
    }
    if (pathname === "/health") return json({ status: "ok", version: VERSION });
    return json({ error: "Not found." }, 404);
  }

  return async (request) => {
    const started = now();
    const entry: RequestLog = {
      path: new URL(request.url).pathname,
      httpMethod: request.method,
      status: 500,
      ms: 0,
    };
    try {
      const response = await route(request, entry);
      entry.status = response.status;
      return response;
    } finally {
      entry.ms = now() - started;
      log(entry);
    }
  };
}
