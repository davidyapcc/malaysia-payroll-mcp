import OAuthProvider, {
  authorizationErrorRedirect,
  insufficientScope,
  type OAuthResourceAuth,
} from "@cloudflare/workers-oauth-provider";
import { authPages, type OAuthPagesApi, protectMcp, SCOPE } from "../http/auth.js";
import {
  createMcpRoute,
  MCP_PATH,
  type RateLimiter,
  siteRoute,
  withRequestLog,
} from "../http/handler.js";
import { createServer } from "../mcp/server.js";

/** Bindings and secrets from wrangler.jsonc and the Worker's settings. */
interface Env {
  OAUTH_KV: KVNamespace;
  RATE_LIMITER?: RateLimiter;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** Added by OAuthProvider for the default handler. */
  OAUTH_PROVIDER: OAuthPagesApi;
}

/**
 * Cloudflare Worker entry (ADR 0007, ADR 0008). OAuthProvider is both the authorization server and
 * the guard on /mcp; everything it doesn't answer goes to the pages in src/http/.
 *
 * One provider per origin, because the resource identifier and issuer are the URL the Worker is
 * reached at (a workers.dev name, a custom domain, or localhost under `wrangler dev`), and a
 * Worker only receives requests for its own routes.
 */
const providers = new Map<string, OAuthProvider<Env>>();
let mcpRoute: ReturnType<typeof createMcpRoute> | undefined;

function providerFor(origin: string): OAuthProvider<Env> {
  let provider = providers.get(origin);
  if (!provider) {
    provider = new OAuthProvider<Env>({
      apiRoute: MCP_PATH,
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
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      scopesSupported: [SCOPE],
      requiredScopes: [SCOPE],
      resourceMetadata: {
        resource: `${origin}${MCP_PATH}`,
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
    return withRequestLog((req) => providerFor(new URL(req.url).origin).fetch(req, env, ctx))(
      request,
    );
  },
};
