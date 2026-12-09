# Sessions and checkouts

Status: design agreed in discussion on 2026-11-18. Nothing is implemented yet.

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
and comment mode stops being a separate system.

## 2. Product and spec decisions

### Sessions

- One comment thread is one session. Replies in the thread continue it.
- A session is either **read-only** or **writable**. The mode is fixed when
  the session is created.

### Read-only sessions

- Run against the base branch's current tip ("HEAD"): fetched fresh from
  `origin` when the session is created.
- The commit is recorded on the session. **Replies in the same thread use the
  same snapshot.** A new thread (a new session) takes a new snapshot.
- Nothing is written to the repositories. Any number of read-only sessions can
  run at once on the same issue.

### Writable sessions

- When created: fetch the base branch, then create a **new branch** from its
  current tip.
- Follow-ups in the thread continue on that branch.
- **Branches are never shared between sessions.** Two sessions on one issue
  get two branches (and, in the end, two PRs).
- Branch naming follows the `build` skill: `jingbong/<stem>`, where the stem
  is Linear's suggested branch name without its user prefix (falling back to
  the issue identifier), with `-2`, `-3`, … when the name is taken locally or
  on the remote. Keeping the issue identifier in the name lets Linear's GitHub
  integration link the PR to the issue.

### Base branch

- An explicit `[repo=name#ref]` in the description still sets the base.
- Otherwise the base is `repo.baseBranch`.
- **Graphite blocked-by stacking and parent-issue base resolution are
  removed.** Both assume one branch per issue, which no longer exists.

### Lifetimes

- A session's worktree is disposable: it can be removed after a run and
  recreated from the recorded commit or branch on the next reply.
- A writable session's branch is kept as long as it has a PR or unpushed
  commits.
- Issue status no longer decides when checkouts go away.

### Skills (later phases)

- A skill becomes a session that invokes the skill as soon as it starts. The
  skill's frontmatter picks the mode (`mode: readonly` → read-only,
  `mode: build` → writable).
- The run ends when the skill finishes. The thread stays resumable.

## 3. Technical design

### 3.1 Where things stand

- `EdgeWorker.createCyrusAgentSession` (`packages/edge-worker/src/EdgeWorker.ts`)
  calls `config.handlers.createWorkspace` (the CLI's handler in
  `apps/cli/src/services/WorkerService.ts`), which calls
  `GitService.createGitWorktree`.
- `GitService.createSingleRepoWorktree` names the branch after the issue,
  resolves the base (`determineBaseBranch`: commit-ish → graphite → parent →
  default), **reuses** any existing worktree at `<workspaceBaseDir>/<ISSUE-ID>`
  or any worktree that has the branch checked out, otherwise fetches and runs
  `git worktree add`. On any error it falls back to an empty directory with
  `isGitWorktree: false`.
- Layout: 1 repo → the worktree is the workspace; N repos → a parent folder
  with one worktree per repo, named after the repo (`workspace.repoPaths`).
- Cleanup: only `handleIssueStateChangeMessage` (issue Done or Canceled), which
  calls `GitService.deleteWorktree(<ISSUE-ID>)` under
  `getDefaultWorktreesDir(cyrusHome)`.
- Sessions are persisted whole by `AgentSessionManager.serializeState` (minus
  the runner), so new fields on `CyrusAgentSession` survive restarts.
- Tools: `ToolPermissionResolver.buildAllowedTools` / `buildDisallowedTools`.
  Sandbox write paths: `RunnerConfigBuilder` (`allowWrite: [workspace.path, …]`).
- OpenCode ignores per-run permission rules unless run with `--standalone`
  (`OpenCodeRunnerConfig.standalone`). Readonly skills set it today; sessions
  don't.

### 3.2 Checkout on the session

Add a field to `CyrusAgentSession` (`packages/core/src/CyrusAgentSession.ts`)
recording what the session is checked out at, per repository:

```ts
type SessionCheckout =
	| { mode: "readonly"; repos: Record<string, { baseBranch: string; commit: string }> }
	| { mode: "writable"; repos: Record<string, { baseBranch: string; branch: string; startCommit: string }> };
```

This is the durable state. `workspace` (path, `repoPaths`) stays, but becomes
a cache of the checkout that can be rebuilt.

Sessions created by the existing Linear agent-session and GitHub PR paths keep
today's behaviour (no `checkout` field, issue-keyed worktree). Only comment
sessions use the new model at first.

### 3.3 Workspace creation

Add a session-scoped path to `GitService`, separate from `createGitWorktree`:

```ts
createSessionCheckout(input: {
	sessionKey: string;            // short, filesystem-safe, unique per session
	issue: Issue;
	repositories: RepositoryConfig[];
	mode: "readonly" | "writable";
	baseBranchOverrides?: Map<string, string>;
	existing?: SessionCheckout;     // set when recreating for a follow-up
}): Promise<{ workspace: Workspace; checkout: SessionCheckout }>;
```

For each repository:

