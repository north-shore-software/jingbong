---
title: Skills & commands
description: What to expect from every interaction type — plain exploratory questions, cp, opt, build, and repo — including reactions on each message.
---

When you mention `@jingbong` on Linear, Jingbong looks at the first word after
the mention. If it matches `repo` or a skill (`cp`, `opt`, `build`, or a custom
skill), it runs that command. Anything else is treated as an exploratory
question with no skill.

| Invocation | Mode | What it does |
| --- | --- | --- |
| `@jingbong <text>` | Read-only | **Exploratory question (no skill).** Reads the code and answers or thinks through ideas in the thread. |
| `@jingbong cp [focus]` | Read-only | **Checkpoint.** Consolidates the issue into a suggested title, write-up, and open-question threads. |
| `@jingbong opt [question]` or `🤔` | Read-only | **Options.** Lays out every reasonable way to settle a question, with pros/cons and no recommendation. |
| `@jingbong build [guidance]` | Writable | **Build.** Implements the issue on a new branch, runs checks, and opens one PR per changed repo. |
| `@jingbong repo [name…]` | Metadata only | **Repository.** Shows or sets which repositories the issue uses and resumes held requests. |

---

## Plain `@jingbong <text>` (no skill — exploratory question)

Use this whenever you want to inspect the codebase, understand how something
currently works, check feasibility, or bounce ideas around before making a
decision.

- **Trigger:** `@jingbong <anything that doesn't start with a skill name>` on a
  Linear issue (or on an external GitHub PR).
- **Mode:** **Read-only.** Jingbong can read and search files, but cannot edit
  code, run shell commands, commit, or open PRs. If you want code changes, use
  `@jingbong build`.
- **Checkout:** Checks out the latest tip of each routed repository's base
  branch (or `[repo=name#ref]` override) when the thread starts.
- **What it posts:** Replies directly in the same thread, prefixed with the
  `commit · session · model` header.
- **Follow-ups:** Mention `@jingbong` again in the same thread to continue the
  conversation. Follow-ups reuse the same session and stay pinned to the
  original commit snapshot (and repositories). Start a new thread if you want a
  fresh snapshot from `origin`.
- **Reactions on its replies:**
  - `👍` — Marks Jingbong's reply as agreed. By default, checkpoints ignore
    Jingbong's own comments; adding `👍` tells future `cp` and `opt` runs to
    treat that reply as agreed context.
  - `🤔` — Runs `opt` using that reply as the question (reading earlier comments
    in the thread as context).
  - `✅` — No effect.

---

## `cp` — Checkpoint

Consolidates everything written on the issue so far into a suggested title, a
clean write-up of what has been decided, and any remaining open questions. `cp`
acts as a scribe: it resolves conflicts chronologically (the newest conclusion
wins) and does not invent solutions or copy code details into the spec.

- **Trigger:** `@jingbong cp` or `@jingbong cp <focus>` (optional guidance on
  what to emphasize; it never invents facts).
- **Mode:** **Read-only.**
- **What it reads:**
  - The issue's title and description.
  - Every comment written by a person (requests to Jingbong are labelled as
    requests, not decisions).
  - Any Jingbong comment that a person reacted to with `👍`.
  - Earlier open-question threads (answered or still unanswered) and `opt`
    threads where a person replied or `👍`'d an option.
  - The routed repositories (read-only), solely to understand references and
    spot gaps or contradictions between the issue and the code.
- **What it posts:**
  1. **The write-up** in the thread where you ran `cp`, containing
     `**Suggested title:**`, `### Write-up` (`What the issue is` and `Done looks
     like`), and — if nothing is open — `### Open questions: No open questions
     recorded.`
  2. **One new top-level thread per open question**, each starting with
     `**Open question** · from checkpoint`. Unanswered questions from earlier
     checkpoints are carried forward; earlier unanswered threads are resolved
     when superseded.
