---
title: Worked flows
description: Concrete end-to-end workflows showing how Linear threads, skills, reactions, and GitHub PRs compose.
---

These four scenarios show how sessions, skills, reactions, and GitHub PRs work
together in day-to-day use.

## 1. From rough idea to merged PR

The standard path when the details aren't settled yet: start with a braindump,
explore the code, run `cp` and `opt` until everything is decided, apply the
write-up with `✅`, run `build`, and iterate on the GitHub PR.

<div class="jb-walkthrough not-content">
<div class="jb-issue">
  <div class="jb-muted">ENG-207</div>
  <div class="jb-issue-title">CSV download on reports</div>
  <p>Reports page needs a download button, people keep copying the table into spreadsheets.</p>
</div>
<p class="jb-step"><b>@jingbong &lt;text&gt;</b> starts a read-only session against the latest base branch to inspect the code.</p>
<div class="jb-thread">
  <div class="jb-c">
    <span class="jb-av">m</span>
    <div>
      <div class="jb-who"><b>maya</b> <span class="jb-muted">9:02</span></div>
      <div class="jb-body"><p><span class="jb-at">@jingbong</span> how does the reports table get its rows?</p></div>
      <div class="jb-rx"><span>👀 1</span></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">9:03</span></div>
      <div class="jb-body"><p><code>ReportsTable</code> asks <code>/api/reports</code> for 50 rows at a time. Filters and sort are query params, so the server already knows what's on screen.</p></div>
      <div class="jb-rx"><span>👍 1</span></div>
    </div>
  </div>
</div>
<p class="jb-step"><b>@jingbong cp</b> consolidates what's been written (including 👍'd replies) into a write-up and opens one thread per open question.</p>
<div class="jb-thread">
  <div class="jb-c">
    <span class="jb-av">s</span>
    <div>
      <div class="jb-who"><b>sam</b> <span class="jb-muted">9:10</span></div>
      <div class="jb-body"><p><span class="jb-at">@jingbong</span> cp</p></div>
      <div class="jb-rx"><span>👀 1</span></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">9:11</span></div>
      <div class="jb-body">
        <p><b>Suggested title:</b> Export reports as CSV</p>
        <p><b>What the issue is:</b> a button on the reports page that downloads the table as a CSV.</p>
        <p><b>Done looks like:</b></p>
        <ul><li>a download button above the reports table</li></ul>
      </div>
    </div>
  </div>
</div>
<div class="jb-thread">
  <div class="jb-c">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">9:11</span></div>
      <div class="jb-body"><p><b>Open question</b> · from checkpoint</p><p>Export only the 50 rows on screen, or every row matching the current filters?</p></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av">s</span>
    <div>
      <div class="jb-who"><b>sam</b> <span class="jb-muted">9:20</span></div>
      <div class="jb-body"><p>Every row with the filters applied. But some teams have 200k rows, can a browser even do that? And doesn't Excel mangle accented names?</p></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av">m</span>
    <div>
      <div class="jb-who"><b>maya</b> <span class="jb-muted">9:24</span></div>
      <div class="jb-body"><p><span class="jb-at">@jingbong</span> opt</p></div>
      <div class="jb-rx"><span>👀 1</span></div>
    </div>
  </div>
</div>
<p class="jb-step"><b>@jingbong opt</b> (or reacting 🤔 on any comment) starts a new thread with each option as its own reply. React 👍 on the option you pick.</p>
<div class="jb-thread">
  <div class="jb-c">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">9:26</span></div>
      <div class="jb-body">
        <p><b>Question:</b> where the CSV gets built, so it stays fast for big teams and opens cleanly in Excel.</p>
        <p><b>What decides it:</b></p>
        <ul>
          <li>how many rows the biggest exports have</li>
          <li>whether people will wait, or want it sent later</li>
        </ul>
      </div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">9:26</span></div>
      <div class="jb-body"><p><b>Option A: build it in the browser</b> from paged requests.</p><p class="jb-muted-strong">No server work; slow and memory-hungry at 200k rows.</p></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">9:26</span></div>
      <div class="jb-body"><p><b>Option B: stream it</b> from a new <code>/api/reports.csv</code>.</p><p class="jb-muted-strong">Fast at any size; one new endpoint.</p></div>
      <div class="jb-rx"><span>👍 1</span></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">9:26</span></div>
      <div class="jb-body"><p><b>Option C: background job</b> that emails a link when done.</p><p class="jb-muted-strong">Handles any size; people wait, and it needs storage.</p></div>
    </div>
  </div>
