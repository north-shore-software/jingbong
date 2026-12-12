import type { EdgeWorkerConfig, Issue, RepositoryConfig } from "jingbong-core";
import type { GitService } from "jingbong-edge-worker";
import { EdgeWorker } from "jingbong-edge-worker";
import { DEFAULT_SERVER_PORT, parsePort } from "../config/constants.js";
import type { ConfigService } from "./ConfigService.js";
import type { Logger } from "./Logger.js";

function parseToolEnv(value: string | undefined): string[] | undefined {
	const tools = value
		?.split(",")
		.map((tool) => tool.trim())
		.filter(Boolean);
	return tools && tools.length > 0 ? tools : undefined;
}

function parseBooleanEnv(value: string | undefined): boolean | undefined {
	if (value === undefined) {
		return undefined;
	}
	return value.toLowerCase().trim() === "true";
}

/**
 * Service responsible for EdgeWorker lifecycle management
 */
export class WorkerService {
	private edgeWorker: EdgeWorker | null = null;
	private isShuttingDown = false;

	constructor(
		private configService: ConfigService,
		_gitService: GitService,
		private jingbongHome: string,
		private logger: Logger,
		private version?: string,
	) {}

	/**
	 * Get the EdgeWorker instance
	 */
	getEdgeWorker(): EdgeWorker | null {
		return this.edgeWorker;
	}

	/**
	 * Get the server port from EdgeWorker
	 */
	getServerPort(): number {
		return this.edgeWorker?.getServerPort() || DEFAULT_SERVER_PORT;
	}

	/**
	 * Start the EdgeWorker with given configuration
	 */
	async startEdgeWorker(params: {
		repositories: RepositoryConfig[];
		ngrokAuthToken?: string;
		onOAuthCallback?: (
			token: string,
			workspaceId: string,
			workspaceName: string,
		) => Promise<void>;
	}): Promise<void> {
		const { repositories, ngrokAuthToken, onOAuthCallback } = params;

		// Determine if using external host
		const isExternalHost =
			process.env.JINGBONG_HOST_EXTERNAL?.toLowerCase().trim() === "true";

		// Load config once for model defaults
		const edgeConfig = this.configService.load();

		// Create EdgeWorker configuration.
		//
		// EdgeWorkerConfig = EdgeConfig & EdgeWorkerRuntimeConfig, so the whole
		// file config is spread first: every persisted field flows through to
		// the EdgeWorker automatically, and a newly added EdgeConfig field can
		// never be silently dropped at startup again. Only fields that need
		// env-var precedence, computed values, or call-parameter overrides may
		// be assigned explicitly below the spread; plain pass-throughs must NOT
		// be listed here.
		const config: EdgeWorkerConfig = {
			...edgeConfig,
			version: this.version,
			repositories,
			jingbongHome: this.jingbongHome,
			linearAllowedTools:
				parseToolEnv(process.env.LINEAR_ALLOWED_TOOLS) ??
				edgeConfig.linearAllowedTools,
			defaultDisallowedTools:
				parseToolEnv(process.env.DISALLOWED_TOOLS) ??
				edgeConfig.defaultDisallowedTools,
			// Model configuration: environment variables take precedence over config file.
			// Legacy env vars/keys are still accepted for backwards compatibility.
			claudeDefaultModel:
				process.env.JINGBONG_CLAUDE_DEFAULT_MODEL ||
				process.env.JINGBONG_DEFAULT_MODEL ||
				edgeConfig.claudeDefaultModel ||
				edgeConfig.defaultModel,
			claudeDefaultFallbackModel:
				process.env.JINGBONG_CLAUDE_DEFAULT_FALLBACK_MODEL ||
				process.env.JINGBONG_DEFAULT_FALLBACK_MODEL ||
				edgeConfig.claudeDefaultFallbackModel ||
				edgeConfig.defaultFallbackModel,
			geminiDefaultModel:
				process.env.JINGBONG_GEMINI_DEFAULT_MODEL ||
				edgeConfig.geminiDefaultModel,
			codexDefaultModel:
				process.env.JINGBONG_CODEX_DEFAULT_MODEL ||
				edgeConfig.codexDefaultModel,
			opencodeDefaultModel:
				process.env.JINGBONG_OPENCODE_DEFAULT_MODEL ||
				edgeConfig.opencodeDefaultModel,
			opencodeDefaultFallbackModel:
				process.env.JINGBONG_OPENCODE_DEFAULT_FALLBACK_MODEL ||
				edgeConfig.opencodeDefaultFallbackModel,
			inferOpenCodeRunnerFromProviderModel:
				parseBooleanEnv(
					process.env.JINGBONG_INFER_OPENCODE_RUNNER_FROM_PROVIDER_MODEL,
				) ?? edgeConfig.inferOpenCodeRunnerFromProviderModel,
			defaultRunner:
				(process.env.JINGBONG_DEFAULT_RUNNER as
					| "claude"
					| "gemini"
					| "codex"
					| "opencode"
					| undefined) || edgeConfig.defaultRunner,
			webhookBaseUrl: process.env.JINGBONG_BASE_URL,
			serverPort: parsePort(
				process.env.JINGBONG_SERVER_PORT,
				DEFAULT_SERVER_PORT,
			),
			serverHost: isExternalHost ? "0.0.0.0" : "localhost",
			ngrokAuthToken,
			handlers: {
				onOAuthCallback,
			},
		};

		// Create and start EdgeWorker
		this.edgeWorker = new EdgeWorker(config);

		// Set config path for dynamic reloading
		const configPath = this.configService.getConfigPath();
		this.edgeWorker.setConfigPath(configPath);

		// Set up event handlers
		this.setupEventHandlers();

		// Start the worker
		await this.edgeWorker.start();

		this.logger.success("Edge worker started successfully");
	}

	/**
	 * Set up event handlers for EdgeWorker
	 */
	private setupEventHandlers(): void {
		if (!this.edgeWorker) return;

		// Session events
		this.edgeWorker.on(
			"session:started",
			(issueId: string, _issue: Issue, repositoryId: string) => {
				this.logger.info(
					`Started session for issue ${issueId} in repository ${repositoryId}`,
				);
			},
		);

		this.edgeWorker.on(
			"session:ended",
			(issueId: string, exitCode: number | null, repositoryId: string) => {
				this.logger.info(
					`Session for issue ${issueId} ended with exit code ${exitCode} in repository ${repositoryId}`,
				);
			},
		);

		// Connection events
		this.edgeWorker.on("connected", (token: string) => {
			this.logger.success(
				`Connected to proxy with token ending in ...${token.slice(-4)}`,
			);
		});

		this.edgeWorker.on("disconnected", (token: string, reason?: string) => {
			this.logger.error(
				`Disconnected from proxy (token ...${token.slice(-4)}): ${
					reason || "Unknown reason"
				}`,
			);
		});

		// Error events
		this.edgeWorker.on("error", (error: Error) => {
			this.logger.error(`EdgeWorker error: ${error.message}`);
		});
	}

	/**
	 * Stop the EdgeWorker
	 */
	async stop(): Promise<void> {
		if (this.isShuttingDown) return;
		this.isShuttingDown = true;

		this.logger.info("\nShutting down edge worker...");

		// Stop edge worker (includes stopping shared application server and Cloudflare tunnel)
		if (this.edgeWorker) {
			await this.edgeWorker.stop();
		}

		this.logger.info("Shutdown complete");
	}
}
