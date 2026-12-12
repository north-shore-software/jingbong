---
title: Overview
description: How Jingbong is intended to be used — async, multi-threaded development across Linear and GitHub.
---

Jingbong is a self-hosted coding agent for Linear and GitHub. You talk to it by
mentioning `@jingbong` in Linear issue comments and GitHub pull requests, and
reacting to what it posts.

## How Jingbong is meant to be used

Most coding agents treat an issue as a single job: assign the ticket, wait for a
PR. Real work rarely looks like that. Before anyone writes code, a team (or one
person over a few days) braindumps half-formed ideas, asks how the existing code
behaves, debates trade-offs on separate side questions, and sometimes wants to
try two different implementations.

Jingbong is designed around that rhythm:

- **You decide; Jingbong does the legwork.** Jingbong investigates the codebase,
  consolidates scattered discussions into a clean write-up, lays out options
  without taking sides, and writes the code once you're ready.
- **Linear keeps the record; GitHub is where code lands.** Exploration,
  checkpoints, and decisions live in Linear threads. When you run `build`,
  Jingbong opens pull requests on GitHub, and you can keep iterating by
  mentioning `@jingbong` on those PRs.
- **The thread is the unit of work, not the issue.** Every comment thread is its
  own isolated session with its own Git checkout. Several people can ask
  questions, explore options, run checkpoints, and build competing branches on
  the same issue at the same time without overwriting each other.
- **Read-only by default.** Talking to Jingbong in plain words, running
  checkpoints, and exploring options never touch your repositories. Code is only
  written when you invoke a write skill (`build`) or follow up on a PR Jingbong
  created.

## How the docs are organized

- **[How to interact](/docs/interacting/)** — The rules that apply everywhere:
  `@jingbong` mentions, reply headers, threads, and how reactions work in
  general.
- **[Skills & commands](/docs/skills/)** — What to expect from every type of
  interaction: plain exploratory questions (no skill), `cp`, `opt`, `build`, and
  `repo`, including which reactions apply to each message.
- **[Sessions & checkouts](/docs/sessions/)** — How read-only snapshots,
  writable branches, ephemeral worktrees, and repository routing work under the
  hood.
- **[GitHub PRs](/docs/github/)** — Mentioning `@jingbong` on Jingbong-created
  PRs versus external PRs.
- **[Worked flows](/docs/flows/)** — End-to-end examples showing how the pieces
  fit together in practice.
- **[Setup](/docs/setup/)** — Installing Jingbong and configuring Linear,
  GitHub, runners, and sandboxing.

## Based on Cyrus

Jingbong is an independent fork of [Cyrus](https://github.com/ceedaragents/cyrus)
by [Ceedar](https://github.com/ceedaragents) (forked at v0.2.74). It is not
affiliated with or endorsed by the Cyrus project. Some internal paths
(`~/.jingbong`) and environment variable names (`JINGBONG_*`) are still inherited from
Cyrus.
