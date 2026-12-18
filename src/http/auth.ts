/**
 * The authorization server's own pages: the consent page at `/authorize` and GitHub sign-in at
 * `/callback` (ADR 0008). Discovery, client registration, tokens and the 401 challenge on `/mcp/auth` are
 * answered by `@cloudflare/workers-oauth-provider`, wired in `src/entry/worker.ts`.
 *
 * Nothing here imports that library at runtime: it imports `cloudflare:workers`, which Node can't
 * load. The few helpers used are described structurally below, and the Worker passes the real ones.
 */

/** The authorization request the OAuth library parsed and validated. */
export interface AuthRequest {
  clientId: string;
  redirectUri: string;
  scope: string[];
  state: string;
}

/** What the consent page must show (the library's `describeConsent()`). Every string may come from the client. */
export interface ConsentDescription {
  clientName: string;
  clientDomain?: string;
  redirectHost: string;
  redirectIsLoopback: boolean;
  scope: string[];
}

/** The subset of the library's `OAuthHelpers` these pages use. */
export interface OAuthPagesApi {
  parseAuthRequest(request: Request): Promise<AuthRequest>;
  describeConsent(request: AuthRequest): Promise<ConsentDescription>;
  beginConsent(request: AuthRequest): Promise<{ handle: string; headers: Headers }>;
  approveConsent(
    request: Request,
    handle: string,
  ): Promise<{ request: AuthRequest; headers: Headers }>;
  denyConsent(request: Request, handle: string): Promise<{ headers: Headers }>;
  beginUpstream(
    request: AuthRequest,
    options: { data: unknown; headers: Headers },
  ): Promise<{ state: string; headers: Headers }>;
  finishUpstream<Data>(
    request: Request,
  ): Promise<{ request: AuthRequest; data: Data; headers: Headers }>;
  completeAuthorization(options: {
    request: AuthRequest;
    userId: string;
    metadata: unknown;
    scope: string[];
    props: unknown;
  }): Promise<{ redirectTo: string }>;
}

/** What a token carries to the MCP endpoint, as `ctx.props`. Kept minimal: no GitHub token is stored. */
export interface UserProps {
  userId: string;
  login: string;
}

export interface AuthPagesOptions {
  /** A GitHub OAuth App's client ID and secret. Without them, sign-in shows a "not configured" page. */
  githubClientId?: string | undefined;
  githubClientSecret?: string | undefined;
  /** The library's `authorizationErrorRedirect`, for when GitHub sends the user back with an error. */
  errorRedirect(
    request: AuthRequest,
    code: "access_denied" | "server_error",
    description?: string,
  ): string;
  /** For calls to GitHub; tests pass a fake. */
  fetch?: typeof fetch;
}

/** The one scope this server grants: calling the calculators. */
export const SCOPE = "payroll:calculate";
export const SCOPE_DESCRIPTIONS: Record<string, string> = {
  [SCOPE]: "Run the payroll calculators and read the rate tables",
};

const GITHUB_AUTHORIZE = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN = "https://github.com/login/oauth/access_token";
const GITHUB_USER = "https://api.github.com/user";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function page(title: string, body: string, status = 200, headers = new Headers()): Response {
  headers.set("content-type", "text/html; charset=utf-8");
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#1f2328}
.warn{background:#fff8c5;border:1px solid #d4a72c;padding:.75rem;border-radius:6px}
button{font:inherit;padding:.5rem 1.25rem;border-radius:6px;border:1px solid #1f2328;background:#fff;cursor:pointer}
button[value=approve]{background:#1f883d;border-color:#1f883d;color:#fff}</style></head>
<body>${body}</body></html>`,
    { status, headers },
  );
}

/** The consent page. Every client-supplied string is escaped: an attacker chooses them. */
export function consentPage(
  details: ConsentDescription,
  handle: string,
  headers?: Headers,
): Response {
  const name = escapeHtml(details.clientName);
  const origin = details.clientDomain
    ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "This app registered itself, so its name is not verified.";
  const scopes = details.scope
    .map((scope) => `<li>${escapeHtml(SCOPE_DESCRIPTIONS[scope] ?? scope)}</li>`)
    .join("");
  const loopback = details.redirectIsLoopback
    ? `<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>`
    : "";
  return page(
    `Allow ${details.clientName}?`,
    `<h1>Allow ${name} to use Malaysia Payroll MCP?</h1>
<p>${origin} Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${loopback}
<p>You'll sign in with GitHub next. This server keeps only your GitHub user ID and login, never your GitHub token, and never what you send to the calculators.</p>
<form method="post">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
<p>It will be able to:</p><ul>${scopes}</ul>
<p><button name="decision" value="approve">Allow</button> <button name="decision" value="deny">Deny</button></p>
</form>`,
    200,
    headers,
  );
}

function errorPage(message: string, status: number): Response {
  return page("Sign-in failed", `<h1>Sign-in failed</h1><p>${escapeHtml(message)}</p>`, status);
}

/** SHA-256 of the verifier, base64url without padding: the PKCE S256 challenge. */
async function s256(verifier: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  return base64Url(digest);
}

function randomVerifier(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** Base64url without padding (RFC 7636, Appendix A). */
function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Expected failures the library throws, by name, since its classes can't be imported in Node. */
function asExpectedError(error: unknown): { redirectTo?: string; message: string } | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error.name === "AuthorizationError") {
    const { redirectTo, description } = error as Error & {
      redirectTo?: string;
      description?: string;
    };
    return redirectTo
      ? { redirectTo, message: error.message }
      : { message: description ?? error.message };
  }
  if (error.name === "CimdFetchError") return { message: "This app could not be verified." };
  return undefined;
}

/** Exchanges GitHub's code for the user's ID and login. The GitHub token is used once and dropped. */
async function githubUser(
  code: string,
  verifier: string,
  redirectUri: string,
  options: AuthPagesOptions,
): Promise<UserProps | undefined> {
  const fetchFn = options.fetch ?? fetch;
  const tokenResponse = await fetchFn(GITHUB_TOKEN, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      client_id: options.githubClientId,
      client_secret: options.githubClientSecret,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  });
  const token = (await tokenResponse.json().catch(() => ({}))) as { access_token?: unknown };
  if (!tokenResponse.ok || typeof token.access_token !== "string") return undefined;

  const userResponse = await fetchFn(GITHUB_USER, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token.access_token}`,
      "user-agent": "malaysia-payroll-mcp",
    },
  });
  const user = (await userResponse.json().catch(() => ({}))) as { id?: unknown; login?: unknown };
  if (!userResponse.ok || typeof user.id !== "number" || typeof user.login !== "string")
    return undefined;
  // The OAuth library refuses a userId with ":" in it (it is part of its KV keys).
  return { userId: `github-${user.id}`, login: user.login };
}

