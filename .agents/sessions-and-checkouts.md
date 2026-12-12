# Sessions and checkouts

Status: design agreed (2026-11-18, open questions resolved 2026-12-11). Phases 1–5 implemented.

## 1. Motivation and the shift

Jingbong inherited Cyrus's model: **one agent works an issue**. The issue is
delegated, the agent gets one worktree on one branch named after the issue,
every session on that issue shares it, and the worktree is deleted when the
issue reaches Done or Canceled.

Comment mode doesn't work like that. Several people start several threads on
the same issue: a checkpoint, two option requests, a question, a build. They
run at the same time and want different things from the code. Under the
inherited model they share one worktree and branch, overwrite each other,
start from whatever the last session left behind, and are only cleaned up if
someone closes the issue (which comment mode never does).

Comment mode was built beside the session system rather than inside it, which
is why there are two systems:

- Plain `@jingbong <text>` mentions are sessions (`cmt_<issueId>_<rootCommentId>`),
  reached through fake `AgentSessionCreated` / `Prompted` webhooks, with their
  differences keyed off the `cmt_` ID prefix.
- Readonly skills (`cp`, `opt`, 🤔) and `build` don't use sessions at all.
  They have their own checkouts, runner calls, reply posting and repository
  hold queue, and get none of the session features (stop, persistence,
  follow-ups, reply header).

The skills went their own way mainly because sessions couldn't give them a
fresh, isolated, read-only checkout. This design fixes that at the root.

**The shift: the session is the unit of work, not the issue.** A session owns
its checkout. The issue owns nothing. Once sessions can be read-only or
writable, each with its own checkout, skills become sessions that run a skill,
comment mode stops being a separate system, and GitHub PR interactions share
the same session model.

## 2. Product and spec decisions

### Triggers

- Jingbong only runs when explicitly `@mentioned` (plus `✅`/`🤔` reactions and
  answers to its own questions on Linear).
- On GitHub PRs, Jingbong only runs when `@mentioned` — never unprompted on
  ordinary PR comments or reviews.

### Sessions

- One comment thread is one session. Replies in the thread continue it.
- A session is either **read-only** or **writable**. The mode is fixed when
  the session is created.
- Plain `@jingbong <text>` is **read-only** everywhere (both Linear comments
  and external GitHub PRs).
- Only skills that explicitly declare they are write skills create a writable
  session (currently `build`; PR write skills may be added later).
- Runner selection follows the normal config (repo/label/selector defaults),
  not a hardcoded runner.

### Read-only sessions

- Run against the base branch's current tip ("HEAD"): fetched fresh from
  `origin` when the session is created (or the PR's head branch tip on an
  external GitHub PR).
- The commit is recorded on the session. **Replies in the same thread use the
  same snapshot.** A new thread (a new session) takes a new snapshot.
- Nothing is written to the repositories. Any number of read-only sessions can
  run at once on the same issue.
- Repository setup scripts are skipped for read-only sessions.

### Writable sessions

- When created for a new change (e.g. `build`): fetch the base branch, then
  create a **new branch** from its current tip.
  - Branch naming follows the `build` skill: `jingbong/<stem>`, where the stem
    is Linear's suggested branch name without its user prefix (falling back to
    the issue identifier), with `-2`, `-3`, … when the name is taken locally or
    on the remote. Keeping the issue identifier in the name lets Linear's
    GitHub integration link the PR to the issue.
- When created against an existing PR branch (e.g. a future PR write skill on
  an external PR): fetch and check out that existing remote branch.
- Follow-ups in the thread (or `@mentions` on a Jingbong-created PR) continue
  on that branch.
- **Branches are never shared between sessions.** Two `build` sessions on one
  issue get two branches (and, in the end, two PRs).
- **Isolation boundary:** Every writable session — both `build` on Linear and
  writable PR turns on GitHub — uses the same boundary: the agent only edits
  and tests inside a bubblewrap sandbox with secrets stripped and no `git push`
  or `gh`; Jingbong itself commits, pushes, and opens/updates PRs as the GitHub
  App bot on completion.

