import { existsSync, mkdirSync, watch } from "node:fs";
import { join } from "node:path";
import dotenv from "dotenv";
import { GitService } from "jingbong-edge-worker";
import { ConfigService } from "./services/ConfigService.js";
import { Logger } from "./services/Logger.js";
import { WorkerService } from "./services/WorkerService.js";
import { getDefaultReposDir } from "./utils/getDefaultReposDir.js";
import { getDefaultWorktreesDir } from "./utils/getDefaultWorktreesDir.js";

/**
 * Main application context providing access to services
 */
export class Application {
	public readonly config: ConfigService;
	public readonly git: GitService;
	public readonly worker: WorkerService;
	public readonly logger: Logger;
	public readonly version: string;
	private envWatcher?: ReturnType<typeof watch>;
	private readonly envFilePath: string;

	constructor(
		public readonly jingbongHome: string,
		customEnvPath?: string,
		version?: string,
	) {
		// Initialize logger first
		this.logger = new Logger();

		// Store version
		this.version = version || "unknown";

		// Determine the env file path: use custom path if provided, otherwise default to ~/.jingbong/.env
		this.envFilePath = customEnvPath || join(jingbongHome, ".env");

		// Ensure required directories exist
		this.ensureRequiredDirectories();

		// Load environment variables from the determined env file path
		this.loadEnvFile();

		// Watch .env file for changes and reload
		this.setupEnvFileWatcher();

		// Initialize services
		this.config = new ConfigService(jingbongHome, this.logger);
		this.git = new GitService({ jingbongHome }, this.logger);
		this.worker = new WorkerService(
			this.config,
			this.git,
			jingbongHome,
			this.logger,
			this.version,
		);
	}

	/**
	 * Load environment variables from the configured env file path
	 */
	private loadEnvFile(): void {
		if (existsSync(this.envFilePath)) {
			dotenv.config({ path: this.envFilePath, override: true });
			this.logger.info(
				`🔧 Loaded environment variables from ${this.envFilePath}`,
			);
		}
	}

	/**
	 * Setup file watcher for .env file to reload on changes
	 */
	private setupEnvFileWatcher(): void {
		// Only watch if file exists
		if (!existsSync(this.envFilePath)) {
			return;
		}

		try {
			this.envWatcher = watch(this.envFilePath, (eventType) => {
				if (eventType === "change") {
					this.logger.info("🔄 .env file changed, reloading...");
					this.loadEnvFile();
				}
			});

			this.logger.info(
				`👀 Watching .env file for changes: ${this.envFilePath}`,
			);
		} catch (error) {
			this.logger.error(`❌ Failed to watch .env file: ${error}`);
		}
	}

	/**
	 * Ensure required directories exist:
	 * repos dir (JINGBONG_REPOS_DIR or ~/.jingbong/repos),
	 * worktrees dir (JINGBONG_WORKTREES_DIR or ~/.jingbong/worktrees),
	 * and ~/.jingbong/mcp-configs
	 */
	private ensureRequiredDirectories(): void {
		const requiredDirs = [
			getDefaultReposDir(this.jingbongHome),
			getDefaultWorktreesDir(this.jingbongHome),
			join(this.jingbongHome, "mcp-configs"),
		];

		for (const dirPath of requiredDirs) {
			if (!existsSync(dirPath)) {
				try {
					mkdirSync(dirPath, { recursive: true });
					this.logger.info(`📁 Created directory: ${dirPath}`);
				} catch (error) {
					this.logger.error(
						`❌ Failed to create directory ${dirPath}: ${error}`,
					);
					throw error;
				}
			}
		}
	}

	/**
	 * Handle graceful shutdown
	 */
	async shutdown(): Promise<void> {
		// Close .env file watcher
		if (this.envWatcher) {
			this.envWatcher.close();
		}

		await this.worker.stop();

		process.exit(0);
	}

	/**
	 * Setup process signal handlers
	 */
	setupSignalHandlers(): void {
		process.on("SIGINT", () => {
			this.logger.info("\nReceived SIGINT, shutting down gracefully...");
			void this.shutdown();
		});

		process.on("SIGTERM", () => {
			this.logger.info("\nReceived SIGTERM, shutting down gracefully...");
			void this.shutdown();
		});

		process.on("uncaughtException", (error) => {
			this.logger.error(
				`🚨 Uncaught Exception: ${error.message} (type: ${error.constructor.name}). This error was caught by the global handler, preventing application crash.`,
				error,
			);

			// Attempt graceful shutdown but don't wait indefinitely
			this.shutdown().finally(() => {
				this.logger.error("Process exiting due to uncaught exception");
				process.exit(1);
			});
		});

		process.on("unhandledRejection", (reason, promise) => {
			const error =
				reason instanceof Error ? reason : new Error(String(reason));
			this.logger.error(
				`🚨 Unhandled Promise Rejection at: ${promise}. This rejection was caught by the global handler, continuing operation.`,
				error,
			);
			// Don't exit for promise rejections — they might be recoverable.
		});
	}
}