</div>
<p class="jb-step">Run <b>cp</b> again after answering open questions (no mention needed). React ✅ on the settled write-up to update the issue title and description and close the resolved threads.</p>
<div class="jb-thread">
  <div class="jb-c">
    <span class="jb-av">m</span>
    <div>
      <div class="jb-who"><b>maya</b> <span class="jb-muted">9:50</span></div>
      <div class="jb-body"><p><span class="jb-at">@jingbong</span> cp</p></div>
      <div class="jb-rx"><span>👀 1</span></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">9:51</span></div>
      <div class="jb-body">
        <p><b>Suggested title:</b> Export reports as CSV</p>
        <p><b>Done looks like:</b></p>
        <ul>
          <li>a download button above the reports table</li>
          <li>every row matching the current filters and sort</li>
          <li>streamed from a new <code>/api/reports.csv</code></li>
          <li>UTF-8 with a byte order mark</li>
        </ul>
        <p><b>Open questions:</b> No open questions recorded.</p>
      </div>
      <div class="jb-rx"><span>✅ 1</span></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">9:52</span></div>
      <div class="jb-body"><p>✅ Applied this checkpoint to the issue title and description.</p></div>
    </div>
  </div>
</div>
<p class="jb-step"><b>@jingbong build</b> opens a writable session on a new branch, runs checks inside the sandbox, and opens a PR as the GitHub App bot.</p>
<div class="jb-thread">
  <div class="jb-c">
    <span class="jb-av">m</span>
    <div>
      <div class="jb-who"><b>maya</b> <span class="jb-muted">10:05</span></div>
      <div class="jb-body"><p><span class="jb-at">@jingbong</span> build</p></div>
      <div class="jb-rx"><span>👀 1</span></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">10:05</span></div>
      <div class="jb-body"><p>🔨 Building on <code>jingbong/eng-207-export-reports-as-csv</code> from web <code>9f41c02</code> (main).</p></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">10:31</span></div>
      <div class="jb-body">
        <p><b>Branch:</b> <code>jingbong/eng-207-export-reports-as-csv</code></p>
        <ul><li>web: https://github.com/acme/web/pull/412</li></ul>
        <p>Added <code>GET /api/reports.csv</code> streaming matching rows with UTF-8 BOM and a download button above <code>ReportsTable</code>.</p>
        <p><b>Assumptions</b></p>
        <ul>
          <li>file is named <code>reports-&lt;date&gt;.csv</code></li>
          <li>button is disabled while the table is loading</li>
        </ul>
      </div>
    </div>
  </div>
</div>
<p class="jb-step">Mention <b>@jingbong</b> on the opened GitHub PR to resume the same writable session and push follow-up commits.</p>
<div class="jb-thread">
  <div class="jb-thread-bar">GitHub PR #412 · acme/web · jingbong/eng-207-export-reports-as-csv</div>
  <div class="jb-c">
    <span class="jb-av">s</span>
    <div>
      <div class="jb-who"><b>sam</b> <span class="jb-muted">10:42 · inline review comment</span></div>
      <div class="jb-body"><p><span class="jb-at">@jingbong</span> escape cells starting with <code>=</code>, <code>+</code>, <code>-</code>, or <code>@</code> so Excel doesn't run formulas, and add a unit test.</p></div>
      <div class="jb-rx"><span>👀 1</span></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong[bot]</b> <span class="jb-muted">10:46</span></div>
      <div class="jb-body">
        <p><b>Updated <code>jingbong/eng-207-export-reports-as-csv</code>:</b></p>
        <ul><li>web: pushed <code>4d8e21a</code> to https://github.com/acme/web/pull/412</li></ul>
        <p>Prefixed formula-leading cells in <code>serializeCsvCell</code> and added tests in <code>reports.csv.test.ts</code>. All checks pass.</p>
      </div>
    </div>
  </div>
</div>
</div>

## 2. Parallel threads on the same issue

Because every thread owns its own session and checkout, people can ask
questions, explore options, and build competing implementations on the same
issue at the same time without blocking or overwriting each other.

<div class="jb-walkthrough not-content">
<div class="jb-issue">
  <div class="jb-muted">ENG-314</div>
  <div class="jb-issue-title">Per-tenant API rate limiting</div>
  <p>Enforce configurable per-tenant request limits on public API routes.</p>
