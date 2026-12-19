# YNAB connector for Claude

[![CI](https://github.com/davidtait1996/ynab-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/davidtait1996/ynab-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A self-hosted **remote MCP server** that gives Claude **read-only** access to a [YNAB](https://www.ynab.com/) budget: accounts, categories, monthly summaries, payees and transactions. You can then ask Claude things like *"How much is left in Groceries this month?"* or *"What did I spend on takeaways since October, and which payees were the biggest?"*

It's written in TypeScript, runs in a hardened Docker container, and is reached over an HTTPS tunnel. It runs its own small **OAuth 2.1 authorization server** with a password-gated sign-in page, so only its owner can connect it to Claude. No tool can change anything in YNAB.

```
┌────────┐  OAuth 2.1 + PKCE   ┌──────────────┐  127.0.0.1 only  ┌─────────────────────────────┐  HTTPS, PAT   ┌──────────┐
│ Claude │ ──────────────────▶ │ HTTPS tunnel │ ───────────────▶ │ ynab-mcp (Docker)           │ ────────────▶ │ YNAB API │
│        │  Bearer token /mcp  │ (cloudflared │                  │  • OAuth AS + login page    │   read-only   │          │
└────────┘                     │  or ngrok)   │                  │  • MCP Streamable HTTP      │               └──────────┘
                               └──────────────┘                  │  • 7 read-only tools        │
                                                                 └─────────────────────────────┘
```

## Tools

| Tool | What it does |
|---|---|
| `list_budgets` | Budgets with ids, currency and date range |
| `list_accounts` | Accounts with current, cleared and uncleared balances |
| `list_categories` | Category groups and categories for the current month: assigned, activity, available, goal progress |
| `get_month` | A month's summary (income, Ready to Assign, age of money) and its categories |
| `list_transactions` | Transactions filtered by date range, account, category, payee, type or text; returns a total and says when results are truncated |
| `get_transaction` | One transaction, including its split lines |
| `list_payees` | Payees and their ids, with optional name search |

Every tool defaults to the last-used budget, and amounts are returned in currency units rather than YNAB's milliunits.

## Architecture

| File | Responsibility |
|---|---|
| [`src/index.ts`](src/index.ts) | Express app: health check, OAuth routes, bearer-protected `/mcp` endpoint (stateless Streamable HTTP) |
| [`src/auth.ts`](src/auth.ts) | `OwnerOnlyOAuthProvider`: client registration, password-gated authorization, token issue/refresh/revoke, JSON-file persistence |
| [`src/tools.ts`](src/tools.ts) | The seven MCP tools: Zod input schemas, YNAB calls, response shaping |
| [`src/ynab.ts`](src/ynab.ts) | Minimal `fetch`-based YNAB API client with timeouts and actionable error messages |
| [`src/config.ts`](src/config.ts) | Environment parsing and fail-fast validation |

**Stack:** Node.js 24, TypeScript (strict), [`@modelcontextprotocol/sdk`](https://github.com/modelcontextprotocol/typescript-sdk), Express 5 and Zod 4. There are three runtime dependencies and no YNAB SDK.

**Request flow**

1. Claude discovers the server through the OAuth protected-resource and authorization-server metadata endpoints, then registers itself (Dynamic Client Registration) or uses a pre-registered client.
2. `/authorize` shows a sign-in page instead of granting immediately. The owner enters `LOGIN_PASSWORD`, and a single-use, 5-minute authorization code is sent only to an allow-listed Claude callback URL.
3. Claude exchanges the code with PKCE for a 1-hour access token and a 30-day rotating refresh token, both bound to this server's `/mcp` URL.
4. Each `POST /mcp` is authenticated, then handled by a fresh `McpServer` instance, which calls the YNAB API with the server-side personal access token.

## Design choices

These are the decisions I'd point to, and the trade-offs behind them.

**Security**
- **Its own authorization server rather than an external identity provider.** For one user, a password page in front of a standards-compliant OAuth flow is less infrastructure than Auth0 or Keycloak, and it still works with Claude's OAuth client exactly as written. The provider implements the MCP SDK's `OAuthServerProvider` interface, so swapping in a real IdP later would only mean replacing one class.
- **Defence in depth on the sign-in flow.** Redirect URIs are allow-listed both at registration and at authorization, so a code can only ever reach Claude's callback. The password comparison hashes both sides and uses `timingSafeEqual`, so neither length nor content leaks through timing. Repeated failures trigger a lockout, and the login page sends a strict CSP, `frame-ancestors 'none'` against clickjacking, and `no-store`.
- **Tokens are stored only as SHA-256 hashes.** A leaked state file can't be replayed. Refresh tokens rotate on every use, and tokens carry an audience (RFC 8707 resource indicator), so they're only accepted by this server's `/mcp` URL.
- **Bounded unauthenticated state.** Client registrations, pending sign-ins and authorization codes all have caps or TTLs, so anonymous traffic can't grow memory or disk without limit.
- **The YNAB token never leaves the server.** Claude only ever sees tool results. All tools are `GET`-only and carry `readOnlyHint` annotations.
- **Fail fast on misconfiguration.** The server refuses to start without HTTPS (outside localhost), with a short password, or with half of an OAuth client pair.

**MCP and LLM ergonomics**
- **Stateless Streamable HTTP.** A new `McpServer` and transport are created per request, with no session IDs or SSE streams. That makes the server trivially restartable and horizontally scalable, at the cost of not supporting server-initiated messages (which read-only tools don't need).
- **Responses are shaped for a model's context window.** Tool results drop deleted and hidden records by default, convert milliunits to currency, rename YNAB's internal terms (`budgeted` → `assigned`, `to_be_budgeted` → `ready_to_assign`), and include only fields that help answer questions. `list_transactions` returns `matched`, `returned`, `truncated` and a total, so the model knows when it's seeing partial data instead of silently under-counting.
- **Input validation as documentation.** Zod schemas constrain ids, dates and limits, and their `.describe()` text tells the model where each id comes from (for example, "id from list_accounts").
- **Error messages for humans and models.** YNAB 401, 404 and 429 responses come back with a concrete hint, such as YNAB's 200-requests-per-hour limit.

**Deployment**
- **No inbound ports.** The container binds to `127.0.0.1` only, and public access goes through an outbound tunnel (Cloudflare Tunnel or ngrok) that also terminates TLS.
- **Hardened container.** It uses a multi-stage build with no dev dependencies in the final image, runs as the non-root `node` user, and uses a read-only root filesystem. Compose adds `cap_drop: ALL`, `no-new-privileges`, a health check, and a named volume for OAuth state only.

## Known limitations and next steps

- **Single user by design.** One password and one YNAB token. Multi-user support would mean per-user YNAB OAuth instead of a personal access token.
- **The login lockout is global.** That's good against brute force, but anyone who can reach the sign-in page can lock the owner out for 15 minutes. Per-IP rate limiting at the tunnel (for example, Cloudflare rules) would be the next layer.
- **OAuth state is a JSON file**, written atomically with `rename`. That's fine for one process. Several replicas would need Redis or SQLite.
- **No automated tests yet.** The obvious next step is unit tests for `auth.ts` (code reuse, rotation, resource binding) and contract tests for tools against recorded YNAB responses. CI currently runs typecheck, build and a Docker build.
- **No caching.** Repeated questions spend YNAB's 200-requests-per-hour budget. YNAB's delta requests (`server_knowledge`) would be a natural fit.

## Running it

You need Docker, a YNAB personal access token, and a stable HTTPS address (Cloudflare Tunnel or an ngrok static domain).

```powershell
cp .env.example .env          # then fill in YNAB_ACCESS_TOKEN, LOGIN_PASSWORD, PUBLIC_URL
docker compose up -d --build
docker compose logs -f        # prints "Connector URL: https://<your address>/mcp"
```

Then, in Claude, go to **Settings → Connectors → Add custom connector**, enter the connector URL, and sign in with your password.

**[docs/SETUP.md](docs/SETUP.md)** has the full walkthrough, covering token creation, tunnel options, the optional pre-registered OAuth client, and how to revoke access.

**Local development**

```powershell
npm install
npm run dev         # runs src/ with tsx, reading .env (PUBLIC_URL may be http://localhost:3000)
npm run typecheck
npm run build       # compiles to dist/
```

## Configuration

| Variable | Required | Purpose |
|---|---|---|
| `YNAB_ACCESS_TOKEN` | yes | YNAB personal access token |
| `PUBLIC_URL` | yes | Public HTTPS origin; the connector URL is this plus `/mcp` |
| `LOGIN_PASSWORD` | yes | Sign-in page password, at least 16 characters |
| `OAUTH_CLIENT_ID` / `OAUTH_CLIENT_SECRET` | no | Pre-registered client for Claude's *Advanced settings* |
| `ALLOW_DYNAMIC_REGISTRATION` | no | `true` (default) or `false` once a pre-registered client is in use |
| `ALLOWED_REDIRECT_URIS` | no | Comma-separated callback URLs; defaults to Claude's |
| `HOST_PORT` | no | Loopback port the tunnel targets (default `8787`) |

See [`.env.example`](.env.example) for a commented template.

## License

[MIT](LICENSE). Not affiliated with or endorsed by YNAB or Anthropic.
