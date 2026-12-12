import type { AgentActivityContent } from "jingbong-shared";

/**
 * String literal type for activity signals.
 * Maps to platform-specific signal enums (e.g., Linear's AgentActivitySignal).
 */
export type ActivitySignal = "auth" | "select" | "stop" | "continue";

/**
 * Options for posting an activity.
 */
export interface ActivityPostOptions {
	/** Whether the activity is ephemeral (disappears when replaced by next activity) */
	ephemeral?: boolean;
	/** Signal modifier for how the activity should be interpreted */
	signal?: ActivitySignal;
	/** Additional metadata for the signal */
	signalMetadata?: Record<string, unknown>;
}

/**
 * Result of posting an activity.
 */
export interface ActivityPostResult {
	/** The ID of the created activity, if available */
	activityId?: string;
}

/**
 * Interface for activity sinks that receive and process agent session activities.
 *
 * IActivitySink decouples activity posting from IIssueTrackerService, enabling
 * multiple activity sinks (Linear workspaces, GitHub, etc.) to receive session
 * activities based on session context.
 *
 * Implementations should:
 * - Provide a unique identifier (workspace ID, org ID, etc.)
 * - Support posting activities to sessions
 */
export interface IActivitySink {
	/**
	 * Unique identifier for this sink (e.g., Linear workspace ID, GitHub org ID).
	 */
	readonly id: string;

	/**
	 * Post an activity to an existing session.
	 *
	 * @param sessionId - The session ID to post to
	 * @param activity - The activity content (thought, action, response, error, etc.)
	 * @param options - Optional settings for ephemeral, signal, signalMetadata
	 * @returns Promise that resolves with the result of the activity post
	 */
	postActivity(
		sessionId: string,
		activity: AgentActivityContent,
		options?: ActivityPostOptions,
	): Promise<ActivityPostResult>;
}
