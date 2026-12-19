// A small OAuth 2.1 authorization server so only you can use this connector.
//
// Claude connects with OAuth (authorization code + PKCE). When it does, this server shows
// a login page; codes are issued only after the correct LOGIN_PASSWORD is entered, and only
// to the allowed redirect URIs (Claude's callback by default). Tokens are stored hashed.

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import express, { type Request, type Response, type RequestHandler } from "express";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { config } from "./config.js";

const ACCESS_TOKEN_TTL = 60 * 60; // 1 hour
const REFRESH_TOKEN_TTL = 30 * 24 * 60 * 60; // 30 days
const CODE_TTL = 5 * 60 * 1000;
const LOGIN_PAGE_TTL = 10 * 60 * 1000;
const MAX_FAILED_LOGINS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const MAX_CLIENTS = 20;
const MAX_PENDING_LOGINS = 50; // /authorize is unauthenticated, so bound what it can allocate

const now = () => Math.floor(Date.now() / 1000);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("base64url");

function safeEqual(a: string, b: string): boolean {
  // Compare fixed-length digests so neither length nor content leaks through timing.
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

interface Grant {
  clientId: string;
  scopes: string[];
  resource: string;
  expiresAt: number; // seconds since epoch
}

interface State {
  clients: Record<string, OAuthClientInformationFull>;
  accessTokens: Record<string, Grant>; // key: sha256(token)
  refreshTokens: Record<string, Grant>; // key: sha256(token)
}

/** Persists clients and token hashes to a JSON file so a restart doesn't sign you out. */
class StateFile {
  private readonly file: string;
  state: State = { clients: {}, accessTokens: {}, refreshTokens: {} };

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, "oauth-state.json");
    try {
      this.state = { ...this.state, ...JSON.parse(readFileSync(this.file, "utf8")) };
    } catch {
      /* first run */
    }
    this.prune();
  }

  prune() {
    const t = now();
    for (const map of [this.state.accessTokens, this.state.refreshTokens]) {
      for (const [k, g] of Object.entries(map)) if (g.expiresAt < t) delete map[k];
    }
  }

  save() {
    this.prune();
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

interface PendingLogin {
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  expiresAt: number; // ms
}

interface IssuedCode {
  clientId: string;
  params: AuthorizationParams;
  expiresAt: number; // ms
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export class OwnerOnlyOAuthProvider implements OAuthServerProvider {
  private readonly store = new StateFile(config.dataDir);
  private readonly pending = new Map<string, PendingLogin>();
  private readonly codes = new Map<string, IssuedCode>();
  private failedLogins: number[] = [];
  private lockedUntil = 0;

  readonly clientsStore: OAuthRegisteredClientsStore;

  constructor() {
    const store = this.store;
    const preRegistered = config.preRegisteredClient;
    this.clientsStore = {
      getClient(clientId) {
        if (preRegistered && clientId === preRegistered.clientId) {
          return {
            client_id: preRegistered.clientId,
            client_secret: preRegistered.clientSecret,
            client_name: "Claude (pre-registered)",
            redirect_uris: config.allowedRedirectUris,
            token_endpoint_auth_method: "client_secret_post",
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
          };
        }
        return store.state.clients[clientId];
      },
      ...(config.allowDynamicRegistration
        ? {
            registerClient(client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">) {
              const bad = client.redirect_uris.filter((u) => !config.allowedRedirectUris.includes(String(u)));
              if (bad.length) {
                throw new InvalidClientMetadataError(`redirect_uri not allowed: ${bad.join(", ")}`);
              }
              const ids = Object.keys(store.state.clients);
              if (ids.length >= MAX_CLIENTS) {
                // Keep the registry bounded: drop the oldest registration.
                const oldest = ids.sort(
                  (a, b) => (store.state.clients[a].client_id_issued_at ?? 0) - (store.state.clients[b].client_id_issued_at ?? 0),
                )[0];
                delete store.state.clients[oldest];
              }
              const full: OAuthClientInformationFull = { ...client, client_id: randomUUID(), client_id_issued_at: now() };
              store.state.clients[full.client_id] = full;
              store.save();
              console.log(`Registered OAuth client "${client.client_name ?? "unnamed"}" (${full.client_id})`);
              return full;
            },
          }
        : {}),
    };
  }

  /** Step 1: show the password page instead of granting immediately. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (!config.allowedRedirectUris.includes(params.redirectUri)) {
      res.status(400).send("This redirect URI is not allowed.");
      return;
    }
    this.sweep();
    if (this.pending.size >= MAX_PENDING_LOGINS) {
      // Evict the oldest pending sign-in (Maps iterate in insertion order).
      this.pending.delete(this.pending.keys().next().value!);
    }
    const requestId = token();
    this.pending.set(requestId, { client, params, expiresAt: Date.now() + LOGIN_PAGE_TTL });
    sendLoginPage(res, requestId, client, params.redirectUri);
  }

  /** Step 2: the login form posts here. */
  loginHandler(): RequestHandler[] {
    return [
      express.urlencoded({ extended: false, limit: "4kb" }),
      (req: Request, res: Response) => {
        const requestId = String(req.body?.request_id ?? "");
        const password = String(req.body?.password ?? "");
        const pending = this.pending.get(requestId);
        if (!pending || pending.expiresAt < Date.now()) {
          this.pending.delete(requestId);
          res.status(400).type("text/plain").send("This sign-in request has expired. Start the connection again from Claude.");
          return;
        }

        if (Date.now() < this.lockedUntil) {
          res.status(429).type("text/plain").send("Too many failed attempts. Try again in 15 minutes.");
          return;
        }

        if (!safeEqual(password, config.loginPassword)) {
          const cutoff = Date.now() - LOCKOUT_MS;
          this.failedLogins = [...this.failedLogins.filter((t) => t > cutoff), Date.now()];
          console.warn(`Failed login attempt (${this.failedLogins.length}/${MAX_FAILED_LOGINS})`);
          if (this.failedLogins.length >= MAX_FAILED_LOGINS) {
            this.lockedUntil = Date.now() + LOCKOUT_MS;
            this.failedLogins = [];
            console.warn("Login locked for 15 minutes after repeated failures");
          }
          sendLoginPage(res.status(401), requestId, pending.client, pending.params.redirectUri, "Wrong password.");
          return;
        }

        this.pending.delete(requestId);
        const code = token();
        this.codes.set(code, { clientId: pending.client.client_id, params: pending.params, expiresAt: Date.now() + CODE_TTL });
        console.log(`Login succeeded for client ${pending.client.client_id}`);

        const target = new URL(pending.params.redirectUri);
        target.searchParams.set("code", code);
        if (pending.params.state !== undefined) target.searchParams.set("state", pending.params.state);
        res.redirect(302, target.href);
      },
    ];
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const issued = this.codes.get(authorizationCode);
    if (!issued || issued.clientId !== client.client_id || issued.expiresAt < Date.now()) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }
    return issued.params.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    const issued = this.codes.get(authorizationCode);
    this.codes.delete(authorizationCode); // single use
    if (!issued || issued.clientId !== client.client_id || issued.expiresAt < Date.now()) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }
    if (redirectUri !== undefined && redirectUri !== issued.params.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match");
    }
    return this.issueTokens(client.client_id, issued.params.scopes ?? [], this.resourceFor(issued.params.resource));
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[]): Promise<OAuthTokens> {
    const key = hash(refreshToken);
    const grant = this.store.state.refreshTokens[key];
    if (!grant || grant.clientId !== client.client_id || grant.expiresAt < now()) {
      throw new InvalidGrantError("Invalid or expired refresh token");
    }
    delete this.store.state.refreshTokens[key]; // rotate
    const granted = scopes?.length ? scopes.filter((s) => grant.scopes.includes(s)) : grant.scopes;
    return this.issueTokens(client.client_id, granted, grant.resource);
  }

  async verifyAccessToken(accessToken: string): Promise<AuthInfo> {
    const grant = this.store.state.accessTokens[hash(accessToken)];
    if (!grant || grant.expiresAt < now()) throw new InvalidTokenError("Invalid or expired access token");
    return {
      token: accessToken,
      clientId: grant.clientId,
      scopes: grant.scopes,
      expiresAt: grant.expiresAt,
      resource: new URL(grant.resource),
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const key = hash(request.token);
    for (const map of [this.store.state.accessTokens, this.store.state.refreshTokens]) {
      if (map[key]?.clientId === client.client_id) delete map[key];
    }
    this.store.save();
  }

  private resourceFor(requested?: URL): string {
    // Tokens are always bound to this server's MCP endpoint.
    if (requested && requested.href.replace(/\/$/, "") !== config.mcpUrl.href.replace(/\/$/, "")) {
      throw new InvalidGrantError("Token requested for a different resource");
    }
    return config.mcpUrl.href;
  }

  private issueTokens(clientId: string, scopes: string[], resource: string): OAuthTokens {
    const accessToken = token();
    const refreshToken = token();
    this.store.state.accessTokens[hash(accessToken)] = { clientId, scopes, resource, expiresAt: now() + ACCESS_TOKEN_TTL };
    this.store.state.refreshTokens[hash(refreshToken)] = { clientId, scopes, resource, expiresAt: now() + REFRESH_TOKEN_TTL };
    this.store.save();
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL,
      refresh_token: refreshToken,
      ...(scopes.length ? { scope: scopes.join(" ") } : {}),
    };
  }

  private sweep() {
    const t = Date.now();
    for (const [k, v] of this.pending) if (v.expiresAt < t) this.pending.delete(k);
    for (const [k, v] of this.codes) if (v.expiresAt < t) this.codes.delete(k);
  }
}

