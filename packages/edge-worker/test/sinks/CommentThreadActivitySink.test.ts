import { AgentActivityContentType } from "jingbong-core";
import { describe, expect, it, vi } from "vitest";
import {
	CommentThreadActivitySink,
	type CommentThreadOutputShaping,
	splitReplies,
} from "../../src/sinks/CommentThreadActivitySink.js";

function setup(
	opts: {
		rootCommentId?: string | undefined;
		formatHeader?: (sessionId: string) => Promise<string>;
		shaping?: CommentThreadOutputShaping;
	} = {},
) {
	const rootCommentId = "rootCommentId" in opts ? opts.rootCommentId : "root-1";
	const { formatHeader, shaping } = opts;
	let seq = 0;
	const createComment = vi
		.fn()
		.mockImplementation(async () => ({ id: `reply-${++seq}` }));
	const issueTracker = { createComment } as any;
	const sink = new CommentThreadActivitySink({
		workspaceId: "ws-1",
		issueTracker,
		issueId: "issue-1",
		rootCommentId,
		formatHeader,
		shaping,
	});
	return { sink, createComment };
}

describe("CommentThreadActivitySink", () => {
	it("posts responses as thread replies with header", async () => {
		const { sink, createComment } = setup({
			formatHeader: async () => "commit `abc1234`",
		});

		const result = await sink.postActivity("session-1", {
			type: AgentActivityContentType.Response,
			body: "Here is the answer.",
		});

		expect(result).toEqual({ activityId: "reply-1" });
		expect(sink.hasPostedActivity()).toBe(true);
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

		expect(sink.hasPostedActivity()).toBe(false);
		expect(createComment).not.toHaveBeenCalled();
	});

	it("posts reply without header when formatHeader throws", async () => {
		const { sink, createComment } = setup({
			formatHeader: async () => {
				throw new Error("git failed");
			},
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

	it("creates a new top-level thread, splits <<<reply>>> parts under it, notifies onThreadCreated, and consumes one-shot shaping", async () => {
		const onThreadCreated = vi.fn();
		const { sink, createComment } = setup({
			rootCommentId: undefined,
			formatHeader: async () => "commit `1111111`",
			shaping: {
				splitReplies: true,
				newThread: true,
				quotedPrefix: "> Original question\n\n",
				onThreadCreated,
			},
		});

		await sink.postActivity("session-1", {
			type: AgentActivityContentType.Response,
			body: "**Question:** How?\n<<<reply>>>\n**Option A**\n<<<reply>>>\n**Option B**",
		});

		expect(onThreadCreated).toHaveBeenCalledWith("reply-1");
		expect(sink.getRootCommentId()).toBe("reply-1");
		expect(createComment).toHaveBeenNthCalledWith(1, "issue-1", {
			body: "commit `1111111`\n\n> Original question\n\n**Question:** How?",
			parentId: undefined,
		});
		expect(createComment).toHaveBeenNthCalledWith(2, "issue-1", {
			body: "**Option A**",
			parentId: "reply-1",
		});
		expect(createComment).toHaveBeenNthCalledWith(3, "issue-1", {
			body: "**Option B**",
			parentId: "reply-1",
		});

		// Follow-up response replies in the created thread without re-quoting or starting another thread
		await sink.postActivity("session-1", {
			type: AgentActivityContentType.Response,
			body: "Follow-up clarification",
		});

		expect(onThreadCreated).toHaveBeenCalledTimes(1);
		expect(createComment).toHaveBeenNthCalledWith(4, "issue-1", {
			body: "commit `1111111`\n\nFollow-up clarification",
			parentId: "reply-1",
		});
	});

	it("routes later parts to openQuestionThreads on the initial response only", async () => {
		const postOpenQuestions = vi
			.fn()
			.mockResolvedValue({ posted: 2, resolved: 1 });
		const { sink, createComment } = setup({
			rootCommentId: "cp-root",
			formatHeader: async () => "commit `2222222`",
			shaping: {
				splitReplies: true,
				openQuestionThreads: { postOpenQuestions },
			},
		});

		await sink.postActivity("session-cp", {
			type: AgentActivityContentType.Response,
			body: "**Suggested title:** T\n\n### Write-up\nBody\n<<<reply>>>\nQuestion 1?\n<<<reply>>>\nQuestion 2?",
		});

		expect(createComment).toHaveBeenCalledTimes(1);
		expect(createComment).toHaveBeenCalledWith("issue-1", {
			body: "commit `2222222`\n\n**Suggested title:** T\n\n### Write-up\nBody",
			parentId: "cp-root",
		});
		expect(postOpenQuestions).toHaveBeenCalledWith([
			"Question 1?",
			"Question 2?",
		]);

		// Follow-up in the cp thread must NOT invoke postOpenQuestions again
		await sink.postActivity("session-cp", {
			type: AgentActivityContentType.Response,
			body: "Follow-up reply",
		});
		expect(postOpenQuestions).toHaveBeenCalledTimes(1);
		expect(createComment).toHaveBeenCalledTimes(2);
	});

	it("uses errorPrefix and errorParentId when an error occurs before newThread posts", async () => {
		const { sink, createComment } = setup({
			rootCommentId: undefined,
			formatHeader: async () => "commit `3333333`",
			shaping: {
				newThread: true,
				errorPrefix: "`opt` failed: ",
				errorParentId: "requester-thread",
			},
		});

		await sink.postActivity("session-opt", {
			type: AgentActivityContentType.Error,
			body: "runner timed out",
		});

		expect(createComment).toHaveBeenCalledWith("issue-1", {
			body: "⚠️ `opt` failed: runner timed out",
			parentId: "requester-thread",
		});
	});

	it("defers responses/errors while deferResponses is enabled and posts on immediate flush", async () => {
		const { sink, createComment } = setup({
			formatHeader: async () => "commit `4444444`",
		});

		sink.setDeferResponses(true);
		await sink.postActivity("session-1", {
			type: AgentActivityContentType.Response,
			body: '{"summary":"raw json"}',
		});
		expect(createComment).not.toHaveBeenCalled();
		expect(sink.hasPostedActivity()).toBe(false);

		const deferred = sink.consumeDeferredResult();
		expect(deferred).toEqual({
			response: '{"summary":"raw json"}',
			error: undefined,
		});

		sink.setDeferResponses(false);
		await sink.postImmediateResponse("session-1", "Formatted build summary");
		expect(createComment).toHaveBeenCalledWith("issue-1", {
			body: "commit `4444444`\n\nFormatted build summary",
			parentId: "root-1",
		});
		expect(sink.hasPostedActivity()).toBe(true);
	});

	it("rejects createAgentSession", async () => {
		const { sink } = setup();
		await expect(sink.createAgentSession("issue-1")).rejects.toThrow(
			"does not support Linear agent sessions",
		);
	});

	it("exports splitReplies matching <<<reply>>> separator lines", () => {
		expect(splitReplies("A\n<<<reply>>>  \nB\n<<<reply>>>\n\n")).toEqual([
			"A",
			"B",
		]);
	});
});
