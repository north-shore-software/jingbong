---
title: How to interact with Jingbong
description: Universal rules for mentioning @jingbong, reading its replies, continuing threads, and using reactions.
---

Every interaction with Jingbong follows the same small set of rules across
Linear and GitHub. For what each specific command or skill does, see
[Skills & commands](/docs/skills/).

## Calling Jingbong

Jingbong only runs when you explicitly invite it — never unprompted on ordinary
comments, issue assignments, or PR reviews.

- **On Linear:** write `@jingbong` in a comment on an issue (or react `✅` / `🤔`
  as described below).
- **On GitHub PRs:** write `@jingbong` (or `@<bot-username>`, your GitHub App's
  bot name) in a PR comment, an inline review comment, or a PR review.
- **Every turn needs the mention**, even inside a thread Jingbong is already in.
  People can discuss freely in a thread without waking Jingbong up.
- **The one exception:** when Jingbong asks you a question — either an open
  question thread posted by `cp`, or an interactive question where a session is
  waiting for your answer — just reply without `@jingbong`.

If your host overrides `JINGBONG_COMMENT_HANDLE`, use that handle instead of
`@jingbong`.

## What happens when you mention it

1. **Pickup (`👀`).** Jingbong reacts with `👀` on your comment as soon as it
   picks up the request. (On Linear, `🤔` reactions do not add `👀`; on GitHub,
   top-level PR review summaries cannot receive reactions, though PR comments
   and inline review comments get `👀`.)
2. **Where the reply goes.** By default, Jingbong replies in the same thread as
   your comment. Some skills intentionally open new threads — for example, `opt`
   always starts a new thread, and `cp` posts each open question as its own new
   thread.
3. **Reply header.** On Linear, the first line of each session reply records the
   commit(s), session ID, and model used:

   ```text
   commit `a1b2c3d` · session `ses_...` · model `...`
   ```

   It's there for traceability; you can ignore it day to day.
4. **Language and issue state.** Jingbong always writes in English. When it
   quotes text or code strings in another language, it gives the English
   translation with the original in parentheses. It never changes a Linear
   issue's workflow status.

## Threads are resumable sessions

Each comment thread on Linear — and each pull request on GitHub — maps to a
session:

- Replying with `@jingbong` in a thread continues that thread's session with its
  conversation history and its original checkout.
- Starting a new comment thread starts a brand-new session with a fresh checkout
  from the latest base branch.
- Running a skill (`cp`, `opt`, `build`) from inside an existing discussion
  thread starts its own separate session so it doesn't hijack the discussion
  thread's session.

See [Sessions & checkouts](/docs/sessions/) for details on how snapshots,
branches, and concurrency work.

## How reactions work

On Linear, Jingbong watches three reactions. The exact effect depends on which
message you react to (see [Skills & commands](/docs/skills/)), but the general
rules always hold:

| Reaction | Type | General rule |
| --- | --- | --- |
| `✅` | One-shot action | Applies a `cp` write-up to the issue title and description. Does nothing on any other message. |
| `🤔` | One-shot action | Runs `opt` on any comment (yours, a teammate's, or Jingbong's). Runs at most once per comment. |
| `👍` | Stateful marker | Marks a Jingbong comment as agreed so future `cp` and `opt` runs count it. Does nothing immediately. |
| `👀` | Status indicator | Added by Jingbong to show it picked up your request. |
| Anything else | No effect | Ignored. |

Keep these rules in mind for all reactions:

- **Only people count.** Reactions from bots and apps are ignored.
- **One-shot reactions cannot be undone by removing them.** Removing `✅` or
  `🤔` does not revert the issue edit or cancel/reset the `opt` run. (For `✅`,
  Jingbong saves the previous title and description in a collapsed section of
  its confirmation reply so you can restore them manually.)
- **`👍` is evaluated when the next `cp` or `opt` runs.** Adding `👍` posts no
  reply and changes nothing right away. If you remove your `👍` before the next
  checkpoint, it no longer counts.
- **`👍` only matters on Jingbong's comments.** People's comments are always
  read by checkpoints, so reacting `👍` on a teammate's comment has no effect on
  Jingbong.
