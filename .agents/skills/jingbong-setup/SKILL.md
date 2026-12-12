---
name: jingbong-setup
description: Set up Jingbong end-to-end — install prerequisites, configure an agent runner (OpenCode, Claude Code, or Codex), set up a webhook endpoint, create Linear/GitHub integrations, add repositories, and launch.
---

# Jingbong Setup

End-to-end setup for self-hosted **Jingbong**. This orchestrator walks through installing Jingbong, configuring your preferred coding-agent runner (**OpenCode**, **Claude Code**, or **Codex**), exposing a webhook endpoint, connecting Linear and/or GitHub, adding repositories, and starting the background service.

## CRITICAL Rules

### Never Read or Write Secrets Directly

**FORBIDDEN:** Do NOT read `~/.jingbong/.env`, `~/.jingbong/github-app.pem`, or full `~/.jingbong/config.json` (which holds OAuth tokens) into conversation context. All checks on secret-bearing files MUST go through shell commands (`grep -c`, `jq` projecting only non-secret fields, `printf >> ...`) that never print secret values to stdout.

### Browser Automation (Optional)

Some steps create OAuth or GitHub apps in a web UI. Use whichever approach works best in your current environment, in order of preference:

1. **Built-in browser tool** — if your current coding agent has a browser automation tool/MCP available, use it (never screenshot or extract secrets from credential pages).
2. **`agent-browser` CLI** — if installed (`which agent-browser`), you can launch an isolated Chrome instance with `--remote-debugging-port=<port> --user-data-dir="$HOME/.jingbong/chrome-profile"` and connect with `agent-browser connect <port>`. Pause for the user to sign in, and close the browser when done.
3. **Guided manual steps** — give the user the manifest URL and step-by-step instructions. Always available as a fallback in every sub-skill.

## How This Works

Run each sub-skill in order, skipping any step that is already complete. Re-running `/jingbong-setup` later is safe.

| Step | Sub-skill | File (sibling directory to this skill) |
|------|-----------|----------------------------------------|
| 1 | Prerequisites | `jingbong-setup-prerequisites/SKILL.md` |
| 2 | Runner & Auth | `jingbong-setup-runner/SKILL.md` |
| 3 | Webhook Endpoint | `jingbong-setup-endpoint/SKILL.md` |
| 4 | Linear *(if selected)* | `jingbong-setup-linear/SKILL.md` |
| 5 | GitHub *(if selected)* | `jingbong-setup-github/SKILL.md` |
| 6 | Repositories | `jingbong-setup-repository/SKILL.md` |
| 7 | Launch | `jingbong-setup-launch/SKILL.md` |

Read each sub-skill's `SKILL.md` (relative to this file's parent directory, e.g. `.agents/skills/<sub-skill>/SKILL.md`) and follow its instructions.

---

## Step 0: Identity & Surfaces

Collect preferences from the user before running sub-skills:

1. **Agent name & description** (used in Linear/GitHub app listings):
   - Name (default: `Jingbong`) → `AGENT_NAME`
   - Short description (default: `Self-hosted AI coding agent`) → `AGENT_DESCRIPTION`
2. **Surfaces** (select one or both):
   - **Linear** — `@jingbong` comment threads and reactions on issues
   - **GitHub** — GitHub App bot for PR comments/reviews and writable `build` sessions (commits/PRs)
3. **Default runner**:
   - **OpenCode** (`opencode`)
   - **Claude Code** (`claude`)
   - **Codex** (`codex`)

---

## Step 1: Prerequisites

Read and follow `jingbong-setup-prerequisites/SKILL.md`.

## Step 2: Runner & Auth

Read and follow `jingbong-setup-runner/SKILL.md`, passing the chosen default runner from Step 0.

## Step 3: Webhook Endpoint

Read and follow `jingbong-setup-endpoint/SKILL.md`.

## Step 4: Linear (if selected)

Only if the user selected Linear in Step 0: read and follow `jingbong-setup-linear/SKILL.md`.

## Step 5: GitHub (if selected)

Only if the user selected GitHub in Step 0 (or plans to use writable `build` sessions that open PRs): read and follow `jingbong-setup-github/SKILL.md`.

## Step 6: Add Repositories

Read and follow `jingbong-setup-repository/SKILL.md`.

## Step 7: Launch

Read and follow `jingbong-setup-launch/SKILL.md`.

---

## Design Principles

1. **Skip-if-done** — Every sub-skill checks existing configuration first so re-running is safe.
2. **Secrets never enter chat** — Credentials are entered by the user via clipboard-to-env commands, `read -s`, or an external editor.
3. **Runner-agnostic** — Works with OpenCode, Claude Code, or Codex, and does not assume a specific host agent CLI.
