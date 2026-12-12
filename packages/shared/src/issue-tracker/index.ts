/**
 * Issue Tracker Abstraction Layer
 *
 * This module provides a platform-agnostic interface for issue tracking operations.
 *
 * @module issue-tracker
 */

// ============================================================================
// MAIN INTERFACE
// ============================================================================

export type { IIssueTrackerService } from "./IIssueTrackerService.js";

// ============================================================================
// EVENT TRANSPORT
// ============================================================================

export type {
	AgentEventTransportConfig,
	AgentEventTransportEvents,
	IAgentEventTransport,
} from "./IAgentEventTransport.js";

// ============================================================================
// CORE TYPES
// ============================================================================

// Explicitly re-export key types for documentation
export type {
	AgentActivityCreateInput,
	AgentActivityPayload,
} from "./types.js";
// Export all types and enums from types.ts
export * from "./types.js";

// ============================================================================
// WEBHOOK EVENT TYPES
// ============================================================================

export type { AgentEvent } from "./AgentEvent.js";

// ============================================================================
// MODULE METADATA
// ============================================================================

/**
 * Version of the issue tracker abstraction layer.
 */
export const VERSION = "1.0.0";

/**
 * Supported platform types.
 */
export const SUPPORTED_PLATFORMS = ["linear"] as const;

/**
 * Type for supported platform identifiers.
 */
export type SupportedPlatform = (typeof SUPPORTED_PLATFORMS)[number];
