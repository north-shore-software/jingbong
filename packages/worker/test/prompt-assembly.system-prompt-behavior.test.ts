/**
 * Prompt Assembly Tests - System Prompt Behavior
 *
 * Tests system prompt loading based on label configuration.
 */

import { describe, expect, it } from "vitest";
import { createTestWorker, scenario } from "./prompt-assembly-utils.js";

describe("Prompt Assembly - System Prompt Behavior", () => {
	it("should return system prompt with shared instructions when no labels configured", async () => {
		const worker = createTestWorker();

		const session = {
			issueId: "d4e5f6a7-b8c9-0123-def1-234567890123",
			workspace: { path: "/test/repo" },
			metadata: {},
		};

		const issue = {
			id: "d4e5f6a7-b8c9-0123-def1-234567890123",
			identifier: "CEE-1000",
			title: "Task without system prompt",
			description: "Example task",
		};

		const repository = {
			id: "repo-uuid-4567-8901-23de-f12345678901",
			path: "/test/repo",
		};

		const result = await scenario(worker)
			.newSession()
			.assignmentBased()
			.withSession(session)
			.withIssue(issue)
			.withRepository(repository)
			.withUserComment("")
			.withLabels()
			.expectUserPrompt(`<context>
  <repository>undefined</repository>
  <working_directory>/test/repo</working_directory>
  <base_branch>main</base_branch>
</context>

<linear_issue>
  <id>d4e5f6a7-b8c9-0123-def1-234567890123</id>
  <identifier>CEE-1000</identifier>
  <title>Task without system prompt</title>
  <description>
Example task
  </description>
  <state>Unknown</state>
  <priority>None</priority>
  <url></url>
  <assignee>
    <linear_display_name></linear_display_name>
    <linear_profile_url></linear_profile_url>
    <github_username></github_username>
    <github_user_id></github_user_id>
    <github_noreply_email></github_noreply_email>
  </assignee>
</linear_issue>

<linear_comments>
No comments yet.
</linear_comments>`)
			.expectPromptType("fallback")
			.expectComponents("issue-context")
			.verify();

		// Verify system prompt contains shared instructions
		expect(result.systemPrompt).toBeDefined();
		expect(result.systemPrompt).toContain("<task_management_instructions>");
		expect(result.systemPrompt).toContain(
			"CRITICAL: You MUST use the Task tools",
		);
	});
});
