import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AuthPagesOptions,
  type AuthRequest,
  authPages,
  type ConsentDescription,
  type OAuthPagesApi,
  protectMcp,
  SCOPE,
} from "../../src/http/auth.js";

const ORIGIN = "https://payroll.example";

const authRequest: AuthRequest = {
  clientId: "https://client.example/metadata.json",
  redirectUri: "https://client.example/callback",
  scope: [SCOPE],
  state: "client-state",
};

const description: ConsentDescription = {
  clientName: "Example Client",
  clientDomain: "client.example",
  redirectHost: "client.example",
  redirectIsLoopback: false,
  scope: [SCOPE],
};

function namedError(name: string, fields: Record<string, unknown>): Error {
  return Object.assign(new Error(String(fields.message ?? name)), { name }, fields);
}

/** A fake of the OAuth library's helpers that records what the pages asked of it. */
function fakeOAuth(overrides: Partial<OAuthPagesApi> = {}) {
  const calls: Record<string, unknown[]> = {};
  const record =
    <T>(name: string, result: T) =>
    async (...args: unknown[]) => {
      calls[name] = args;
      return result;
    };
  const oauth: OAuthPagesApi = {
    parseAuthRequest: record("parseAuthRequest", authRequest),
    describeConsent: record("describeConsent", description),
    beginConsent: record("beginConsent", {
      handle: "handle-1",
      headers: new Headers({ "set-cookie": "consent=1" }),
    }),
    approveConsent: record("approveConsent", {
      request: authRequest,
      headers: new Headers({ "x-approved": "1" }),
    }),
    denyConsent: record("denyConsent", {
      headers: new Headers({ location: "https://client.example/callback?error=access_denied" }),
    }),
    beginUpstream: record("beginUpstream", {
      state: "upstream-state",
      headers: new Headers({ "x-upstream": "1" }),
    }),
    finishUpstream: (async (...args: unknown[]) => {
      calls.finishUpstream = args;
      return { request: authRequest, data: { verifier: "the-verifier" }, headers: new Headers() };
    }) as OAuthPagesApi["finishUpstream"],
    completeAuthorization: record("completeAuthorization", {
      redirectTo: "https://client.example/callback?code=abc",
    }),
    ...overrides,
  };
  return { oauth, calls };
}

/** A fake GitHub: the token endpoint, then the user endpoint. */
function fakeGitHub(
  token: { status?: number; body: unknown } = { body: { access_token: "gho_x" } },
  user: { status?: number; body: unknown } = { body: { id: 42, login: "octo" } },
) {
  const requests: { url: string; init?: RequestInit }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    requests.push({ url, ...(init ? { init } : {}) });
    const reply = url.includes("access_token") ? token : user;
    const body = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
    return new Response(body, { status: reply.status ?? 200 });
  }) as typeof fetch;
  return { fetchFn, requests };
}

function options(overrides: Partial<AuthPagesOptions> = {}): AuthPagesOptions {
  return {
    githubClientId: "gh-client",
    githubClientSecret: "gh-secret",
    errorRedirect: (request, code, text) =>
      `${request.redirectUri}?error=${code}${text ? `&d=${text}` : ""}`,
    ...overrides,
  };
}

function consentPost(fields: Record<string, string | string[]>): Request {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    for (const item of Array.isArray(value) ? value : [value]) form.append(name, item);
  }
  return new Request(`${ORIGIN}/authorize`, { method: "POST", body: form });
}

async function s256(verifier: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  return Buffer.from(digest).toString("base64url");
}