- **Follow-ups:**
  - **To answer an open question:** just reply in that open-question thread —
    **no `@jingbong` needed.** The next `cp` reads your reply as the answer.
  - **To follow up on the checkpoint itself:** if you started `cp` as a new
    thread, mentioning `@jingbong` in that thread resumes the `cp` session. (If
    you ran `cp` inside an existing discussion thread, it runs in its own
    session without hijacking the discussion thread.)
  - Run `@jingbong cp` again whenever you want; the newest conclusion wins.
- **Reactions on `cp` messages:**
  - **`✅` on the write-up reply** (the message with `**Suggested title:**` and
    `### Write-up`):
    1. Updates the issue's title to the suggested title.
    2. Updates the issue's description to the write-up (without its heading or
       open-questions section).
    3. Posts a confirmation reply (`✅ Applied…`) in the `cp` thread with the
       previous title and description preserved in a collapsed section. (If the
       issue already matches, steps 1–3 are skipped.)
    4. Resolves the `cp` thread — **only** if your `@jingbong cp` comment
       started that thread. If you ran `cp` inside a broader discussion thread,
       that discussion stays open.
    5. Resolves the answered open-question threads from that same `cp` run
       (questions where a person replied without mentioning `@jingbong`).
       Unanswered questions stay open until the next `cp`.
    > **Be careful:** reacting `✅` on an older write-up overwrites the current
    > description with that older version. To undo, copy the previous text back
    > from the collapsed section of the confirmation reply.
  - **`👍` on the write-up or a reply:** Marks it as agreed for later
    checkpoints.
  - **`🤔` on an open question (or any message):** Runs `opt` on that question
    and starts a new options thread.

---

## `opt` — Options

Lays out every plausible way to settle one open question, ordered from smallest
change to largest, naming the relevant files/symbols with pros and cons — and
deliberately **no recommendation**.

- **Triggers (three ways):**
  - `@jingbong opt <question>` — anywhere on the issue.
  - `@jingbong opt` (no question) inside an existing thread — reads the thread
    up to that point and works out what decision it's trying to settle.
  - **`🤔` reaction on any comment** (yours, a teammate's, or Jingbong's —
    including a `cp` open question) — runs `opt` with that comment's text as the
    question. If the comment is a reply inside a thread, the thread up to and
    including that comment is read as context. Only the first `🤔` on a comment
    runs; later `🤔` reactions on the same comment do nothing, and no `👀` is
    added.
- **Mode:** **Read-only.**
- **What it reads:** The question, the surrounding discussion thread (if run
  from a reply or `🤔` on a reply), the issue history, and the routed
  repositories (read-only).
- **What it posts:** Always starts a **new top-level comment thread**:
  1. The root comment states `**Question:**` and `**What decides it:**` (for
     `🤔`, it also quotes the comment you reacted to).
  2. Each option is posted as its own reply: `**Option A: …**`, `**Option B:
     …**`, etc., with pros and cons.
- **Follow-ups:** The new options thread is bound to the `opt` session. Mention
  `@jingbong` inside that thread to ask follow-up questions about any option or
  dig deeper into trade-offs. (You can also discuss with teammates in the thread
  without mentioning `@jingbong`.)
- **Reactions on `opt` messages:**
  - **`👍` on an option reply:** Marks that option as the chosen decision. Later
    `cp` runs treat it as settled. (If multiple options for the same question are
    `👍`'d with nothing later settling it, `cp` keeps it as an open question.
    Removing `👍` before the next `cp` un-picks it.)
  - **`🤔` on an option reply or framing comment:** Spawns a new `opt` thread to
    break that specific option down further.
  - **`✅`:** No effect.

---

## `build` — Build

Implements the issue on a fresh branch, runs each changed repository's checks
(tests, lint, typecheck, build), and opens one pull request per changed
repository.

- **Trigger:** `@jingbong build` or `@jingbong build <guidance>` (optional
  instructions that refine or override the issue description).
