import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RepositoryConfig } from "jingbong-shared";
import { describe, expect, it } from "vitest";
import { splitReplies } from "../../src/sinks/CommentThreadActivitySink.js";
import {
	buildBranchStem,
	buildBuildSkillPrompt,
	buildHiddenEnv,
	formatBuildReply,
	formatWritableFollowUpReply,
	normalizePrKey,
	parseBuildReport,
	parseGitHubSlugFromRemote,
	parsePrNumberFromUrl,
	scrubPrivateMentions,
} from "../../src/writableSession.js";

describe("build skill helpers", () => {
	it("swaps Linear's user prefix for jingbong/", () => {
		expect(buildBranchStem("alice/def-1-add-export", "DEF-1")).toBe(
			"jingbong/def-1-add-export",
		);
		expect(buildBranchStem(null, "DEF-1")).toBe("jingbong/DEF-1");
	});

	it("finds the JSON report in the final message", () => {
		expect(parseBuildReport('Done!\n{"summary": "ok", "repos": {}}')).toEqual({
			summary: "ok",
			repos: {},
		});
		expect(parseBuildReport("no json here")).toBeNull();
		expect(parseBuildReport("{broken")).toBeNull();
	});

	it("drops lines naming a private repository", () => {
		expect(
			scrubPrivateMentions(
				"Adds export\nSee acme/secret-repo for the server side\nTests pass",
				["secret-repo", "acme/secret-repo"],
			),
		).toEqual({ text: "Adds export\nTests pass", scrubbed: 1 });
	});

	it("parses GitHub slugs, PR numbers, and normalized PR keys", () => {
		expect(parseGitHubSlugFromRemote("https://github.com/Acme/Spock.git")).toBe(
			"Acme/Spock",
		);
		expect(parseGitHubSlugFromRemote("git@github.com:Acme/Spock.git")).toBe(
			"Acme/Spock",
		);
		expect(parseGitHubSlugFromRemote("https://gitlab.com/a/b.git")).toBeNull();

		expect(parsePrNumberFromUrl("https://github.com/Acme/Spock/pull/42")).toBe(
			42,
		);
		expect(parsePrNumberFromUrl("https://github.com/Acme/Spock")).toBeNull();
		expect(normalizePrKey("Acme/Spock", 42)).toBe("acme/spock#42");
	});

	it("blanks .env variables and secret process env vars in buildHiddenEnv", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hidden-env-"));
		try {
			writeFileSync(
				join(dir, ".env"),
				"LINEAR_API_KEY=lin_secret\nexport CUSTOM_FLAG=abc\n",
			);
			const hidden = await buildHiddenEnv(dir, {
				PATH: "/usr/bin",
				MY_AUTH_TOKEN: "tok",
				DB_PASSWORD: "pw",
				NORMAL_VAR: "keep",
			});
			expect(hidden.LINEAR_API_KEY).toBe("");
			expect(hidden.CUSTOM_FLAG).toBe("");
			expect(hidden.MY_AUTH_TOKEN).toBe("");
			expect(hidden.DB_PASSWORD).toBe("");
			expect(hidden.PATH).toBeUndefined();
			expect(hidden.NORMAL_VAR).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("builds single-repo and multi-repo build prompts with public/private warning", () => {
		const pubRepo = {
			id: "r1",
			name: "public-app",
			baseBranch: "main",
		} as RepositoryConfig;
		const privRepo = {
			id: "r2",
			name: "private-api",
			baseBranch: "main",
		} as RepositoryConfig;

		const prompt = buildBuildSkillPrompt({
			issue: {
				identifier: "ENG-9",
				title: "Add export",
				description: "Export CSV",
			} as any,
			skill: {
				name: "build",
				text: "Build carefully",
				readonly: false,
				build: true,
				argsRequired: false,
				newThread: false,
				openQuestionThreads: false,
				threadContext: false,
				args: "Use streaming",
				discussion: null,
			},
			repos: [pubRepo, privRepo],
			checkout: {
				mode: "writable",
				repos: {
					r1: {
						baseBranch: "main",
						branch: "jingbong/eng-9",
						startCommit: "aaaa111",
					},
					r2: {
						baseBranch: "main",
						branch: "jingbong/eng-9",
						startCommit: "bbbb222",
					},
				},
			},
			metadata: [
				{ repo: pubRepo, slug: "acme/public-app", isPublic: true },
				{ repo: privRepo, slug: "acme/private-api", isPublic: false },
			],
		});

		expect(prompt).toContain(
			"- public-app/: github.com/acme/public-app (PUBLIC)",
		);
		expect(prompt).toContain(
			"- private-api/: github.com/acme/private-api (private)",
		);
		expect(prompt).toContain("PUBLIC repositories (public-app)");
		expect(prompt).toContain("private repositories (private-api)");
		expect(prompt).toContain("Do not commit, push");
		expect(prompt).toContain("<requester_guidance>\nUse streaming");
	});

	it("formats build and follow-up replies cleanly", () => {
		const buildText = formatBuildReply(
			{
				summary: "Added CSV export",
				assumptions: ["UTF-8 encoding"],
			},
			{
				branch: "jingbong/eng-9",
				prs: [
					{
						repoId: "r1",
						repoName: "alpha",
						slug: "acme/alpha",
						branch: "jingbong/eng-9",
						commit: "1234567890",
						url: "https://github.com/acme/alpha/pull/7",
						prNumber: 7,
						isPublic: false,
						draft: false,
						created: true,
						failures: "",
					},
				],
				unchangedRepos: ["beta"],
				warnings: [],
				openedPrs: {
					r1: {
						slug: "acme/alpha",
						prNumber: 7,
						url: "https://github.com/acme/alpha/pull/7",
					},
				},
			},
		);
		expect(buildText).toContain("**Branch:** `jingbong/eng-9`");
		expect(buildText).toContain("https://github.com/acme/alpha/pull/7");
		expect(buildText).toContain("Unchanged: beta.");

		const followUp = formatWritableFollowUpReply("Fixed edge case.", {
			branch: "jingbong/eng-9",
			prs: [
				{
					repoId: "r1",
					repoName: "alpha",
					slug: "acme/alpha",
					branch: "jingbong/eng-9",
					commit: "abcdef12345",
					url: "https://github.com/acme/alpha/pull/7",
					prNumber: 7,
					isPublic: false,
					draft: false,
					created: false,
					failures: "",
				},
			],
			unchangedRepos: [],
			warnings: [],
			openedPrs: {},
		});
		expect(followUp).toContain("**Updated `jingbong/eng-9`:**");
		expect(followUp).toContain(
			"pushed `abcdef1` to https://github.com/acme/alpha/pull/7",
		);
		expect(followUp).toContain("Fixed edge case.");
	});
});

describe("readonly skill output", () => {
	it("splits replies on <<<reply>>> lines", () => {
		expect(
			splitReplies("First\n<<<reply>>>\nSecond\n<<<reply>>>  \n\n"),
		).toEqual(["First", "Second"]);
	});
});
