---
title: Worked flows
description: Concrete end-to-end workflows showing how Linear threads, skills, reactions, and GitHub PRs compose.
---

These four scenarios show how sessions, skills, reactions, and GitHub PRs work
together in day-to-day use.

## 1. From rough idea to merged PR

The standard path for a feature or bug fix where the details aren't settled yet:

1. **Braindump on a Linear issue.** Write a rough title and description — messy
   notes and links are fine.
2. **Explore the code if needed.** Ask a plain read-only question in a comment:
   ```text
   @jingbong how does the reports table currently paginate and filter rows?
   ```
   Jingbong answers in the thread against the latest base branch. If its answer
   surfaces a fact you want checkpoints to keep, react `👍` on its reply.
3. **Run a checkpoint.** Post `@jingbong cp`.
   - Jingbong replies with a **Suggested title** and **Write-up** of what's been
     decided so far.
   - Each unsettled question is posted as its own top-level thread.
4. **Answer open questions — and use `opt` where you're stuck.**
   - For straightforward open questions, reply directly in the open-question
     thread (no `@jingbong` needed).
   - Where you aren't sure what the trade-offs are, react `🤔` on the open
     question (or write `@jingbong opt` inside a discussion thread). Jingbong
     opens a new thread with `Option A`, `Option B`, `Option C` as separate
     replies.
   - React `👍` on the option you pick.
5. **Checkpoint again and apply.** Run `@jingbong cp`. Answered questions drop
   off and your `👍`'d option is folded into the write-up. When the write-up
   looks right and no open questions remain, react `✅` on the write-up:
   - The issue title and description are replaced with the write-up (with the
     old version saved in a collapsed confirmation reply).
   - The `cp` thread and answered open-question threads are resolved
     automatically.
6. **Build.** Post `@jingbong build` (optionally with extra guidance, e.g.
   `@jingbong build keep the endpoint behind the existing auth middleware`).
   - Jingbong immediately replies with the branch name (`🔨 Building on
     jingbong/…`), implements the spec, runs checks, and opens a PR (or draft PR
     if checks fail).
7. **Review and iterate on GitHub.** Review the PR. If something needs a tweak,
   leave an inline review comment or PR comment mentioning `@jingbong`:
   ```text
   @jingbong add a UTF-8 BOM at the start of the stream and add a unit test for accented names
   ```
   Jingbong resumes the same writable session, pushes a new commit as the GitHub
   App bot, and replies in the review thread. Review and merge when happy.

## 2. Parallel threads on the same issue

Because every thread has its own session and checkout, you don't need to wait
for one thread to finish before starting another:

- **Thread 1 (read-only Q&A):** Maya asks `@jingbong where are rate limits
  enforced in the API gateway?` and follows up twice in that thread. All three
  turns share the same commit snapshot.
- **Thread 2 (`opt`):** Sam reacts `🤔` on a design question in another comment.
  Jingbong opens a fresh options thread at the same time.
- **Thread 3 (`build` #1):** Maya runs `@jingbong build use token bucket in
  Redis`. Jingbong creates `jingbong/eng-207-rate-limits` and opens PR #412.
- **Thread 4 (`build` #2):** Sam wants to compare a simpler approach and runs
  `@jingbong build use in-memory sliding window instead`. Jingbong creates
  `jingbong/eng-207-rate-limits-2` and opens PR #413 without touching PR #412.

None of the four threads block or overwrite each other.

## 3. Working on GitHub PRs

### Iterating on a Jingbong PR

After `build` opens PR #412:

- Mention `@jingbong` in an inline review comment on a specific line to request
  a change. Jingbong syncs the branch (picking up any commits you pushed
  yourself), applies the edit, runs checks, pushes a commit, and replies inline.
- Mention `@jingbong` twice in quick succession? The second mention is queued
  automatically and runs right after the first finishes.
- Need to follow up from Linear instead? Mentioning `@jingbong` in the original
  Linear `build` thread resumes the same writable session and pushes to PR #412.

### Asking questions on a teammate's external PR

On a PR opened by a teammate (not Jingbong):

- Mention `@jingbong does this migration lock the orders table on Postgres 15?`
  in a PR comment or review thread.
- Jingbong checks out the PR's head branch **read-only**, reads the migration
  and schema, and replies in the thread without editing or pushing anything.
- Follow up later on the same PR with another `@jingbong` mention to continue
  that read-only session.

## 4. Routing repos and pinning a base branch

When an issue's Linear project isn't mapped to a repository (and you don't have
a catch-all repo):

1. You post `@jingbong cp` (or any other request).
2. Jingbong replies that it doesn't know which repository the issue belongs to,
   lists the configured repositories, and holds your request.
3. Reply `@jingbong repo web api` (for one or several repos). Jingbong adds
   `[repo=web] [repo=api]` to the issue description and automatically runs your
   held `cp` request.

To target a non-default base branch — for example, a release branch or feature
branch — edit the tag in the issue description to include `#<ref>`:

```text
[repo=api#release/2.4]
```

Every new read-only session and `build` on that issue will fetch and branch from
`release/2.4` instead of `api`'s default `baseBranch`.

If an issue spans both a public repo and a private repo (e.g.
`[repo=public-sdk] [repo=internal-api]`), `build` creates branches and PRs only
for the repos it changes, opens public PRs first so private PRs can link to
them, and scrubs any mention of the private repo from public commit messages and
PR descriptions.
