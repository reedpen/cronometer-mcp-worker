// Cronometer MCP server on Cloudflare Workers.
//
// /mcp        Streamable HTTP MCP endpoint (OAuth-protected)
// /authorize  Passphrase login page that issues the OAuth grant
// /token, /register, /.well-known/*  served by workers-oauth-provider

import OAuthProvider, { type OAuthHelpers, type AuthRequest } from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env as workerEnv } from "cloudflare:workers";
import { type CachedSession, CronometerClient, type SessionStore } from "./client";
import { registerTools, SERVER_INSTRUCTIONS } from "./tools";

export interface Env {
	OAUTH_KV: KVNamespace;
	OAUTH_PROVIDER: OAuthHelpers;
	CRONOMETER_USERNAME: string;
	CRONOMETER_PASSWORD: string;
	CRONOMETER_TOTP_SECRET?: string;
	CRONOMETER_ACCOUNT_TZ?: string;
	/** Passphrase you type on the /authorize page when connecting a client. */
	ACCESS_PASSWORD: string;
	/** Optional public origin, e.g. https://cronometer-mcp.you.workers.dev */
	PUBLIC_URL?: string;
}

const SESSION_KEY = "cronometer:session";

/** Shares the Cronometer login token across isolates to avoid login rate limits. */
function kvSessionStore(kv: KVNamespace): SessionStore {
	return {
		get: () => kv.get<CachedSession>(SESSION_KEY, "json"),
		put: (s) => kv.put(SESSION_KEY, JSON.stringify(s)),
		delete: () => kv.delete(SESSION_KEY),
	};
}

// One client per isolate: it keeps the session token and caches in memory
// between requests. The MCP server itself is stateless (fresh per request).
let client: CronometerClient | undefined;

function getClient(env: Env): CronometerClient {
	if (!client) {
		client = new CronometerClient({
			username: env.CRONOMETER_USERNAME,
			password: env.CRONOMETER_PASSWORD,
			totpSecret: env.CRONOMETER_TOTP_SECRET || undefined,
			accountTz: env.CRONOMETER_ACCOUNT_TZ || undefined,
			sessionStore: kvSessionStore(env.OAUTH_KV),
		});
	}
	return client;
}

const mcpHandler = createMcpHandler(
	() => {
		const server = new McpServer({ name: "cronometer", version: "1.0.0" }, { instructions: SERVER_INSTRUCTIONS });
		registerTools(server, () => getClient(workerEnv as unknown as Env));
		return server;
	},
	{ route: "/mcp" },
);

// ---------------------------------------------------------------------------
// Login / consent page
// ---------------------------------------------------------------------------

const esc = (s: string) =>
	s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

