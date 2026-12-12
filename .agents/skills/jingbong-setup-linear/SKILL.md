---
name: jingbong-setup-linear
description: Create a Linear OAuth application and authorize Jingbong for comment-mode threads and reactions.
---

**CRITICAL: Never read `~/.jingbong/.env` or OAuth tokens in `~/.jingbong/config.json` into conversation context. Never scrape or extract secrets from web pages — let the user copy secrets into `~/.jingbong/.env` directly.**

# Setup Linear

Creates a Linear OAuth application configured for Jingbong's comment mode (`@jingbong` mentions and reactions, without Linear agent sessions) and runs `jingbong self-auth-linear`.

## Step 1: Check Existing Configuration

```bash
grep -c '^LINEAR_CLIENT_ID=.' ~/.jingbong/.env 2>/dev/null || echo "0"
jq -r '(.linearWorkspaces // {} | keys | length)' ~/.jingbong/config.json 2>/dev/null || echo "0"
```

If both counts are `>= 1`, Linear is already configured — inform the user and skip to completion.

## Step 2: Read `JINGBONG_BASE_URL`

```bash
grep '^JINGBONG_BASE_URL=' ~/.jingbong/.env | cut -d= -f2-
```

If missing, stop and run `jingbong-setup-endpoint` first.

## Step 3: Create Linear OAuth App From Manifest

Build the manifest-backed app creation URL. Note that Jingbong deliberately enables **Comment**, **Reaction**, **Inbox notifications (`AppUserNotification`)**, **PermissionChange**, and **Issue** webhooks, and leaves **Agent session events (`AgentSessionEvent`) disabled** so mentions stay ordinary comment threads.

```bash
JINGBONG_BASE_URL="<JINGBONG_BASE_URL>" \
AGENT_NAME="<AGENT_NAME>" \
AGENT_DESCRIPTION="<AGENT_DESCRIPTION>" \
node <<'NODE'
const fs = require("node:fs");

const baseUrl = process.env.JINGBONG_BASE_URL.replace(/\/+$/, "");
const agentName = process.env.AGENT_NAME || "Jingbong";
const agentDescription =
	process.env.AGENT_DESCRIPTION || "Self-hosted AI coding agent";

const manifest = {
	$schema: "https://linear.app/.well-known/oauth-app-manifest.schema.json",
	schemaVersion: "1.0.0",
	distribution: "private",
	display: {
		description: agentDescription,
	},
	developer: {
		name: "Self-hosted",
	},
	oauth: {
		client_name: agentName,
		client_uri: "https://github.com/north-shore-software/jingbong",
		redirect_uris: [`${baseUrl}/callback`],
		grant_types: ["authorization_code"],
	},
	webhook: {
		enabled: true,
		url: `${baseUrl}/linear-webhook`,
		resourceTypes: [
			"Comment",
			"Reaction",
			"AppUserNotification",
			"PermissionChange",
			"Issue",
		],
	},
};

const manifestUrl = `https://linear.app/settings/api/applications/new?manifest=${encodeURIComponent(JSON.stringify(manifest))}`;
fs.writeFileSync("/tmp/jingbong-linear-oauth-app-url.txt", `${manifestUrl}\n`);
console.log(manifestUrl);
NODE
```

*(Note: Linear rejects OAuth app names containing the word "Linear" or a URL.)*

Open the generated URL (via browser automation if available, or by handing the URL to the user):

1. Sign in to Linear if prompted.
2. Verify the pre-filled settings:
   - **Redirect callback URL:** `<JINGBONG_BASE_URL>/callback`
   - **Webhook URL:** `<JINGBONG_BASE_URL>/linear-webhook` (enabled)
   - **Event types:** Comments, Reactions, Inbox notifications, Permission changes, Issues (**Agent session events** disabled)
   - **Distribution:** private (not public)
3. Click **Create**.

**Do NOT screenshot credential pages or scrape secrets.**

## Step 4: Save Credentials to `~/.jingbong/.env`

Add empty placeholders if missing:

```bash
grep -q '^LINEAR_CLIENT_ID=' ~/.jingbong/.env 2>/dev/null || echo 'LINEAR_CLIENT_ID=' >> ~/.jingbong/.env
grep -q '^LINEAR_CLIENT_SECRET=' ~/.jingbong/.env 2>/dev/null || echo 'LINEAR_CLIENT_SECRET=' >> ~/.jingbong/.env
grep -q '^LINEAR_WEBHOOK_SECRET=' ~/.jingbong/.env 2>/dev/null || echo 'LINEAR_WEBHOOK_SECRET=' >> ~/.jingbong/.env
```

Have the user paste **Client ID**, **Client Secret**, and **Webhook Signing Secret** from the Linear app settings page into `~/.jingbong/.env` (using their editor or `read -s`).

Verify all three are non-empty:

```bash
grep -c '^LINEAR_CLIENT_ID=.' ~/.jingbong/.env
grep -c '^LINEAR_CLIENT_SECRET=.' ~/.jingbong/.env
grep -c '^LINEAR_WEBHOOK_SECRET=.' ~/.jingbong/.env
```

All three must print `1`.

## Step 5: Authorize the Workspace

Run:

```bash
jingbong self-auth-linear
```

This authorizes the app with `scope=read,write,app:mentionable&actor=app` (no `app:assignable`), so Jingbong appears in Linear's `@`-mention autocomplete without opening Linear agent sessions or appearing as an issue assignee.

Verify the workspace was saved (without printing tokens):

```bash
jq -r '.linearWorkspaces | keys[]' ~/.jingbong/config.json
```

## Completion

> ✓ Linear OAuth application created (comment-mode webhooks, no agent sessions)
> ✓ Credentials saved to `~/.jingbong/.env`
> ✓ Workspace authorized via `jingbong self-auth-linear`
