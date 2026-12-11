import { AgentActivityContentType } from "cyrus-core";
import { describe, expect, it, vi } from "vitest";
import { CommentThreadActivitySink } from "../../src/sinks/CommentThreadActivitySink.js";

function setup(formatHeader?: (sessionId: string) => Promise<string>) {
	const createComment = vi.fn().mockResolvedValue({ id: "reply-123" });
	const issueTracker = { createComment } as any;
	const sink = new CommentThreadActivitySink({
		workspaceId: "ws-1",
		issueTracker,
		issueId: "issue-1",
		rootCommentId: "root-1",
		formatHeader,
	});
	return { sink, createComment };
}

describe("CommentThreadActivitySink", () => {
	it("posts responses as thread replies with header", async () => {
		const { sink, createComment } = setup(async () => "commit `abc1234`");

		const result = await sink.postActivity("session-1", {
			type: AgentActivityContentType.Response,
			body: "Here is the answer.",
		});

		expect(result).toEqual({ activityId: "reply-123" });
		expect(createComment).toHaveBeenCalledWith("issue-1", {
			body: "commit `abc1234`\n\nHere is the answer.",
			parentId: "root-1",
		});
	});

	it("posts errors and elicitations as thread replies", async () => {
		const { sink, createComment } = setup();

		await sink.postActivity("session-1", {
			type: AgentActivityContentType.Error,
			body: "Something failed.",
		});
		await sink.postActivity("session-1", {
			type: AgentActivityContentType.Elicitation,
			body: "Which option?",
		});

		expect(createComment).toHaveBeenCalledTimes(2);
		expect(createComment).toHaveBeenNthCalledWith(1, "issue-1", {
			body: "Something failed.",
			parentId: "root-1",
		});
		expect(createComment).toHaveBeenNthCalledWith(2, "issue-1", {
			body: "Which option?",
			parentId: "root-1",
		});
	});

	it("drops thoughts, actions, and empty bodies", async () => {
		const { sink, createComment } = setup();

		await sink.postActivity("session-1", {
			type: AgentActivityContentType.Thought,
			body: "Thinking...",
		});
		await sink.postActivity("session-1", {
			type: AgentActivityContentType.Action,
			action: "Read",
			parameter: "foo.ts",
		});
		await sink.postActivity("session-1", {
			type: AgentActivityContentType.Response,
			body: "   ",
		});

		expect(createComment).not.toHaveBeenCalled();
	});

	it("posts reply without header when formatHeader throws", async () => {
		const { sink, createComment } = setup(async () => {
			throw new Error("git failed");
		});

		await sink.postActivity("session-1", {
			type: AgentActivityContentType.Response,
			body: "Still delivered.",
		});

		expect(createComment).toHaveBeenCalledWith("issue-1", {
			body: "Still delivered.",
			parentId: "root-1",
		});
	});

	it("rejects createAgentSession", async () => {
		const { sink } = setup();
		await expect(sink.createAgentSession("issue-1")).rejects.toThrow(
			"does not support Linear agent sessions",
		);
	});
});
