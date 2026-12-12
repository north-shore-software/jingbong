import type { AgentActivityContent, IIssueTrackerService } from "jingbong-core";
import type {
	ActivityPostOptions,
	ActivityPostResult,
	IActivitySink,
} from "./IActivitySink.js";

/** Output lines of exactly this split the agent's answer into separate replies. */
export const REPLY_SEPARATOR = /^<<<reply>>>[ \t]*$/m;

/** The agent's output split on REPLY_SEPARATOR, without empty parts. */
export function splitReplies(text: string): string[] {
	return text
		.split(REPLY_SEPARATOR)
		.map((part) => part.trim())
		.filter(Boolean);
}

/**
 * Optional output-shaping rules for skill-initiated comment sessions (`cp`,
 * `opt`, 🤔). One-shot fields (`newThread`, `openQuestionThreads`,
 * `quotedPrefix`) are consumed when the first response is posted so follow-up
 * replies in the same thread behave as normal thread messages.
 */
export interface CommentThreadOutputShaping {
	/** Split response text on `<<<reply>>>` lines into multiple comments. */
	splitReplies?: boolean;
	/** Post the first response part as a new top-level comment (consumed once posted). */
	newThread?: boolean;
	/**
	 * Post parts after the first as standalone open-question threads and resolve
	 * stale earlier ones (consumed once posted).
	 */
	openQuestionThreads?: {
		postOpenQuestions: (
			questions: string[],
		) => Promise<{ posted: number; resolved: number }>;
	};
	/** Quoted prefix prepended to the first reply body (e.g. 🤔 reaction, consumed once posted). */
	quotedPrefix?: string;
	/** Prefix prepended with `⚠️ ` to error messages when not already prefixed. */
	errorPrefix?: string;
	/** Fallback parent comment ID for errors/elicitations before `newThread` creates a thread. */
	errorParentId?: string;
	/** Invoked with the newly created top-level comment ID when `newThread` posts. */
	onThreadCreated?: (rootCommentId: string) => void;
}

export interface CommentThreadActivitySinkOptions {
	workspaceId: string;
	issueTracker: IIssueTrackerService;
	issueId: string;
	rootCommentId?: string;
	/** Optional header line prepended to every posted reply (commit · session · model). */
	formatHeader?: (sessionId: string) => Promise<string>;
	/** Optional skill output-shaping configuration. */
	shaping?: CommentThreadOutputShaping;
}

const POSTED_TYPES = new Set(["response", "error", "elicitation"]);

/**
 * Activity sink for Linear comment-thread sessions.
 *
 * Posts responses, errors, and elicitations as replies in the originating
 * comment thread (or creates a new top-level thread / splits replies / posts
 * open-question threads when configured with `shaping`), and drops internal
 * timeline activities (thoughts, tool actions, status updates).
 */
export class CommentThreadActivitySink implements IActivitySink {
	public readonly id: string;
	private readonly issueTracker: IIssueTrackerService;
	private readonly issueId: string;
	private rootCommentId?: string;
	private readonly formatHeader?: (sessionId: string) => Promise<string>;
	private readonly shaping?: CommentThreadOutputShaping;
	private postedActivities = 0;
	private deferResponses = false;
	private deferredResponse?: string;
	private deferredError?: string;

	constructor(options: CommentThreadActivitySinkOptions) {
		this.id = options.workspaceId;
		this.issueTracker = options.issueTracker;
		this.issueId = options.issueId;
		this.rootCommentId = options.rootCommentId;
		this.formatHeader = options.formatHeader;
		this.shaping = options.shaping ? { ...options.shaping } : undefined;
	}

	/**
	 * Enable or disable response/error deferral. Used during writable session
	 * turns so Jingbong can commit, push, and open/update PRs before posting the
	 * final formatted reply.
	 */
	setDeferResponses(defer: boolean): void {
		this.deferResponses = defer;
		if (defer) {
			this.deferredResponse = undefined;
			this.deferredError = undefined;
		}
	}

	/** Consume and clear any response/error captured while `deferResponses` was active. */
	consumeDeferredResult(): { response?: string; error?: string } {
		const result = {
			response: this.deferredResponse,
			error: this.deferredError,
		};
		this.deferredResponse = undefined;
		this.deferredError = undefined;
		return result;
	}

	/** Post a final response immediately, bypassing `deferResponses`. */
	async postImmediateResponse(
		sessionId: string,
		body: string,
	): Promise<ActivityPostResult> {
		if (!body.trim()) return {};
		return this.postResponse(sessionId, body);
	}

