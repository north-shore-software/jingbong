import type {
	ILogger,
	Issue,
	RepositoryConfig,
	SessionCheckout,
	Workspace,
} from "cyrus-core";
import type { LinearIssueTrackerService } from "cyrus-linear-event-transport";
import type { CommentThreadOutputShaping } from "../sinks/CommentThreadActivitySink.js";
import type { SessionMode } from "../ToolPermissionResolver.js";
import type { CommentSkill } from "./skills.js";

export interface CommentSessionCreator {
	id: string;
	name?: string;
	email?: string;
}

export interface RoutedRepositories {
	repositories: RepositoryConfig[];
	baseBranchOverrides?: Map<string, string>;
	routingMethod?: string;
}

export interface StartCommentSessionRequest {
	sessionId: string;
	/** Short, filesystem-safe key used for the session's worktree path */
	sessionKey: string;
	mode: SessionMode;
	workspaceId: string;
	issue: Issue;
	/**
	 * Thread root comment ID to reply under. Omitted for `thread: new` skills
	 * (such as `opt` and 🤔) until the first top-level reply is posted.
	 */
	rootCommentId?: string;
	commentId: string;
	prompt: string;
	repositories: RepositoryConfig[];
	baseBranchOverrides?: Map<string, string>;
	routingMethod?: string;
	creator?: CommentSessionCreator;
	createdAt?: string;
	/**
	 * Build the initial prompt directly from the created session checkout
	 * instead of using default mention prompt assembly (used by readonly skills).
	 */
	buildInitialPrompt?: (
		checkout: SessionCheckout,
		workspace: Workspace,
	) => Promise<{ userPrompt: string; systemPrompt?: string }>;
	/** Optional output-shaping rules for the session's CommentThreadActivitySink. */
	outputShaping?: CommentThreadOutputShaping;
	/**
	 * Whether to bind `rootCommentId -> sessionId` when `rootCommentId` is not
	 * already bound to a session. Defaults to true.
	 */
	bindThread?: boolean;
	/**
	 * If true, nudge the runner up to twice when it exits without posting any
	 * response or error (handles providers that occasionally emit empty final
	 * messages), and post an error if still empty.
	 */
	nudgeOnEmptyResponse?: boolean;
}

export interface PromptCommentSessionRequest {
	sessionId: string;
	workspaceId: string;
	issue: Issue;
	rootCommentId: string;
	commentId: string;
	prompt: string;
	creator?: CommentSessionCreator;
	createdAt?: string;
}

/** What comment mode needs from the EdgeWorker. */
export interface CommentModeHost {
	logger: ILogger;
	cyrusHome: string;
	opencodeDefaultModel(): string | undefined;
	/** Mints GitHub App installation tokens; null when no App is configured. */
	gitHubAppTokenProvider(): {
		getToken(): Promise<string>;
		getTokenForRepo(slug: string): Promise<string>;
	} | null;
}

/** A skill invocation: the skill plus what the requester gave it. */
export interface SkillRequest extends CommentSkill {
	args: string;
	/** Run from a 🤔 reaction: the reacted-to comment is the question. */
	fromReaction?: boolean;
	/** The thread this was asked from, up to `until`, for thread-context skills. */
	discussion: { rootId: string; until: string } | null;
}

export interface SkillRunContext {
	host: CommentModeHost;
	tracker: LinearIssueTrackerService;
	workspaceId: string;
	issue: Issue;
	/** The comment that asked for the skill (or that was reacted to). */
	commentId: string;
	/** Thread to reply in; null for a new top-level comment. */
	rootId: string | null;
	skill: SkillRequest;
	/** The issue's repositories, as the routing rules picked them (never empty). */
	repos: RepositoryConfig[];
	botId: string | undefined;
}

/** The workspace's active repositories: what "@handle repo" can choose from. */
export function workspaceRepos(
	repos: RepositoryConfig[],
	workspaceId: string,
): RepositoryConfig[] {
	return repos.filter(
		(r) => r.linearWorkspaceId === workspaceId && r.isActive !== false,
	);
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