/**
 * Serves `/authorize` (GET shows consent, POST approves or denies) and `/callback` (GitHub returns
 * here). Returns `undefined` for any other path, so the caller can serve its own routes.
 */
export async function authPages(
  request: Request,
  oauth: OAuthPagesApi,
  options: AuthPagesOptions,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (url.pathname !== "/authorize" && url.pathname !== "/callback") return undefined;
  if (!options.githubClientId || !options.githubClientSecret) {
    return errorPage("Sign-in isn't configured on this server yet.", 503);
  }
  const callbackUrl = `${url.origin}/callback`;

  try {
    if (url.pathname === "/authorize" && request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest); // first: a failed lookup leaves nothing in KV
      const consent = await oauth.beginConsent(authRequest);
      return consentPage(details, consent.handle, consent.headers);
    }

    if (url.pathname === "/authorize" && request.method === "POST") {
      const form = await request.formData().catch(() => undefined);
      if (!form) return errorPage("The consent form was not sent as a form.", 400);
      const handle = String(form.get("handle") ?? "");
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const approved = await oauth.approveConsent(request, handle);
      const verifier = randomVerifier();
      const upstream = await oauth.beginUpstream(approved.request, {
        data: { verifier },
        headers: approved.headers,
      });
      const github = new URL(GITHUB_AUTHORIZE);
      github.searchParams.set("client_id", options.githubClientId);
      github.searchParams.set("redirect_uri", callbackUrl);
      github.searchParams.set("state", upstream.state);
      github.searchParams.set("code_challenge", await s256(verifier));
      github.searchParams.set("code_challenge_method", "S256");
      github.searchParams.set("allow_signup", "false");
      upstream.headers.set("location", github.toString());
      return new Response(null, { status: 302, headers: upstream.headers });
    }

    if (url.pathname === "/callback" && request.method === "GET") {
      const resumed = await oauth.finishUpstream<{ verifier: string }>(request);
      const code = url.searchParams.get("code");
      if (url.searchParams.get("error") || !code) {
        resumed.headers.set("location", options.errorRedirect(resumed.request, "access_denied"));
        return new Response(null, { status: 302, headers: resumed.headers });
      }
      const user = await githubUser(code, resumed.data.verifier, callbackUrl, options).catch(
        () => undefined, // GitHub couldn't be reached: reported to the client just below
      );
      if (!user) {
        resumed.headers.set(
          "location",
          options.errorRedirect(resumed.request, "server_error", "GitHub sign-in failed."),
        );
        return new Response(null, { status: 302, headers: resumed.headers });
      }
      const { redirectTo } = await oauth.completeAuthorization({
        request: resumed.request,
        userId: user.userId,
        metadata: { login: user.login },
        scope: resumed.request.scope,
        props: user,
      });
      resumed.headers.set("location", redirectTo);
      return new Response(null, { status: 302, headers: resumed.headers });
    }

    return new Response("Method not allowed.", { status: 405 });
  } catch (error) {
    const expected = asExpectedError(error);
    if (!expected) throw error;
    if (expected.redirectTo) return Response.redirect(expected.redirectTo, 302);
    return errorPage(expected.message, 400);
  }
}

/** The verified token the OAuth library hands the MCP endpoint (`ctx.auth`). */
export interface TokenAuth {
  scope: string[];
  userId?: string;
}

/**
 * Guards the MCP endpoint behind a valid token. The library has already rejected a missing,
 * expired or wrong-audience token with a 401; it advertises `payroll:calculate` but doesn't enforce
 * it, so a token approved without it gets the library's 403 step-up challenge (`insufficientScope`).
 * The rate limit counts per user.
 */
export function protectMcp<Auth extends TokenAuth>(
  route: (request: Request, callerKey: string) => Promise<Response>,
  insufficientScope: (auth: Auth, scope: string[]) => Response,
): (request: Request, auth: Auth) => Promise<Response> {
  return async (request, auth) => {
    if (!auth.scope.includes(SCOPE)) return insufficientScope(auth, [SCOPE]);
    return route(request, auth.userId ?? "unknown-user");
  };
}