/**
 * The SDK reads client credentials from the request body (client_secret_post).
 * Some clients send them as HTTP Basic instead, so copy those into the body.
 */
export function basicClientAuthShim(): RequestHandler[] {
  return [
    express.urlencoded({ extended: false, limit: "16kb" }),
    (req, _res, next) => {
      const header = req.headers.authorization;
      if (header?.startsWith("Basic ") && req.body && !req.body.client_secret) {
        const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
        const sep = decoded.indexOf(":");
        if (sep > 0) {
          req.body.client_id ??= decodeURIComponent(decoded.slice(0, sep));
          req.body.client_secret = decodeURIComponent(decoded.slice(sep + 1));
        }
      }
      next();
    },
  ];
}

function sendLoginPage(res: Response, requestId: string, client: OAuthClientInformationFull, redirectUri: string, error?: string) {
  const appName = escapeHtml(client.client_name ?? "An application");
  const host = escapeHtml(new URL(redirectUri).host);
  res
    .set({
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https:; frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    })
    .type("html")
    .send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in to YNAB connector</title>
<style>
  body{font-family:system-ui,sans-serif;background:#f4f4f5;display:grid;place-items:center;min-height:100vh;margin:0;color:#18181b}
  form{background:#fff;padding:2rem;border-radius:12px;box-shadow:0 1px 4px rgba(0,0,0,.1);width:min(22rem,90vw)}
  h1{font-size:1.2rem;margin:0 0 .5rem} p{font-size:.9rem;color:#52525b;line-height:1.4}
  input{width:100%;box-sizing:border-box;padding:.6rem;font-size:1rem;border:1px solid #d4d4d8;border-radius:8px;margin:.5rem 0 1rem}
  button{width:100%;padding:.65rem;font-size:1rem;border:0;border-radius:8px;background:#2563eb;color:#fff;cursor:pointer}
  .err{color:#b91c1c;font-weight:600}
</style></head><body>
<form method="post" action="/oauth/login">
  <h1>YNAB connector</h1>
  <p><strong>${appName}</strong> wants read access to your YNAB data. After you sign in you'll be returned to <strong>${host}</strong>.</p>
  ${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
  <input type="hidden" name="request_id" value="${escapeHtml(requestId)}">
  <button type="submit">Allow access</button>
</form></body></html>`);
}
