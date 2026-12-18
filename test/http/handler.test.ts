import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMcpRoute,
  ipKey,
  MAX_LOGGED_BODY_BYTES,
  type RateLimiter,
  type RequestLog,
  siteRoute,
  withCors,
  withIpRateLimit,
  withRequestLog,
} from "../../src/http/handler.js";
import { createServer, SERVER_NAME } from "../../src/mcp/server.js";
import { VERSION } from "../../src/version.js";

const BASE = "https://payroll.example";

/** The MCP route behind the request log, as the Worker composes them (OAuth aside). */
function setup(options: { rateLimiter?: RateLimiter; now?: () => number } = {}) {
  const logs: RequestLog[] = [];
  const route = createMcpRoute(createServer, { rateLimiter: options.rateLimiter });
  const handler = withRequestLog((request) => route(request, "user-1"), {
    log: (entry) => logs.push(entry),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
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

  it("rate-limits per caller and logs the refusal", async () => {
    const keys: string[] = [];
    const { handler, logs } = setup({
      rateLimiter: {
        limit: async ({ key }) => {
          keys.push(key);
          return { success: keys.length < 2 };
        },
      },
    });
    const first = await handler(rpc({ jsonrpc: "2.0", id: 1, method: "ping" }));
    const second = await handler(rpc({ jsonrpc: "2.0", id: 2, method: "ping" }));

    expect(keys).toEqual(["user-1", "user-1"]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBe("60");
    expect(logs[1]).toMatchObject({ status: 429 });
    expect(logs[1]?.rpcMethod).toBeUndefined();
  });

  it("doesn't read the body of a request the Worker turns away without a token", async () => {
    const logs: RequestLog[] = [];
    const handler = withRequestLog(async () => new Response(null, { status: 401 }), {
      log: (entry) => logs.push(entry),
    });
    const request = rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x" } });
    await handler(request);

    expect(request.bodyUsed).toBe(false);
    expect(logs).toEqual([
      { path: "/mcp", httpMethod: "POST", status: 401, ms: expect.any(Number) },
    ]);
  });

  it("doesn't read the body of a rate-limited request", async () => {
    const { handler, logs } = setup({ rateLimiter: { limit: async () => ({ success: false }) } });
    const request = rpc({ jsonrpc: "2.0", id: 1, method: "ping" });
    await handler(request);

    expect(request.bodyUsed).toBe(false);
    expect(logs[0]?.rpcMethod).toBeUndefined();
  });

  it("limits the open endpoint per IP", async () => {
    const keys: string[] = [];
    const route = createMcpRoute(createServer, {
      rateLimiter: {
        limit: async ({ key }) => {
          keys.push(key);
          return { success: true };
        },
      },
    });
    const request = rpc(
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { "cf-connecting-ip": "203.0.113.9" },
    );
    const response = await route(request, ipKey(request));

    expect(response.status).toBe(200);
    expect(keys).toEqual(["ip:203.0.113.9"]);
    expect(ipKey(new Request(`${BASE}/mcp`))).toBe("ip:unknown");
  });

  it("answers a browser's preflight on the open endpoint without calling the route", async () => {
    let calls = 0;
    const handler = withCors(async () => {
      calls += 1;
      return new Response("served");
    });

    const preflight = await handler(
      new Request(`${BASE}/mcp`, {
        method: "OPTIONS",
        headers: {
          origin: "https://inspector.example",
          "access-control-request-method": "POST",
          "access-control-request-headers": "authorization, content-type, mcp-protocol-version",
        },
      }),
    );

    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    // "*" alone doesn't cover Authorization, which a client that once signed in may still send.
    expect(preflight.headers.get("access-control-allow-headers")).toBe("authorization, *");
    expect(calls).toBe(0);
  });

  it("lets a browser read every answer from the open endpoint, a refusal included", async () => {
    const served = createMcpRoute(createServer);
    const refused = createMcpRoute(createServer, {
      rateLimiter: { limit: async () => ({ success: false }) },
    });
    const ping = () => rpc({ jsonrpc: "2.0", id: 1, method: "ping" });

    const ok = await withCors((request) => served(request, ipKey(request)))(ping());
    const tooMany = await withCors((request) => refused(request, ipKey(request)))(ping());

    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe("*");
    expect(await ok.text()).toContain('"id":1');
    expect(tooMany.status).toBe(429);
    expect(tooMany.headers.get("access-control-allow-origin")).toBe("*");
    expect(tooMany.headers.get("retry-after")).toBe("60");
  });

  it("logs the RPC method on the signed-in path too", async () => {
    const logs: RequestLog[] = [];
    const route = createMcpRoute(createServer);
    const handler = withRequestLog((request) => route(request, "user-1"), {
      log: (entry) => logs.push(entry),
    });
    const ping = rpc({ jsonrpc: "2.0", id: 1, method: "ping" });
    await handler(new Request(`${BASE}/mcp/auth`, ping));

    expect(logs).toEqual([
      {
        path: "/mcp/auth",
        httpMethod: "POST",
        rpcMethod: "ping",
        status: 200,
        ms: expect.any(Number),
      },
    ]);
  });

  it("limits the listed requests per IP and lets every other request through", async () => {
    const keys: string[] = [];
    const limiter: RateLimiter = {
      limit: async ({ key }) => {
        keys.push(key);
        return { success: false };
      },
    };
    const handler = withIpRateLimit(
      async () => new Response("served"),
      limiter,
      new Set(["GET /authorize", "POST /oauth/register"]),
    );
    const from = { headers: { "cf-connecting-ip": "203.0.113.7" } };

    const consent = await handler(new Request(`${BASE}/authorize?client_id=x`, from));
    const register = await handler(new Request(`${BASE}/oauth/register`, { method: "POST" }));
    const approval = await handler(new Request(`${BASE}/authorize`, { method: "POST", ...from }));
    const health = await handler(new Request(`${BASE}/health`, from));

    expect(consent.status).toBe(429);
    expect(consent.headers.get("retry-after")).toBe("60");
    expect(register.status).toBe(429);
    expect(await approval.text()).toBe("served");
    expect(await health.text()).toBe("served");
    expect(keys).toEqual(["ip:203.0.113.7", "ip:unknown"]);
  });

  it("lets a listed request through while its IP is under the limit, or with no limiter", async () => {
    const listed = new Set(["GET /authorize"]);
    const under = withIpRateLimit(
      async () => new Response("served"),
      { limit: async () => ({ success: true }) },
      listed,
    );
    const unlimited = withIpRateLimit(async () => new Response("served"), undefined, listed);

    expect(await (await under(new Request(`${BASE}/authorize`))).text()).toBe("served");
    expect(await (await unlimited(new Request(`${BASE}/authorize`))).text()).toBe("served");
  });

  it("describes itself at / and reports health", async () => {
    const info = siteRoute(new Request(`${BASE}/`));
    expect(info.status).toBe(200);
    expect(await info.json()).toMatchObject({
      name: SERVER_NAME,
      version: VERSION,
      mcpEndpoint: "/mcp",
      mcpAuthEndpoint: "/mcp/auth",
    });

    const health = siteRoute(new Request(`${BASE}/health`));
    expect(await health.json()).toEqual({ status: "ok", version: VERSION });
  });

  it("answers 404 for unknown paths and 405 for anything but GET", async () => {
    expect(siteRoute(new Request(`${BASE}/nope`)).status).toBe(404);
    const write = siteRoute(new Request(`${BASE}/`, { method: "POST", body: "{}" }));
    expect(write.status).toBe(405);
    expect(write.headers.get("allow")).toBe("GET");
  });

  it("doesn't read bodies outside /mcp", async () => {
    const logs: RequestLog[] = [];
    const handler = withRequestLog(async () => new Response(null, { status: 200 }), {
      log: (entry) => logs.push(entry),
    });
    await handler(
      new Request(`${BASE}/oauth/token`, {
        method: "POST",
        body: JSON.stringify({ method: "tools/call", params: { name: "calculate_epf" } }),
      }),
    );
    expect(logs).toEqual([
      { path: "/oauth/token", httpMethod: "POST", status: 200, ms: expect.any(Number) },
    ]);
  });

  it("times each request and still logs one that throws", async () => {
    let tick = 0;
    const logs: RequestLog[] = [];
    const handler = withRequestLog(
      async () => {
        throw new Error("limiter down");
      },
      { now: () => (tick += 5), log: (entry) => logs.push(entry) },
    );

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
      await withRequestLog(async (request) => siteRoute(request))(new Request(`${BASE}/health`));
    } finally {
      console.log = original;
    }
    expect(JSON.parse(String(lines[0]))).toMatchObject({ path: "/health", status: 200 });
  });
});
