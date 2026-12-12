/**
 * Platform-agnostic interface for agent event transport.
 *
 * This interface defines how webhook events from issue tracking platforms
 * are received, verified, and delivered to the application. It abstracts
 * away platform-specific details like HTTP endpoints, signature verification,
 * and payload structures.
 *
 * @module issue-tracker/IAgentEventTransport
 */

import type { FastifyInstance } from "fastify";
import type { AgentEvent } from "./AgentEvent.js";

/**
 * Base configuration shared by all event transports.
 */
interface AgentEventTransportConfigBase {
	/**
	 * Fastify server instance to register webhook endpoints with.
	 */
	fastifyServer: FastifyInstance;
}

/**
 * Configuration for Linear event transport.
 * Uses Linear's webhook signature verification.
 */
export interface LinearDirectEventTransportConfig
	extends AgentEventTransportConfigBase {
	platform: "linear";
	/**
	 * Linear webhook secret (LINEAR_WEBHOOK_SECRET) for signature verification.
	 */
	secret: string;
}

/**
 * Event transport configuration.
 */
export type AgentEventTransportConfig = LinearDirectEventTransportConfig;

/**
 * Event handlers for agent event transport.
 */
export interface AgentEventTransportEvents {
	/**
	 * Emitted when a valid webhook event is received.
	 * @param event - The verified webhook event
	 */
	event: (event: AgentEvent) => void;

	/**
	 * Emitted when an error occurs during event processing.
	 * @param error - The error that occurred
	 */
	error: (error: Error) => void;
}

/**
 * Platform-agnostic transport for receiving and delivering agent events.
 *
 * Events:
 * - 'event': Emitted when a verified webhook payload is received
 * - 'error': Emitted when an error occurs during event processing
 */
export interface IAgentEventTransport {
	/**
	 * Register HTTP endpoints with the Fastify server.
	 */
	register(): void;

	/**
	 * Register an event listener.
	 */
	on<K extends keyof AgentEventTransportEvents>(
		event: K,
		listener: AgentEventTransportEvents[K],
	): void;

	/**
	 * Remove all event listeners.
	 */
	removeAllListeners(): void;
}