1. **Base:** the `[repo=…#ref]` override, otherwise `repo.baseBranch`.
2. **New session:** `git fetch origin <base>`, then `rev-parse FETCH_HEAD`.
   - Read-only: `git worktree add --detach <path> <commit>`.
   - Writable: pick a unique branch name (local branches, `ls-remote`, and an
     in-process set of names in use), then
     `git worktree add -b <branch> <path> <commit>`.
3. **Follow-up** (`existing` set): if the worktree is still on disk, use it.
   Otherwise recreate it: read-only at the recorded `commit` (detached);
   writable by checking out the recorded `branch`. Never fetch or move the
   base for an existing session.
4. Copy `.worktreeinclude` files and run setup scripts as today, for writable
   sessions. For read-only sessions, skip setup scripts (open question below).
5. **No empty-directory fallback.** If a checkout fails, the session fails with
   an error reply in the thread.

Layout: keep today's 1-repo vs N-repo shapes so prompts and runner `cwd`
handling don't change. Paths go **under the issue folder**:

```
<worktreesDir>/<ISSUE-ID>/<sessionKey>/            # 1 repo: this is the worktree
<worktreesDir>/<ISSUE-ID>/<sessionKey>/<repoName>/ # N repos
```

Nesting under `<ISSUE-ID>` keeps the existing terminal-state cleanup working as
a backstop (`deleteWorktree` already finds nested worktrees). `sessionKey` can
be derived from the root comment ID (e.g. its first 8 characters).

Remove `determineBaseBranch`'s graphite and parent-issue branches, together
with `hasGraphiteLabel`, `fetchBlockingIssues` and the `graphite` label-prompt
plumbing that only feeds them. Leave the commit-ish override and default.

### 3.4 Wiring into session creation

- Give `createCyrusAgentSession` a session mode argument. For comment sessions
  it calls `createSessionCheckout` instead of `createWorkspace`, and stores
  `checkout` on the session.
- When a prompt arrives for an existing comment session whose worktree is gone
  (removed after a run, or after a restart), recreate it from `checkout`
  before resuming the runner.
- Replace the fake-webhook calls in `CommentModeHandler` with an internal
  `startSession(request)` / `promptSession(request)` API that both the Linear
  agent-session handlers and comment mode call. The request carries the mode,
  which removes the need for `isCommentSessionId` checks in `EdgeWorker`.
- Move comment-thread reply posting out of `LinearIssueTrackerService`'s
  `cmt_` prefix check into a `CommentThreadActivitySink` implementing
  `IActivitySink` (`packages/edge-worker/src/sinks/`), set per session through
  `AgentSessionManager.setActivitySink`, as GitHub sessions already do.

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

- After each run of a session, remove its worktree (`git worktree remove
  --force`, then `git worktree prune`). The next reply recreates it.
- Writable branches are not deleted by this. Deleting branches with no PR and
  no unpushed commits is a separate sweep (open question below).
- The issue terminal-state cleanup stays as a backstop.

### 3.7 Phases

1. **Checkout model.** `SessionCheckout`, `createSessionCheckout`, removal of
   graphite/parent base resolution, no empty-dir fallback. Unit tests on
   `GitService` against a temporary repo with a bare remote.
2. **Read-only comment sessions.** Session mode, internal start/prompt API,
   `CommentThreadActivitySink`, read-only tool and sandbox enforcement,
   recreate-on-follow-up, remove-after-run.
3. **Readonly skills as sessions.** `cp`, `opt` and 🤔 start read-only
   sessions that invoke the skill. Needs: a per-request session ID (a skill
   asked inside an existing thread can't reuse that thread's `cmt_` ID; a 🤔
   run has no thread yet), output shaping (`<<<reply>>>` splitting, new
   thread, open-question threads) in the sink, and the skills' issue-thread
   prompt (`formatIssueThread`). Delete most of `runReadonlySkill`.
4. **Writable comment sessions** on the branch-per-session model.
5. **`build` as a writable session.** Bubblewrap, secret stripping, no
   `git push` / `gh` for the agent, and the commit/push/PR step as the GitHub
   App become properties of the session profile and an on-complete hook. This
   must not weaken `build`'s current isolation.

## 4. Open questions

- **Which mode does a plain `@jingbong <text>` get?** Today it is a writable
  session. Options: keep it writable; make it read-only and add an explicit
  way to ask for changes; or decide by content. Recommendation: read-only by
  default, writable only through `build` (or an explicit command), so nothing
  edits code without being asked to.
- **Setup scripts in read-only sessions.** Skipping them keeps snapshots fast
  and side-effect free, but a read-only agent may need installed dependencies
  to run analysis tools. Moot while read-only sessions have no `Bash`.
- **Branch sweep.** When and how to delete writable branches that have no PR
  and no unpushed commits.
- **Runner for read-only sessions.** Normal runner selection, or always
  OpenCode as the readonly skills do today.
- **The Linear agent-session and GitHub PR paths.** If Jingbong never
  authorizes `app:mentionable` / `app:assignable`, the delegation and @mention
  agent-session paths are dead code and could move to the new model or be
  removed, rather than kept on the old one.
