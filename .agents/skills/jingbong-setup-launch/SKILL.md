---
name: jingbong-setup-launch
description: Summarize the Jingbong setup, configure background persistence, verify sandbox CA trust, and launch Jingbong.
---

**CRITICAL: Never print `~/.jingbong/.env` or OAuth tokens from `~/.jingbong/config.json` into conversation context. Check only presence counts and non-secret fields.**

# Setup Launch

Summarizes the completed configuration, sets up background persistence, checks sandbox CA trust if enabled, and verifies Jingbong is running.

## Step 1: Gather Configuration Status

Run read-only, secret-safe checks:

```bash
echo "Endpoint: $(grep '^JINGBONG_BASE_URL=' ~/.jingbong/.env 2>/dev/null | cut -d= -f2-)"
echo "Default runner: $(jq -r '.defaultRunner // "claude (default)"' ~/.jingbong/config.json 2>/dev/null)"
echo "Linear env keys: $(grep -c -E '^LINEAR_(CLIENT_ID|CLIENT_SECRET|WEBHOOK_SECRET)=.' ~/.jingbong/.env 2>/dev/null || echo 0)/3"
echo "Linear workspaces: $(jq -r '(.linearWorkspaces // {} | keys | length)' ~/.jingbong/config.json 2>/dev/null || echo 0)"
echo "GitHub App ID set: $(grep -c '^GITHUB_APP_ID=.' ~/.jingbong/.env 2>/dev/null || echo 0)"
echo "GitHub bot handle: $(grep '^GITHUB_BOT_USERNAME=' ~/.jingbong/.env 2>/dev/null | cut -d= -f2-)"
echo "Cloudflare tunnel: $(grep -c '^CLOUDFLARE_TOKEN=.' ~/.jingbong/.env 2>/dev/null || echo 0)"
echo "Repositories:"
jq -r '.repositories[]? | "  • \(.name) (\(.baseBranch))"' ~/.jingbong/config.json 2>/dev/null
```

## Step 2: Print Summary

Display a concise summary showing endpoint, default runner, Linear status, GitHub App status, and configured repositories.

## Step 3: Start Jingbong (and Persistence)

Ask the user how they want to run Jingbong:

1. **systemd (Linux)** — native OS service (`systemctl`), starts on boot.
2. **pm2** — Node.js process manager (macOS or Linux), auto-restarts on crash.
3. **Foreground** — run `jingbong` directly in a terminal for testing.

### Option 1: systemd (Linux)

```bash
JINGBONG_BIN=$(which jingbong)
JINGBONG_USER=$(whoami)

sudo tee /etc/systemd/system/jingbong.service > /dev/null << EOF
[Unit]
Description=Jingbong Coding Agent
After=network.target

[Service]
Type=simple
User=$JINGBONG_USER
EnvironmentFile=$HOME/.jingbong/.env
ExecStart=$JINGBONG_BIN
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now jingbong
```

Useful commands: `sudo systemctl status jingbong`, `sudo journalctl -u jingbong -f`, `sudo systemctl restart jingbong`.

### Option 2: pm2

```bash
which pm2 || npm install -g pm2
pm2 start jingbong --name jingbong
pm2 save
pm2 startup
```

Run the startup command printed by `pm2 startup` if the user wants launch-on-boot.

Useful commands: `pm2 logs jingbong`, `pm2 restart jingbong`, `pm2 stop jingbong`.

### Option 3: Foreground

```bash
jingbong
```

## Step 4: Sandbox CA Certificate Trust (only if `sandbox.enabled` is true)

Check whether sandbox mode is enabled:

```bash
jq -r '.sandbox.enabled // false' ~/.jingbong/config.json 2>/dev/null
```

If `true`, check system CA trust (note: the cert is generated on first start at `~/.jingbong/certs/jingbong-egress-ca.pem`):

- **macOS:**
  ```bash
  security find-certificate -c "Jingbong Egress Proxy CA" /Library/Keychains/System.keychain 2>&1
  ```
  If missing, offer to trust it:
  ```bash
  sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ~/.jingbong/certs/jingbong-egress-ca.pem
  ```
- **Linux:**
  ```bash
  test -f /usr/local/share/ca-certificates/jingbong-egress-ca.crt && echo "trusted" || echo "not trusted"
  ```
  If missing, offer to trust it:
  ```bash
  sudo cp ~/.jingbong/certs/jingbong-egress-ca.pem /usr/local/share/ca-certificates/jingbong-egress-ca.crt && sudo update-ca-certificates
  ```

If trusted system-wide, offer to set `sandbox.systemWideCert: true` in `~/.jingbong/config.json`.

## Step 5: Verify Running

```bash
PORT=$(grep '^JINGBONG_SERVER_PORT=' ~/.jingbong/.env 2>/dev/null | cut -d= -f2-)
curl -fsSL "http://127.0.0.1:${PORT:-3456}/status"
```

Should return `{"status":"idle"}`.

## Completion

> ✓ Jingbong is running.
> Test it by mentioning `@jingbong` in a Linear issue comment (e.g. `@jingbong summarize this issue` or `@jingbong cp`) or on a GitHub PR comment!
