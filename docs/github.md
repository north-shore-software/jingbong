---
title: GitHub PRs
description: What happens when you mention @jingbong on Jingbong-created pull requests versus external pull requests.
---

Jingbong participates on GitHub pull requests using the same session and
checkout model as Linear.

## When Jingbong responds on GitHub

- **Mention-only.** Jingbong only runs on a PR when a comment explicitly
  mentions `@jingbong` (your configured `JINGBONG_COMMENT_HANDLE`) or
  `@<GITHUB_BOT_USERNAME>` (your GitHub App's bot login). Ordinary PR comments,
  approvals, and review threads without a mention are ignored.
- **Where you can mention it:**
  - General PR conversation comments (`issue_comment`)
  - Inline code review comments (`pull_request_review_comment`)
  - PR review summaries (`pull_request_review`, unless `prReviewTrigger: false`
    is set in config)
- **Pickup and queueing:** Jingbong adds a `👀` reaction to PR comments and
  inline review comments when it picks them up. Only one run executes per PR at
  a time; if another mention arrives while Jingbong is still working on the same
  PR, it replies that the request is queued and runs them in order.
- **Unconfigured repo:** If a webhook arrives for a repository whose `githubUrl`
  is not in `~/.jingbong/config.json`, Jingbong replies on the PR explaining why no
  session was started.

## Jingbong-created PRs (from `build`)

When `@jingbong build` opens a pull request from Linear, Jingbong records the
mapping `owner/repo#prNumber → sessionId`.

When you mention `@jingbong` on that PR:

1. **Resumes the same writable session.** Jingbong picks up the conversation
   history and branch from the original `build` run.
2. **Syncs the branch first.** Before recreating the worktree, Jingbong fetches
   `origin/<branch>` so any commits pushed by a human in the meantime are
   included.
3. **Runs inside the writable sandbox.** The agent can edit code and run tests
   and checks, with secrets stripped and no `git push` or `gh`.
4. **Commits and pushes as the GitHub App.** On completion, Jingbong commits any
   changes as `<GITHUB_BOT_USERNAME>[bot]`, scrubs private-repo mentions if the
   repo is public, and pushes new commits to the PR branch.
5. **Replies on GitHub.** Jingbong posts its reply directly in the PR
   conversation or inline review thread, including the pushed commit SHA and PR
   link. It does not cross-post GitHub turn output back into Linear.

If you have no edits to request and only ask a question on a Jingbong PR, no
commit is created and Jingbong simply replies with the answer.

## External PRs (not created by Jingbong)

When you mention `@jingbong` on a PR that Jingbong didn't open:

1. **Starts a read-only session by default.** Jingbong fetches the PR's head
   branch (`headRef`), creates a detached read-only checkout at its current tip,
   and records `owner/repo#prNumber → sessionId`.
2. **Cannot edit or push.** Like plain `@jingbong` on Linear, the agent can read
   and search the PR's code to answer questions, explain diffs, check edge
   cases, or review against the rest of the repository — without modifying
   anything.
3. **Resumes on subsequent mentions.** Later `@jingbong` mentions on the same PR
   continue that session and reply in the thread where you mentioned it.
4. **Writable mode only via an explicit write skill.** An external PR session
   only becomes writable if the first mention invokes a skill declared with
   `mode: build` (in which case it checks out the PR's existing branch and uses
   the same sandbox + GitHub App push boundary as `build`).
