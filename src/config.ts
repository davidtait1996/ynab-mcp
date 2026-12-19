// Reads and validates settings from the environment (.env via Docker Compose).
// Secrets are never logged.

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`Missing required environment variable ${name}. See .env.example.`);
    process.exit(1);
  }
  return value;
}

function optional(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

const publicUrlRaw = required("PUBLIC_URL").replace(/\/+$/, "");
let publicUrl: URL;
try {
  publicUrl = new URL(publicUrlRaw);
} catch {
  console.error("PUBLIC_URL must be a full URL, e.g. https://ynab.example.com");
  process.exit(1);
}
if (publicUrl.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(publicUrl.hostname)) {
  console.error("PUBLIC_URL must use https:// (http is only allowed for localhost testing).");
  process.exit(1);
}

const loginPassword = required("LOGIN_PASSWORD");
if (loginPassword.length < 16) {
  console.error("LOGIN_PASSWORD must be at least 16 characters.");
  process.exit(1);
}

const clientId = optional("OAUTH_CLIENT_ID");
const clientSecret = optional("OAUTH_CLIENT_SECRET");
if ((clientId && !clientSecret) || (!clientId && clientSecret)) {
  console.error("Set both OAUTH_CLIENT_ID and OAUTH_CLIENT_SECRET, or neither.");
  process.exit(1);
}
if (clientSecret && clientSecret.length < 32) {
  console.error("OAUTH_CLIENT_SECRET must be at least 32 characters.");
  process.exit(1);
}

export const config = {
  ynabToken: required("YNAB_ACCESS_TOKEN"),
  port: Number(optional("PORT") ?? 3000),
  publicUrl,
  mcpUrl: new URL("/mcp", publicUrl),
  loginPassword,
  dataDir: optional("DATA_DIR") ?? "./data",
  // Pre-registered client for Claude's "Advanced settings" (optional).
  preRegisteredClient: clientId && clientSecret ? { clientId, clientSecret } : undefined,
  // Dynamic client registration lets Claude register itself; the login password still gates access.
  allowDynamicRegistration: (optional("ALLOW_DYNAMIC_REGISTRATION") ?? "true").toLowerCase() === "true",
  // Only these redirect URIs may receive authorization codes.
  allowedRedirectUris: (
    optional("ALLOWED_REDIRECT_URIS") ??
    "https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback"
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
};
