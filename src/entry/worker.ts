import { createHttpHandler, type RateLimiter } from "../http/handler.js";
import { createServer } from "../mcp/server.js";

/** Bindings from wrangler.jsonc. */
interface Env {
  RATE_LIMITER?: RateLimiter;
}

let handler: ReturnType<typeof createHttpHandler> | undefined;

/** Cloudflare Worker entry: stateless MCP over HTTP. All logic is in src/http/handler.ts. */
export default {
  fetch(request: Request, env: Env): Promise<Response> {
    handler ??= createHttpHandler(createServer, { rateLimiter: env.RATE_LIMITER });
    return handler(request);
  },
};
