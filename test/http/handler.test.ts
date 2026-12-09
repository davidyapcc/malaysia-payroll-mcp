import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  createHttpHandler,
  type HttpHandlerOptions,
  MAX_LOGGED_BODY_BYTES,
  type RequestLog,
} from "../../src/http/handler.js";
import { createServer, SERVER_NAME } from "../../src/mcp/server.js";
import { VERSION } from "../../src/version.js";

const BASE = "https://payroll.example";

function setup(options: Omit<HttpHandlerOptions, "log"> = {}) {
  const logs: RequestLog[] = [];
  const handler = createHttpHandler(createServer, { ...options, log: (entry) => logs.push(entry) });
  const fetchFn = (input: string | URL | Request, init?: RequestInit) =>
    handler(new Request(input, init));
  return { handler, logs, fetchFn };
}

function rpc(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("remote HTTP handler", () => {
  let client: Client | undefined;

  afterEach(async () => {
    await client?.close();
    client = undefined;
  });

  async function connect(
    fetchFn: ReturnType<typeof setup>["fetchFn"],
    modern = false,
  ): Promise<Client> {
    const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { fetch: fetchFn });
    client = new Client(
      { name: "test-client", version: "0.0.0" },
      modern ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {},
    );
    await client.connect(transport);
    return client;
  }

  it("serves the tools to an MCP client over HTTP", async () => {
    const { fetchFn } = setup();
    const connected = await connect(fetchFn);

    expect(connected.getServerVersion()).toMatchObject({ name: SERVER_NAME, version: VERSION });
    const { tools } = await connected.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "calculate_epf",
      "calculate_mtd",
      "calculate_net_pay",
      "calculate_socso_eis",
    ]);

    const result = await connected.callTool({
      name: "calculate_epf",
      arguments: { monthlySalary: 5000, age: 34, citizenship: "malaysian", payPeriod: "2026-10" },
    });
    expect(result.structuredContent).toMatchObject({
      employee: 550,
      employer: 650,
      payPeriod: "2026-10",
    });
  });

  it("serves a 2026-07-28 client without a session handshake", async () => {
    const { fetchFn, logs } = setup();
    const connected = await connect(fetchFn, true);
    const result = await connected.callTool({
      name: "calculate_socso_eis",
      arguments: { monthlySalary: 5000, age: 34, citizenship: "malaysian", payPeriod: "2026-10" },
    });

    expect(result.isError).toBeFalsy();
    expect(logs.map((entry) => entry.rpcMethod)).toContain("server/discover");
    expect(logs.map((entry) => entry.rpcMethod)).not.toContain("initialize");
  });

  it("logs the tool name but never the arguments or the result", async () => {
    // A fixed clock, so a latency such as 41 ms can't look like the age below.
    const { fetchFn, logs } = setup({ now: () => 0 });
    const connected = await connect(fetchFn);
    await connected.callTool({
      name: "calculate_epf",
      arguments: { monthlySalary: 5432.1, age: 41, citizenship: "malaysian", payPeriod: "2026-10" },
    });

    const call = logs.find((entry) => entry.rpcMethod === "tools/call");
    expect(call).toMatchObject({
      path: "/mcp",
      httpMethod: "POST",
      target: "calculate_epf",
      status: 200,
    });
    const everything = JSON.stringify(logs);
    expect(everything).not.toContain("5432");
    expect(everything).not.toContain("41");
    expect(everything).not.toContain("citizenship");
  });

  it("logs the URI of a resource read", async () => {
    const { fetchFn, logs } = setup();
    const connected = await connect(fetchFn);
    await connected.readResource({ uri: "payroll://tables/epf/2025-10-01" });

    expect(logs.find((entry) => entry.rpcMethod === "resources/read")?.target).toBe(
      "payroll://tables/epf/2025-10-01",
    );
  });

  it("serves a 2025-era stateless request", async () => {
    const { handler } = setup();
    const response = await handler(
      rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "old", version: "1" },
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toContain(SERVER_NAME);
  });

  it("logs nothing about a body that isn't one JSON-RPC request", async () => {
    const { handler, logs } = setup();
    await handler(rpc("not json"));
    await handler(rpc([{ jsonrpc: "2.0", id: 1, method: "ping" }]));
    await handler(rpc({ jsonrpc: "2.0", id: 1 }));
    await handler(rpc(null));
    await handler(new Request(`${BASE}/mcp`, { method: "POST" }));

    expect(logs).toHaveLength(5);
    for (const entry of logs) {
      expect(entry.rpcMethod).toBeUndefined();
      expect(entry.target).toBeUndefined();
    }
  });

  it("stops reading a body for the log once it passes the cap", async () => {
    const { handler, logs } = setup();
    const padding = "x".repeat(MAX_LOGGED_BODY_BYTES);
    await handler(rpc({ jsonrpc: "2.0", id: 1, method: "ping", params: { padding } }));
    await handler(rpc({ jsonrpc: "2.0", id: 2, method: "ping" }));

    expect(logs[0]?.rpcMethod).toBeUndefined();
    expect(logs[1]?.rpcMethod).toBe("ping");
  });

  it("logs the method alone when a tool call names no tool", async () => {
    const { handler, logs } = setup();
    await handler(rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }));

    expect(logs[0]).toMatchObject({ rpcMethod: "tools/call" });
    expect(logs[0]?.target).toBeUndefined();
  });

  it("answers a CORS preflight and adds CORS headers to MCP responses", async () => {
    const { handler } = setup();
    const preflight = await handler(new Request(`${BASE}/mcp`, { method: "OPTIONS" }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("mcp-protocol-version");

    const response = await handler(rpc({ jsonrpc: "2.0", id: 1, method: "ping" }));
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("rate-limits by the caller's IP and logs the refusal", async () => {
    const keys: string[] = [];
    const { handler, logs } = setup({
      rateLimiter: {
        limit: async ({ key }) => {
          keys.push(key);
          return { success: keys.length < 2 };
        },
      },
    });
    const first = await handler(
      rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { "cf-connecting-ip": "203.0.113.7" }),
    );
    const second = await handler(rpc({ jsonrpc: "2.0", id: 2, method: "ping" }));

    expect(keys).toEqual(["203.0.113.7", "unknown"]);
    expect(first.status).not.toBe(429);
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBe("60");
    expect(second.headers.get("access-control-allow-origin")).toBe("*");
    expect(logs[1]).toMatchObject({ status: 429, rateLimited: true });
  });

  it("doesn't read the body of a rate-limited request", async () => {
    const { handler, logs } = setup({ rateLimiter: { limit: async () => ({ success: false }) } });
    const request = rpc({ jsonrpc: "2.0", id: 1, method: "ping" });
    await handler(request);

    expect(request.bodyUsed).toBe(false);
    expect(logs[0]?.rpcMethod).toBeUndefined();
  });

  it("describes itself at / and reports health", async () => {
    const { handler } = setup();
    const info = await handler(new Request(`${BASE}/`));
    expect(info.status).toBe(200);
    expect(await info.json()).toMatchObject({
      name: SERVER_NAME,
      version: VERSION,
      mcpEndpoint: "/mcp",
    });

    const health = await handler(new Request(`${BASE}/health`));
    expect(await health.json()).toEqual({ status: "ok", version: VERSION });
  });

  it("answers 404 for unknown paths and 405 for writes outside /mcp", async () => {
    const { handler } = setup();
    expect((await handler(new Request(`${BASE}/nope`))).status).toBe(404);
    const write = await handler(new Request(`${BASE}/`, { method: "POST", body: "{}" }));
    expect(write.status).toBe(405);
    expect(write.headers.get("allow")).toBe("GET");
  });

  it("times each request and still logs one that throws", async () => {
    let tick = 0;
    const logs: RequestLog[] = [];
    const handler = createHttpHandler(createServer, {
      now: () => (tick += 5),
      log: (entry) => logs.push(entry),
      rateLimiter: {
        limit: async () => {
          throw new Error("limiter down");
        },
      },
    });

    await expect(handler(rpc({ jsonrpc: "2.0", id: 1, method: "ping" }))).rejects.toThrow(
      "limiter down",
    );
    expect(logs).toEqual([{ path: "/mcp", httpMethod: "POST", status: 500, ms: 5 }]);
  });

  it("logs to the console as JSON by default", async () => {
    const lines: unknown[] = [];
    const original = console.log;
    console.log = (line: unknown) => lines.push(line);
    try {
      await createHttpHandler(createServer)(new Request(`${BASE}/health`));
    } finally {
      console.log = original;
    }
    expect(JSON.parse(String(lines[0]))).toMatchObject({ path: "/health", status: 200 });
  });
});