- **Mode:** **Writable.** The agent edits files and runs checks inside an
  isolated sandbox with secrets stripped and no `git push` or `gh`. On
  completion, Jingbong itself commits, pushes, and opens PRs as the GitHub App
  bot (`<name>[bot]`).
- **What it reads:** The issue's **title and description**, plus any guidance
  written after `build` — **not** the issue's comment threads. Get the
  description right first (usually with `cp` followed by `✅`).
- **Branch and PRs:**
  - Creates a new branch `jingbong/<stem>` from the latest tip of each routed
    repository's base branch (or `[repo=name#ref]` override), where `<stem>` is
    Linear's suggested branch name without its user prefix (falling back to the
    issue identifier).
  - Running `build` again never overwrites an existing branch or PR — it picks
    `-2`, `-3`, … and opens a separate PR.
  - Where the spec is unclear, Jingbong makes a sensible choice instead of
    stopping to ask, and lists its assumptions in the PR and reply.
  - If checks still fail (or couldn't run) after it tries to fix them, the PR is
    opened as a **draft** with the failures listed.
  - In multi-repo builds that touch both public and private repositories,
    Jingbong scrubs any mention of private repositories from public PR titles,
    bodies, and commit messages (and warns if a public diff references a private
    repo).
  - Jingbong never merges pull requests.
- **What it posts:**
  1. Immediately after checkout: `🔨 Building on <branch> from <repo> <sha>
     (<baseBranch>).`
  2. When finished: the branch name, links to every opened PR (noting drafts),
     a summary, assumptions, any unchanged repos, and warnings if applicable.
- **Follow-ups:**
  - **In the Linear `build` thread:** Mention `@jingbong <changes>` to resume
    the same writable session on the same branch. Any edits are committed and
    pushed to the existing PR(s). (If you ran `build` inside an existing
    discussion thread, follow up on the GitHub PR instead so you don't hit the
    older thread's session.)
  - **On the opened GitHub PR:** Mention `@jingbong <changes>` in a PR comment,
    inline review comment, or PR review to resume the exact same writable
    session, sync the branch, push new commits, and get a reply on GitHub. See
    [GitHub PRs](/docs/github/).
- **Reactions on `build` messages:**
  - `👍` — Marks the reply as agreed for later checkpoints.
  - `🤔` — Runs `opt` on the reply.
  - `✅` — No effect.

---

## `repo` — Repository routing

Inspects or changes which repositories a Linear issue is routed to. Unlike the
commands above, `repo` does not start an agent session.

- **Triggers:**
  - `@jingbong repo` — replies with the issue's current repositories and the
    list of available repositories in the workspace.
  - `@jingbong repo <name>` or `@jingbong repo <name1> <name2>` — updates the
    issue description's `[repo=…]` tags (replacing earlier tags), pins those
    repositories for future sessions on the issue, and immediately carries on
    with any requests that were held waiting for a repository.
- **Existing threads:** A conversation already running in a thread keeps the
  repositories it started with; start a new thread to use the newly chosen ones.
- **Reactions:** `✅`, `🤔`, and `👍` have no special behavior on `repo`
  replies.

---

## Custom skills

You can add your own skills — or override the bundled `cp`, `opt`, and `build`
skills — by placing `<name>/SKILL.md` in `~/.jingbong/skills/` (or the directory
set in `JINGBONG_SKILLS_DIR`).

A skill's YAML frontmatter controls how Jingbong runs it:

- `mode: readonly` — runs as a read-only session with issue-thread prompt
  assembly.
- `mode: build` — runs as an isolated writable session with GitHub App
  commit/push/PR publishing.
- *(no `mode`)* — runs as a read-only session with the skill text injected as
  the prompt.
- Optional flags: `args: required`, `thread: new`, `open-questions: threads`,
  `thread-context: yes`.

See the bundled skills in `packages/edge-worker/comment-skills/` for complete
examples.
