/**
 * Activity sinks for posting agent session activities to various platforms.
 *
 * @module sinks
 */

export type {
	CommentThreadActivitySinkOptions,
	CommentThreadOutputShaping,
} from "./CommentThreadActivitySink.js";
export {
	CommentThreadActivitySink,
	REPLY_SEPARATOR,
	splitReplies,
} from "./CommentThreadActivitySink.js";
export type {
	ActivityPostOptions,
	ActivityPostResult,
	ActivitySignal,
	IActivitySink,
} from "./IActivitySink.js";
export { LinearActivitySink } from "./LinearActivitySink.js";
export { NoopActivitySink } from "./NoopActivitySink.js";
