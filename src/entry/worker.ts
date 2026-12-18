import OAuthProvider, {
  authorizationErrorRedirect,
  insufficientScope,
  type OAuthHelpers,
  type OAuthResourceAuth,
} from "@cloudflare/workers-oauth-provider";
import { authPages, protectMcp, SCOPE } from "../http/auth.js";
import {
  createMcpRoute,
  type Fetch,
  ipKey,
  MCP_AUTH_PATH,
  MCP_PATH,
  type RateLimiter,
  siteRoute,
  withCors,
  withIpRateLimit,
  withRequestLog,
} from "../http/handler.js";
import { createServer } from "../mcp/server.js";

/** Bindings and secrets from wrangler.jsonc and the Worker's settings. */
interface Env {
  OAUTH_KV: KVNamespace;
  /** Per signed-in user, on /mcp/auth. */
  RATE_LIMITER?: RateLimiter;
  /** Per IP, on the open /mcp. */
  IP_RATE_LIMITER?: RateLimiter;
  SIGN_IN_LIMITER?: RateLimiter;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /**
   * Added by OAuthProvider for the default handler. Typed as the library's own helpers, so passing
   * it to authPages makes the compiler check them against the subset src/http/auth.ts describes.
   */
  OAUTH_PROVIDER: OAuthHelpers;
}

const AUTHORIZE_PATH = "/authorize";
const REGISTER_PATH = "/oauth/register";
/** The requests that write to KV before anyone has signed in: a consent page, a client registration. */
const SIGN_IN_WRITES: ReadonlySet<string> = new Set([
  `GET ${AUTHORIZE_PATH}`,
  `POST ${REGISTER_PATH}`,
]);

/**
 * Cloudflare Worker entry (ADR 0007, ADR 0008, ADR 0010). /mcp is open and limited per IP, and never
 * reaches OAuthProvider. OAuthProvider is both the authorization server and the guard on /mcp/auth;
 * everything else it doesn't answer goes to the pages in src/http/.
 *
 * One provider per origin, because the resource identifier and issuer are the URL the Worker is
 * reached at (a workers.dev name, a custom domain, or localhost under `wrangler dev`), and a
 * Worker only receives requests for its own routes.
 */
const providers = new Map<string, OAuthProvider<Env>>();
let mcpRoute: ReturnType<typeof createMcpRoute> | undefined;
let openMcpRoute: Fetch | undefined;

function providerFor(origin: string): OAuthProvider<Env> {
  let provider = providers.get(origin);
  if (!provider) {
    provider = new OAuthProvider<Env>({
      apiRoute: MCP_AUTH_PATH,
      apiHandler: {
        fetch(request, env, ctx) {
          mcpRoute ??= createMcpRoute(createServer, { rateLimiter: env.RATE_LIMITER });
          // OAuthProvider validated the token before calling this, and put it on ctx.auth.
          const { auth } = ctx as ExecutionContext & { auth: OAuthResourceAuth };
          return protectMcp(mcpRoute, insufficientScope)(request, auth);
        },
      },
      defaultHandler: {
        async fetch(request, env) {
          const page = await authPages(request, env.OAUTH_PROVIDER, {
            githubClientId: env.GITHUB_CLIENT_ID,
            githubClientSecret: env.GITHUB_CLIENT_SECRET,
            errorRedirect: authorizationErrorRedirect,
          });
          return page ?? siteRoute(request);
        },
      },
      authorizeEndpoint: AUTHORIZE_PATH,
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: REGISTER_PATH,
      scopesSupported: [SCOPE],
      requiredScopes: [SCOPE],
      resourceMetadata: {
        resource: `${origin}${MCP_AUTH_PATH}`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
        resource_name: "Malaysia Payroll MCP",
      },
      clientIdMetadataDocumentEnabled: true,
    });
    providers.set(origin, provider);
  }
  return provider;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const serve: Fetch = (req) => {
      const url = new URL(req.url);
      if (url.pathname === MCP_PATH) {
        if (!openMcpRoute) {
          const route = createMcpRoute(createServer, { rateLimiter: env.IP_RATE_LIMITER });
          openMcpRoute = withCors((open) => route(open, ipKey(open)));
        }
        return openMcpRoute(req);
      }
      return providerFor(url.origin).fetch(req, env, ctx);
    };
    return withRequestLog(withIpRateLimit(serve, env.SIGN_IN_LIMITER, SIGN_IN_WRITES))(request);
  },
};
