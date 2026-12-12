# AGENTS.md

Guidance for coding agents working in this repository.

**Jingbong** is a self-hosted Linear and GitHub coding agent forked from [Cyrus](https://github.com/ceedaragents/cyrus) at `v0.2.74` (tag `cyrus-v0.2.74`). Jingbong is developed independently; keep `LICENSE` and `NOTICE` intact.

## Overview

Jingbong runs as a self-hosted server (`jingbong`) that listens for Linear and GitHub webhooks, creates isolated git worktrees per session, runs a configured coding agent CLI (**OpenCode**, **Claude Code**, or **Codex**), and posts replies or opens pull requests back on Linear and GitHub.

### Comment Mode & Sessions

Unlike upstream Cyrus (which uses Linear agent sessions), Jingbong works through ordinary Linear comments, reactions, and GitHub PR comments/reviews:

- **Entry point:** `CommentModeHandler.handleWebhook` in `packages/edge-worker/src/comment-mode/` runs ahead of other webhook handlers in `EdgeWorker.handleWebhook`.
- **Sessions & checkouts:** Each Linear comment thread (or GitHub PR) owns a session-scoped checkout (`SessionCheckout`, `GitService.createSessionCheckout`). Read-only turns run on a detached commit with read-only tools; writable turns (`build` and writable PR follow-ups) work on a session branch and push/PR as the configured GitHub App bot.
- **Replies:** Linear threads reply through `CommentThreadActivitySink`; GitHub PRs reply through `GitHubCommentService`.
- **Bundled skills:** `packages/edge-worker/comment-skills/` (`cp`, `opt`, `build`).
- **Further reading:** [docs/index.md](docs/index.md), [docs/sessions.md](docs/sessions.md), [docs/setup.md](docs/setup.md), and `.agents/sessions-and-checkouts.md`.

## Monorepo Layout

```
jingbong/
├── server/                            # CLI & daemon entry point (`jingbong`)
├── packages/
│   ├── core/                          # Shared types, Zod config schemas, persistence, session models
│   ├── edge-worker/                   # Webhook orchestration, comment mode, git worktrees, sandboxing
│   ├── claude-runner/                 # Claude Code Agent SDK runner
│   ├── codex-runner/                  # OpenAI Codex CLI runner
│   ├── opencode-runner/               # OpenCode CLI runner (with Linux bubblewrap sandboxing)
│   ├── mcp-tools/                     # Built-in `jingbong-tools` MCP server (Linear file upload, relations, child issues)
│   ├── linear-event-transport/        # Linear webhook registration & signature verification
│   ├── github-event-transport/        # GitHub webhook registration & signature verification
│   └── cloudflare-tunnel-client/      # Optional built-in Cloudflare Tunnel client (`CLOUDFLARE_TOKEN`)
├── docs/                              # User documentation
├── site/                              # Static site (jingbong.dev)
└── .agents/                           # Agent notes and `/jingbong-setup*` skills
```

## Common Commands

Run from the repository root (uses `pnpm` v10 and `tsgo` for builds/typechecking):

```bash
pnpm install                       # Install all workspace dependencies
pnpm build                         # Build all packages and server
pnpm typecheck                     # Type-check all packages and server
pnpm lint                          # Biome lint + format check (`biome ci`)
pnpm format                        # Auto-format with Biome
pnpm test:packages:run             # Run Vitest suite across all packages/
pnpm --filter './server' test:run  # Run Vitest suite for server/
```

Local binary link for development:

```bash
pnpm build
cd server && npm link              # Puts `jingbong` on PATH
```

## Key Invariants & Gotchas

### 1. Adding a top-level `EdgeConfig` / `EdgeWorkerConfig` field

Adding a field to `EdgeConfigSchema` in `packages/core/src/config-schemas.ts` is not enough at runtime. You must wire it in both:

- `server/src/services/WorkerService.ts` (forwarding from `config.json` into `EdgeWorkerConfig`) — guarded by the schema-complete fixture test in `server/src/services/WorkerService.test.ts`.
- `packages/edge-worker/src/ConfigManager.ts` (`RELOAD_MERGED_KEYS` or `RELOAD_EXEMPT_KEYS` exhaustiveness check for config hot-reload).

### 2. Two Separate Permission Systems (Tool vs. Sandbox)

Security is enforced through two independent layers:

- **Tool permissions** (`allowedTools` / `disallowedTools`): enforced by the runner, not the OS. In Claude Code, `Read(~/**)` does **not** expand `~`, and absolute paths require a double leading slash (`//abs/path`). `buildHomeDirectoryDisallowedTools` in `packages/claude-runner/src/home-directory-restrictions.ts` handles this automatically.
- **OS sandbox** (`sandbox.filesystem` / bubblewrap on Linux / Seatbelt on macOS): configured in `RunnerConfigBuilder.buildSandboxConfig()` (`packages/edge-worker/src/RunnerConfigBuilder.ts`) and `packages/opencode-runner/` / `packages/codex-runner/`.

### 3. Sandbox Egress Proxy & CA Certificates

When `sandbox.enabled` is true, `EgressProxy` generates a CA cert (`"Jingbong Egress Proxy CA"`) at `~/.jingbong/certs/jingbong-egress-ca.pem` and passes CA env vars (`NODE_EXTRA_CA_CERTS`, `GIT_SSL_CAINFO`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, etc.) to child sessions unless `sandbox.systemWideCert: true` is set.

- Never set `GIT_SSL_CAINFO`, `SSL_CERT_FILE`, or `CURL_CA_BUNDLE` in `~/.jingbong/.env`: the parent `jingbong` process does not route through the egress proxy, so those break host git operations.
- Tools that ignore CA env vars (Bun, .NET, macOS SecureTransport `curl`) require trusting the CA cert in the OS trust store.

### 4. Git Worktree Hooks

If a repository contains `jingbong-setup.sh` (or `.ps1`/`.cmd`/`.bat`), `GitService` runs it in new worktrees. Symmetrically, `jingbong-teardown.*` runs immediately before worktree removal.

### 5. Self-Describing Routing Prompts

When changing repository or runner routing syntax (e.g. `[repo=...]`, `[agent=claude|codex|opencode]`, `[model=...]`, label routing, base branch overrides), update `PromptBuilder.generateRoutingContext()` in `packages/edge-worker/src/PromptBuilder.ts` so the agent accurately documents current capabilities.

### 6. Testing Best Practices

- **Proportionate verification:** Choose validation by actual changed behavior and risk, not file count. Avoid brittle source-string assertions and implementation-mirroring tests.
- **Prompt assembly tests (`packages/edge-worker/test/prompt-assembly*.test.ts`):** Always assert the **entire** prompt with `.expectUserPrompt()`, `.expectSystemPrompt()`, `.expectComponents()`, `.expectPromptType()`, and `.verify()` — never weak partial `.toContain()` checks on assembled user prompts.
