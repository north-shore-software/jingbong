---
name: jingbong-setup-endpoint
description: Configure the public HTTPS webhook endpoint for Jingbong — reverse proxy / own URL, Cloudflare Tunnel, or a local dev tunnel.
---

**CRITICAL: Never read `~/.jingbong/.env` into conversation context. Use shell commands (`grep`, `printf >>`) that do not echo secret values.**

# Setup Endpoint

Configures a public HTTPS URL so Linear and GitHub can deliver webhooks to your Jingbong server.

## Step 1: Check Existing Configuration

```bash
grep -E '^JINGBONG_BASE_URL=' ~/.jingbong/.env 2>/dev/null || echo "not set"
```

If `JINGBONG_BASE_URL` is already set, inform the user and skip to Step 4 (ensuring common settings exist).

## Step 2: Choose Endpoint Method

Ask how Jingbong will be reachable over HTTPS:

1. **Own URL / Reverse proxy** — you already have a domain pointing to this host (e.g. Caddy, nginx, Tailscale Funnel, or a VPS reverse proxy forwarding to `localhost:3456`).
2. **Cloudflare Tunnel (built-in)** — Jingbong includes a Cloudflare Tunnel client; set `CLOUDFLARE_TOKEN` and Jingbong opens the tunnel automatically on startup.
3. **External tunnel (dev/local)** — run a separate tunnel CLI such as `cloudflared` or `ngrok` pointing at `http://localhost:3456`.

## Step 3: Configure Endpoint

### Option 1: Own URL / Reverse Proxy

Ask for the public HTTPS URL (must start with `https://`, no trailing slash), then write it:

```bash
printf 'JINGBONG_BASE_URL=%s\n' "<https://jingbong.yourdomain.com>" >> ~/.jingbong/.env
```

Remind the user to proxy requests to `http://127.0.0.1:3456` (or whichever port they choose for `JINGBONG_SERVER_PORT`).

### Option 2: Cloudflare Tunnel (Built-in)

Ask the user for:
- Their tunnel hostname (e.g. `jingbong.yourdomain.com`)
- Their Cloudflare Tunnel token (secret — save without pasting into chat)

Save the token safely:

```bash
read -s -p "Paste your Cloudflare Tunnel token: " val && printf 'CLOUDFLARE_TOKEN=%s\n' "$val" >> ~/.jingbong/.env && echo " ✓ Saved"
```

Write `JINGBONG_BASE_URL`:

```bash
printf 'JINGBONG_BASE_URL=https://%s\n' "<hostname>" >> ~/.jingbong/.env
```

### Option 3: External Tunnel

Have the user start or configure their tunnel pointing at `http://localhost:3456` and provide its `https://` URL, then write:

```bash
printf 'JINGBONG_BASE_URL=%s\n' "<https://your-tunnel-url>" >> ~/.jingbong/.env
```

## Step 4: Write Common Server Settings

Add these defaults to `~/.jingbong/.env` if not already present:

```bash
grep -q '^JINGBONG_SERVER_PORT=' ~/.jingbong/.env 2>/dev/null || printf 'JINGBONG_SERVER_PORT=3456\n' >> ~/.jingbong/.env
grep -q '^LINEAR_DIRECT_WEBHOOKS=' ~/.jingbong/.env 2>/dev/null || printf 'LINEAR_DIRECT_WEBHOOKS=true\n' >> ~/.jingbong/.env
grep -q '^JINGBONG_HOST_EXTERNAL=' ~/.jingbong/.env 2>/dev/null || printf 'JINGBONG_HOST_EXTERNAL=true\n' >> ~/.jingbong/.env
```

- `LINEAR_DIRECT_WEBHOOKS=true` enables direct Linear webhook signature verification.
- `JINGBONG_HOST_EXTERNAL=true` enables direct GitHub webhook signature verification.

## Completion

> ✓ Webhook endpoint configured: `<JINGBONG_BASE_URL>`
> ✓ Server port: 3456
> ✓ Direct Linear & GitHub webhook verification enabled
