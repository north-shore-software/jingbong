import type { AgentActivityContent, IIssueTrackerService } from "cyrus-core";
import type {
	ActivityPostOptions,
	ActivityPostResult,
	IActivitySink,
} from "./IActivitySink.js";

export interface CommentThreadActivitySinkOptions {
	workspaceId: string;
	issueTracker: IIssueTrackerService;
	issueId: string;
	rootCommentId: string;
	/** Optional header line prepended to every posted reply (commit · session · model). */
	formatHeader?: (sessionId: string) => Promise<string>;
}

const POSTED_TYPES = new Set(["response", "error", "elicitation"]);

/**
 * Activity sink for Linear comment-thread sessions.
 *
 * Posts responses, errors, and elicitations as replies in the originating
 * comment thread, and drops internal timeline activities (thoughts, tool
 * actions, status updates).
 */
export class CommentThreadActivitySink implements IActivitySink {
	public readonly id: string;
	private readonly issueTracker: IIssueTrackerService;
	private readonly issueId: string;
	private readonly rootCommentId: string;
	private readonly formatHeader?: (sessionId: string) => Promise<string>;

	constructor(options: CommentThreadActivitySinkOptions) {
		this.id = options.workspaceId;
		this.issueTracker = options.issueTracker;
		this.issueId = options.issueId;
		this.rootCommentId = options.rootCommentId;
		this.formatHeader = options.formatHeader;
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

		let header = "";
		if (this.formatHeader) {
			try {
				header = (await this.formatHeader(sessionId)) ?? "";
			} catch {
				// Post the reply without a header rather than dropping it
			}
		}

		const comment = await this.issueTracker.createComment(this.issueId, {
			body: header ? `${header}\n\n${content.body}` : content.body,
			parentId: this.rootCommentId,
		});

		return { activityId: comment?.id };
	}

	async createAgentSession(_issueId: string): Promise<string> {
		throw new Error(
			"CommentThreadActivitySink does not support Linear agent sessions",
		);
	}
}