function page(body: string, status = 200): Response {
	return new Response(
		`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Cronometer MCP</title>
<style>
body{font-family:system-ui,sans-serif;background:#f6f7f9;color:#1a1a1a;display:grid;place-items:center;min-height:100vh;margin:0}
main{background:#fff;padding:2rem;border-radius:12px;box-shadow:0 2px 12px #0001;max-width:24rem;width:calc(100% - 3rem)}
h1{font-size:1.25rem;margin:0 0 1rem}p{color:#555;font-size:.95rem;line-height:1.4}
input{width:100%;box-sizing:border-box;padding:.6rem;border:1px solid #ccc;border-radius:8px;font-size:1rem;margin:.5rem 0 1rem}
button{width:100%;padding:.7rem;border:0;border-radius:8px;background:#ff6733;color:#fff;font-size:1rem;cursor:pointer}
.err{color:#b00020}code{background:#f0f0f0;padding:0 .25rem;border-radius:4px}
</style></head><body><main>${body}</main></body></html>`,
		{ status, headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY" } },
	);
}

function timingSafeEqual(a: string, b: string): boolean {
	const enc = new TextEncoder();
	const ab = enc.encode(a);
	const bb = enc.encode(b);
	let diff = ab.length ^ bb.length;
	for (let i = 0; i < Math.max(ab.length, bb.length); i++) diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
	return diff === 0;
}

async function consentForm(env: Env, authReq: AuthRequest, query: string, error?: string): Promise<Response> {
	const c = await env.OAUTH_PROVIDER.describeConsent(authReq);
	const client = esc(c.clientDomain ? `${c.clientName} (${c.clientDomain})` : c.clientName);
	const host = esc(c.redirectHost);
	return page(
		`<h1>Connect to Cronometer</h1>
<p><strong>${client}</strong> wants access to your Cronometer diary. You'll be sent back to <code>${host}</code>.</p>
${error ? `<p class="err">${esc(error)}</p>` : ""}
<form method="post" action="/authorize">
<input type="hidden" name="q" value="${esc(query)}">
<label for="pw">Access password</label>
<input id="pw" name="password" type="password" autocomplete="current-password" autofocus required>
<button type="submit">Allow access</button>
</form>`,
		error ? 401 : 200,
	);
}

const authHandler = {
	async fetch(request: Request, env: Env): Promise<Response> {
		try {
			return await handleAuth(request, env);
		} catch (e) {
			console.warn("Authorization request rejected:", e);
			return page(`<h1>Can't connect</h1><p class="err">This authorization request is invalid or has expired. Start the connection again from your MCP client.</p>`, 400);
		}
	},
};

async function handleAuth(request: Request, env: Env): Promise<Response> {
	{
		const url = new URL(request.url);
		if (url.pathname === "/") {
			return page("<h1>Cronometer MCP</h1><p>Add <code>" + esc(`${url.origin}/mcp`) + "</code> as a custom connector in Claude.</p>");
		}
		if (url.pathname !== "/authorize") return new Response("Not found", { status: 404 });
		if (!env.ACCESS_PASSWORD) return page('<p class="err">ACCESS_PASSWORD secret is not set on this Worker.</p>', 500);

		if (request.method === "GET") {
			const authReq = await env.OAUTH_PROVIDER.parseAuthRequest(request);
			return consentForm(env, authReq, url.search.slice(1));
		}
		if (request.method === "POST") {
			const form = await request.formData();
			const query = String(form.get("q") ?? "");
			// Re-parse the original request so the library re-validates client and redirect URI.
			const authReq = await env.OAUTH_PROVIDER.parseAuthRequest(new Request(`${url.origin}/authorize?${query}`));
			if (!timingSafeEqual(String(form.get("password") ?? ""), env.ACCESS_PASSWORD)) {
				await new Promise((r) => setTimeout(r, 1000));
				return consentForm(env, authReq, query, "Wrong password.");
			}
			const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
				request: authReq,
				userId: "owner",
				metadata: {},
				scope: authReq.scope,
				props: {},
			});
			return Response.redirect(redirectTo, 302);
		}
		return new Response("Method not allowed", { status: 405 });
	}
}

// The provider needs the server's public URL (RFC 9728 resource id). It comes
// from the PUBLIC_URL var, or the URL of the first request this isolate sees.
let provider: OAuthProvider<Env> | undefined;

function getProvider(origin: string): OAuthProvider<Env> {
	if (!provider) {
		provider = new OAuthProvider<Env>({
			apiRoute: "/mcp",
			// biome-ignore lint/suspicious/noExplicitAny: McpAgent handler typing
			apiHandler: { fetch: (req: Request, env: Env, ctx: ExecutionContext) => mcpHandler(req, env, ctx) } as any,
			// biome-ignore lint/suspicious/noExplicitAny: handler typing
			defaultHandler: authHandler as any,
			authorizeEndpoint: "/authorize",
			tokenEndpoint: "/token",
			clientRegistrationEndpoint: "/register",
			resourceMetadata: { resource: `${origin}/mcp`, resource_name: "Cronometer" },
		});
	}
	return provider;
}

export default {
	fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const origin = (env.PUBLIC_URL || new URL(request.url).origin).replace(/\/+$/, "").toLowerCase();
		return getProvider(origin).fetch(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