</div>
<div class="jb-thread">
  <div class="jb-thread-bar">Thread 1 · read-only session (pinned to commit 8c12a0f)</div>
  <div class="jb-c">
    <span class="jb-av">m</span>
    <div>
      <div class="jb-who"><b>maya</b> <span class="jb-muted">11:02</span></div>
      <div class="jb-body"><p><span class="jb-at">@jingbong</span> where does the gateway currently resolve the tenant ID?</p></div>
      <div class="jb-rx"><span>👀 1</span></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">11:03</span></div>
      <div class="jb-body"><p>In <code>authMiddleware.ts</code> after JWT verification — it attaches <code>req.tenantId</code> before route handlers run.</p></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av">m</span>
    <div>
      <div class="jb-who"><b>maya</b> <span class="jb-muted">11:05</span></div>
      <div class="jb-body"><p><span class="jb-at">@jingbong</span> does that also run for API-key requests?</p></div>
      <div class="jb-rx"><span>👀 1</span></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">11:06</span></div>
      <div class="jb-body"><p>Yes — <code>apiKeyStrategy</code> sets the same <code>req.tenantId</code> field on line 64.</p></div>
    </div>
  </div>
</div>
<div class="jb-thread">
  <div class="jb-thread-bar">Thread 2 · build session #1 (branch jingbong/eng-314-rate-limiting)</div>
  <div class="jb-c">
    <span class="jb-av">m</span>
    <div>
      <div class="jb-who"><b>maya</b> <span class="jb-muted">11:10</span></div>
      <div class="jb-body"><p><span class="jb-at">@jingbong</span> build use a Redis token bucket</p></div>
      <div class="jb-rx"><span>👀 1</span></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">11:10</span></div>
      <div class="jb-body"><p>🔨 Building on <code>jingbong/eng-314-rate-limiting</code> from api <code>8c12a0f</code> (main).</p></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">11:24</span></div>
      <div class="jb-body"><p><b>Branch:</b> <code>jingbong/eng-314-rate-limiting</code></p><ul><li>api: https://github.com/acme/api/pull/501</li></ul></div>
    </div>
  </div>
</div>
<div class="jb-thread">
  <div class="jb-thread-bar">Thread 3 · build session #2 (branch jingbong/eng-314-rate-limiting-2)</div>
  <div class="jb-c">
    <span class="jb-av">s</span>
    <div>
      <div class="jb-who"><b>sam</b> <span class="jb-muted">11:12</span></div>
      <div class="jb-body"><p><span class="jb-at">@jingbong</span> build try an in-memory sliding window so we can compare complexity</p></div>
      <div class="jb-rx"><span>👀 1</span></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">11:12</span></div>
      <div class="jb-body"><p>🔨 Building on <code>jingbong/eng-314-rate-limiting-2</code> from api <code>8c12a0f</code> (main).</p></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">11:21</span></div>
      <div class="jb-body"><p><b>Branch:</b> <code>jingbong/eng-314-rate-limiting-2</code></p><ul><li>api: https://github.com/acme/api/pull/502</li></ul></div>
    </div>
  </div>
</div>
</div>

## 3. Working on GitHub PRs

Jingbong behaves differently depending on whether it created the PR or a
teammate did. In both cases, it only responds when explicitly `@mentioned`.

<div class="jb-walkthrough not-content">
<p class="jb-step"><b>Jingbong-created PR:</b> resumes the writable session, syncs <code>origin/&lt;branch&gt;</code> first, and pushes commits. A second mention while one is running is queued automatically.</p>
<div class="jb-thread">
  <div class="jb-thread-bar">GitHub PR #501 · acme/api · writable session (from build)</div>
  <div class="jb-c">
    <span class="jb-av">m</span>
    <div>
      <div class="jb-who"><b>maya</b> <span class="jb-muted">11:30</span></div>
      <div class="jb-body"><p><span class="jb-at">@jingbong</span> return a <code>Retry-After</code> header on 429 responses</p></div>
      <div class="jb-rx"><span>👀 1</span></div>
    </div>
  </div>
  <div class="jb-c">
    <span class="jb-av">s</span>
    <div>
      <div class="jb-who"><b>sam</b> <span class="jb-muted">11:31</span></div>
      <div class="jb-body"><p><span class="jb-at">@jingbong</span> also emit a metric counter when a tenant is throttled</p></div>
      <div class="jb-rx"><span>👀 1</span></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong[bot]</b> <span class="jb-muted">11:31</span></div>
      <div class="jb-body"><p>Received your request. It is queued and will start after Jingbong finishes the current task on this PR.</p></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong[bot]</b> <span class="jb-muted">11:34</span></div>
      <div class="jb-body"><p><b>Updated <code>jingbong/eng-314-rate-limiting</code>:</b> pushed <code>a71c309</code> with <code>Retry-After</code> header and tests.</p></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong[bot]</b> <span class="jb-muted">11:37</span></div>
      <div class="jb-body"><p><b>Updated <code>jingbong/eng-314-rate-limiting</code>:</b> pushed <code>e04f19b</code> with the <code>rate_limit_throttled_total</code> counter.</p></div>
    </div>
  </div>
