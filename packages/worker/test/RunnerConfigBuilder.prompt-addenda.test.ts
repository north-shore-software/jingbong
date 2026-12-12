import type { ILogger } from "jingbong-shared";
import { describe, expect, it } from "vitest";
import { GITHUB_CLI_MEDIA_PROMPT_ADDENDUM } from "../src/prompts/githubCliMediaPromptAddendum.js";
import {
	type IMcpConfigProvider,
	type IRunnerSelector,
	RunnerConfigBuilder,
} from "../src/RunnerConfigBuilder.js";

const silentLogger: ILogger = {
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {},
} as unknown as ILogger;

function makeBuilder(): RunnerConfigBuilder {
	const mcpConfigProvider: IMcpConfigProvider = {
		buildMcpConfig: () => ({}),
		buildMergedMcpConfigPath: () => undefined,
	};
	const runnerSelector: IRunnerSelector = {
		determineRunnerSelection: () => ({ runnerType: "claude" as const }),
		getDefaultRunner: () => "claude",
		getDefaultModelForRunner: () => "",
		getDefaultFallbackModelForRunner: () => "",
	};
	return new RunnerConfigBuilder(mcpConfigProvider, runnerSelector);
}

function buildIssuePrompt(builder: RunnerConfigBuilder): string | undefined {
	return builder.buildIssueConfig({
		session: {
			issueId: "issue-1",
			workspace: { path: "/tmp/worktree" },
			issue: { identifier: "TEST-1" },
		} as any,
		repository: { id: "repo-1", path: "/tmp/repo" } as any,
		sessionId: "issue-session",
		systemPrompt: "Base prompt.",
		allowedTools: ["Read(**)"],
		allowedDirectories: ["/tmp/worktree"],
		disallowedTools: [],
		labels: [],
		jingbongHome: "/tmp/cyrus",
		logger: silentLogger,
		onMessage: () => {},
		onError: () => {},
		requireLinearWorkspaceId: () => "workspace-1",
	}).config.appendSystemPrompt;
}

describe("RunnerConfigBuilder prompt addenda", () => {
	it("adds GitHub media guidance to issue prompts", () => {
		expect(buildIssuePrompt(makeBuilder())).toBe(
			`Base prompt.\n\n${GITHUB_CLI_MEDIA_PROMPT_ADDENDUM}`,
		);
	});
});
