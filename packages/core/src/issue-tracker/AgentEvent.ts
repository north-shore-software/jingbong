/**
 * AgentEvent type alias for webhook event payloads.
 *
 * This module provides a platform-agnostic type alias for webhook events.
 * The implementation uses Linear's webhook payload types, but this is hidden
 * from consuming code through the type alias.
 *
 * @module issue-tracker/AgentEvent
 */

import type { LinearWebhookPayload } from "@linear/sdk/webhooks";

/**
 * Platform-agnostic webhook event type.
 *
 * This type represents webhook events from the issue tracking platform.
 * Currently backed by Linear's webhook payload type.
 *
 * @see {@link LinearWebhookPayload} for the underlying Linear type structure
 */
export type AgentEvent = LinearWebhookPayload;