### GitHub PR sessions

- **Jingbong-created PRs:** When `build` opens a PR, record
  `owner/repo#prNumber -> sessionId`. Mentioning `@jingbong` on that PR looks
  up and resumes the same writable session on the PR's branch (syncing from
  `origin/<branch>` if needed), commits/pushes changes as the GitHub App, and
  replies on the GitHub PR comment/review thread.
- **External PRs:** Mentioning `@jingbong` on a PR Jingbong wasn't involved
  with creates a new session based on the PR's branch — read-only by default,
  or writable if a write skill is invoked. Subsequent mentions on that PR
  resume that session.

### Base branch

- An explicit `[repo=name#ref]` in the description still sets the base.
- Otherwise the base is `repo.baseBranch`.
- **Graphite blocked-by stacking and parent-issue base resolution are
  removed.** Both assume one branch per issue, which no longer exists.

### Legacy Linear agent-sessions

- **Dropped.** Jingbong does not authorize `app:mentionable` /
  `app:assignable`; all Linear work goes through comment mode. Removing the
  Linear agent-session handlers and `cmt_` prefix hacks lets the codebase
  converge on a single session and checkout model.

### Lifetimes

- A session's worktree is disposable: it can be removed after a run and
  recreated from the recorded commit or branch on the next reply.
- A writable session's branch is kept as long as it has a PR or unpushed
  commits. Automated sweeping of abandoned writable branches is deferred.
- Issue status no longer decides when checkouts go away (terminal-state
  worktree deletion remains only as a backstop).

### Skills (Phases 3–4)

- A skill becomes a session that invokes the skill as soon as it starts. The
  skill's frontmatter picks the mode (`mode: readonly` → read-only,
  `mode: build` → writable).
- The run ends when the skill finishes. The thread stays resumable.

## 3. Technical design

### 3.1 Where things stand

- `EdgeWorker.createJingbongAgentSession` (`packages/edge-worker/src/EdgeWorker.ts`)
  calls `config.handlers.createWorkspace` (the CLI's handler in
  `server/src/services/WorkerService.ts`), which calls
  `GitService.createGitWorktree`.
- `GitService.createSingleRepoWorktree` names the branch after the issue,
  resolves the base, **reuses** any existing worktree at
  `<workspaceBaseDir>/<ISSUE-ID>` or any worktree that has the branch checked
  out, otherwise fetches and runs `git worktree add`. On any error it falls
  back to an empty directory with `isGitWorktree: false`.
- Layout: 1 repo → the worktree is the workspace; N repos → a parent folder
  with one worktree per repo, named after the repo (`workspace.repoPaths`).
- Cleanup: `handleIssueTerminalState` (issue Done, Canceled, or Deleted) calls
  `GitService.deleteWorktree(<ISSUE-ID>)` under
  `getDefaultWorktreesDir(jingbongHome)`.
- Sessions are persisted whole by `AgentSessionManager.serializeState` (minus
  the runner), so new fields on `JingbongAgentSession` survive restarts.
- Tools: `ToolPermissionResolver.buildAllowedTools` / `buildDisallowedTools`.
  Sandbox write paths: `RunnerConfigBuilder` (`allowWrite: [workspace.path, …]`).
- OpenCode ignores per-run permission rules unless run with `--standalone`
  (`OpenCodeRunnerConfig.standalone`). Readonly skills set it today; sessions
  don't.
- GitHub webhooks already have transport and reply helpers in
  `packages/github-event-transport` (`GitHubEventTransport`,
  `GitHubCommentService`, `GitHubAppTokenProvider`), but `handleGitHubWebhook`
  currently creates a throwaway `github-<deliveryId>` session per comment using
  `createGitWorktree`.

### 3.2 Checkout on the session

Add a field to `JingbongAgentSession` (`packages/core/src/JingbongAgentSession.ts`)
recording what the session is checked out at, per repository:

