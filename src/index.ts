import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { config } from "./config.js";
import { YnabClient } from "./ynab.js";
import { registerTools } from "./tools.js";
import { OwnerOnlyOAuthProvider, basicClientAuthShim } from "./auth.js";

const ynab = new YnabClient(config.ynabToken);
const provider = new OwnerOnlyOAuthProvider();

const app = express();
app.disable("x-powered-by");
// The HTTPS tunnel (cloudflared or ngrok) is the one proxy in front of this server.
app.set("trust proxy", 1);

app.get("/healthz", (_req, res) => {
  res.json({ ok: true });
});

app.post("/oauth/login", ...provider.loginHandler());
app.post(["/token", "/revoke"], ...basicClientAuthShim());

app.use(
  mcpAuthRouter({
    provider,
    issuerUrl: config.publicUrl,
    resourceServerUrl: config.mcpUrl,
    resourceName: "YNAB (read-only)",
    // 0 = registered client secrets don't expire (otherwise Claude would be cut off after 30 days).
    clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
  }),
);

const bearer = requireBearerAuth({
  verifier: provider,
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(config.mcpUrl),
  expectedResource: config.mcpUrl,
});

// Stateless Streamable HTTP: a fresh MCP server per request; nothing is kept between calls.
app.post("/mcp", bearer, express.json({ limit: "1mb" }), async (req, res) => {
  const server = new McpServer({ name: "ynab", version: "1.0.0" });
  registerTools(server, ynab);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP request failed:", (err as Error).message);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
    }
  }
});

// No server-sent event streams or sessions in stateless mode.
app.all("/mcp", bearer, (_req, res) => {
  res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
});

app.listen(config.port, () => {
  console.log(`YNAB MCP server listening on port ${config.port}`);
  console.log(`Connector URL: ${config.mcpUrl.href}`);
});
