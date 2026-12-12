import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { CloudflareTunnelClient } from "jingbong-cloudflare-tunnel-client";
import { createLogger, type ILogger } from "jingbong-shared";

const ROBOTS_TXT = "User-agent: *\nDisallow: /\n";
const ROBOTS_HEADER = "noindex, nofollow";

/**
 * Shared application server that hosts Jingbong's HTTP endpoints
 * (webhooks, jingbong-tools MCP, /status, /version) on a single port
 * and optionally starts a built-in Cloudflare Tunnel.
 */
export class SharedApplicationServer {
	private app: FastifyInstance | null = null;
	private port: number;
	private host: string;
	private isListening = false;
	private tunnelClient: CloudflareTunnelClient | null = null;
	private skipTunnel: boolean;
	private logger: ILogger;

	constructor(
		port: number = 3456,
		host: string = "localhost",
		skipTunnel: boolean = false,
		logger?: ILogger,
	) {
		this.port = port;
		this.host = host;
		this.skipTunnel = skipTunnel;
		this.logger =
			logger ?? createLogger({ component: "SharedApplicationServer" });
	}

	/**
	 * Initialize the Fastify app instance (must be called before registering routes)
	 */
	initializeFastify(): void {
		if (this.app) {
			return;
		}

		this.app = Fastify({
			logger: false,
			trustProxy: true,
		});

		this.app.addHook("onRequest", (_request, reply, done) => {
			reply.header("X-Robots-Tag", ROBOTS_HEADER);
			done();
		});

		this.app.get("/robots.txt", async (_request, reply) => {
			return reply
				.type("text/plain; charset=utf-8")
				.header("Cache-Control", "public, max-age=3600")
				.send(ROBOTS_TXT);
		});

		// Preserve raw request body for webhook signature verification (Linear / GitHub HMAC-SHA256).
		// Fastify's default JSON parser discards the raw bytes, but signature checks need
		// the exact payload received. This stashes the raw string on `request.rawBody` before parsing.
		this.app.addContentTypeParser(
			"application/json",
			{ parseAs: "string" },
			(
				req: FastifyRequest,
				body: string,
				done: (err: Error | null, result?: unknown) => void,
			) => {
				(req as FastifyRequest & { rawBody: string }).rawBody = body;
				try {
					done(null, JSON.parse(body));
				} catch (err) {
					done(err as Error);
				}
			},
		);
	}

	/**
	 * Start the shared application server
	 */
	async start(): Promise<void> {
		if (this.isListening) {
			return;
		}

		this.initializeFastify();

		try {
			await this.app!.listen({
				port: this.port,
				host: this.host,
			});

			this.isListening = true;
			this.logger.info(
				`Shared application server listening on http://${this.host}:${this.port}`,
			);

			// Start Cloudflare tunnel if CLOUDFLARE_TOKEN is set and tunnel is not skipped
			if (!this.skipTunnel && process.env.CLOUDFLARE_TOKEN) {
				await this.startCloudflareTunnel(process.env.CLOUDFLARE_TOKEN);
			}
		} catch (error) {
			this.isListening = false;
			throw error;
		}
	}

	/**
	 * Start Cloudflare tunnel and wait for 4 'connected' events
	 */
	async startCloudflareTunnel(cloudflareToken: string): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			let connectionCount = 0;
			const requiredConnections = 4;

			this.tunnelClient = new CloudflareTunnelClient(
				cloudflareToken,
				this.port,
			);

			this.tunnelClient.on("connected", () => {
				connectionCount++;
				this.logger.info(
					`Cloudflare tunnel connection ${connectionCount}/${requiredConnections} established`,
				);

				if (connectionCount === requiredConnections) {
					this.logger.info("Cloudflare tunnel fully connected and ready");
					resolve();
				}
			});

			this.tunnelClient.on("ready", (tunnelUrl: string) => {
				this.logger.info(`Cloudflare tunnel URL: ${tunnelUrl}`);
			});

			this.tunnelClient.on("error", (error: Error) => {
				this.logger.error("Cloudflare tunnel error:", error);
				reject(error);
			});

			this.tunnelClient.on("disconnect", (reason: string) => {
				this.logger.info(`Cloudflare tunnel disconnected: ${reason}`);
			});

			this.tunnelClient.startTunnel().catch(reject);

			// Timeout after 120 seconds (slow DNS resolvers can delay cloudflared
			// connection registration past 30s)
			setTimeout(() => {
				if (connectionCount < requiredConnections) {
					reject(
						new Error(
							`Timeout waiting for Cloudflare tunnel (${connectionCount}/${requiredConnections} connections). Check firewall, VPN, or DNS settings blocking cloudflared.`,
						),
					);
				}
			}, 120000);
		});
	}

	/**
	 * Stop the shared application server
	 */
	async stop(): Promise<void> {
		if (this.tunnelClient) {
			this.tunnelClient.disconnect();
			this.tunnelClient = null;
			this.logger.info("Cloudflare tunnel stopped");
		}

		if (this.app && this.isListening) {
			await this.app.close();
			this.isListening = false;
			this.logger.info("Shared application server stopped");
		}
	}

	/**
	 * Get the port number the server is listening on
	 */
	getPort(): number {
		return this.port;
	}

	/**
	 * Get the Fastify instance for registering routes
	 * Initializes Fastify if not already done
	 */
	getFastifyInstance(): FastifyInstance {
		this.initializeFastify();
		return this.app!;
	}

	/**
	 * Get the Linear webhook URL
	 */
	getWebhookUrl(): string {
		return `http://${this.host}:${this.port}/linear-webhook`;
	}
}
