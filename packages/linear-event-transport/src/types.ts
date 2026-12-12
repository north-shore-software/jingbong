/**
 * Types for Linear event transport
 */

import type { FastifyInstance } from "fastify";
import type { AgentEvent, InternalMessage } from "jingbong-core";

/**
 * Configuration for LinearEventTransport
 */
export interface LinearEventTransportConfig {
	/** Fastify server instance to mount routes on */
	fastifyServer: FastifyInstance;
	/** Linear webhook signing secret (LINEAR_WEBHOOK_SECRET) */
	secret: string;
	/** Optional IP allowlist for webhook source validation */
	ipAllowlist?: readonly string[];
}

/**
 * Events emitted by LinearEventTransport
 */
export interface LinearEventTransportEvents {
	/** Emitted when a webhook is received and verified (legacy) */
	event: (event: AgentEvent) => void;
	/** Emitted when a unified internal message is received */
	message: (message: InternalMessage) => void;
	/** Emitted when an error occurs */
	error: (error: Error) => void;
}