	/** Post a final error immediately, bypassing `deferResponses`. */
	async postImmediateError(
		sessionId: string,
		body: string,
	): Promise<ActivityPostResult> {
		if (!body.trim()) return {};
		return this.postErrorOrElicitation(sessionId, "error", body);
	}

	/** Whether this sink has posted at least one comment (response/error/elicitation). */
	hasPostedActivity(): boolean {
		return this.postedActivities > 0;
	}

	/** Current thread root comment ID, if known. */
	getRootCommentId(): string | undefined {
		return this.rootCommentId;
	}

	async postActivity(
		sessionId: string,
		activity: AgentActivityContent,
		_options?: ActivityPostOptions,
	): Promise<ActivityPostResult> {
		const content = activity as { type?: string; body?: string };
		if (!content?.type || !POSTED_TYPES.has(content.type)) {
			return {};
		}
		if (!content.body?.trim()) {
			return {};
		}

		if (this.deferResponses) {
			if (content.type === "response") {
				this.deferredResponse = content.body;
				return {};
			}
			if (content.type === "error") {
				this.deferredError = content.body;
				return {};
			}
		}

		if (content.type === "response") {
			return this.postResponse(sessionId, content.body);
		}

		return this.postErrorOrElicitation(
			sessionId,
			content.type as "error" | "elicitation",
			content.body,
		);
	}

	private async postErrorOrElicitation(
		sessionId: string,
		type: "error" | "elicitation",
		rawBody: string,
	): Promise<ActivityPostResult> {
		const parentId = this.rootCommentId ?? this.shaping?.errorParentId;
		let body = rawBody;
		if (
			type === "error" &&
			this.shaping?.errorPrefix &&
			!body.trimStart().startsWith("⚠️")
		) {
			body = `⚠️ ${this.shaping.errorPrefix}${body.slice(0, 1000)}`;
		}

		let header = "";
		if (this.formatHeader && !this.shaping?.errorPrefix) {
			try {
				header = (await this.formatHeader(sessionId)) ?? "";
			} catch {
				// Post without a header rather than dropping it
			}
		}

		const comment = await this.issueTracker.createComment(this.issueId, {
			body: header ? `${header}\n\n${body}` : body,
			parentId,
		});
		this.postedActivities += 1;

		return { activityId: comment?.id };
	}

	private async postResponse(
		sessionId: string,
		rawBody: string,
	): Promise<ActivityPostResult> {
		const parts = this.shaping?.splitReplies
			? splitReplies(rawBody)
			: [rawBody];
		if (parts.length === 0) {
			return {};
		}

		let header = "";
		if (this.formatHeader) {
			try {
				header = (await this.formatHeader(sessionId)) ?? "";
			} catch {
				// Post the reply without a header rather than dropping it
			}
		}

		const isNewThread = Boolean(this.shaping?.newThread && !this.rootCommentId);
		const quoted = this.shaping?.quotedPrefix ?? "";
		if (this.shaping?.quotedPrefix) {
			this.shaping.quotedPrefix = undefined;
		}

		const firstBody = `${header ? `${header}\n\n` : ""}${quoted}${parts[0]}`;
		const first = await this.issueTracker.createComment(this.issueId, {
			body: firstBody,
			parentId: isNewThread ? undefined : this.rootCommentId,
		});
		this.postedActivities += 1;

		if (isNewThread) {
			if (this.shaping) {
				this.shaping.newThread = false;
			}
			if (first?.id) {
				this.rootCommentId = first.id;
				this.shaping?.onThreadCreated?.(first.id);
			}
		}

		if (this.shaping?.openQuestionThreads) {
			const openQuestions = this.shaping.openQuestionThreads;
			this.shaping.openQuestionThreads = undefined;
			await openQuestions.postOpenQuestions(parts.slice(1));
		} else if (parts.length > 1) {
			const replyParentId = isNewThread ? first?.id : this.rootCommentId;
			// Post one at a time so the replies keep their order in the thread
			for (const part of parts.slice(1)) {
				await this.issueTracker.createComment(this.issueId, {
					body: part,
					parentId: replyParentId,
				});
			}
		}

		return { activityId: first?.id };
	}

	async createAgentSession(_issueId: string): Promise<string> {
		throw new Error(
			"CommentThreadActivitySink does not support Linear agent sessions",
		);
	}
}