</div>
<p class="jb-step"><b>External PR:</b> starts a <b>read-only</b> session checked out at the PR's head branch. Subsequent mentions resume it without touching the branch.</p>
<div class="jb-thread">
  <div class="jb-thread-bar">GitHub PR #509 · acme/api · read-only session (teammate's PR, head: feat/orders-index)</div>
  <div class="jb-c">
    <span class="jb-av">m</span>
    <div>
      <div class="jb-who"><b>maya</b> <span class="jb-muted">14:10 · PR comment</span></div>
      <div class="jb-body"><p><span class="jb-at">@jingbong</span> does this migration lock the <code>orders</code> table on Postgres 15?</p></div>
      <div class="jb-rx"><span>👀 1</span></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong[bot]</b> <span class="jb-muted">14:11</span></div>
      <div class="jb-body"><p>Yes — <code>0042_orders_idx.sql</code> uses <code>CREATE INDEX</code> without <code>CONCURRENTLY</code>, which takes a <code>SHARE</code> lock and blocks writes to <code>orders</code> while the index builds.</p></div>
    </div>
  </div>
</div>
</div>

## 4. Routing repos and pinning a base branch

When an issue isn't mapped to a repository yet, Jingbong holds the request
until you run `@jingbong repo <name…>`, then carries on automatically.

<div class="jb-walkthrough not-content">
<div class="jb-issue">
  <div class="jb-muted">ENG-418</div>
  <div class="jb-issue-title">Backport webhook signature check to 2.4</div>
  <p>Verify the HMAC header before parsing JSON payloads.</p>
</div>
<div class="jb-thread">
  <div class="jb-c">
    <span class="jb-av">s</span>
    <div>
      <div class="jb-who"><b>sam</b> <span class="jb-muted">15:01</span></div>
      <div class="jb-body"><p><span class="jb-at">@jingbong</span> cp</p></div>
      <div class="jb-rx"><span>👀 1</span></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">15:01</span></div>
      <div class="jb-body"><p>🤷 I don't know which repository ENG-418 belongs to: it has no project that maps to a repository.</p><p>Reply <code>@jingbong repo &lt;name&gt;</code> (several: <code>@jingbong repo &lt;name&gt; &lt;name&gt;</code>) and I'll carry on with this request. Repositories: <code>web</code>, <code>api</code>, <code>public-sdk</code>.</p></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av">s</span>
    <div>
      <div class="jb-who"><b>sam</b> <span class="jb-muted">15:02</span></div>
      <div class="jb-body"><p><span class="jb-at">@jingbong</span> repo api public-sdk</p></div>
    </div>
  </div>
  <div class="jb-c jb-r">
    <span class="jb-av jb-bot">j</span>
    <div>
      <div class="jb-who"><b>jingbong</b> <span class="jb-muted">15:02</span></div>
      <div class="jb-body"><p>📌 ENG-418 now uses <code>api</code>, <code>public-sdk</code> (tagged in the description). Carrying on with the waiting request.</p></div>
    </div>
  </div>
</div>
</div>

To branch from a non-default base — such as a release branch — edit the tag in
the issue description to include `#<ref>`:

```text
[repo=api#release/2.4] [repo=public-sdk]
```

Every new read-only session and `build` on `ENG-418` will fetch and branch
`api` from `release/2.4` instead of its default `baseBranch`. When a multi-repo
`build` spans both a public repo (`public-sdk`) and a private repo (`api`),
Jingbong opens the public PR first so the private PR can link to it, and scrubs
any mention of the private repo from the public commit message and PR.
