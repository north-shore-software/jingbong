---
name: jingbong-setup-repository
description: Add one or more Git repositories to Jingbong configuration so it can process Linear issues and GitHub PRs for those repos.
---

**CRITICAL: Never dump the full contents of `~/.jingbong/config.json` (which contains OAuth tokens) or `~/.jingbong/.env` into conversation context. Use `jq` to inspect only non-secret repository fields.**

# Setup Repository

Clones and registers Git repositories in `~/.jingbong/config.json`.

## Step 1: Check Existing Repositories

List currently configured repositories (non-secret fields only):

```bash
jq -r '.repositories[]? | "\(.name) | branch=\(.baseBranch) | path=\(.repositoryPath) | github=\(.githubUrl // "unset")"' ~/.jingbong/config.json 2>/dev/null || echo "No repositories configured yet"
```

Inform the user which repositories are already configured.

## Step 2: Add a Repository

Ask the user for:
- **Git clone URL** (e.g. `https://github.com/yourorg/yourrepo.git` or `git@github.com:yourorg/yourrepo.git`)
- **Optional:** base branch (`-b <branch>`, auto-detected if omitted) and routing labels (`-l label1,label2`)

Run:

```bash
jingbong self-add-repo <url>
```

If multiple Linear workspaces are configured, pass the workspace display name as the second argument:

```bash
jingbong self-add-repo <url> "<workspace name>"
```

This clones the repository into `~/.jingbong/repos/` and adds it to `~/.jingbong/config.json`.

Verify the repository was added (non-secret fields only):

```bash
jq -r '.repositories[]? | "\(.name) | branch=\(.baseBranch) | github=\(.githubUrl // "unset")"' ~/.jingbong/config.json
```

If GitHub PR mentions are enabled, confirm `githubUrl` matches the repo's current `owner/repo`.

## Step 3: Add More?

Ask if the user wants to add another repository. Repeat Step 2 until done.

## Completion

> ✓ Repository added: `<repo-name>` (`<baseBranch>`)
