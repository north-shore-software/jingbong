import { EventEmitter } from "node:events";
import {
	LinearWebhookClient,
	type LinearWebhookPayload,
} from "@linear/sdk/webhooks";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { IAgentEventTransport, TranslationContext } from "jingbong-core";
import { createLogger, type ILogger, ipMatchesAllowlist } from "jingbong-core";
import { LinearMessageTranslator } from "./LinearMessageTranslator.js";
import type {
	LinearEventTransportConfig,
	LinearEventTransportEvents,
} from "./types.js";

export declare interface LinearEventTransport {
	on<K extends keyof LinearEventTransportEvents>(
		event: K,
		listener: LinearEventTransportEvents[K],
	): this;
	emit<K extends keyof LinearEventTransportEvents>(
		event: K,
		...args: Parameters<LinearEventTransportEvents[K]>
	): boolean;
}

/**
 * LinearEventTransport - Handles direct Linear webhook delivery
 *
 * Registers POST /linear-webhook (plus POST /webhook as a deprecated alias)
 * on a Fastify server and verifies incoming webhooks using Linear's
 * HMAC signature (`linear-signature` header).
 */
export class LinearEventTransport
	extends EventEmitter
	implements IAgentEventTransport
{
	private config: LinearEventTransportConfig;
	private linearWebhookClient: LinearWebhookClient | null = null;
	private logger: ILogger;
	private messageTranslator: LinearMessageTranslator;
	private translationContext: TranslationContext;

	constructor(
		config: LinearEventTransportConfig,
		logger?: ILogger,
		translationContext?: TranslationContext,
	) {
		super();
		this.config = config;
		this.logger = logger ?? createLogger({ component: "LinearEventTransport" });
		this.messageTranslator = new LinearMessageTranslator();
		this.translationContext = translationContext ?? {};

		if (config.secret) {
			this.linearWebhookClient = new LinearWebhookClient(config.secret);
		}
	}

	/**
	 * Set the translation context for message translation.
	 * This allows setting Linear API tokens and other context after construction.
	 */
	setTranslationContext(context: TranslationContext): void {
		this.translationContext = { ...this.translationContext, ...context };
	}

	/**
	 * Register the /linear-webhook endpoint (plus the deprecated /webhook alias)
	 * with the Fastify server.
	 */
	register(): void {
		const handler = async (
			request: FastifyRequest,
			reply: FastifyReply,
		): Promise<void> => {
			try {
				await this.handleWebhook(request, reply);
			} catch (error) {
				const err = new Error("Webhook error");
				if (error instanceof Error) {
					err.cause = error;
				}
				this.logger.error("Webhook error", err);
				this.emit("error", err);
				reply.code(500).send({ error: "Internal server error" });
			}
		};

		this.config.fastifyServer.post("/linear-webhook", handler);

		// Deprecated alias — retained so existing Linear webhook configurations
		// continue to deliver while users migrate to /linear-webhook.
		let deprecationWarned = false;
		this.config.fastifyServer.post(
			"/webhook",
			async (request: FastifyRequest, reply: FastifyReply) => {
				if (!deprecationWarned) {
					deprecationWarned = true;
					this.logger.warn(
						"POST /webhook is deprecated; update your Linear webhook URL to use /linear-webhook",
					);
				}
				await handler(request, reply);
			},
		);

		this.logger.info(
			"Registered POST /linear-webhook endpoint; POST /webhook retained as deprecated alias",
		);
	}

	/**
	 * Verify Linear webhook signature and emit the payload
	 */
	private async handleWebhook(
		request: FastifyRequest,
		reply: FastifyReply,
	): Promise<void> {
		if (!this.linearWebhookClient) {
			reply.code(401).send({ error: "Linear webhook secret not configured" });
			return;
		}

		// Validate source IP against Linear's known webhook IPs
		if (
			this.config.ipAllowlist &&
			this.config.ipAllowlist.length > 0 &&
			!ipMatchesAllowlist(request.ip, this.config.ipAllowlist)
		) {
			this.logger.warn(
				`Rejected Linear webhook from unauthorized IP: ${request.ip}`,
			);
			reply.code(403).send({ error: "Forbidden: unauthorized source IP" });
			return;
		}

		const signature = request.headers["linear-signature"] as string;
		if (!signature) {
			reply.code(401).send({ error: "Missing linear-signature header" });
			return;
		}

		try {
			// Use the raw body bytes that SharedApplicationServer stashed on the request
			// so signature verification uses the exact payload Linear signed, rather than
			// a re-serialized version that may differ in key order or whitespace.
			const rawBody = (request as FastifyRequest & { rawBody: string }).rawBody;
			const bodyBuffer = rawBody
				? Buffer.from(rawBody)
				: Buffer.from(JSON.stringify(request.body));
			const isValid = this.linearWebhookClient.verify(bodyBuffer, signature);

			if (!isValid) {
				reply.code(401).send({ error: "Invalid webhook signature" });
				return;
			}

			const payload = request.body as LinearWebhookPayload;

			this.emit("event", payload);
			this.emitMessage(payload);

			reply.code(200).send({ success: true });
		} catch (error) {
			const err = new Error("Linear webhook verification failed");
			if (error instanceof Error) {
				err.cause = error;
			}
			this.logger.error("Linear webhook verification failed", err);
			reply.code(401).send({ error: "Invalid webhook signature" });
		}
	}

	/**
	 * Translate and emit an internal message from a webhook payload.
	 * Only emits if translation succeeds; logs debug message on failure.
	 */
	private emitMessage(payload: LinearWebhookPayload): void {
		const result = this.messageTranslator.translate(
			payload,
			this.translationContext,
		);

		if (result.success) {
			this.emit("message", result.message);
		} else {
			this.logger.debug(`Message translation skipped: ${result.reason}`);
		}
	}
}
