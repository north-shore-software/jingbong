---
title: Setup
description: Install Jingbong and configure Linear, GitHub App credentials, agent runners, and bubblewrap sandboxing.
---

This page covers installing Jingbong and what the host running it needs. See
[Overview](/docs/) and [Skills & commands](/docs/skills/) for how people use
Jingbong once it's running.

## Install

Install Jingbong from source (needs `git` and Node.js 18+):

```bash
curl -fsSL https://jingbong.dev/ging_gang_gong_already.sh | sh
```

This clones the repo to `~/jingbong` (set `JINGBONG_DIR` to change it), builds
it, and puts the `jingbong` command on your `PATH`.

Then open your coding agent in `~/jingbong` and run:

```text
/jingbong-setup
```

Or configure the host manually using the requirements below.

## Linear

Jingbong interacts through ordinary Linear comment threads and reactions — it
does not use Linear agent sessions.

- Authorize the Linear OAuth app with `scope=read,write,app:mentionable&actor=app`
  and **no** `app:assignable` scope (`jingbong self-auth-linear` does this). This
  makes Jingbong appear in the `@`-mention autocomplete menu without appearing
  in the issue assignee/delegate menu.
- Enable the **Comment**, **Reaction**, and **Inbox notifications**
  (`AppUserNotification`) webhooks on the OAuth app, and leave **Agent session
  events** (`AgentSessionEvent`) disabled so mentions stay ordinary comment
  threads instead of opening Linear agent sessions.

## GitHub

Writable sessions (`build` and follow-up turns on Jingbong-created PRs) commit,
push, and open pull requests as the GitHub App bot — never as a personal `gh`
user. Responding to `@jingbong` mentions on PRs uses the same GitHub App.

Configure:

- `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, and the App's private key (the
  same settings used to mint installation tokens; multi-org installations are
  supported per repository).
- `GITHUB_BOT_USERNAME`: the App's bot login without `[bot]`. Commits are
  authored as `<name>[bot]` (`<id>+<name>[bot]@users.noreply.github.com`), and
  mentions of `@<GITHUB_BOT_USERNAME>` on GitHub PRs also trigger Jingbong.
- **GitHub webhooks** (for PR mentions): subscribe your GitHub App or repository
  webhook to **Issue comments**, **Pull request review comments**, and **Pull
  request reviews**, pointing to your Jingbong endpoint. Each repository's
  `githubUrl` in `~/.jingbong/config.json` must match the repository's current
  `owner/repo`.

## Runners & sandboxing

Sessions use whichever agent CLI you configure in `~/.jingbong/config.json` (or
select via issue labels / `[agent=...]` / `[model=...]` description selectors):
**OpenCode**, **Claude Code**, **Codex**, or **Gemini**.

- **Read-only isolation:** Every read-only session (`@jingbong <text>`, `cp`,
  `opt`, `🤔`, external PR mentions) restricts tools to read/search only and
  disallows worktree writes.
  - If you use **OpenCode**, install OpenCode **v2** and put it on the service's
    `PATH`. Jingbong automatically runs OpenCode with `--standalone` for
    isolated sessions because OpenCode's background service ignores per-run
    permission rules.
  - **Codex** automatically runs with `sandbox: "read-only"` for read-only
    sessions.
- **Writable isolation:** Every writable session (`build` and writable PR
  follow-ups) strips secrets from `~/.jingbong/.env` and environment variables
  matching `TOKEN`, `SECRET`, `PASSWORD`, `PRIVATE`, `API_KEY`, or `CREDENTIAL`,
  and disallows `git push` and `gh` inside the agent so only Jingbong publishes
  changes.
  - On Linux with OpenCode, install
    [bubblewrap](https://github.com/containers/bubblewrap)
    (`apt install bubblewrap`). Inside the sandbox, writes are restricted to the
    session worktree, its git metadata directories, the OpenCode state root, and
    any configured `sandbox.writablePaths`, while `~/.jingbong` and credential
    files in `$HOME` are hidden.

## Settings

| Variable | Default | Purpose |
| --- | --- | --- |
| `JINGBONG_COMMENT_HANDLE` | `jingbong` | The `@handle` people mention on Linear and GitHub. |
| `JINGBONG_SKILLS_DIR` | `~/.jingbong/skills` | Directory for custom skills or overrides of bundled skills (`cp`, `opt`, `build`). |
| `JINGBONG_WORKTREES_DIR` | `~/.jingbong/worktrees` | Base directory for ephemeral session worktrees. |
| `JINGBONG_REPOS_DIR` | `~/.jingbong/repos` | Base directory for cloned repositories. |
| `GITHUB_BOT_USERNAME` | *(required for writable sessions)* | GitHub App bot username (without `[bot]`). |

The bundled skills (`cp`, `opt`, `build`) live in
`packages/edge-worker/comment-skills/`.

## Files Jingbong writes

| Path | What it is |
| --- | --- |
| `~/.jingbong/config.json` | Workspace, repository, runner, and sandbox configuration. |
| `~/.jingbong/.env` | Credentials and environment variables (stripped from writable sandboxes). |
| `~/.jingbong/worktrees/<ISSUE-ID>/<sessionKey>/` | Ephemeral session worktree (or parent folder with `/<repoName>/` subfolders for multi-repo sessions). Removed after each run and recreated from the recorded commit or branch on follow-up. |
| `~/.jingbong/state/edge-worker-state.json` | Persisted sessions, recorded checkouts, Linear thread → session and GitHub PR → session mappings, and repository routing cache. |
| `~/.jingbong/state/opt-reactions.json` | Comments that `🤔` has already run `opt` for. Delete an entry to allow a rerun. |
| `~/.jingbong/skills/<name>/SKILL.md` | Optional local custom skills or overrides of bundled skills. |
