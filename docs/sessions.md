---
title: Sessions & checkouts
description: How Jingbong isolates work per thread with read-only snapshots, writable branches, ephemeral worktrees, and repository routing.
---

Jingbong models work around **sessions**, not issues. Each Linear comment thread
(and each GitHub PR) is a session that owns its own checkout, mode, and
conversation history.

## Read-only vs. writable sessions

A session's mode is fixed when it is created:

| | Read-only session | Writable session |
| --- | --- | --- |
| **Created by** | Plain `@jingbong <text>`, `cp`, `opt`, `🤔`, external GitHub PR mentions | `@jingbong build` (or a custom `mode: build` skill) |
| **Git checkout** | Detached `HEAD` at the fetched base commit (or PR head commit) | New branch `jingbong/<stem>` (or existing PR branch) |
| **Tools** | Read & search only (`Edit`, `Write`, `NotebookEdit`, `Bash` disallowed) | Read, search, edit, and shell checks (`git push` and `gh` disallowed) |
| **Sandbox & secrets** | Worktree excluded from writes; OpenCode runs `--standalone`; Codex runs `read-only` | Isolated sandbox (`bubblewrap` on Linux for OpenCode); `.env` and secret env vars stripped |
| **Setup hooks** | `.worktreeinclude` and setup scripts skipped | `.worktreeinclude` copied and setup scripts run |
| **Publishing** | Never writes to repositories | Jingbong commits, pushes, and opens/updates PRs as the GitHub App bot |

Two layers enforce read-only mode: tool permissions prevent the model from
calling mutating tools, and the runner/sandbox layer blocks writes to the
worktree.

## Snapshots and branches

### Read-only snapshots

When a read-only session starts, Jingbong fetches the latest tip of the base
branch from `origin`, records the exact commit SHA on the session, and creates a
detached worktree at that commit.

- **Follow-ups in the same thread stay pinned to that snapshot.** Replies won't
  shift under your feet if `main` moves while you're discussing.
- **A new thread takes a fresh snapshot.** If you want Jingbong to look at newer
  commits on `origin`, start a new comment thread.

### Writable branches

When `build` starts a writable session, Jingbong fetches the latest tip of the
base branch from `origin` and creates a brand-new branch named
`jingbong/<stem>` (derived from Linear's suggested branch name without its user
prefix, falling back to the issue identifier).

- **Branches are never shared between sessions.** Running `build` twice on one
  issue creates two independent branches (`-2`, `-3`, …) and two pull requests.
- **Follow-ups continue on that branch.** Mentioning `@jingbong` in the `build`
  thread or on its GitHub PR checks out the same branch, commits any new edits,
  and pushes them to the same PR.

## Concurrency and worktree lifecycle

Because every session gets its own checkout directory under
`<worktreesDir>/<ISSUE-ID>/<sessionKey>/` (with one subfolder per repository
for multi-repo issues), any number of sessions can run on the same issue at the
same time — a `cp`, two `opt` threads, a code question, and a `build` will never
interfere with each other.

- **Worktrees are disposable.** After each turn finishes, Jingbong removes the
  session's worktree directory (`git worktree remove --force` + `prune`) so
  idle threads don't accumulate disk usage.
- **Recreated on demand.** When a follow-up arrives (even after a restart),
  Jingbong recreates the worktree from the session's recorded commit (read-only)
  or branch (writable) before resuming the agent.
- **Writable branches stay intact.** Removing a worktree never deletes a
  writable `jingbong/*` branch.
- **No silent fallback.** If fetching or creating a worktree fails, Jingbong
  rolls back any worktrees created for that turn and replies with an error in
  the thread.

## Repository routing and base branches

Every new session on Linear routes the issue to one or more repositories in this
order:

1. **`[repo=<name>]` tags in the issue description** (one tag per repository).
   You can also pin a base ref per repo with **`[repo=<name>#<ref>]`** (a branch,
   tag, or commit-ish).
2. **The issue's Linear project**, matching repositories configured with that
   project name in `projectKeys`.
3. **Catch-all repositories** in the workspace that have no routing rules set.

If nothing matches, Jingbong replies listing the available repositories and
holds the request in memory. Reply `@jingbong repo <name>` (or several names)
and it adds the `[repo=…]` tag to the description, pins the repositories, and
resumes the held request. Held requests are forgotten if Jingbong restarts —
just ask again.

For each routed repository, the base branch is:

1. The `<ref>` from `[repo=<name>#<ref>]`, if present in the issue description.
2. Otherwise, the repository's configured `baseBranch` (default `main`).

## Runner selection

Sessions use whichever coding agent CLI and model your configuration selects
(via repository defaults, issue labels, or `[agent=...]` / `[model=...]`
selectors in the issue description): OpenCode, Claude Code, Codex, Gemini, or
Cursor.