describe("authorization pages", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("leaves other paths to the caller", async () => {
    const { oauth } = fakeOAuth();
    expect(await authPages(new Request(`${ORIGIN}/health`), oauth, options())).toBeUndefined();
  });

  it("refuses to sign anyone in until GitHub is configured", async () => {
    const { oauth } = fakeOAuth();
    const response = await authPages(
      new Request(`${ORIGIN}/authorize`),
      oauth,
      options({ githubClientSecret: "" }),
    );
    expect(response?.status).toBe(503);
    expect(await response?.text()).toContain("configured on this server yet");
  });

  it("shows the consent page with the client's domain, the redirect host and the scope", async () => {
    const { oauth, calls } = fakeOAuth();
    const response = await authPages(
      new Request(`${ORIGIN}/authorize?client_id=x`),
      oauth,
      options(),
    );
    const html = (await response?.text()) ?? "";

    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toContain("text/html");
    expect(response?.headers.get("set-cookie")).toBe("consent=1");
    expect(html).toContain("Published by <strong>client.example</strong>");
    expect(html).toContain('name="handle" value="handle-1"');
    expect(html).toContain("Run the payroll calculators");
    expect(html).not.toContain("checkbox");
    expect(html).not.toContain("an app on your computer");
    expect(calls.describeConsent).toEqual([authRequest]);
  });

  it("escapes what the client chose, warns about local apps and flags unverified names", async () => {
    const { oauth } = fakeOAuth({
      describeConsent: async () => ({
        clientName: '<script>alert("x")</script>',
        redirectHost: "localhost",
        redirectIsLoopback: true,
        scope: ['other"scope'],
      }),
    });
    const html =
      (await (await authPages(new Request(`${ORIGIN}/authorize`), oauth, options()))?.text()) ?? "";

    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&#60;script&#62;");
    expect(html).toContain("an app on your computer");
    expect(html).toContain("its name is not verified");
    expect(html).toContain("other&#34;scope");
    expect(html).not.toContain('other"scope');
  });

  it("sends a denial back to the client", async () => {
    const { oauth, calls } = fakeOAuth();
    const response = await authPages(
      consentPost({ handle: "handle-1", decision: "deny" }),
      oauth,
      options(),
    );

    expect(response?.status).toBe(302);
    expect(response?.headers.get("location")).toContain("error=access_denied");
    expect(calls.denyConsent?.[1]).toBe("handle-1");
  });

  it("on approval, starts GitHub sign-in with PKCE, granting what the client asked for", async () => {
    const { oauth, calls } = fakeOAuth();
    const response = await authPages(
      consentPost({ handle: "handle-1", decision: "approve" }),
      oauth,
      options(),
    );

    expect(response?.status).toBe(302);
    expect(response?.headers.get("x-upstream")).toBe("1");
    expect(calls.approveConsent?.[1]).toBe("handle-1");
    expect(calls.approveConsent).toHaveLength(2);

    const [, upstreamOptions] = calls.beginUpstream as [
      AuthRequest,
      { data: { verifier: string }; headers: Headers },
    ];
    expect(upstreamOptions.headers.get("x-approved")).toBe("1");
    const github = new URL(response?.headers.get("location") ?? "");
    expect(github.origin + github.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(Object.fromEntries(github.searchParams)).toEqual({
      client_id: "gh-client",
      redirect_uri: `${ORIGIN}/callback`,
      state: "upstream-state",
      code_challenge: await s256(upstreamOptions.data.verifier),
      code_challenge_method: "S256",
      allow_signup: "false",
    });
  });

  it("answers 400 to a post that isn't a form, without asking the library", async () => {
    const { oauth, calls } = fakeOAuth();
    const response = await authPages(
      new Request(`${ORIGIN}/authorize`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      oauth,
      options(),
    );

    expect(response?.status).toBe(400);
    expect(await response?.text()).toContain("Sign-in failed");
    expect(calls.approveConsent).toBeUndefined();
    expect(calls.denyConsent).toBeUndefined();
  });

  it("tells the client when GitHub can't be reached", async () => {
    const { oauth, calls } = fakeOAuth();
    const unreachable = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const response = await authPages(
      new Request(`${ORIGIN}/callback?code=gh-code&state=upstream-state`),
      oauth,
      options({ fetch: unreachable }),
    );

    expect(response?.status).toBe(302);
    expect(response?.headers.get("location")).toContain("error=server_error");
    expect(calls.completeAuthorization).toBeUndefined();
  });

  it("treats a post with no handle as an empty one, for the library to reject", async () => {
    const { oauth, calls } = fakeOAuth();
    await authPages(consentPost({ decision: "deny" }), oauth, options());
    expect(calls.denyConsent?.[1]).toBe("");
  });

  it("on GitHub's callback, completes the authorization with the user's ID and login only", async () => {
    const { oauth, calls } = fakeOAuth();
    const github = fakeGitHub();
    const response = await authPages(
      new Request(`${ORIGIN}/callback?code=gh-code&state=upstream-state`),
      oauth,
      options({ fetch: github.fetchFn }),
    );

    expect(response?.status).toBe(302);
    expect(response?.headers.get("location")).toBe("https://client.example/callback?code=abc");
    expect(JSON.parse(String(github.requests[0]?.init?.body))).toEqual({
      client_id: "gh-client",
      client_secret: "gh-secret",
      code: "gh-code",
      redirect_uri: `${ORIGIN}/callback`,
      code_verifier: "the-verifier",
    });
    expect(new Headers(github.requests[1]?.init?.headers).get("authorization")).toBe(
      "Bearer gho_x",
    );
    expect(calls.completeAuthorization).toEqual([
      {
        request: authRequest,
        userId: "github-42",
        metadata: { login: "octo" },
        scope: [SCOPE],
        props: { userId: "github-42", login: "octo" },
      },
    ]);
  });

  it("uses the global fetch by default", async () => {
    const github = fakeGitHub();
    vi.stubGlobal("fetch", github.fetchFn);
    const { oauth } = fakeOAuth();
    await authPages(new Request(`${ORIGIN}/callback?code=c`), oauth, options());
    expect(github.requests).toHaveLength(2);
  });

  it.each([
    ["the user declined at GitHub", `${ORIGIN}/callback?error=access_denied`],
    ["GitHub sent no code", `${ORIGIN}/callback`],
  ])("returns access_denied to the client when %s", async (_label, url) => {
    const { oauth, calls } = fakeOAuth();
    const response = await authPages(
      new Request(url),
      oauth,
      options({ fetch: fakeGitHub().fetchFn }),
    );
    expect(response?.headers.get("location")).toBe(
      "https://client.example/callback?error=access_denied",
    );
    expect(calls.completeAuthorization).toBeUndefined();
  });

  it.each([
    [
      "the token request fails",
      { status: 401, body: { error: "bad_verification_code" } },
      undefined,
    ],
    ["the token response has no token", { body: { error: "bad_verification_code" } }, undefined],
    ["the token response isn't JSON", { body: "<html>" }, undefined],
    ["the user request fails", undefined, { status: 401, body: {} }],
    ["the user response isn't JSON", undefined, { body: "oops" }],
    ["the user response has no ID", undefined, { body: { login: "octo" } }],
  ])("returns server_error to the client when %s", async (_label, token, user) => {
    const { oauth, calls } = fakeOAuth();
    const response = await authPages(
      new Request(`${ORIGIN}/callback?code=c`),
      oauth,
      options({ fetch: fakeGitHub(token, user).fetchFn }),
    );
    expect(response?.headers.get("location")).toContain("error=server_error");
    expect(calls.completeAuthorization).toBeUndefined();
  });

  it("answers 405 for other methods", async () => {
    const { oauth } = fakeOAuth();
    const response = await authPages(
      new Request(`${ORIGIN}/callback`, { method: "POST" }),
      oauth,
      options(),
    );
    expect(response?.status).toBe(405);
  });

  it("redirects an authorization error the library says is safe to redirect", async () => {
    const { oauth } = fakeOAuth({
      parseAuthRequest: async () => {
        throw namedError("AuthorizationError", {
          description: "unknown scope",
          redirectTo: "https://client.example/callback?error=invalid_scope",
        });
      },
    });
    const response = await authPages(new Request(`${ORIGIN}/authorize`), oauth, options());
    expect(response?.status).toBe(302);
    expect(response?.headers.get("location")).toBe(
      "https://client.example/callback?error=invalid_scope",
    );
  });

  it.each([
    [
      "an authorization error without a safe redirect",
      { description: "Unknown client <x>" },
      "Unknown client &#60;x&#62;",
    ],
    ["an authorization error with only a message", { message: "Expired" }, "Expired"],
  ])("renders %s locally", async (_label, fields, text) => {
    const { oauth } = fakeOAuth({
      approveConsent: async () => {
        throw namedError("AuthorizationError", fields);
      },
    });
    const response = await authPages(
      consentPost({ handle: "h", decision: "approve" }),
      oauth,
      options(),
    );
    expect(response?.status).toBe(400);
    expect(await response?.text()).toContain(text);
  });

  it("renders a client metadata document it couldn't fetch", async () => {
    const { oauth } = fakeOAuth({
      parseAuthRequest: async () => {
        throw namedError("CimdFetchError", { message: "CIMD fetch failed: HTTP 403" });
      },
    });
    const response = await authPages(new Request(`${ORIGIN}/authorize`), oauth, options());
    expect(response?.status).toBe(400);
    expect(await response?.text()).toContain("could not be verified");
  });

  it.each([
    ["an unexpected error", new TypeError("bad option")],
    ["a thrown non-error", "kv down"],
  ])("lets %s surface", async (_label, thrown) => {
    const { oauth } = fakeOAuth({
      parseAuthRequest: async () => {
        throw thrown;
      },
    });
    await expect(authPages(new Request(`${ORIGIN}/authorize`), oauth, options())).rejects.toBe(
      thrown,
    );
  });
});

describe("protectMcp", () => {
  const route = async (_request: Request, key: string) => new Response(key);
  const insufficient = (_auth: unknown, scope: string[]) =>
    new Response(scope.join(","), { status: 403 });
  const request = new Request(`${ORIGIN}/mcp/auth`, { method: "POST" });

  it("passes a token with the scope to the MCP route, keyed by user", async () => {
    const response = await protectMcp(route, insufficient)(request, {
      scope: [SCOPE],
      userId: "github-42",
    });
    expect(await response.text()).toBe("github-42");
  });

  it("keys a token with no user ID together", async () => {
    const response = await protectMcp(route, insufficient)(request, { scope: [SCOPE] });
    expect(await response.text()).toBe("unknown-user");
  });

  it("challenges a token without the scope", async () => {
    const response = await protectMcp(route, insufficient)(request, {
      scope: [],
      userId: "github-42",
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toBe(SCOPE);
  });
});
