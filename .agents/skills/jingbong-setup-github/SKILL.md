---
name: jingbong-setup-github
description: Configure a GitHub App (for bot commits/PRs and PR @mentions) and optional gh CLI / git identity for Jingbong.
---

**CRITICAL: Never read `~/.jingbong/.env` or `~/.jingbong/github-app.pem` into conversation context. Handle all secret values exclusively via shell commands without echoing them.**

# Setup GitHub

Writable Jingbong sessions (`build` and writable PR follow-ups) commit, push, and open pull requests as a **GitHub App bot** — never as a personal `gh` user. Responding to `@jingbong` mentions on GitHub PRs uses the same GitHub App.

---

## Step 1: Check Existing GitHub App Config

```bash
grep -c '^GITHUB_WEBHOOK_SECRET=.' ~/.jingbong/.env 2>/dev/null || echo "0"
grep -c '^GITHUB_APP_ID=.' ~/.jingbong/.env 2>/dev/null || echo "0"
grep -c '^GITHUB_APP_INSTALLATION_ID=.' ~/.jingbong/.env 2>/dev/null || echo "0"
grep -c '^GITHUB_BOT_USERNAME=.' ~/.jingbong/.env 2>/dev/null || echo "0"
test -f ~/.jingbong/github-app.pem && echo "PEM exists" || echo "PEM missing"
```

If all five checks pass, inform the user and skip to Step 8 (optional `gh` CLI check).

## Step 2: Collect Inputs

Read `JINGBONG_BASE_URL`:

```bash
grep '^JINGBONG_BASE_URL=' ~/.jingbong/.env | cut -d= -f2-
```

If unset, stop and run `jingbong-setup-endpoint` first.

Ask the user:
1. **GitHub App name** (default: `AGENT_NAME` from Step 0).
   - *Tip:* GitHub PR comment `@`-mention autocomplete only suggests GitHub user accounts, not App bots. Typing `@<GITHUB_BOT_USERNAME>` manually always works; if the user wants autocomplete, they can optionally create a matching GitHub user account and add it as a collaborator.
2. **Owner:** Personal account (`https://github.com/settings/apps/new`) or Organization (`https://github.com/organizations/<ORG>/settings/apps/new`).
3. **Homepage URL:** e.g. `https://github.com/<org>` or company URL.

## Step 3: Create GitHub App via Manifest

Serve a temporary HTML form that POSTs the manifest JSON to GitHub's app creation URL:

```bash
CREATION_URL="<https://github.com/settings/apps/new or org URL>"
AGENT_NAME="<AGENT_NAME>"
HOMEPAGE_URL="<HOMEPAGE_URL>"
JINGBONG_BASE_URL="$(grep '^JINGBONG_BASE_URL=' ~/.jingbong/.env | cut -d= -f2- | sed 's:/*$::')"

node -e '
const fs = require("node:fs");
const manifest = {
  name: process.env.AGENT_NAME || "Jingbong",
  url: process.env.HOMEPAGE_URL || "https://github.com/north-shore-software/jingbong",
  redirect_url: "http://localhost:8976",
  hook_attributes: {
    url: `${process.env.JINGBONG_BASE_URL}/github-webhook`,
    active: true,
  },
  public: false,
  default_permissions: {
    contents: "write",
    issues: "write",
    pull_requests: "write",
    repository_hooks: "write",
  },
  default_events: [
    "issue_comment",
    "pull_request_review",
    "pull_request_review_comment",
    "repository",
  ],
};
const escaped = JSON.stringify(manifest).replace(/"/g, "&quot;");
fs.writeFileSync("/tmp/github-app-manifest.html", `<form method="post" action="${process.env.CREATION_URL}">
  <input type="hidden" name="manifest" value="${escaped}">
  <p>Click to create the GitHub App:</p>
  <button type="submit" style="font-size:18px;padding:12px 24px;">Create GitHub App</button>
</form>\n`);
'

python3 -m http.server 8976 --directory /tmp &
HTTP_SERVER_PID=$!
echo "Open http://localhost:8976/github-app-manifest.html"
```

Guide the user (or use browser automation if available):
1. Open `http://localhost:8976/github-app-manifest.html` and click **Create GitHub App**.
2. Review permissions on GitHub and click **Create GitHub App**.
3. Copy the `code` query parameter from the redirect URL (`http://localhost:8976/?code=...`).

Stop the temporary HTTP server once the code is captured:

```bash
kill "$HTTP_SERVER_PID" 2>/dev/null || true
rm -f /tmp/github-app-manifest.html
```

