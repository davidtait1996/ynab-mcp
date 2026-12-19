# Setup guide

Step-by-step instructions for running the connector on your own machine and adding it to Claude. For an overview of the project and its design, see the [README](../README.md).

## 1. Fill in `.env`

1. Copy `.env.example` to `.env` in the project root.
2. In YNAB, go to **Account Settings → Developer Settings → New Token**. Paste the token into `YNAB_ACCESS_TOKEN`.
3. Set `LOGIN_PASSWORD` to a long password, at least 16 characters. You'll type it once when Claude connects. To generate one:
   `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`
4. Set `PUBLIC_URL` to your tunnel's HTTPS address once you have it (step 3).

Keep `.env` to yourself. It's excluded from git and from the Docker image.

## 2. Run it in Docker

Install Docker Desktop if you don't have it (`winget install Docker.DockerDesktop`), then start it. In the project root, run:

```powershell
docker compose up -d --build
docker compose logs -f        # should print "Connector URL: https://.../mcp"
```

The container listens only on `127.0.0.1:8787`, so other devices on your network can't reach it. If that port is taken, set `HOST_PORT` in `.env` and use the same port in the tunnel command. Sign-in state is kept in the `ynab-mcp-data` volume. After you edit `.env`, run `docker compose up -d --force-recreate`.

## 3. Expose it over HTTPS with a tunnel

Pick one option. The address must stay the same between restarts, because Claude saves it.

**Option A: Cloudflare Tunnel** (if you have a domain on Cloudflare)

*If you already run a tunnel with a `config.yml`*, for example as a Windows service, add a rule to that file instead of creating a new tunnel. Put it above the final `http_status:404` line:

```yaml
  - hostname: ynab.yourdomain.com
    service: http://127.0.0.1:8787
```

Then run `cloudflared tunnel route dns <your tunnel name> ynab.yourdomain.com` and restart the tunnel or its service. The commands below would otherwise pick up your existing `config.yml` and act on that tunnel.

*If this is your first tunnel:*

```powershell
winget install Cloudflare.cloudflared
cloudflared tunnel login
cloudflared tunnel create ynab
cloudflared tunnel route dns ynab ynab.yourdomain.com
cloudflared tunnel run --url http://127.0.0.1:8787 ynab
```

Then set `PUBLIC_URL=https://ynab.yourdomain.com`.

**Option B: ngrok** (no domain needed)

1. Sign up at ngrok.com and claim your free static domain in the dashboard (**Domains**).
2. Run:

   ```powershell
   winget install ngrok.ngrok
   ngrok config add-authtoken <your ngrok authtoken>
   ngrok http 127.0.0.1:8787 --url=https://<your-static-domain>.ngrok-free.app
   ```

3. Set `PUBLIC_URL=https://<your-static-domain>.ngrok-free.app`.

On ngrok's free plan, you'll see a "You are about to visit" warning page the first time you sign in. Click **Visit Site**.

After setting `PUBLIC_URL`, recreate the container: `docker compose up -d --force-recreate`. To check it worked, open `https://<your address>/healthz`. It should show `{"ok":true}`.

## 4. Add it to Claude

1. In Claude, go to **Settings → Connectors → Add custom connector**.
2. Name it `YNAB` and enter the URL `https://<your address>/mcp`. Leave **Advanced settings** empty.
3. Click **Add**, then **Connect**. A "YNAB connector" sign-in page opens. Enter your `LOGIN_PASSWORD` and click **Allow access**. You'll be returned to Claude.
4. In a chat, enable YNAB in the tools menu and ask something like "How much is left in my Groceries category this month?"

On Team and Enterprise plans, an organization owner may have to allow custom connectors first.

**Optional, stricter:** instead of letting Claude register itself, set `OAUTH_CLIENT_ID` (any name) and `OAUTH_CLIENT_SECRET` (generate one with the command in step 1) in `.env`. Enter the same values under **Advanced settings** in step 2. Once connected, set `ALLOW_DYNAMIC_REGISTRATION=false` and recreate the container.

## Signing out and revoking access

To sign out every client, run `docker compose down -v`, then `docker compose up -d`, then reconnect in Claude. If you think your YNAB token has leaked, revoke it in YNAB's Developer Settings and create a new one.

## Development

```powershell
npm install
npm run dev        # runs src/ with tsx, reading .env
npm run build      # compiles to dist/
```

YNAB allows 200 API requests per hour per token.