```ts
type SessionCheckout =
	| { mode: "readonly"; repos: Record<string, { baseBranch: string; commit: string }> }
	| { mode: "writable"; repos: Record<string, { baseBranch: string; branch: string; startCommit: string }> };
```

This is the durable state. `workspace` (path, `repoPaths`) stays, but becomes
a cache of the checkout that can be rebuilt.

### 3.3 Workspace creation

Add a session-scoped path to `GitService`:

```ts
createSessionCheckout(input: {
	sessionKey: string;            // short, filesystem-safe, unique per session
	issue: Issue;
	repositories: RepositoryConfig[];
	mode: "readonly" | "writable";
	baseBranchOverrides?: Map<string, string>;
	branchOverrides?: Map<string, string>; // optional existing remote branch per repo (for external PRs)
	existing?: SessionCheckout;            // set when recreating for a follow-up
	workspaceBaseDir?: string;
	globalSetupScript?: string;
	onRepoSetupHookEvent?: RepoSetupHookEventHandler;
}): Promise<{ workspace: Workspace; checkout: SessionCheckout }>;
```

For each repository:

1. **Base:** the `[repo=…#ref]` override, otherwise `repo.baseBranch`.
2. **New session:**
   - Read-only: `git fetch origin <base>`, `rev-parse FETCH_HEAD`, then
     `git worktree add --detach <path> <commit>`.
   - Writable (new branch): `git fetch origin <base>`, `rev-parse FETCH_HEAD`,
     pick a unique `jingbong/<stem>` branch name (checking local branches,
     `ls-remote`, and an in-process set of in-flight names), then
     `git worktree add -b <branch> <path> <commit>`.
   - Writable (existing remote branch via `branchOverrides`):
     `git fetch origin <branch>`, `rev-parse FETCH_HEAD`, then
     `git worktree add -B <branch> <path> <commit>` (recording `baseBranch`
     from step 1 and `branch` from the override).
3. **Follow-up** (`existing` set): if the worktree is still on disk, use it.
   Otherwise recreate it: read-only at the recorded `commit` (detached);
   writable by checking out the recorded `branch`. Never fetch or move the
   base for an existing session (PR branch fast-forward syncing before a
   GitHub PR resume is handled explicitly in Phase 5).
4. Copy `.worktreeinclude` files and run setup scripts as today for writable
   sessions. Skip both for read-only sessions.
5. **No empty-directory fallback.** If a checkout fails, roll back any
   worktrees/branches created earlier in the same call and throw so the session
   fails with an error reply in the thread.

Layout: keep today's 1-repo vs N-repo shapes so prompts and runner `cwd`
handling don't change. Paths go **under the issue folder**:

```
<worktreesDir>/<ISSUE-ID>/<sessionKey>/            # 1 repo: this is the worktree
<worktreesDir>/<ISSUE-ID>/<sessionKey>/<repoName>/ # N repos
```

Nesting under `<ISSUE-ID>` keeps the existing terminal-state cleanup working as
a backstop (`findWorktreesUnderPath` recurses up to depth 2 so it finds both
1-repo and N-repo nested session worktrees). `sessionKey` is short and
filesystem-safe (e.g. derived from the root comment ID or request ID).

Remove `determineBaseBranch`'s graphite and parent-issue branches, together
with `hasGraphiteLabel`, `GitService.fetchBlockingIssues`, and the `graphite` /
`graphite-orchestrator` label-prompt plumbing that only feeds them. Leave the
commit-ish override and default.

### 3.4 Wiring into session creation

- Drop Linear agent-session delegation/prompt handlers (`AgentSessionCreated`,
  `AgentSessionPrompted`, `issueUnassignedFromYou`, etc.).
- Give session creation an internal `startSession(request)` /
  `promptSession(request)` API carrying the session mode, replacing the fake
  webhooks and `isCommentSessionId` checks in `EdgeWorker`.