## Step 4: Exchange Code and Save Credentials

The `/app-manifests/<CODE>/conversions` endpoint is **one-time-use**. Call it once and write secrets directly to `~/.jingbong/.env` and `~/.jingbong/github-app.pem`:

```bash
CODE="<CODE>"
mkdir -p ~/.jingbong

curl -fsSL -X POST \
  -H "Accept: application/vnd.github+json" \
  "https://api.github.com/app-manifests/${CODE}/conversions" \
  -o /tmp/github-app-response.json

GITHUB_APP_ID=$(jq -r '.id' /tmp/github-app-response.json)
GITHUB_APP_SLUG=$(jq -r '.slug' /tmp/github-app-response.json)
GITHUB_WEBHOOK_SECRET=$(jq -r '.webhook_secret' /tmp/github-app-response.json)
jq -r '.pem' /tmp/github-app-response.json > ~/.jingbong/github-app.pem
chmod 600 ~/.jingbong/github-app.pem
rm -f /tmp/github-app-response.json

printf 'GITHUB_WEBHOOK_SECRET=%s\n' "$GITHUB_WEBHOOK_SECRET" >> ~/.jingbong/.env
printf 'GITHUB_APP_ID=%s\n' "$GITHUB_APP_ID" >> ~/.jingbong/.env
printf 'GITHUB_BOT_USERNAME=%s\n' "$GITHUB_APP_SLUG" >> ~/.jingbong/.env
grep -q '^JINGBONG_HOST_EXTERNAL=' ~/.jingbong/.env 2>/dev/null || printf 'JINGBONG_HOST_EXTERNAL=true\n' >> ~/.jingbong/.env

echo "Saved GitHub App: ${GITHUB_APP_SLUG} (ID: ${GITHUB_APP_ID})"
```

## Step 5: Install App and Capture Installation ID

Tell the user to install the app on their repositories:

> Open `https://github.com/apps/<GITHUB_APP_SLUG>/installations/new`, select the repositories Jingbong should access, and click **Install**.

Once installed, query the installation ID using a short-lived App JWT:

```bash
GITHUB_APP_ID=$(grep '^GITHUB_APP_ID=' ~/.jingbong/.env | cut -d= -f2-)

GITHUB_APP_JWT=$(GITHUB_APP_ID="$GITHUB_APP_ID" node -e '
const crypto = require("node:crypto");
const fs = require("node:fs");
const key = fs.readFileSync(`${process.env.HOME}/.jingbong/github-app.pem`, "utf8");
const now = Math.floor(Date.now() / 1000);
const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
const payload = Buffer.from(JSON.stringify({ iat: now - 60, exp: now + 600, iss: process.env.GITHUB_APP_ID })).toString("base64url");
const sig = crypto.createSign("RSA-SHA256").update(`${header}.${payload}`).sign(key, "base64url");
console.log(`${header}.${payload}.${sig}`);
')

curl -fsSL \
  -H "Authorization: Bearer $GITHUB_APP_JWT" \
  -H "Accept: application/vnd.github+json" \
  https://api.github.com/app/installations \
  | jq '.[] | {id, account: .account.login}'
```

If multiple installations are returned, ask which one to use, then save:

```bash
printf 'GITHUB_APP_INSTALLATION_ID=%s\n' "<INSTALLATION_ID>" >> ~/.jingbong/.env
```

## Step 6: Verify

```bash
grep -c '^GITHUB_WEBHOOK_SECRET=.' ~/.jingbong/.env
grep -c '^GITHUB_APP_ID=.' ~/.jingbong/.env
grep -c '^GITHUB_APP_INSTALLATION_ID=.' ~/.jingbong/.env
grep -c '^GITHUB_BOT_USERNAME=.' ~/.jingbong/.env
test -f ~/.jingbong/github-app.pem && echo "PEM exists" || echo "PEM missing"
```

## Step 7: Optional Local `gh` CLI Check

If the user plans to clone private repos via HTTPS during `jingbong self-add-repo`, check `gh auth status` (or SSH keys via `ssh -T git@github.com`) so `git clone` can authenticate.

## Completion

> ✓ GitHub App created and installed (`@<GITHUB_BOT_USERNAME>`)
> ✓ App credentials saved to `~/.jingbong/.env` and `~/.jingbong/github-app.pem`
> ✓ Writable sessions will commit/PR as the GitHub App bot and respond to PR `@<GITHUB_BOT_USERNAME>` mentions
