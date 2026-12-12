---
name: jingbong-setup-prerequisites
description: Check and install prerequisites for Jingbong — Node.js, git, pnpm, jq, optional gh CLI / bubblewrap, and Jingbong itself.
---

**CRITICAL: Never read `~/.jingbong/.env`, `~/.jingbong/github-app.pem`, or tokens in `~/.jingbong/config.json` into conversation context. Use shell commands that only check presence or non-secret fields.**

# Setup Prerequisites

Checks host dependencies and installs the `jingbong` binary from source.

## Step 1: Check System Dependencies

Run the checks below and report results:

```bash
node --version        # Required: Node.js >= 18
git --version         # Required
pnpm --version        # Required (can be enabled via `corepack enable`)
jq --version          # Required
gh --version          # Optional (helpful for GitHub App setup & local workflows)
```

On Linux, also check for **bubblewrap** (`bwrap`), which is used for OS-level writable sandboxing with OpenCode:

```bash
uname -s
which bwrap 2>/dev/null || echo "bwrap not installed"
```

Install commands for missing tools (ask for confirmation before installing):

| Dependency | macOS | Linux (Debian/Ubuntu) |
|---|---|---|
| Node.js 22+ | `brew install node` | `curl -fsSL https://deb.nodesource.com/setup_22.x \| sudo -E bash - && sudo apt install -y nodejs` |
| pnpm | `corepack enable` | `corepack enable` |
| jq | `brew install jq` | `sudo apt install -y jq` |
| gh | `brew install gh` | See https://github.com/cli/cli/blob/trunk/docs/install_linux.md |
| bubblewrap *(Linux)* | n/a | `sudo apt install -y bubblewrap` |

## Step 2: Install Jingbong

Jingbong is built from source. Check if `jingbong` is already on `PATH`:

```bash
which jingbong
```

If not installed, install using the installer script:

```bash
curl -fsSL https://jingbong.dev/ging_gang_gong_already.sh | sh
```

Or build from a local checkout:

```bash
git clone https://github.com/north-shore-software/jingbong.git ~/jingbong
cd ~/jingbong
corepack enable
pnpm install
pnpm build
cd server && npm link
```

Verify installation:

```bash
jingbong --version
```

## Step 3: Ensure `~/.jingbong` Exists

```bash
mkdir -p ~/.jingbong
```

If `~/.jingbong/.env` or `~/.jingbong/config.json` already exist, inform the user that existing settings will be preserved.

## Completion

Print a concise checklist of installed versions and note any optional missing tools (such as `bwrap` on Linux if using OpenCode).