- Call `createSessionCheckout` and store `checkout` on `JingbongAgentSession`.
- When a prompt arrives for an existing session whose worktree is gone (removed
  after a run, or after a restart), recreate it from `checkout` before resuming
  the runner.
- Move comment-thread reply posting out of `LinearIssueTrackerService`'s
  `cmt_` prefix check into a `CommentThreadActivitySink` implementing
  `IActivitySink` (`packages/edge-worker/src/sinks/`), set per session through
  `AgentSessionManager.setActivitySink`.

### 3.5 Enforcing read-only

Two layers, both required:

- **Tools:** read-only sessions get `getReadOnlyTools()`
  (`packages/claude-runner/src/config.ts`) plus `Glob` / `Grep`, with `Edit`,
  `Write`, `NotebookEdit` and `Bash` disallowed. This is decided in
  `ToolPermissionResolver` from the session mode.
- **Runtime:** in `RunnerConfigBuilder`, the worktree is not in `allowWrite`
  for read-only sessions (only scratch/state dirs the runner needs). For
  OpenCode, set `standalone: true` so the permission rules actually apply.

### 3.6 Cleanup

- After each run of a session, remove its worktree (`removeSessionWorktree`:
  `git worktree remove --force`, delete the session directory, then
  `git worktree prune`). The next reply recreates it.
- Writable branches are not deleted by this. Automated sweeping of abandoned
  branches (no PR and no unpushed commits) is deferred.
- The issue terminal-state cleanup stays as a backstop.

### 3.7 Phases

1. **Checkout model.** `SessionCheckout`, `createSessionCheckout` (readonly,
   writable new branch, writable existing branch) and `removeSessionWorktree`,
   removal of graphite/parent base resolution, no empty-dir fallback. Real-git
   unit tests on `GitService` against temporary repos with bare remotes.
2. **Drop Linear agent-sessions & wire read-only comment sessions.** Remove
   Linear agent-session handlers and `cmt_` prefix hacks; internal
   `startSession` / `promptSession` API; `CommentThreadActivitySink`;
   read-only tool and sandbox enforcement (configured runner, OpenCode
   `standalone: true`); recreate-on-follow-up and remove-after-run.
3. **Readonly skills as sessions.** `cp`, `opt` and 🤔 start read-only
   sessions that invoke the skill. Needs: per-request session IDs plus a
   persisted `rootCommentId -> sessionId` map (so `thread: new` and 🤔 threads
   become resumable once their first reply is posted, and skills invoked inside
   an existing thread don't hijack that thread's session), output shaping
   (`<<<reply>>>` splitting, new thread, open-question threads) in the sink,
   and the skills' issue-thread prompt (`formatIssueThread`). Delete
   `runReadonlySkill`.
4. **`build` as a writable session.** Generalize `build`'s bubblewrap sandbox,
   secret stripping, no `git push` / `gh` for the agent, private-repo mention
   scrubbing, and GitHub App commit/push/PR step into the writable session
   profile and on-complete hook, without weakening `build`'s current isolation.
   Persist `owner/repo#prNumber -> sessionId` when PRs are opened.
5. **GitHub PR sessions & cleanup.** Keep `jingbong-github-event-transport` /
   token resolution / per-PR queueing, and replace `handleGitHubWebhook`'s
   throwaway session wiring with the unified session model:
   - Mention on a Jingbong-created PR → look up `owner/repo#prNumber`, sync
     `origin/<branch>`, resume the writable session, commit/push updates as the
     GitHub App, and reply on the GitHub PR comment/review thread.
   - Mention on an external PR → create a new session checked out on `headRef`
     (read-only by default; writable when a PR write skill is invoked) and
     record `owner/repo#prNumber -> sessionId`.
   - Remove legacy `createGitWorktree` once no callers remain.

## 4. Deferred items

- **Branch sweep:** Automated pruning of abandoned writable `jingbong/*`
  branches that have no PR and no unpushed commits.
- **PR write skills:** Explicit write skills for making edits on external
  GitHub PRs (supported by the checkout/session model from Phase 1/5, skills
  authored later).
