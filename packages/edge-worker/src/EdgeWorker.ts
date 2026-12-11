import { AsyncLocalStorage } from "node:async_hooks";
import { execSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { LinearClient } from "@linear/sdk";
import type {
	McpServerConfig,
	SDKMessage,
	SessionStore,
	WarmQuery,
} from "cyrus-claude-runner";
import {
	buildBaseSessionEnv,
	ClaudeRunner,
	HttpSessionStore,
	normalizeMcpHttpTransport,
} from "cyrus-claude-runner";
import { getCyrusAppUrl } from "cyrus-cloudflare-tunnel-client";
import { CodexRunner } from "cyrus-codex-runner";
import {
	ConfigUpdater,
	ensureGhTokenResolver,
	ensureGitHubCredentialHelper,
} from "cyrus-config-updater";
import type {
	AgentActivityCreateInput,
	AgentEvent,
	AgentRunnerConfig,
	AgentSessionCreatedWebhook,
	BaseBranchResolution,
	ContentUpdateMessage,
	CyrusAgentSession,
	EdgeWorkerConfig,
	GuidanceRule,
	IAgentRunner,
	IIssueTrackerService,
	ILogger,
	InternalMessage,
	Issue,
	IssueMinimal,
	IssueStateChangeMessage,
	IssueUpdateWebhook,
	OpenedPullRequest,
	RepositoryConfig,
	RunnerType,
	SerializableEdgeWorkerState,
	SessionStartMessage,
	StopSignalMessage,
	UnassignMessage,
	UserPromptMessage,
	Webhook,
	WebhookAgentSession,
} from "cyrus-core";
import {
	AgentActivityContentType,
	createLogger,
	GitHubTokenStore,
	isContentUpdateMessage,
	isIssueAssignedWebhook,
	isIssueCommentMentionWebhook,
	isIssueDeletedWebhook,
	isIssueNewCommentWebhook,
	isIssueStateChangeMessage,
	isIssueStateChangeWebhook,
	isIssueTitleOrDescriptionUpdateWebhook,
	isSessionStartMessage,
	isStopSignalMessage,
	isUnassignMessage,
	isUserPromptMessage,
	PersistenceManager,
	requireLinearWorkspaceId,
	resolvePath,
	WebhookIpValidator,
} from "cyrus-core";
import { CursorRunner } from "cyrus-cursor-runner";
import { GeminiRunner } from "cyrus-gemini-runner";
import {
	extractCommentAuthor,
	extractCommentBody,
	extractCommentId,
	extractCommentUrl,
	extractPRBaseBranchRef,
	extractPRBranchRef,
	extractPRNumber,
	extractPRTitle,
	extractRepoFullName,
	extractRepoName,
	extractRepoOwner,
	extractSessionKey,
	GitHubAppTokenProvider,
	GitHubCommentService,
	type GitHubCommentWebhookEvent,
	GitHubEventTransport,
	type GitHubPushPayload,
	type GitHubWebhookEvent,
	isCommentOnPullRequest,
	isIssueCommentPayload,
	isPullRequestReviewCommentPayload,
	isPullRequestReviewPayload,
} from "cyrus-github-event-transport";
import {
	LinearEventTransport,
	LinearIssueTrackerService,
	type LinearOAuthConfig,
} from "cyrus-linear-event-transport";
import {
	type CyrusToolsOptions,
	createCodexMessagePublisher,
	createCyrusToolsServer,
} from "cyrus-mcp-tools";
import { OpenCodeRunner } from "cyrus-opencode-runner";
import { Sessions, streamableHttp } from "fastify-mcp";
import { ActivityPoster } from "./ActivityPoster.js";
import { AgentSessionManager } from "./AgentSessionManager.js";
import { AskUserQuestionHandler } from "./AskUserQuestionHandler.js";
import { AttachmentService } from "./AttachmentService.js";
import { ConfigManager, type RepositoryChanges } from "./ConfigManager.js";
import { CommentModeHandler } from "./comment-mode/CommentModeHandler.js";
import { mentionsHandle, stripMentions } from "./comment-mode/mentions.js";
import { commentSkillDirs, loadCommentSkill } from "./comment-mode/skills.js";
import type {
	CommentSessionCreator,
	PromptCommentSessionRequest,
	StartCommentSessionRequest,
} from "./comment-mode/types.js";
import { DefaultSkillsDeployer } from "./DefaultSkillsDeployer.js";
import { EgressProxy } from "./EgressProxy.js";
import { GitService } from "./GitService.js";
import { GlobalSessionRegistry } from "./GlobalSessionRegistry.js";
import { McpConfigService } from "./McpConfigService.js";
import { PromptBuilder } from "./PromptBuilder.js";
import type {
	IssueContextResult,
	PromptAssembly,
	PromptAssemblyInput,
	PromptComponent,
	PromptType,
} from "./prompt-assembly/types.js";
import {
	RepositoryRouter,
	type RepositoryRouterDeps,
} from "./RepositoryRouter.js";
import { capRunnerStarts, SessionSemaphore } from "./RunnerConcurrency.js";
import {
	RunnerConfigBuilder,
	resolveIssueMcpConfigPath,
} from "./RunnerConfigBuilder.js";
import { RunnerSelectionService } from "./RunnerSelectionService.js";
import { SharedApplicationServer } from "./SharedApplicationServer.js";
import {
	type SkillSessionContext,
	SkillsPluginResolver,
} from "./SkillsPluginResolver.js";
import { resolveSandboxWritablePaths } from "./sandboxWritablePaths.js";
import {
	CommentThreadActivitySink,
	type CommentThreadOutputShaping,
} from "./sinks/CommentThreadActivitySink.js";
import type { IActivitySink } from "./sinks/IActivitySink.js";
import { LinearActivitySink } from "./sinks/LinearActivitySink.js";
import { NoopActivitySink } from "./sinks/NoopActivitySink.js";
import {
	type SessionMode,
	ToolPermissionResolver,
} from "./ToolPermissionResolver.js";
import type { EdgeWorkerEvents } from "./types.js";
import { UserAccessControl } from "./UserAccessControl.js";
import {
	buildGitHubAppEnv,
	buildHiddenEnv,
	formatBuildReply,
	formatWritableFollowUpReply,
	normalizePrKey,
	parseBuildReport,
	publishWritableSessionChanges,
	WritablePublishError,
} from "./writableSession.js";

export declare interface EdgeWorker {
	on<K extends keyof EdgeWorkerEvents>(
		event: K,
		listener: EdgeWorkerEvents[K],
	): this;
	emit<K extends keyof EdgeWorkerEvents>(
		event: K,
		...args: Parameters<EdgeWorkerEvents[K]>
	): boolean;
}

type CyrusToolsMcpContext = {
	contextId?: string;
};

/**
 * Unified edge worker that **orchestrates**
 *   capturing Linear webhooks,
 *   managing Claude Code processes, and
 *   processes results through to Linear Agent Activity Sessions
 */
export class EdgeWorker extends EventEmitter {
	private config: EdgeWorkerConfig;
	private repositories: Map<string, RepositoryConfig> = new Map(); // repository 'id' (internal, stored in config.json) mapped to the full repo config
	private agentSessionManager: AgentSessionManager; // Single instance managing all agent sessions across repositories
	private activitySinks: Map<string, IActivitySink> = new Map(); // Maps Linear workspace ID to activity sink (one per workspace, mirrors issueTrackers)
	private sessionRepositories: Map<string, string> = new Map(); // Maps session ID to repository ID
	private lastStopTimeBySession: Map<string, number> = new Map(); // Maps session ID to timestamp of last stop signal (for double-stop detection)
	private warmInstances: Map<string, WarmQuery> = new Map(); // Pre-warmed Claude sessions keyed by agentSessionId
	private issueTrackers: Map<string, IIssueTrackerService> = new Map(); // one issue tracker per Linear workspace (keyed by linearWorkspaceId)
	private linearEventTransport: LinearEventTransport | null = null; // Single event transport for webhook delivery
	private gitHubEventTransport: GitHubEventTransport | null = null; // GitHub event transport for forwarded GitHub webhooks
	private gitHubAppTokenProvider: GitHubAppTokenProvider | null = null; // Self-hosted GitHub App token minting
	private gitHubCommentService: GitHubCommentService; // Service for posting comments back to GitHub PRs
	private configUpdater: ConfigUpdater | null = null; // Single config updater for configuration updates
	private persistenceManager: PersistenceManager;
	private sharedApplicationServer: SharedApplicationServer;
	private cyrusHome: string;
	/** Per-org GitHub App installation tokens pushed by cyrus-hosted (lazy file-backed reads) */
	private githubTokenStore: GitHubTokenStore;
	private globalSessionRegistry: GlobalSessionRegistry; // Centralized session storage across all repositories
	private configPath?: string; // Path to config.json file
	/** @internal - Exposed for testing only */
	public repositoryRouter: RepositoryRouter; // Repository routing and selection
	private gitService: GitService;
	private activeWebhookCount = 0; // Track number of webhooks currently being processed
	// GitHub webhook handlers share a PR worktree, so only one may run per PR.
	private activeGitHubPrSessions = new Set<string>();
	private queuedGitHubPrEvents = new Map<string, GitHubCommentWebhookEvent[]>();
	/** Handler for AskUserQuestion tool invocations via Linear select signal */
	private askUserQuestionHandler: AskUserQuestionHandler;
	/** "@handle" mentions in ordinary Linear comments, skills and reactions */
	private commentMode: CommentModeHandler;
	/** Persisted mapping from Linear comment thread rootCommentId -> sessionId */
	private commentThreadToSession = new Map<string, string>();
	/** Persisted mapping from GitHub PR "owner/repo#prNumber" (lowercased) -> sessionId */
	private prToSession = new Map<string, string>();
	/** User access control for whitelisting/blacklisting Linear users */
	private userAccessControl: UserAccessControl;
	private logger: ILogger;
	// Extracted service modules
	private attachmentService: AttachmentService;
	private runnerSelectionService: RunnerSelectionService;
	/** Global cap on concurrently executing runner sessions (see maxConcurrentSessions). */
	private runnerSlots: SessionSemaphore;
	private toolPermissionResolver: ToolPermissionResolver;
	private mcpConfigService: McpConfigService;
	private runnerConfigBuilder: RunnerConfigBuilder;
	private activityPoster: ActivityPoster;
	private configManager: ConfigManager;
	private promptBuilder: PromptBuilder;
	private defaultSkillsDeployer: DefaultSkillsDeployer;
	private skillsPluginResolver: SkillsPluginResolver;
	private readonly cyrusToolsMcpEndpoint = "/mcp/cyrus-tools";
	private cyrusToolsMcpRegistered = false;
	private cyrusToolsMcpRequestContext =
		new AsyncLocalStorage<CyrusToolsMcpContext>();
	private cyrusToolsMcpSessions = new Sessions<any>();
	/** Validates webhook source IPs against known provider allowlists */
	private webhookIpValidator: WebhookIpValidator;
	/** Egress proxy for sandbox network traffic filtering and header injection */
	private egressProxy: EgressProxy | null = null;
	/** Base SDK sandbox settings to pass to ClaudeRunner sessions (set when proxy starts) */
	private sdkSandboxSettings:
		| import("cyrus-claude-runner").SandboxSettings
		| null = null;
	/** CA cert path for MITM TLS termination (passed per-session env, not process.env) */
	private egressCaCertPath: string | null = null;
	/**
	 * Remote SessionStore that mirrors Claude SDK transcripts to the Cyrus
	 * hosted control plane. Enabled when all three of `CYRUS_APP_URL`,
	 * `CYRUS_API_KEY`, and `CYRUS_TEAM_ID` are set — used by any Claude
	 * runner spawned from this worker so transcripts survive ephemeral
	 * worktrees and are resumable from any host.
	 */
	private claudeSessionStore: SessionStore | null = null;
	/**
	 * Tracks recently processed issue-update webhook keys to prevent
	 * duplicate deliveries from Linear's at-least-once delivery.
	 * Key format: `${createdAt}:${issueId}`
	 */
	private processedIssueUpdateKeys = new Set<string>();

	/**
	 * Resolve `~/` prefixes in path-bearing config fields that are otherwise
	 * passed verbatim to `fs.readFileSync` (which does not expand tildes).
	 * Repository-scoped paths are normalized separately in addNew /
	 * updateModified; this covers the platform-level MCP config lists that
	 * cyrus-hosted writes with literal `~/.cyrus/...` prefixes when
	 * generating self-host config.
	 */
	private static normalizeConfigPaths(
		config: EdgeWorkerConfig,
	): EdgeWorkerConfig {
		const resolveList = (paths: string[] | undefined): string[] | undefined =>
			paths ? paths.map(resolvePath) : undefined;
		return {
			...config,
			linearMcpConfigs: resolveList(config.linearMcpConfigs),
			githubMcpConfigs: resolveList(config.githubMcpConfigs),
		};
	}

	constructor(config: EdgeWorkerConfig) {
		super();
		this.config = EdgeWorker.normalizeConfigPaths(config);
		this.cyrusHome = config.cyrusHome;
		this.githubTokenStore = new GitHubTokenStore(this.cyrusHome);
		this.logger = createLogger({ component: "EdgeWorker" });
		this.persistenceManager = new PersistenceManager(
			join(this.cyrusHome, "state"),
		);

		// Mirror Claude SDK session transcripts to the hosted control plane
		// when CYRUS_API_KEY (proof of team ownership) and CYRUS_TEAM_ID
		// (which team the transcripts belong to) are configured. The
		// destination URL defaults to DEFAULT_CYRUS_APP_URL but can be
		// overridden via CYRUS_APP_URL for preview environments. If either
		// of the required vars is missing the store stays null and the SDK
		// falls back to local JSONL only. Operators can also opt out
		// explicitly by setting CYRUS_DISABLE_REMOTE_SESSION_STORE=1, which
		// keeps transcripts local even when the vars above are present.
		const sessionStoreBaseUrl = getCyrusAppUrl();
		const sessionStoreApiKey = process.env.CYRUS_API_KEY;
		const sessionStoreTeamId = process.env.CYRUS_TEAM_ID;
		const sessionStoreDisabled = this.isRemoteSessionStoreDisabled();
		if (!sessionStoreDisabled && sessionStoreApiKey && sessionStoreTeamId) {
			this.claudeSessionStore = new HttpSessionStore({
				baseUrl: sessionStoreBaseUrl,
				apiKey: sessionStoreApiKey,
				teamId: sessionStoreTeamId,
				logger: this.logger,
			});
			this.logger.info(
				`[SessionStore] Mirroring Claude sessions to ${sessionStoreBaseUrl} for team ${sessionStoreTeamId}`,
			);
		} else if (
			sessionStoreDisabled &&
			sessionStoreApiKey &&
			sessionStoreTeamId
		) {
			this.logger.info(
				"[SessionStore] Remote session store disabled via CYRUS_DISABLE_REMOTE_SESSION_STORE; transcripts will stay local.",
			);
		}

		// Initialize GitHub comment service for posting replies to GitHub PRs
		this.gitHubCommentService = new GitHubCommentService();

		// Initialize global session registry (centralized session storage)
		this.globalSessionRegistry = new GlobalSessionRegistry();

		// Initialize repository router with dependencies
		const repositoryRouterDeps: RepositoryRouterDeps = {
			fetchIssueLabels: async (issueId: string, linearWorkspaceId: string) => {
				// Use workspace ID directly from webhook context (Linear-native source)
				const issueTracker = this.issueTrackers.get(linearWorkspaceId);
				if (!issueTracker) return [];

				// Use platform-agnostic getIssueLabels method
				return await issueTracker.getIssueLabels(issueId);
			},
			fetchIssueDescription: async (
				issueId: string,
				linearWorkspaceId: string,
			): Promise<string | undefined> => {
				// Use workspace ID directly from webhook context (Linear-native source)
				const issueTracker = this.issueTrackers.get(linearWorkspaceId);
				if (!issueTracker) return undefined;

				// Fetch issue and get description
				try {
					const issue = await issueTracker.fetchIssue(issueId);
					return issue?.description ?? undefined;
				} catch (error) {
					this.logger.error(
						`Failed to fetch issue description for routing:`,
						error,
					);
					return undefined;
				}
			},
			hasActiveSession: (issueId: string, repositoryId: string) => {
				const activeSessions =
					this.agentSessionManager.getActiveSessionsByIssueId(issueId);
				return activeSessions.some((session) =>
					session.repositories.some((r) => r.repositoryId === repositoryId),
				);
			},
			getIssueTracker: (linearWorkspaceId: string) => {
				return this.getIssueTrackerForWorkspace(linearWorkspaceId);
			},
		};
		this.repositoryRouter = new RepositoryRouter(repositoryRouterDeps);
		this.gitService = new GitService({ cyrusHome: this.cyrusHome });

		// Initialize AskUserQuestion handler for elicitation via session activity sink
		this.askUserQuestionHandler = new AskUserQuestionHandler({
			getIssueTracker: (linearWorkspaceId: string) => {
				return this.getIssueTrackerForWorkspace(linearWorkspaceId) ?? null;
			},
			getActivitySink: (sessionId: string) => {
				return this.agentSessionManager.getActivitySink(sessionId);
			},
		});

		this.commentMode = new CommentModeHandler(
			{
				logger: this.logger,
				cyrusHome: this.cyrusHome,
				opencodeDefaultModel: () => this.config.opencodeDefaultModel,
				gitHubAppTokenProvider: () => this.gitHubAppTokenProvider,
			},
			{
				getTracker: (workspaceId) => this.issueTrackers.get(workspaceId),
				getSession: (sessionId) =>
					this.agentSessionManager.getSession(sessionId),
				getSessionForThread: (rootCommentId) =>
					this.commentThreadToSession.get(rootCommentId),
				awaitingAnswer: (sessionId) =>
					this.askUserQuestionHandler.hasPendingQuestion(sessionId),
				startSession: (request) => this.startSession(request),
				promptSession: (request) => this.promptSession(request),
				routeRepositories: async (workspaceId, issue, repos) => {
					const team = await issue.team;
					const result =
						await this.repositoryRouter.determineRepositoryForWebhook(
							{
								type: "AgentSessionEvent",
								action: "created",
								organizationId: workspaceId,
								agentSession: {
									issue: {
										id: issue.id,
										identifier: issue.identifier,
										team: team ? { key: team.key } : undefined,
									},
								},
							} as unknown as AgentSessionCreatedWebhook,
							repos,
						);
					return result.type === "selected"
						? {
								repositories: result.repositories,
								baseBranchOverrides: result.baseBranchOverrides,
								routingMethod: result.routingMethod,
							}
						: null;
				},
				pinRepositories: async (issueId, repos) => {
					this.repositoryRouter.getIssueRepositoryCache().set(
						issueId,
						repos.map((r) => r.id),
					);
					await this.savePersistedState();
				},
			},
		);

		// Initialize webhook IP validator
		// Enabled by default in self-hosted mode (CYRUS_HOST_EXTERNAL=true),
		// can be overridden with WEBHOOK_IP_VALIDATION=false to disable
		const isExternalHost =
			process.env.CYRUS_HOST_EXTERNAL?.toLowerCase().trim() === "true";
		const ipValidationEnv =
			process.env.WEBHOOK_IP_VALIDATION?.toLowerCase().trim();
		const ipValidationEnabled =
			ipValidationEnv === "true" ||
			(ipValidationEnv !== "false" && isExternalHost);
		this.webhookIpValidator = new WebhookIpValidator({
			enabled: ipValidationEnabled,
		});
		if (ipValidationEnabled) {
			this.logger.info("Webhook IP validation enabled");
		}

		// Initialize shared application server
		const serverPort = config.serverPort || config.webhookPort || 3456;
		const serverHost = config.serverHost || "localhost";
		this.sharedApplicationServer = new SharedApplicationServer(
			serverPort,
			serverHost,
		);

		// Create single AgentSessionManager instance shared across all repositories
		this.agentSessionManager = new AgentSessionManager(
			(childSessionId: string) => {
				this.logger.debug(
					`Looking up parent session for child ${childSessionId}`,
				);
				const parentId =
					this.globalSessionRegistry.getParentSessionId(childSessionId);
				this.logger.debug(
					`Child ${childSessionId} -> Parent ${parentId || "not found"}`,
				);
				return parentId;
			},
			async (parentSessionId, prompt, childSessionId) => {
				const repoId = this.sessionRepositories.get(childSessionId);
				const repo = repoId ? this.repositories.get(repoId) : undefined;
				if (!repo) {
					this.logger.error(
						`No repository found for child session ${childSessionId}`,
					);
					return;
				}
				await this.handleResumeParentSession(
					parentSessionId,
					prompt,
					childSessionId,
				);
			},
		);

		// Initialize repositories with path resolution
		for (const repo of config.repositories) {
			if (repo.isActive !== false) {
				// Resolve paths that may contain tilde (~) prefix
				const resolvedRepo: RepositoryConfig = {
					...repo,
					repositoryPath: resolvePath(repo.repositoryPath),
					workspaceBaseDir: resolvePath(repo.workspaceBaseDir),
					mcpConfigPath: Array.isArray(repo.mcpConfigPath)
						? repo.mcpConfigPath.map(resolvePath)
						: repo.mcpConfigPath
							? resolvePath(repo.mcpConfigPath)
							: undefined,
					promptTemplatePath: repo.promptTemplatePath
						? resolvePath(repo.promptTemplatePath)
						: undefined,
				};

				this.repositories.set(repo.id, resolvedRepo);
			}
		}

		// Initialize issue trackers per workspace (one per workspace, not per repo)
		if (config.linearWorkspaces) {
			for (const [linearWorkspaceId, wsConfig] of Object.entries(
				config.linearWorkspaces,
			)) {
				const issueTracker = new LinearIssueTrackerService(
					new LinearClient({
						accessToken: wsConfig.linearToken,
					}),
					this.buildOAuthConfig(linearWorkspaceId),
				);
				this.issueTrackers.set(linearWorkspaceId, issueTracker);
			}
		}

		// Create activity sinks per workspace (one per workspace, mirrors issueTrackers)
		for (const [workspaceId, issueTracker] of this.issueTrackers) {
			this.activitySinks.set(
				workspaceId,
				new LinearActivitySink(issueTracker, workspaceId),
			);
		}

		// Initialize user access control with global and per-repository configs
		const repoAccessConfigs = new Map<
			string,
			import("cyrus-core").UserAccessControlConfig | undefined
		>();
		for (const repo of config.repositories) {
			if (repo.isActive !== false) {
				repoAccessConfigs.set(repo.id, repo.userAccessControl);
			}
		}
		this.userAccessControl = new UserAccessControl(
			config.userAccessControl,
			repoAccessConfigs,
		);

		// Initialize extracted service modules
		this.attachmentService = new AttachmentService(
			this.logger,
			this.cyrusHome,
			this.config.linearWorkspaces || {},
		);
		this.runnerSelectionService = new RunnerSelectionService(this.config);
		this.runnerSlots = new SessionSemaphore(
			this.config.maxConcurrentSessions ?? Number.POSITIVE_INFINITY,
			(message) => this.logger.info(message),
		);
		this.toolPermissionResolver = new ToolPermissionResolver(
			this.config,
			this.logger,
		);
		this.mcpConfigService = new McpConfigService({
			getLinearTokenForWorkspace: (workspaceId) =>
				this.getLinearTokenForWorkspace(workspaceId),
			getIssueTracker: (workspaceId) =>
				this.issueTrackers.get(workspaceId) as
					| (IIssueTrackerService & {
							getClient?: () => import("@linear/sdk").LinearClient;
					  })
					| undefined,
			getCyrusToolsMcpUrl: () => this.getCyrusToolsMcpUrl(),
			createCyrusToolsOptions: (parentSessionId) =>
				this.createCyrusToolsOptions(parentSessionId),
		});
		this.runnerConfigBuilder = new RunnerConfigBuilder(
			this.mcpConfigService,
			this.runnerSelectionService,
		);
		this.activityPoster = new ActivityPoster(
			this.issueTrackers,
			this.repositories,
			this.logger,
		);
		this.configManager = new ConfigManager(
			this.config,
			this.logger,
			this.configPath,
			this.repositories,
		);
		this.promptBuilder = new PromptBuilder({
			logger: this.logger,
			repositories: this.repositories,
			issueTrackers: this.issueTrackers,
			gitService: this.gitService,
		});
		this.defaultSkillsDeployer = new DefaultSkillsDeployer(
			this.cyrusHome,
			this.logger,
		);
		this.skillsPluginResolver = new SkillsPluginResolver(
			this.cyrusHome,
			this.logger,
		);

		// Components will be initialized and registered in start() method before server starts
	}

	/**
	 * Start the edge worker
	 */
	async start(): Promise<void> {
		// If cyrus-hosted has pushed per-org GitHub App tokens previously, make
		// sure the git credential helper and the per-invocation gh token
		// resolver are wired up (idempotent). Covers the case where the
		// process restarted after the helper config was wiped.
		if (existsSync(this.githubTokenStore.filePath)) {
			try {
				ensureGitHubCredentialHelper(this.cyrusHome);
				ensureGhTokenResolver(this.cyrusHome);
				this.logger.info(
					"✅ GitHub auth scripts configured from existing token store",
				);
			} catch (error) {
				this.logger.warn(
					"Failed to configure GitHub auth scripts on startup (non-fatal):",
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		}

		// Deploy default skills to cyrusHome if not already present (one-time setup)
		await this.defaultSkillsDeployer.ensureDeployed();

		// Scaffold user skills plugin manifest if needed (one-time setup)
		await this.skillsPluginResolver.ensureUserPluginScaffolded();

		// Load persisted state for each repository
		await this.loadPersistedState();

		// Pre-warm the 30 most recent Claude sessions in the background
		// so their first query after restart has near-zero cold-start latency.
		// Disabled by default; opt in with CYRUS_ENABLE_WARM_SESSIONS=1.
		if (this.isWarmSessionsEnabled()) {
			this.warmupRecentSessions(30).catch((err) => {
				this.logger.warn("Session warmup failed (non-fatal):", err);
			});
		}

		// Start config file watcher via ConfigManager
		this.configManager.on(
			"configChanged",
			async (changes: RepositoryChanges) => {
				const strictMcpConfigChanged =
					(this.config.strictMcpConfig ?? true) !==
					(changes.newConfig.strictMcpConfig ?? true);
				if (strictMcpConfigChanged) {
					for (const warmSession of this.warmInstances.values()) {
						warmSession.close();
					}
					this.warmInstances.clear();
				}
				this.updateLinearWorkspaceTokens(changes.newConfig);
				await this.removeDeletedRepositories(changes.removed);
				await this.updateModifiedRepositories(changes.modified);
				await this.addNewRepositories(changes.added);
				// Live-update sandbox / egress proxy settings
				await this.applySandboxConfigChanges(changes.newConfig);
				this.config = EdgeWorker.normalizeConfigPaths(changes.newConfig);
				this.configManager.setConfig(changes.newConfig);
				this.runnerSelectionService.setConfig(changes.newConfig);
				this.toolPermissionResolver.setConfig(changes.newConfig);
				this.runnerSlots.setLimit(
					changes.newConfig.maxConcurrentSessions ?? Number.POSITIVE_INFINITY,
				);
			},
		);
		this.configManager.startConfigWatcher();

		// Start egress proxy if sandbox is enabled.
		// The proxy intercepts Bash-spawned subprocess traffic only (git, gh, npm, etc.).
		// Claude's inference API, MCP servers, and built-in file tools bypass the proxy.
		if (this.config.sandbox?.enabled) {
			this.logger.info("🛡️  Sandbox egress proxy: starting...");
			this.egressProxy = new EgressProxy(
				this.config.sandbox,
				this.cyrusHome,
				this.logger,
			);
			await this.egressProxy.start();

			// Store base SDK sandbox settings — merged per-session with worktree path
			this.sdkSandboxSettings = {
				enabled: true,
				network: {
					httpProxyPort: this.egressProxy.getHttpProxyPort(),
					socksProxyPort: this.egressProxy.getSocksProxyPort(),
				},
			};

			const systemWideCert = this.config.sandbox?.systemWideCert === true;
			this.logCertTrustInstructions(
				this.egressProxy.getCACertPath(),
				systemWideCert,
			);

			// When systemWideCert is true, the OS cert store handles trust
			// for all tools — skip per-session cert env vars.
			if (!systemWideCert) {
				this.egressCaCertPath = this.egressProxy.buildCACertBundle();
			}
		} else {
			this.logger.info(
				"🛡️  Sandbox egress proxy: disabled (set sandbox.enabled=true in config.json to enable)",
			);
		}

		// Initialize and register components BEFORE starting server (routes must be registered before listen())
		await this.initializeComponents();

		// Refresh GitHub webhook allowlist from /meta API (non-blocking)
		if (this.webhookIpValidator.isEnabled()) {
			this.webhookIpValidator.refreshGitHubAllowlist().catch((error) => {
				this.logger.warn(
					"Failed to refresh GitHub webhook allowlist",
					error instanceof Error ? error : new Error(String(error)),
				);
			});
		}

		// Start shared application server (this also starts Cloudflare tunnel if CLOUDFLARE_TOKEN is set)
		await this.sharedApplicationServer.start();
	}

	/**
	 * Initialize and register components (routes) before server starts
	 */
	private async initializeComponents(): Promise<void> {
		// 1. Linear event transport
		const useDirectWebhooks =
			process.env.LINEAR_DIRECT_WEBHOOKS?.toLowerCase() === "true";
		const verificationMode = useDirectWebhooks ? "direct" : "proxy";

		// Get appropriate secret based on mode
		const secret = useDirectWebhooks
			? process.env.LINEAR_WEBHOOK_SECRET || ""
			: process.env.CYRUS_API_KEY || "";

		this.linearEventTransport = new LinearEventTransport({
			fastifyServer: this.sharedApplicationServer.getFastifyInstance(),
			verificationMode,
			secret,
			ipAllowlist:
				verificationMode === "direct" && this.webhookIpValidator.isEnabled()
					? this.webhookIpValidator.getAllowlist("linear")
					: undefined,
		});

		// Listen for legacy webhook events (deprecated, kept for backward compatibility)
		this.linearEventTransport.on("event", (event: AgentEvent) => {
			const repos = Array.from(this.repositories.values());
			this.handleWebhook(event as unknown as Webhook, repos);
		});

		// Listen for unified internal messages (new message bus)
		this.linearEventTransport.on("message", (message: InternalMessage) => {
			this.handleMessage(message);
		});

		// Listen for errors
		this.linearEventTransport.on("error", (error: Error) => {
			this.handleError(error);
		});

		// Register the /linear-webhook endpoint (with /webhook retained as a deprecated alias)
		this.linearEventTransport.register();

		this.logger.info(
			`✅ Linear event transport registered (${verificationMode} mode)`,
		);
		this.logger.info(
			`   Webhook endpoint: ${this.sharedApplicationServer.getWebhookUrl()}`,
		);

		// 2. Register GitHub event transport unconditionally
		// It doesn't require repositories and must be available during onboarding
		// for webhook URL verification to succeed.
		this.registerGitHubEventTransport();

		// 3. Create and register ConfigUpdater (both platforms)
		this.configUpdater = new ConfigUpdater(
			this.sharedApplicationServer.getFastifyInstance(),
			this.cyrusHome,
			() => process.env.CYRUS_API_KEY || "",
		);

		// Register config update routes
		this.configUpdater.register();

		this.logger.info("✅ Config updater registered");
		this.logger.info(
			"   Routes: /api/update/cyrus-config, /api/update/cyrus-env,",
		);
		this.logger.info(
			"           /api/update/repository, /api/update/test-mcp, /api/update/configure-mcp",
		);

		// 3. Register MCP endpoint for cyrus-tools on the same Fastify server/port
		await this.registerCyrusToolsMcpEndpoint();
		// 4. Register /status endpoint for process activity monitoring
		this.registerStatusEndpoint();

		// 5. Register /version endpoint for CLI version info
		this.registerVersionEndpoint();
	}

	/**
	 * Register the /status endpoint for checking if the process is busy or idle
	 * This endpoint is used to determine if the process can be safely restarted
	 */
	private registerStatusEndpoint(): void {
		const fastify = this.sharedApplicationServer.getFastifyInstance();

		fastify.get("/status", async (_request, reply) => {
			const status = this.computeStatus();
			return reply.status(200).send({ status });
		});

		this.logger.info("✅ Status endpoint registered");
		this.logger.info("   Route: GET /status");
	}

	/**
	 * Register the /version endpoint for CLI version information
	 * This endpoint is used by dashboards to display the installed CLI version
	 */
	private registerVersionEndpoint(): void {
		const fastify = this.sharedApplicationServer.getFastifyInstance();

		fastify.get("/version", async (_request, reply) => {
			return reply.status(200).send({
				cyrus_cli_version: this.config.version ?? null,
			});
		});

		this.logger.info("✅ Version endpoint registered");
		this.logger.info("   Route: GET /version");
	}

	/**
	 * Register the GitHub event transport for receiving forwarded GitHub webhooks from CYHOST.
	 * This creates a /github-webhook endpoint that handles @cyrusagent mentions on GitHub PRs.
	 */
	private registerGitHubEventTransport(): void {
		// Use direct GitHub signature verification only when BOTH:
		// 1. GITHUB_WEBHOOK_SECRET is set (we have the secret to verify)
		// 2. CYRUS_HOST_EXTERNAL is true (self-hosted: GitHub sends directly to us)
		// On cloud droplets, CYHOST forwards webhooks with Bearer token auth
		// (it verifies the GitHub signature itself and doesn't forward the headers).
		const isExternalHost =
			process.env.CYRUS_HOST_EXTERNAL?.toLowerCase().trim() === "true";
		const hasGithubWebhookSecret =
			process.env.GITHUB_WEBHOOK_SECRET != null &&
			process.env.GITHUB_WEBHOOK_SECRET !== "";
		const useSignatureVerification = isExternalHost && hasGithubWebhookSecret;
		const verificationMode = useSignatureVerification ? "signature" : "proxy";
		const secret = useSignatureVerification
			? process.env.GITHUB_WEBHOOK_SECRET!
			: process.env.CYRUS_API_KEY || "";

		this.gitHubEventTransport = new GitHubEventTransport({
			fastifyServer: this.sharedApplicationServer.getFastifyInstance(),
			verificationMode,
			secret,
			ipAllowlist:
				useSignatureVerification && this.webhookIpValidator.isEnabled()
					? this.webhookIpValidator.getAllowlist("github")
					: undefined,
		});

		// Listen for legacy GitHub webhook events (deprecated, kept for backward compatibility)
		this.gitHubEventTransport.on("event", (event: GitHubWebhookEvent) => {
			// Route push events to the base branch notification handler
			if (event.eventType === "push") {
				this.handleGitHubPushWebhook(event.payload as GitHubPushPayload).catch(
					(error) => {
						this.logger.error(
							"Failed to handle GitHub push webhook",
							error instanceof Error ? error : new Error(String(error)),
						);
					},
				);
				return;
			}
			this.handleGitHubWebhook(event as GitHubCommentWebhookEvent).catch(
				(error) => {
					this.logger.error(
						"Failed to handle GitHub webhook",
						error instanceof Error ? error : new Error(String(error)),
					);
				},
			);
		});

		// Listen for unified internal messages (new message bus)
		this.gitHubEventTransport.on("message", (message: InternalMessage) => {
			this.handleMessage(message);
		});

		// Listen for errors
		this.gitHubEventTransport.on("error", (error: Error) => {
			this.handleError(error);
		});

		// Register the /github-webhook endpoint
		this.gitHubEventTransport.register();

		// Initialize GitHub App token provider for self-hosted users
		const appId = process.env.GITHUB_APP_ID;
		const installationId = process.env.GITHUB_APP_INSTALLATION_ID;
		if (appId && installationId) {
			const pemPath = join(this.cyrusHome, "github-app.pem");
			this.gitHubAppTokenProvider = new GitHubAppTokenProvider({
				appId,
				installationId,
				privateKeyPath: pemPath,
			});
			this.logger.info(
				"GitHub App token provider initialized (self-hosted mode)",
			);
		}

		this.logger.info(
			`GitHub event transport registered (${verificationMode} mode)`,
		);
		this.logger.info("Webhook endpoint: POST /github-webhook");
	}

	/**
	 * Handle a GitHub webhook event (forwarded from CYHOST).
	 *
	 * This creates a new session for the GitHub PR comment, checks out the PR branch
	 * via git worktree, and processes the comment as a task prompt.
	 */
	/**
	 * Resolve a GitHub API token from (in priority order):
	 * 1. Org-matched installation token from the local token store (pushed by
	 *    cyrus-hosted via /api/update/github-tokens — multi-org support)
	 * 2. Forwarded installation token from CYHOST (cloud/proxy mode)
	 * 3. Self-minted installation token from GitHub App credentials (self-hosted)
	 * 4. Personal access token from GITHUB_TOKEN env var (fallback)
	 */
	private async resolveGitHubToken(
		event: GitHubWebhookEvent,
		repository?: RepositoryConfig,
	): Promise<string | undefined> {
		if (repository?.githubUrl) {
			const storedToken = this.githubTokenStore.getTokenForRepoUrl(
				repository.githubUrl,
			);
			if (storedToken) return storedToken;
		}
		if (event.installationToken) return event.installationToken;
		if (this.gitHubAppTokenProvider) {
			try {
				return await this.gitHubAppTokenProvider.getToken();
			} catch (error) {
				this.logger.warn(
					"Failed to mint GitHub App installation token, falling back to GITHUB_TOKEN",
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		}
		return process.env.GITHUB_TOKEN;
	}

	private isGitHubBotMentioned(body: string, botUsername?: string): boolean {
		if (mentionsHandle(body)) return true;
		if (!botUsername) return false;
		const escaped = botUsername.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		return new RegExp(`(^|[^\\w.])@${escaped}\\b`, "i").test(body);
	}

	private stripGitHubMentions(body: string, botUsername?: string): string {
		let text = stripMentions(body);
		if (botUsername) {
			const escaped = botUsername.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			text = text.replace(new RegExp(`@${escaped}\\b`, "gi"), " ");
		}
		return text.replace(/[ \t]{2,}/g, " ").trim();
	}

	private makeSyntheticPrIssue(
		repository: RepositoryConfig,
		prNumber: number,
		prTitle: string | null | undefined,
		branchRef: string,
		prUrl: string,
	): Issue {
		return {
			id: `github-pr-${repository.id}-${prNumber}`,
			identifier: `${repository.name}-PR-${prNumber}`,
			title: prTitle || `PR #${prNumber}`,
			description: null,
			url: prUrl,
			branchName: branchRef,
			assigneeId: null,
			stateId: null,
			teamId: null,
			labelIds: [],
			priority: 0,
			createdAt: new Date(),
			updatedAt: new Date(),
			archivedAt: null,
			state: Promise.resolve(undefined),
			assignee: Promise.resolve(undefined),
			team: Promise.resolve(undefined),
			parent: Promise.resolve(undefined),
			project: Promise.resolve(undefined),
			labels: () => Promise.resolve({ nodes: [] }),
			comments: () => Promise.resolve({ nodes: [] }),
			attachments: () => Promise.resolve({ nodes: [] }),
			children: () => Promise.resolve({ nodes: [] }),
			inverseRelations: () => Promise.resolve({ nodes: [] }),
			update: () =>
				Promise.resolve({
					success: true,
					issue: undefined,
					lastSyncId: 0,
				}),
		} as unknown as Issue;
	}

	private async handleGitHubWebhook(
		event: GitHubCommentWebhookEvent,
		reservedGitHubPrSlot = false,
	): Promise<void> {
		this.activeWebhookCount++;
		let githubPrQueueKey: string | undefined;
		let hasReservedGitHubPrSlot = reservedGitHubPrSlot;

		try {
			// Only handle comments/reviews on pull requests
			if (!isCommentOnPullRequest(event)) {
				this.logger.debug("Ignoring GitHub comment on non-PR issue");
				return;
			}

			const repoFullName = extractRepoFullName(event);
			const prNumber = extractPRNumber(event);
			const commentBody = extractCommentBody(event);
			const commentAuthor = extractCommentAuthor(event);
			const prTitle = extractPRTitle(event);
			const sessionKey = extractSessionKey(event);
			githubPrQueueKey = sessionKey;

			const isPullRequestReview = isPullRequestReviewPayload(event.payload);

			// Skip comments from the bot itself to prevent infinite loops
			const botUsername = process.env.GITHUB_BOT_USERNAME;
			if (
				botUsername &&
				(commentAuthor === botUsername ||
					commentAuthor === `${botUsername}[bot]`)
			) {
				this.logger.debug(
					`Ignoring comment from bot user @${commentAuthor} on ${repoFullName}#${prNumber}`,
				);
				return;
			}

			// Honor the PR-review trigger toggle if explicitly disabled
			if (isPullRequestReview && this.config.prReviewTrigger === false) {
				this.logger.debug(
					`PR review trigger is disabled, ignoring pull_request_review on ${repoFullName}#${prNumber}`,
				);
				return;
			}

			// Jingbong only triggers on GitHub PRs when explicitly @mentioned
			// (never unprompted on ordinary PR comments or reviews).
			if (!this.isGitHubBotMentioned(commentBody, botUsername)) {
				this.logger.debug(
					`Ignoring GitHub PR event without mention on ${repoFullName}#${prNumber}`,
				);
				return;
			}

			this.logger.info(
				`Processing GitHub PR mention: ${repoFullName}#${prNumber} by @${commentAuthor}${isPullRequestReview ? " (pull_request_review)" : ""}`,
			);

			const repository = this.findRepositoryByGitHubUrl(repoFullName);
			const reactionToken = await this.resolveGitHubToken(
				event,
				repository ?? undefined,
			);

			if (reactionToken && !isPullRequestReview) {
				const commentId = extractCommentId(event);
				if (commentId) {
					this.gitHubCommentService
						.addReaction({
							token: reactionToken,
							owner: extractRepoOwner(event),
							repo: extractRepoName(event),
							commentId,
							isPullRequestReviewComment: isPullRequestReviewCommentPayload(
								event.payload,
							),
							content: "eyes",
						})
						.catch((err: unknown) => {
							this.logger.warn(
								`Failed to add reaction: ${err instanceof Error ? err.message : err}`,
							);
						});
				}
			}

			if (!repository) {
				this.logger.warn(
					`No repository configured for GitHub repo: ${repoFullName}`,
				);
				if (reactionToken && prNumber) {
					const notice = [
						`Jingbong received this webhook but has no repository configured for \`${repoFullName}\`, so no agent session was started.`,
						``,
						`**Likely causes:**`,
						`- The owner/org was **renamed or transferred** on GitHub. Webhooks are delivered under the current owner name, but Jingbong's stored repository URL still points at the old one.`,
						`- The stored repository URL has a typo (e.g. wrong org/owner) and doesn't match the repo this event came from.`,
						`- The GitHub App / webhook is installed on a repo Jingbong isn't configured for at all.`,
						``,
						`**What to do:** open \`~/.cyrus/config.json\` on the worker and update the \`githubUrl\` of the relevant repository to \`https://github.com/${repoFullName}\`.`,
					].join("\n");
					this.gitHubCommentService
						.postIssueComment({
							token: reactionToken,
							owner: extractRepoOwner(event),
							repo: extractRepoName(event),
							issueNumber: prNumber,
							body: notice,
						})
						.catch((err: unknown) => {
							this.logger.warn(
								`Failed to post unconfigured-repo notice: ${err instanceof Error ? err.message : err}`,
							);
						});
				}
				return;
			}

			if (!reservedGitHubPrSlot) {
				if (this.activeGitHubPrSessions.has(sessionKey)) {
					const queue = this.queuedGitHubPrEvents.get(sessionKey) ?? [];
					queue.push(event);
					this.queuedGitHubPrEvents.set(sessionKey, queue);
					this.logger.info(
						`Queued GitHub webhook for ${repoFullName}#${prNumber}; ${queue.length} event(s) waiting`,
					);
					if (reactionToken && prNumber) {
						this.gitHubCommentService
							.postIssueComment({
								token: reactionToken,
								owner: extractRepoOwner(event),
								repo: extractRepoName(event),
								issueNumber: prNumber,
								body: "Received your request. It is queued and will start after Jingbong finishes the current task on this PR.",
							})
							.catch((err: unknown) => {
								this.logger.warn(
									`Failed to post queued acknowledgement: ${err instanceof Error ? err.message : err}`,
								);
							});
					}
					return;
				}
				this.activeGitHubPrSessions.add(sessionKey);
				hasReservedGitHubPrSlot = true;
			}

			// Resolve PR head and base branch refs
			let branchRef = extractPRBranchRef(event);
			let baseBranchRef = extractPRBaseBranchRef(event);
			if (!branchRef && isIssueCommentPayload(event.payload)) {
				const refs = await this.fetchPRBranchRefs(event, repository);
				branchRef = refs?.headRef ?? null;
				baseBranchRef = refs?.baseRef ?? null;
			}

			if (!branchRef || !prNumber) {
				this.logger.error(
					`Could not determine branch or PR number for ${repoFullName}#${prNumber}`,
				);
				return;
			}

			const taskInstructions =
				this.stripGitHubMentions(commentBody, botUsername) ||
				"Read the PR and respond to the mention above.";
			const prUrl = `https://github.com/${repoFullName}/pull/${prNumber}`;
			const getGitEnv = this.gitHubAppTokenProvider
				? () => buildGitHubAppEnv(this.gitHubAppTokenProvider!, repoFullName)
				: undefined;

			const agentSessionManager = this.agentSessionManager;
			const existingSessionId = this.getSessionForPr(repoFullName, prNumber);
			const existingSession = existingSessionId
				? agentSessionManager.getSession(existingSessionId)
				: undefined;

			let session: CyrusAgentSession;
			let sessionRepos: RepositoryConfig[];
			let sessionMode: SessionMode;
			let resumeSessionId: string | undefined;
			let isFollowUp: boolean;

			if (existingSession) {
				isFollowUp = true;
				session = existingSession;
				sessionMode = existingSession.checkout?.mode ?? "readonly";
				const mappedRepos = (existingSession.repositories ?? [])
					.map((ctx) => this.repositories.get(ctx.repositoryId))
					.filter((r): r is RepositoryConfig => Boolean(r));
				sessionRepos = mappedRepos.length > 0 ? mappedRepos : [repository];

				if (sessionMode === "writable") {
					const prBranch =
						existingSession.checkout?.mode === "writable"
							? (existingSession.checkout.repos[repository.id]?.branch ??
								branchRef)
							: branchRef;
					const env = getGitEnv ? await getGitEnv() : undefined;
					await this.gitService.syncSessionBranchFromOrigin(
						repository.repositoryPath,
						prBranch,
						env,
					);
				}

				if (existingSession.checkout) {
					const syntheticIssue = this.makeSyntheticPrIssue(
						repository,
						prNumber,
						existingSession.issue?.title ?? prTitle,
						branchRef,
						prUrl,
					);
					if (existingSession.issue?.identifier) {
						(syntheticIssue as { identifier: string }).identifier =
							existingSession.issue.identifier;
					}
					const { workspace } = await this.gitService.createSessionCheckout({
						sessionKey:
							existingSession.sessionKey ??
							`pr-${prNumber}-${event.deliveryId.slice(0, 8)}`,
						issue: syntheticIssue,
						repositories: sessionRepos,
						mode: sessionMode,
						existing: existingSession.checkout,
						globalSetupScript: this.config.global_setup_script,
					});
					existingSession.workspace = workspace;
				}

				resumeSessionId =
					existingSession.opencodeSessionId ||
					existingSession.claudeSessionId ||
					existingSession.geminiSessionId ||
					existingSession.codexSessionId ||
					existingSession.cursorSessionId;
			} else {
				isFollowUp = false;
				// External PR: read-only by default; writable only if an explicit write skill is invoked
				const skillMatch = /^([a-z0-9][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i.exec(
					taskInstructions,
				);
				const loadedSkill = skillMatch
					? await loadCommentSkill(
							skillMatch[1]!,
							commentSkillDirs(this.cyrusHome),
						)
					: null;
				sessionMode = loadedSkill?.build ? "writable" : "readonly";
				sessionRepos = [repository];

				const shortDelivery =
					event.deliveryId.replace(/[^A-Za-z0-9._-]+/g, "").slice(0, 8) || "pr";
				const prSessionKey = `pr-${prNumber}-${shortDelivery}`;
				const githubSessionId = `github-pr-${repository.id}-${prNumber}-${shortDelivery}`;
				const syntheticIssue = this.makeSyntheticPrIssue(
					repository,
					prNumber,
					prTitle,
					branchRef,
					prUrl,
				);

				const { workspace, checkout } =
					await this.gitService.createSessionCheckout({
						sessionKey: prSessionKey,
						issue: syntheticIssue,
						repositories: [repository],
						mode: sessionMode,
						baseBranchOverrides: new Map([
							[
								repository.id,
								sessionMode === "readonly"
									? branchRef
									: baseBranchRef || repository.baseBranch,
							],
						]),
						...(sessionMode === "writable"
							? { branchOverrides: new Map([[repository.id, branchRef]]) }
							: {}),
						globalSetupScript: this.config.global_setup_script,
						getGitEnv,
					});

				const issueMinimal: IssueMinimal = {
					id: sessionKey,
					identifier: `${extractRepoName(event)}#${prNumber}`,
					title: prTitle || `PR #${prNumber}`,
					branchName: branchRef,
				};

				session = agentSessionManager.createCyrusAgentSession(
					githubSessionId,
					sessionKey,
					issueMinimal,
					workspace,
					"github",
					[
						{
							repositoryId: repository.id,
							branchName: sessionMode === "writable" ? branchRef : undefined,
							baseBranchName: baseBranchRef || repository.baseBranch,
						},
					],
				);
				session.checkout = checkout;
				session.sessionKey = prSessionKey;
				this.sessionRepositories.set(githubSessionId, repository.id);
				this.recordOpenedPrs(session, {
					[repository.id]: {
						slug: repoFullName,
						prNumber,
						url: prUrl,
					},
				});
			}

			if (!session.metadata) {
				session.metadata = {};
			}
			session.metadata.commentId = String(extractCommentId(event));

			const systemPrompt = this.buildGitHubSystemPrompt(
				event,
				branchRef,
				taskInstructions,
				sessionMode,
				isFollowUp,
			);
			const allowedTools = this.buildAllowedTools(
				sessionRepos,
				undefined,
				sessionMode,
			);
			const disallowedTools = this.buildDisallowedTools(
				sessionRepos,
				undefined,
				sessionMode,
			);
			const allowedDirectories = [
				...new Set([
					...sessionRepos.map((r) => r.repositoryPath),
					...this.gitService.getGitMetadataDirectoriesForWorkspace(
						session.workspace,
					),
				]),
			];

			const { config: runnerConfig, runnerType } =
				await this.buildAgentRunnerConfig(
					session,
					repository,
					session.id,
					systemPrompt,
					allowedTools,
					allowedDirectories,
					disallowedTools,
					resumeSessionId,
					undefined,
					undefined,
					200,
					undefined,
					this.buildSkillSessionContext(repository, undefined, session),
					"github",
					sessionMode,
				);

			// Swap activity sink to NoopActivitySink for the GitHub turn so a
			// Linear-originated build session never cross-posts raw output to Linear.
			const previousSink = agentSessionManager.getActivitySink(session.id);
			agentSessionManager.setActivitySink(
				session.id,
				new NoopActivitySink(`github-${repoFullName}#${prNumber}`),
			);

			const originalOnMessage = runnerConfig.onMessage;
			let runner!: IAgentRunner;
			runnerConfig.onMessage = async (message: SDKMessage) => {
				try {
					await originalOnMessage?.(message);
				} finally {
					if (message.type === "result") {
						runner?.completeStream?.();
					}
				}
			};

			runner = this.createRunnerForType(runnerType, runnerConfig);
			agentSessionManager.addAgentRunner(session.id, runner);
			await this.savePersistedState();

			this.emit(
				"session:started",
				session.issueId ?? sessionKey,
				(session.issue ?? {
					id: sessionKey,
					identifier: `${extractRepoName(event)}#${prNumber}`,
					title: prTitle || `PR #${prNumber}`,
					branchName: branchRef,
				}) as unknown as Issue,
				repository.id,
			);

			this.logger.info(
				`${isFollowUp ? "Resuming" : "Starting"} ${sessionMode} ${runnerType} session ${session.id} for GitHub PR ${repoFullName}#${prNumber}`,
			);

			const userPrompt = isFollowUp
				? `GitHub PR #${prNumber} (${repoFullName}) comment from @${commentAuthor} (${extractCommentUrl(event)}):\n\n${taskInstructions}`
				: taskInstructions;

			try {
				await runner.start(userPrompt);
				await agentSessionManager.waitForPendingMessages(session.id);

				const agentText = this.extractLastAssistantText(runner);

				if (
					sessionMode === "writable" &&
					session.checkout?.mode === "writable" &&
					this.gitHubAppTokenProvider
				) {
					const published = await publishWritableSessionChanges({
						issue: {
							identifier:
								session.issue?.identifier ??
								`${extractRepoName(event)}#${prNumber}`,
							title: session.issue?.title ?? prTitle ?? `PR #${prNumber}`,
						},
						repositories: sessionRepos,
						workspace: session.workspace,
						checkout: session.checkout,
						tokenProvider: this.gitHubAppTokenProvider,
						existingPrs: session.openedPrs,
						defaultCommitSubject: `Address feedback on ${repoFullName}#${prNumber}`,
						createPrs: false,
						logger: this.logger,
					});
					this.recordOpenedPrs(session, published.openedPrs);
					const replyBody =
						formatWritableFollowUpReply(agentText, published) ||
						"Updated the pull request branch.";
					await this.postGitHubReplyBody(event, replyBody, repository);
				} else {
					const replyBody =
						agentText || "Task completed. Please review the response above.";
					await this.postGitHubReplyBody(event, replyBody, repository);
				}
			} catch (error) {
				let message = error instanceof Error ? error.message : String(error);
				if (
					error instanceof WritablePublishError &&
					error.unpushedRepos.length > 0
				) {
					message = `${message}\n\nThe unpushed commit is kept on the local branch \`${error.branch}\` in ${error.unpushedRepos.join(", ")}.`;
				}
				this.logger.error(
					`GitHub session error for ${repoFullName}#${prNumber}: ${message}`,
				);
				await this.postGitHubReplyBody(
					event,
					`⚠️ Jingbong failed to process this request: ${message.slice(0, 1000)}`,
					repository,
				).catch(() => {});
			} finally {
				if (previousSink) {
					agentSessionManager.setActivitySink(session.id, previousSink);
				}
				await this.finishSessionRun(session.id);
			}
		} catch (error) {
			this.logger.error(
				"Failed to process GitHub webhook",
				error instanceof Error ? error : new Error(String(error)),
			);
		} finally {
			if (hasReservedGitHubPrSlot && githubPrQueueKey) {
				this.advanceGitHubPrQueue(githubPrQueueKey);
			}
			this.activeWebhookCount--;
		}
	}

	private advanceGitHubPrQueue(sessionKey: string): void {
		const queue = this.queuedGitHubPrEvents.get(sessionKey);
		const nextEvent = queue?.shift();
		if (queue && queue.length === 0) {
			this.queuedGitHubPrEvents.delete(sessionKey);
		}

		if (nextEvent) {
			// Keep the slot reserved while the next event starts to prevent a newly
			// arrived webhook from overtaking the FIFO queue.
			this.handleGitHubWebhook(nextEvent, true).catch((error) => {
				this.logger.error(
					"Failed to process queued GitHub webhook",
					error instanceof Error ? error : new Error(String(error)),
				);
			});
		} else {
			this.activeGitHubPrSessions.delete(sessionKey);
		}
	}

	/**
	 * Handle GitHub push webhook events.
	 * When a base branch receives new commits, find active sessions tracking that
	 * branch and stream a rebase notification to the running agent.
	 */
	private async handleGitHubPushWebhook(
		payload: GitHubPushPayload,
	): Promise<void> {
		// Only handle branch pushes (refs/heads/*), not tags
		if (!payload.ref.startsWith("refs/heads/")) {
			return;
		}

		// Ignore branch deletions
		if (payload.deleted) {
			return;
		}

		const branchName = payload.ref.replace("refs/heads/", "");
		const repoFullName = payload.repository.full_name;

		// Find the matching repository config
		const repository = this.findRepositoryByGitHubUrl(repoFullName);
		if (!repository) {
			this.logger.debug(
				`No repository configured for GitHub push from ${repoFullName}`,
			);
			return;
		}

		// Find active sessions tracking this branch as their base branch
		const sessions = this.agentSessionManager.getSessionsByBaseBranch(
			branchName,
			repository.id,
		);

		if (sessions.length === 0) {
			this.logger.debug(
				`No active sessions tracking base branch ${branchName} for ${repository.name}`,
			);
			return;
		}

		// Build a notification prompt with commit summary
		const commitCount = payload.commits.length;
		const commitSummary = payload.commits
			.slice(0, 5)
			.map((c) => `- ${c.message.split("\n")[0]}`)
			.join("\n");
		const moreCommits =
			commitCount > 5 ? `\n- ... and ${commitCount - 5} more` : "";

		const notification = `<base_branch_update>
<branch>${branchName}</branch>
<repository>${repoFullName}</repository>
<commit_count>${commitCount}</commit_count>
<compare_url>${payload.compare}</compare_url>
<commits>
${commitSummary}${moreCommits}
</commits>
<guidance>
Your base branch \`${branchName}\` has received ${commitCount} new commit(s). Consider rebasing your working branch onto the updated base to avoid merge conflicts. You can do this with: \`git fetch origin && git rebase origin/${branchName}\`
</guidance>
</base_branch_update>`;

		this.logger.info(
			`Base branch ${branchName} updated (${commitCount} commits) — notifying ${sessions.length} active session(s)`,
		);

		// Stream notification to the first running session that supports streaming
		const sortedSessions = [...sessions].sort(
			(a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
		);

		for (const session of sortedSessions) {
			const existingRunner = session.agentRunner;
			const isRunning = existingRunner?.isRunning() || false;

			if (
				isRunning &&
				existingRunner?.supportsStreamingInput &&
				existingRunner.addStreamMessage
			) {
				// Best-effort notification; a steer-only backend may reject it if no
				// turn is active. Don't let that throw out of the update handler.
				try {
					existingRunner.addStreamMessage(notification);
					this.logger.debug(
						`[base-branch-update] Streamed notification to session ${session.id} for branch ${branchName}`,
					);
					break;
				} catch (error) {
					this.logger.debug(
						`[base-branch-update] Stream rejected for session ${session.id}; skipping`,
						{ error: error instanceof Error ? error.message : String(error) },
					);
				}
			}
		}
	}

	/**
	 * Find a repository configuration that matches a GitHub repository URL.
	 * Matches against the githubUrl field in repository config.
	 */
	private findRepositoryByGitHubUrl(
		repoFullName: string,
	): RepositoryConfig | null {
		for (const repo of this.repositories.values()) {
			if (!repo.githubUrl) continue;
			// Match against full name (owner/repo) or URL containing it
			if (
				repo.githubUrl.includes(repoFullName) ||
				repo.githubUrl.endsWith(`/${repoFullName}`)
			) {
				return repo;
			}
		}
		return null;
	}

	/**
	 * Fetch the PR head and base branch refs for an issue_comment webhook.
	 * For issue_comment events, the branch refs are not in the payload
	 * and must be fetched from the GitHub API.
	 */
	private async fetchPRBranchRefs(
		event: GitHubCommentWebhookEvent,
		repository: RepositoryConfig,
	): Promise<{ headRef: string; baseRef: string } | null> {
		if (!isIssueCommentPayload(event.payload)) return null;

		const prUrl = event.payload.issue.pull_request?.url;
		if (!prUrl) return null;

		try {
			const owner = extractRepoOwner(event);
			const repo = extractRepoName(event);
			const prNumber = event.payload.issue.number;

			const headers: Record<string, string> = {
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
			};

			// Resolve GitHub token (org-matched store token > installation token > App token > PAT)
			const token = await this.resolveGitHubToken(event, repository);
			if (token) {
				headers.Authorization = `Bearer ${token}`;
			}

			const response = await fetch(
				`https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}`,
				{ headers },
			);

			if (!response.ok) {
				this.logger.warn(
					`Failed to fetch PR details from GitHub API: ${response.status}`,
				);
				return null;
			}

			const prData = (await response.json()) as {
				head?: { ref?: string };
				base?: { ref?: string };
			};
			const headRef = prData.head?.ref;
			const baseRef = prData.base?.ref;
			if (!headRef) return null;
			return { headRef, baseRef: baseRef ?? "" };
		} catch (error) {
			this.logger.error(
				"Failed to fetch PR branch refs",
				error instanceof Error ? error : new Error(String(error)),
			);
			return null;
		}
	}

	/**
	 * Build a system prompt for a GitHub PR session (read-only or isolated writable).
	 */
	private buildGitHubSystemPrompt(
		event: GitHubCommentWebhookEvent,
		branchRef: string,
		taskInstructions: string,
		mode: SessionMode = "readonly",
		isFollowUp = false,
	): string {
		const repoFullName = extractRepoFullName(event);
		const prNumber = extractPRNumber(event);
		const prTitle = extractPRTitle(event);
		const commentAuthor = extractCommentAuthor(event);
		const commentUrl = extractCommentUrl(event);

		const modeInstructions =
			mode === "writable"
				? [
						`- You are checked out on the PR branch \`${branchRef}\` in a writable session`,
						`- Make the requested changes and run relevant tests/checks`,
						`- Do not commit, push, switch branches, or run \`gh\` — leave your changes in the working tree; Jingbong will commit and push them as the GitHub App bot`,
						`- Be concise in your response as it will be posted back to the GitHub PR`,
					]
				: [
						`- You are in a read-only checkout of the PR branch \`${branchRef}\``,
						`- You can read and search files to answer questions or review changes; you cannot modify files or push`,
						`- Be concise in your response as it will be posted back to the GitHub PR`,
					];

		return `You are working on a GitHub Pull Request${isFollowUp ? " (continuing an existing session)" : ""}.

## Context
- **Repository**: ${repoFullName}
- **PR**: #${prNumber} - ${prTitle || "Untitled"}
- **Branch**: ${branchRef}
- **Requested by**: @${commentAuthor}
- **Comment URL**: ${commentUrl}

## Task
${taskInstructions}

## Instructions
${modeInstructions.join("\n")}`;
	}

	/**
	 * Extract the last assistant text (or terminal result text) from a runner.
	 */
	private extractLastAssistantText(runner: IAgentRunner): string | undefined {
		const messages = runner.getMessages?.() ?? [];
		const lastResult = [...messages]
			.reverse()
			.find((m) => m.type === "result") as
			| { result?: string; is_error?: boolean }
			| undefined;
		if (lastResult && !lastResult.is_error && lastResult.result?.trim()) {
			return lastResult.result.trim();
		}
		const lastAssistantMessage = [...messages]
			.reverse()
			.find((m) => m.type === "assistant");
		if (
			lastAssistantMessage &&
			lastAssistantMessage.type === "assistant" &&
			"message" in lastAssistantMessage
		) {
			const msg = lastAssistantMessage as {
				message: { content: Array<{ type: string; text?: string }> };
			};
			const textBlocks = (msg.message.content ?? [])
				.filter((block) => block.type === "text" && block.text)
				.map((block) => block.text!.trim())
				.filter(Boolean);
			if (textBlocks.length > 0) {
				return textBlocks.join("\n\n");
			}
		}
		return undefined;
	}

	/**
	 * Post a reply body back to the GitHub PR comment or review comment thread.
	 */
	private async postGitHubReplyBody(
		event: GitHubCommentWebhookEvent,
		body: string,
		repository: RepositoryConfig,
	): Promise<void> {
		try {
			const owner = extractRepoOwner(event);
			const repo = extractRepoName(event);
			const prNumber = extractPRNumber(event);
			const commentId = extractCommentId(event);

			if (!prNumber) {
				this.logger.warn("Cannot post GitHub reply: no PR number");
				return;
			}

			// Resolve GitHub token (org-matched store token > installation token > App token > PAT)
			const token = await this.resolveGitHubToken(event, repository);
			if (!token) {
				this.logger.warn(
					"Cannot post GitHub reply: no installation token or GITHUB_TOKEN configured",
				);
				this.logger.debug(
					`Would have posted reply to ${owner}/${repo}#${prNumber} (comment ${commentId}): ${body}`,
				);
				return;
			}

			if (event.eventType === "pull_request_review_comment") {
				await this.gitHubCommentService.postReviewCommentReply({
					token,
					owner,
					repo,
					pullNumber: prNumber,
					commentId,
					body,
				});
			} else {
				await this.gitHubCommentService.postIssueComment({
					token,
					owner,
					repo,
					issueNumber: prNumber,
					body,
				});
			}

			this.logger.info(`Posted GitHub reply to ${owner}/${repo}#${prNumber}`);
		} catch (error) {
			this.logger.error(
				"Failed to post GitHub reply",
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}

	/**
	 * Compute the current status of the Cyrus process
	 * @returns "idle" if the process can be safely restarted, "busy" if work is in progress
	 */
	private computeStatus(): "idle" | "busy" {
		// Busy if any webhooks are currently being processed
		if (this.activeWebhookCount > 0) {
			return "busy";
		}

		// Busy if any runner is actively running
		const runners = this.agentSessionManager.getAllAgentRunners();
		for (const runner of runners) {
			if (runner.isRunning()) {
				return "busy";
			}
		}

		return "idle";
	}

	/**
	 * Stop the edge worker
	 */
	async stop(): Promise<void> {
		// Stop config file watcher
		await this.configManager.stop();

		try {
			await this.savePersistedState();
			this.logger.info("✅ EdgeWorker state saved successfully");
		} catch (error) {
			this.logger.error(
				"❌ Failed to save EdgeWorker state during shutdown:",
				error,
			);
		}

		// get all agent runners
		const agentRunners: IAgentRunner[] = [
			...this.agentSessionManager.getAllAgentRunners(),
		];

		// Kill all agent processes with null checking
		for (const runner of agentRunners) {
			if (runner) {
				try {
					runner.stop();
				} catch (error) {
					this.logger.error("Error stopping Claude runner:", error);
				}
			}
		}

		// Clear event transport (no explicit cleanup needed, routes are removed when server stops)
		this.linearEventTransport = null;
		this.configUpdater = null;
		this.mcpConfigService.clearAllContexts();
		this.cyrusToolsMcpSessions.removeAllListeners();
		this.cyrusToolsMcpRegistered = false;

		// Stop egress proxy
		if (this.egressProxy) {
			await this.egressProxy.stop();
			this.egressProxy = null;
			this.sdkSandboxSettings = null;
			this.egressCaCertPath = null;
		}

		// Stop shared application server (this also stops Cloudflare tunnel if running)
		await this.sharedApplicationServer.stop();
	}

	/**
	 * Apply sandbox config changes from a config reload.
	 * Handles three transitions:
	 * - enabled → enabled: update network policy on the running proxy
	 * - disabled → enabled: start a new proxy
	 * - enabled → disabled: stop the running proxy
	 */
	private async applySandboxConfigChanges(
		newConfig: EdgeWorkerConfig,
	): Promise<void> {
		const wasEnabled = this.egressProxy !== null;
		const isEnabled = newConfig.sandbox?.enabled === true;

		if (wasEnabled && isEnabled) {
			// Policy update — proxy stays running, rules change
			// Pass current policy (or empty object to reset to allow-all)
			this.egressProxy!.updateNetworkPolicy(
				newConfig.sandbox?.networkPolicy ?? {},
			);
			// Handle systemWideCert toggling while proxy is running
			if (newConfig.sandbox?.systemWideCert) {
				this.egressCaCertPath = null;
			} else if (!this.egressCaCertPath) {
				this.egressCaCertPath = this.egressProxy!.buildCACertBundle();
			}
		} else if (!wasEnabled && isEnabled) {
			// Start proxy for the first time
			this.logger.info("🛡️  Sandbox egress proxy: starting (config change)...");
			this.egressProxy = new EgressProxy(
				newConfig.sandbox!,
				this.cyrusHome,
				this.logger,
			);
			await this.egressProxy.start();

			this.sdkSandboxSettings = {
				enabled: true,
				network: {
					httpProxyPort: this.egressProxy.getHttpProxyPort(),
					socksProxyPort: this.egressProxy.getSocksProxyPort(),
				},
			};
			const systemWideCert = newConfig.sandbox?.systemWideCert === true;
			this.logCertTrustInstructions(
				this.egressProxy.getCACertPath(),
				systemWideCert,
			);

			if (!systemWideCert) {
				this.egressCaCertPath = this.egressProxy.buildCACertBundle();
			}
		} else if (wasEnabled && !isEnabled) {
			// Stop proxy
			this.logger.info(
				"🛡️  Sandbox egress proxy: stopping (disabled in config)",
			);
			await this.egressProxy!.stop();
			this.egressProxy = null;
			this.sdkSandboxSettings = null;
			this.egressCaCertPath = null;
		}
	}

	/**
	 * Log instructions for trusting the egress proxy CA certificate.
	 * When systemWideCert is true, logs that env vars are skipped and trust
	 * is expected from the OS cert store. Otherwise logs env var list and
	 * checks macOS keychain trust status.
	 */
	private logCertTrustInstructions(
		certPath: string,
		systemWideCert = false,
	): void {
		this.logger.info(`🛡️  Sandbox TLS interception CA certificate: ${certPath}`);

		if (systemWideCert) {
			this.logger.info(
				"🛡️  systemWideCert: true — per-session CA cert env vars are skipped (OS cert store handles trust)",
			);
		} else {
			this.logger.info(
				"🛡️  Per-session env vars are set automatically: NODE_EXTRA_CA_CERTS, GIT_SSL_CAINFO, SSL_CERT_FILE, REQUESTS_CA_BUNDLE, PIP_CERT, CURL_CA_BUNDLE, CARGO_HTTP_CAINFO, AWS_CA_BUNDLE, DENO_CERT",
			);
		}

		const trusted = this.isCertTrustedSystemWide();
		if (trusted) {
			this.logger.info("🛡️  CA certificate is trusted system-wide ✓");
			if (!systemWideCert) {
				this.logger.info(
					"🛡️  Tip: set sandbox.systemWideCert: true in config.json to skip per-session cert env vars",
				);
			}
		} else {
			if (process.platform === "darwin") {
				this.logger.warn(
					"🛡️  CA certificate is NOT trusted in the macOS System keychain. To trust (requires sudo):",
				);
				this.logger.warn(
					`🛡️  sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ${certPath}`,
				);
			} else if (process.platform === "linux") {
				this.logger.warn(
					"🛡️  CA certificate is NOT trusted system-wide. To trust (requires sudo):",
				);
				this.logger.warn(
					`🛡️  sudo cp ${certPath} /usr/local/share/ca-certificates/cyrus-egress-ca.crt && sudo update-ca-certificates`,
				);
			}
			if (systemWideCert) {
				this.logger.warn(
					"🛡️  systemWideCert is true but cert is not trusted — tools using the OS cert store will fail TLS verification",
				);
			}
		}
	}

	/**
	 * Check whether the Cyrus egress proxy CA is trusted at the OS level.
	 * macOS: searches the System keychain. Linux: checks update-ca-certificates output.
	 */
	private isCertTrustedSystemWide(): boolean {
		try {
			if (process.platform === "darwin") {
				execSync(
					'security find-certificate -c "Cyrus Egress Proxy CA" /Library/Keychains/System.keychain',
					{ stdio: "ignore" },
				);
				return true;
			}
			if (process.platform === "linux") {
				// Check if our cert exists in the system CA certificates directory
				execSync(
					"test -f /usr/local/share/ca-certificates/cyrus-egress-ca.crt",
					{ stdio: "ignore" },
				);
				return true;
			}
			return false;
		} catch {
			return false;
		}
	}

	/**
	 * Set the config file path for dynamic reloading
	 */
	setConfigPath(configPath: string): void {
		this.configPath = configPath;
		this.configManager.setConfigPath(configPath);
	}

	/**
	 * Handle resuming a parent session when a child session completes
	 * This is the core logic used by the resume parent session callback
	 * Extracted to reduce duplication between constructor and addNewRepositories
	 */
	private async handleResumeParentSession(
		parentSessionId: string,
		prompt: string,
		childSessionId: string,
	): Promise<void> {
		const log = this.logger.withContext({ sessionId: parentSessionId });
		log.info(
			`Child session completed, resuming parent session ${parentSessionId}`,
		);

		// Find parent session from the single session manager
		log.debug(`Looking up parent session ${parentSessionId}`);
		const parentSession = this.agentSessionManager.getSession(parentSessionId);
		const parentRepoId = this.sessionRepositories.get(parentSessionId);
		const parentRepo = parentRepoId
			? this.repositories.get(parentRepoId)
			: undefined;
		const parentAgentSessionManager = this.agentSessionManager;

		if (!parentSession || !parentRepo) {
			log.error(
				`Parent session ${parentSessionId} not found in any repository's agent session manager`,
			);
			return;
		}

		// Extract workspace ID once for all operations in this method
		const parentWorkspaceId = requireLinearWorkspaceId(parentRepo);

		log.debug(
			`Found parent session - Issue: ${parentSession.issueId}, Workspace: ${parentSession.workspace.path}`,
		);

		// Get the child session to access its workspace path
		const childSession = this.agentSessionManager.getSession(childSessionId);
		const childWorkspaceDirs: string[] = [];
		if (childSession) {
			childWorkspaceDirs.push(childSession.workspace.path);
			log.debug(
				`Adding child workspace to parent allowed directories: ${childSession.workspace.path}`,
			);
		} else {
			log.warn(
				`Could not find child session ${childSessionId} to add workspace to parent allowed directories`,
			);
		}

		await this.postParentResumeAcknowledgment(
			parentSessionId,
			parentWorkspaceId,
		);

		// Post thought showing child result receipt
		// Use parent's issue tracker since we're posting to the parent's session
		const issueTracker = this.issueTrackers.get(parentWorkspaceId);
		if (issueTracker && childSession) {
			const childIssueIdentifier =
				childSession.issue?.identifier || childSession.issueId;
			const resultThought = `Received result from sub-issue ${childIssueIdentifier}:\n\n---\n\n${prompt}\n\n---`;

			await this.postActivityDirect(
				issueTracker,
				{
					agentSessionId: parentSessionId,
					content: { type: "thought", body: resultThought },
				},
				"child result receipt",
			);
		}

		// Use centralized streaming check and routing logic
		log.info(`Handling child result for parent session ${parentSessionId}`);
		try {
			await this.handlePromptWithStreamingCheck(
				parentSession,
				parentRepo,
				parentSessionId,
				parentAgentSessionManager,
				prompt,
				"", // No attachment manifest for child results
				false, // Not a new session
				childWorkspaceDirs, // Add child workspace directories to parent's allowed directories
				"parent resume from child",
				parentWorkspaceId,
			);
			log.info(
				`Successfully handled child result for parent session ${parentSessionId}`,
			);
		} catch (error) {
			log.error(`Failed to resume parent session ${parentSessionId}:`, error);
			log.error(
				`Error context - Parent issue: ${parentSession.issueId}, Repository: ${parentRepo.name}`,
			);
		}
	}

	/**
	 * Detect workspace token changes and update all dependent services.
	 *
	 * When an OAuth token is refreshed (at least once per day), the new token is
	 * persisted to config.json which triggers the file watcher.  This method
	 * compares the previous in-memory tokens against the new config and calls
	 * `setAccessToken()` on any affected `LinearIssueTrackerService` instances,
	 * and pushes the updated workspace configs to `AttachmentService`.
	 */
	private updateLinearWorkspaceTokens(newConfig: EdgeWorkerConfig): void {
		const oldWorkspaces = this.config.linearWorkspaces ?? {};
		const newWorkspaces = newConfig.linearWorkspaces ?? {};

		let anyTokenChanged = false;

		for (const [workspaceId, newWsConfig] of Object.entries(newWorkspaces)) {
			const oldToken = oldWorkspaces[workspaceId]?.linearToken;
			const newToken = newWsConfig.linearToken;

			if (oldToken === newToken) continue;

			anyTokenChanged = true;

			// Update existing issue tracker in-place
			const issueTracker = this.issueTrackers.get(workspaceId);
			if (issueTracker) {
				(issueTracker as LinearIssueTrackerService).setAccessToken(newToken);
				this.logger.info(
					`🔑 Updated Linear token for workspace ${workspaceId}`,
				);
			} else {
				// Workspace is new — create a tracker and activity sink for it
				const newIssueTracker = new LinearIssueTrackerService(
					new LinearClient({ accessToken: newToken }),
					this.buildOAuthConfig(workspaceId),
				);
				this.issueTrackers.set(workspaceId, newIssueTracker);
				this.activitySinks.set(
					workspaceId,
					new LinearActivitySink(newIssueTracker, workspaceId),
				);
				this.logger.info(
					`🔑 Created issue tracker for new workspace ${workspaceId}`,
				);
			}
		}

		if (anyTokenChanged) {
			// Push refreshed workspace configs to AttachmentService
			this.attachmentService.setLinearWorkspaces(newWorkspaces);
		}
	}

	/**
	 * Add new repositories to the running EdgeWorker
	 */
	private async addNewRepositories(repos: RepositoryConfig[]): Promise<void> {
		for (const repo of repos) {
			if (repo.isActive === false) {
				this.logger.info(`⏭️  Skipping inactive repository: ${repo.name}`);
				continue;
			}

			try {
				this.logger.info(`➕ Adding repository: ${repo.name} (${repo.id})`);

				// Resolve paths that may contain tilde (~) prefix
				const resolvedRepo: RepositoryConfig = {
					...repo,
					repositoryPath: resolvePath(repo.repositoryPath),
					workspaceBaseDir: resolvePath(repo.workspaceBaseDir),
					mcpConfigPath: Array.isArray(repo.mcpConfigPath)
						? repo.mcpConfigPath.map(resolvePath)
						: repo.mcpConfigPath
							? resolvePath(repo.mcpConfigPath)
							: undefined,
					promptTemplatePath: repo.promptTemplatePath
						? resolvePath(repo.promptTemplatePath)
						: undefined,
				};

				// Add to internal map
				this.repositories.set(repo.id, resolvedRepo);

				this.logger.info(`✅ Repository added successfully: ${repo.name}`);
			} catch (error) {
				this.logger.error(`❌ Failed to add repository ${repo.name}:`, error);
			}
		}
	}

	/**
	 * Update existing repositories
	 */
	private async updateModifiedRepositories(
		repos: RepositoryConfig[],
	): Promise<void> {
		for (const repo of repos) {
			try {
				const oldRepo = this.repositories.get(repo.id);
				if (!oldRepo) {
					this.logger.warn(
						`⚠️  Repository ${repo.id} not found for update, skipping`,
					);
					continue;
				}

				this.logger.info(`🔄 Updating repository: ${repo.name} (${repo.id})`);

				// Resolve paths that may contain tilde (~) prefix
				const resolvedRepo: RepositoryConfig = {
					...repo,
					repositoryPath: resolvePath(repo.repositoryPath),
					workspaceBaseDir: resolvePath(repo.workspaceBaseDir),
					mcpConfigPath: Array.isArray(repo.mcpConfigPath)
						? repo.mcpConfigPath.map(resolvePath)
						: repo.mcpConfigPath
							? resolvePath(repo.mcpConfigPath)
							: undefined,
					promptTemplatePath: repo.promptTemplatePath
						? resolvePath(repo.promptTemplatePath)
						: undefined,
				};

				// Update stored config
				this.repositories.set(repo.id, resolvedRepo);

				// If active status changed
				if (oldRepo.isActive !== repo.isActive) {
					if (repo.isActive === false) {
						this.logger.info(
							`  ⏸️  Repository set to inactive - existing sessions will continue`,
						);
					} else {
						this.logger.info(`  ▶️  Repository reactivated`);
					}
				}

				this.logger.info(`✅ Repository updated successfully: ${repo.name}`);
			} catch (error) {
				this.logger.error(
					`❌ Failed to update repository ${repo.name}:`,
					error,
				);
			}
		}
	}

	/**
	 * Remove deleted repositories
	 */
	private async removeDeletedRepositories(
		repos: RepositoryConfig[],
	): Promise<void> {
		for (const repo of repos) {
			try {
				this.logger.info(`🗑️  Removing repository: ${repo.name} (${repo.id})`);

				// Check for active sessions for this repository
				const allActiveSessions = this.agentSessionManager.getActiveSessions();
				const activeSessions = allActiveSessions.filter(
					(s) => this.sessionRepositories.get(s.id) === repo.id,
				);

				if (activeSessions.length > 0) {
					this.logger.warn(
						`  ⚠️  Repository has ${activeSessions.length} active sessions - stopping them`,
					);

					// Stop all active sessions and notify Linear
					for (const session of activeSessions) {
						try {
							this.logger.debug(
								`  🛑 Stopping session for issue ${session.issueId}`,
							);

							// Get the agent runner for this session
							const runner = this.agentSessionManager.getAgentRunner(
								session.id,
							);
							if (runner) {
								// Stop the agent process
								runner.stop();
								this.logger.debug(
									`  ✅ Stopped Claude runner for session ${session.id}`,
								);
							}

							// Post cancellation message via the session's activity sink
							await this.agentSessionManager.createResponseActivity(
								session.id,
								`**Repository Removed from Configuration**\n\nThis repository (\`${repo.name}\`) has been removed from the Jingbong configuration. All active sessions for this repository have been stopped.\n\nIf you need to continue working on this issue, please contact your administrator to restore the repository configuration.`,
							);
						} catch (error) {
							this.logger.error(
								`  ❌ Failed to stop session ${session.id}:`,
								error,
							);
						}
					}
				}

				// Remove repository from the repositories map.
				// Note: we intentionally do NOT remove workspace-level issue trackers
				// or activity sinks here. They are keyed by workspace ID and may be
				// needed by other repositories in the same workspace, or by new
				// repositories about to be added in the same configChanged cycle.
				// They will be naturally replaced when workspace tokens are updated.
				this.repositories.delete(repo.id);

				this.logger.info(`✅ Repository removed successfully: ${repo.name}`);
			} catch (error) {
				this.logger.error(
					`❌ Failed to remove repository ${repo.name}:`,
					error,
				);
			}
		}
	}

	/**
	 * Handle errors
	 */
	private handleError(error: Error): void {
		this.emit("error", error);
		this.config.handlers?.onError?.(error);
	}

	/**
	 * Get cached repositories for an issue (used by agentSessionPrompted Branch 3)
	 * Returns null if nothing cached, or array of resolved RepositoryConfigs.
	 */
	private getCachedRepositories(issueId: string): RepositoryConfig[] | null {
		return this.repositoryRouter.getCachedRepositories(
			issueId,
			this.repositories,
		);
	}

	/**
	 * Get first cached repository for an issue (convenience for single-repo callers)
	 */
	private getCachedRepository(issueId: string): RepositoryConfig | null {
		const repos = this.getCachedRepositories(issueId);
		return repos && repos.length > 0 ? repos[0]! : null;
	}

	/**
	 * Handle webhook events from proxy - main router for all webhooks
	 */
	private async handleWebhook(
		webhook: Webhook,
		repos: RepositoryConfig[],
	): Promise<void> {
		// Track active webhook processing for status endpoint
		this.activeWebhookCount++;

		const webhookAction = (webhook as { action?: string }).action;
		const webhookType = (webhook as { type?: string }).type;
		this.logger.event("webhook_received", {
			source: "linear",
			action: webhookAction,
			type: webhookType,
			repoCount: repos.length,
		});

		// Log verbose webhook info if enabled
		if (process.env.CYRUS_WEBHOOK_DEBUG === "true") {
			this.logger.debug(
				`Full webhook payload:`,
				JSON.stringify(webhook, null, 2),
			);
		}

		try {
			if (await this.commentMode.handleWebhook(webhook, repos)) {
				return;
			}
			// Route remaining Linear webhooks. Linear agent-session delegation/prompt
			// webhooks are not used in Jingbong (all Linear interaction is via comments).
			if (
				isIssueAssignedWebhook(webhook) ||
				isIssueCommentMentionWebhook(webhook) ||
				isIssueNewCommentWebhook(webhook) ||
				isIssueStateChangeWebhook(webhook) ||
				isIssueDeletedWebhook(webhook)
			) {
				// Terminal state changes & deletions are handled via the message bus
				// (handleIssueStateChangeMessage) as a worktree cleanup backstop.
				return;
			} else if (isIssueTitleOrDescriptionUpdateWebhook(webhook)) {
				// Handle issue title/description/attachments updates - feed changes into active session
				await this.handleIssueContentUpdate(webhook);
			} else {
				if (process.env.CYRUS_WEBHOOK_DEBUG === "true") {
					this.logger.debug(
						`Unhandled webhook type: ${(webhook as any).action}`,
					);
				}
			}
		} catch (error) {
			this.logger.error(
				`Failed to process webhook: ${(webhook as any).action}`,
				error,
			);
			// Don't re-throw webhook processing errors to prevent application crashes
			// The error has been logged and individual webhook failures shouldn't crash the entire system
		} finally {
			// Always decrement counter when webhook processing completes
			this.activeWebhookCount--;
		}
	}

	// ============================================================================
	// INTERNAL MESSAGE BUS HANDLERS
	// ============================================================================
	// These handlers process unified InternalMessage types from the message bus.
	// They provide a platform-agnostic interface for handling events from
	// Linear, GitHub, and other platforms.
	// ============================================================================

	/**
	 * Handle unified internal messages from the message bus.
	 * This is the new entry point for processing events from all platforms.
	 *
	 * Note: For now, this runs in parallel with legacy webhook handlers.
	 * Once migration is complete, legacy handlers will be removed.
	 */
	private async handleMessage(message: InternalMessage): Promise<void> {
		// NOTE: activeWebhookCount is NOT tracked here because legacy webhook handlers
		// already increment/decrement it for every event. Counting here would double-count.
		// TODO: When legacy handlers are removed, restore activeWebhookCount tracking here.

		// Log verbose message info if enabled
		if (process.env.CYRUS_WEBHOOK_DEBUG === "true") {
			this.logger.debug(
				`Internal message received: ${message.source}/${message.action}`,
				JSON.stringify(message, null, 2),
			);
		}

		try {
			// Route to specific message handlers based on action type
			if (isSessionStartMessage(message)) {
				await this.handleSessionStartMessage(message);
			} else if (isUserPromptMessage(message)) {
				await this.handleUserPromptMessage(message);
			} else if (isStopSignalMessage(message)) {
				await this.handleStopSignalMessage(message);
			} else if (isContentUpdateMessage(message)) {
				await this.handleContentUpdateMessage(message);
			} else if (isUnassignMessage(message)) {
				await this.handleUnassignMessage(message);
			} else if (isIssueStateChangeMessage(message)) {
				await this.handleIssueStateChangeMessage(message);
			} else {
				// This branch should never be reached due to exhaustive type checking
				// If it is reached, log the unexpected message for debugging
				if (process.env.CYRUS_WEBHOOK_DEBUG === "true") {
					const unexpectedMessage = message as InternalMessage;
					this.logger.debug(
						`Unhandled message action: ${unexpectedMessage.action}`,
					);
				}
			}
		} catch (error) {
			this.logger.error(
				`Failed to process message: ${message.source}/${message.action}`,
				error,
			);
			// Don't re-throw message processing errors to prevent application crashes
		}
	}

	/**
	 * Handle session start message (unified handler for session creation).
	 *
	 * This is a placeholder that logs the message for now.
	 * TODO: Migrate logic from handleAgentSessionCreatedWebhook and handleGitHubWebhook.
	 */
	private async handleSessionStartMessage(
		message: SessionStartMessage,
	): Promise<void> {
		this.logger.debug(
			`[MessageBus] Session start: ${message.workItemIdentifier} from ${message.source}`,
		);
		// TODO: Implement unified session start handling
		// For now, the legacy handlers (handleAgentSessionCreatedWebhook, handleGitHubWebhook)
		// continue to process the actual session creation via the 'event' emitter.
	}

	/**
	 * Handle user prompt message (unified handler for mid-session prompts).
	 *
	 * This is a placeholder that logs the message for now.
	 * TODO: Migrate logic from handleUserPromptedAgentActivity (branch 3).
	 */
	private async handleUserPromptMessage(
		message: UserPromptMessage,
	): Promise<void> {
		this.logger.debug(
			`[MessageBus] User prompt: ${message.workItemIdentifier} from ${message.source}`,
		);
		// TODO: Implement unified user prompt handling
		// For now, the legacy handler (handleUserPromptedAgentActivity)
		// continues to process the actual prompt via the 'event' emitter.
	}

	/**
	 * Handle stop signal message (unified handler for session termination).
	 *
	 * This is a placeholder that logs the message for now.
	 * TODO: Migrate logic from handleUserPromptedAgentActivity (branch 1).
	 */
	private async handleStopSignalMessage(
		message: StopSignalMessage,
	): Promise<void> {
		this.logger.debug(
			`[MessageBus] Stop signal: ${message.workItemIdentifier} from ${message.source}`,
		);
		// TODO: Implement unified stop signal handling
		// For now, the legacy handler (handleUserPromptedAgentActivity)
		// continues to process the actual stop via the 'event' emitter.
	}

	/**
	 * Handle content update message (unified handler for issue/PR content changes).
	 *
	 * This is a placeholder that logs the message for now.
	 * TODO: Migrate logic from handleIssueContentUpdate.
	 */
	private async handleContentUpdateMessage(
		message: ContentUpdateMessage,
	): Promise<void> {
		this.logger.debug(
			`[MessageBus] Content update: ${message.workItemIdentifier} from ${message.source}`,
		);
		// TODO: Implement unified content update handling
		// For now, the legacy handler (handleIssueContentUpdate)
		// continues to process the actual update via the 'event' emitter.
	}

	/**
	 * Handle unassign message (unified handler for task unassignment).
	 *
	 * This is a placeholder that logs the message for now.
	 * TODO: Migrate logic from handleIssueUnassignedWebhook.
	 */
	private async handleUnassignMessage(message: UnassignMessage): Promise<void> {
		this.logger.debug(
			`[MessageBus] Unassign: ${message.workItemIdentifier} from ${message.source}`,
		);
		// TODO: Implement unified unassign handling
		// For now, the legacy handler (handleIssueUnassignedWebhook)
		// continues to process the actual unassignment via the 'event' emitter.
	}

	/**
	 * Handle issue state change message (terminal state reached).
	 * Stops active sessions and deletes worktrees for the issue.
	 */
	private async handleIssueStateChangeMessage(
		message: IssueStateChangeMessage,
	): Promise<void> {
		this.logger.info(
			`[MessageBus] Issue reached terminal state: ${message.workItemIdentifier}`,
		);

		const issueId = message.workItemId;

		// Stop all active sessions for this issue
		const sessions = this.agentSessionManager.getSessionsByIssueId(issueId);
		for (const session of sessions) {
			this.logger.info(
				`Stopping agent runner for ${message.workItemIdentifier} (issue terminal)`,
			);
			this.agentSessionManager.requestSessionStop(session.id);
			session.agentRunner?.stop();
		}

		// Post a response activity to each stopped session's Linear thread,
		// then remove the session so subsequent prompts don't find stale state.
		for (const session of sessions) {
			await this.agentSessionManager.createResponseActivity(
				session.id,
				`Session stopped — ${message.workItemIdentifier} was marked as Done or Canceled.`,
			);
			this.agentSessionManager.removeSession(session.id);
		}

		// Build the set of repositories involved with this issue so per-repo
		// cyrus-teardown.sh scripts (if present) can run before worktrees are
		// removed. Source-of-truth is the session manager: each session's
		// repositoryId maps to a configured RepositoryConfig.
		const repoIds = new Set<string>();
		for (const session of sessions) {
			const repoId = this.sessionRepositories.get(session.id);
			if (repoId) repoIds.add(repoId);
		}
		const teardownRepositories: RepositoryConfig[] = [];
		for (const repoId of repoIds) {
			const repo = this.repositories.get(repoId);
			if (repo) teardownRepositories.push(repo);
		}

		// Delete worktrees for this issue, keyed by the Linear issue identifier.
		await this.gitService.deleteWorktree(message.workItemIdentifier, {
			repositories: teardownRepositories,
		});

		this.logger.info(
			`Completed cleanup for ${message.workItemIdentifier}: stopped ${sessions.length} session(s)`,
		);
	}

	// ============================================================================
	// LEGACY WEBHOOK HANDLERS
	// ============================================================================

	/**
	 * Handle issue content update webhook (title, description, or attachments).
	 *
	 * When the title, description, or attachments of an issue are updated, this handler feeds
	 * the changes into any active session for that issue, allowing the AI to
	 * compare old vs new values and decide whether to take action.
	 *
	 * The prompt uses XML-style formatting to clearly show what changed:
	 * - <issue_update> wrapper with timestamp and issue identifier
	 * - <title_change> with <old_title> and <new_title> if title changed
	 * - <description_change> with <old_description> and <new_description> if description changed
	 * - <attachments_change> with <old_attachments> and <new_attachments> if attachments changed
	 * - <guidance> section instructing the agent to evaluate whether changes affect its work
	 *
	 * @see https://studio.apollographql.com/public/Linear-Webhooks/variant/current/schema/reference/objects/EntityWebhookPayload
	 * @see https://studio.apollographql.com/public/Linear-Webhooks/variant/current/schema/reference/objects/IssueWebhookPayload
	 * @see https://studio.apollographql.com/public/Linear-Webhooks/variant/current/schema/reference/unions/DataWebhookPayload
	 */
	private async handleIssueContentUpdate(
		webhook: IssueUpdateWebhook,
	): Promise<void> {
		// Check if issue update trigger is enabled (defaults to true if not set)
		if (this.config.issueUpdateTrigger === false) {
			if (process.env.CYRUS_WEBHOOK_DEBUG === "true") {
				this.logger.debug(
					"Issue update trigger is disabled, skipping issue content update",
				);
			}
			return;
		}

		const issueData = webhook.data;
		const issueId = issueData.id;
		const issueIdentifier = issueData.identifier;
		const updatedFrom = webhook.updatedFrom;
		const webhookKey = `${webhook.createdAt}:${issueId}`;

		if (!updatedFrom) {
			this.logger.warn(
				`Issue update webhook for ${issueIdentifier} has no updatedFrom data`,
			);
			return;
		}

		// Deduplicate: skip if we've already processed a webhook with the same key
		if (this.processedIssueUpdateKeys.has(webhookKey)) {
			this.logger.debug(
				`Duplicate issue update webhook for ${issueIdentifier} (key=${webhookKey}), skipping`,
			);
			return;
		}
		this.processedIssueUpdateKeys.add(webhookKey);

		// Prevent unbounded growth — prune old keys when the set gets large
		if (this.processedIssueUpdateKeys.size > 500) {
			const keys = [...this.processedIssueUpdateKeys];
			for (const key of keys.slice(0, 250)) {
				this.processedIssueUpdateKeys.delete(key);
			}
		}

		// Get cached repository, with fallback to searching sessions
		let repository = this.getCachedRepository(issueId);
		if (!repository) {
			// Fallback: search sessions for this issue to find the repository
			const issueSessions =
				this.agentSessionManager.getSessionsByIssueId(issueId);
			if (issueSessions.length > 0) {
				const firstSession = issueSessions[0]!;
				const repoId = this.sessionRepositories.get(firstSession.id);
				if (repoId) {
					repository = this.repositories.get(repoId) ?? null;
					if (repository) {
						this.logger.info(
							`Recovered repository ${repoId} for issue update ${issueIdentifier} from session manager`,
						);
					}
				}
			}

			if (!repository) {
				this.logger.debug(
					`No active sessions found for issue update ${issueIdentifier}`,
				);
				return;
			}
		}

		// Determine what changed for logging
		const changedFields: string[] = [];
		if ("title" in updatedFrom) changedFields.push("title");
		if ("description" in updatedFrom) changedFields.push("description");
		if ("attachments" in updatedFrom) changedFields.push("attachments");

		this.logger.info(
			`Handling issue content update: ${issueIdentifier} (changed: ${changedFields.join(", ")})`,
		);

		// Find session(s) for this issue
		const sessions = this.agentSessionManager.getSessionsByIssueId(issueId);
		if (sessions.length === 0) {
			if (process.env.CYRUS_WEBHOOK_DEBUG === "true") {
				this.logger.debug(
					`No sessions found for issue ${issueIdentifier} to receive update`,
				);
			}
			return;
		}

		// Process attachments from the updated description if description changed
		let attachmentManifest = "";
		if ("description" in updatedFrom && issueData.description) {
			const firstSession = sessions[0];
			if (!firstSession) {
				this.logger.debug(`No sessions found for issue ${issueIdentifier}`);
				return;
			}
			const workspaceFolderName = basename(firstSession.workspace.path);
			const attachmentsDir = join(
				this.cyrusHome,
				workspaceFolderName,
				"attachments",
			);

			try {
				// Ensure directory exists
				await mkdir(attachmentsDir, { recursive: true });

				// Count existing attachments
				const existingFiles = await readdir(attachmentsDir).catch(() => []);
				const existingAttachmentCount = existingFiles.filter(
					(file) => file.startsWith("attachment_") || file.startsWith("image_"),
				).length;

				// Download attachments from the new description
				// Use organizationId from webhook as the Linear-native workspace ID source
				const linearToken = this.getLinearTokenForWorkspace(
					webhook.organizationId,
				);
				const downloadResult = await this.downloadCommentAttachments(
					issueData.description,
					attachmentsDir,
					linearToken,
					existingAttachmentCount,
				);

				if (downloadResult.totalNewAttachments > 0) {
					attachmentManifest =
						this.generateNewAttachmentManifest(downloadResult);
					this.logger.debug(
						`Downloaded ${downloadResult.totalNewAttachments} attachments from updated description`,
					);
				}
			} catch (error) {
				this.logger.error(
					"Failed to process attachments from updated description:",
					error,
				);
			}
		}

		// Build the XML-formatted prompt showing old vs new values
		const promptBody = this.buildIssueUpdatePrompt(
			issueIdentifier,
			issueData,
			updatedFrom,
		);

		// CYPACK-954: Issue update events are ONLY delivered to the first running
		// session (by most-recently-updated) that supports streaming input.
		// If no such session exists, the event is silently ignored.

		// Combine prompt body with attachment manifest
		let fullPrompt = promptBody;
		if (attachmentManifest) {
			fullPrompt = `${promptBody}\n\n${attachmentManifest}`;
		}

		// Sort by updatedAt descending so the most recent session is first
		const sortedSessions = [...sessions].sort(
			(a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
		);

		let delivered = false;
		for (const session of sortedSessions) {
			const sessionId = session.id;
			const existingRunner = session.agentRunner;
			const isRunning = existingRunner?.isRunning() || false;

			if (
				isRunning &&
				existingRunner?.supportsStreamingInput &&
				existingRunner.addStreamMessage
			) {
				// Best-effort; a steer-only backend may reject when no turn is active.
				try {
					existingRunner.addStreamMessage(fullPrompt);
					delivered = true;
					this.logger.debug(
						`[issue-update] Streamed update to session ${sessionId} (key=${webhookKey}, changed=[${changedFields.join(", ")}])`,
					);
					break;
				} catch (error) {
					this.logger.debug(
						`[issue-update] Stream rejected for session ${sessionId}; skipping (key=${webhookKey})`,
						{ error: error instanceof Error ? error.message : String(error) },
					);
				}
			} else if (isRunning) {
				this.logger.debug(
					`[issue-update] Session ${sessionId} is running but doesn't support streaming input, skipping (key=${webhookKey})`,
				);
			} else {
				this.logger.debug(
					`[issue-update] Session ${sessionId} is idle, ignoring update (key=${webhookKey})`,
				);
			}
		}

		if (!delivered) {
			this.logger.debug(
				`[issue-update] No running streaming sessions for ${issueIdentifier}, update discarded (key=${webhookKey})`,
			);
		}
	}

	private buildIssueUpdatePrompt(
		issueIdentifier: string,
		issueData: {
			title: string;
			description?: string | null;
			attachments?: unknown;
		},
		updatedFrom: {
			title?: string;
			description?: string;
			attachments?: unknown;
		},
	): string {
		return this.promptBuilder.buildIssueUpdatePrompt(
			issueIdentifier,
			issueData,
			updatedFrom,
		);
	}

	/**
	 * Get issue tracker for a workspace (direct lookup by workspace ID)
	 */
	private getIssueTrackerForWorkspace(
		linearWorkspaceId: string,
	): IIssueTrackerService | undefined {
		return this.issueTrackers.get(linearWorkspaceId);
	}

	/**
	 * Get the activity sink for a repository by looking up its workspace.
	 */
	private getActivitySinkForRepo(repoId: string): IActivitySink | undefined {
		const repo = this.repositories.get(repoId);
		if (!repo?.linearWorkspaceId) return undefined;
		return this.activitySinks.get(repo.linearWorkspaceId);
	}

	/**
	 * Get the Linear API token for a workspace from workspace-level config.
	 */
	private getLinearTokenForWorkspace(linearWorkspaceId: string): string | null {
		const workspaceConfig = this.config.linearWorkspaces?.[linearWorkspaceId];
		if (!workspaceConfig) {
			return null; // CLI platform or unconfigured workspace
		}
		return workspaceConfig.linearToken;
	}

	/** Look up the session that owns a GitHub pull request (`owner/repo#prNumber`). */
	public getSessionForPr(slug: string, prNumber: number): string | undefined {
		return this.prToSession.get(normalizePrKey(slug, prNumber));
	}

	/** Record opened/tracked PRs on the session and persist `owner/repo#prNumber -> sessionId`. */
	private recordOpenedPrs(
		session: CyrusAgentSession,
		openedPrs: Record<string, OpenedPullRequest>,
	): void {
		const entries = Object.entries(openedPrs);
		if (entries.length === 0) return;
		session.openedPrs = {
			...session.openedPrs,
			...openedPrs,
		};
		for (const [, pr] of entries) {
			this.prToSession.set(normalizePrKey(pr.slug, pr.prNumber), session.id);
		}
	}

	/**
	 * Build a CommentThreadActivitySink for a Linear comment thread session.
	 */
	private createCommentThreadSink(
		workspaceId: string,
		issueId: string,
		rootCommentId: string | undefined,
		shaping?: CommentThreadOutputShaping,
	): CommentThreadActivitySink | undefined {
		const issueTracker = this.issueTrackers.get(workspaceId);
		if (!issueTracker) {
			return undefined;
		}
		return new CommentThreadActivitySink({
			workspaceId,
			issueTracker,
			issueId,
			rootCommentId,
			formatHeader: (sid) => this.commentMode.commentHeader(sid),
			shaping,
		});
	}

	/**
	 * Build the attachments directory path for a session.
	 */
	private getSessionAttachmentsDir(
		issueIdentifier: string,
		sessionKeyOrWorkspacePath: string,
	): string {
		const safeKey = sessionKeyOrWorkspacePath.includes("/")
			? basename(sessionKeyOrWorkspacePath)
			: sessionKeyOrWorkspacePath;
		return join(this.cyrusHome, `${issueIdentifier}-${safeKey}`, "attachments");
	}

	/**
	 * Drain queued session messages, persist state, and remove the session's
	 * disposable worktree once its runner is no longer active.
	 */
	private async finishSessionRun(sessionId: string): Promise<void> {
		await this.agentSessionManager.waitForPendingMessages(sessionId);
		await this.savePersistedState();

		const session = this.agentSessionManager.getSession(sessionId);
		if (session?.checkout && !session.agentRunner?.isRunning()) {
			try {
				await this.gitService.removeSessionWorktree(session.workspace.path);
			} catch (error) {
				this.logger.warn(
					`Failed to remove session worktree ${session.workspace.path}: ${(error as Error).message}`,
				);
			}
		}
	}

	/**
	 * Start a new comment-thread session with an isolated session checkout.
	 */
	async startSession(request: StartCommentSessionRequest): Promise<void> {
		const {
			sessionId,
			sessionKey,
			mode,
			workspaceId,
			issue,
			rootCommentId,
			commentId,
			prompt,
			repositories,
			baseBranchOverrides,
			creator,
			buildInitialPrompt,
			onCheckoutReady,
			outputShaping,
			bindThread = true,
			nudgeOnEmptyResponse = false,
			writableProfile,
			writableRepoMetadata,
		} = request;

		if (repositories.length === 0) {
			this.logger.warn(
				`startSession called with no repositories for ${issue.identifier}`,
			);
			return;
		}

		const primaryRepo = repositories[0]!;
		const accessResult = this.checkUserAccessForCreator(creator, primaryRepo);
		if (!accessResult.allowed) {
			this.logger.info(
				`User ${accessResult.userName} blocked from starting session: ${accessResult.reason}`,
			);
			await this.handleBlockedCommentUser(
				workspaceId,
				issue.id,
				rootCommentId ?? outputShaping?.errorParentId,
				creator,
				primaryRepo,
			);
			return;
		}

		// Cache matched repositories for this issue
		this.repositoryRouter.getIssueRepositoryCache().set(
			issue.id,
			repositories.map((r) => r.id),
		);

		const log = this.logger.withContext({
			sessionId,
			platform: this.getRepositoryPlatform(workspaceId),
			issueIdentifier: issue.identifier,
		});
		log.info(`Starting ${mode} comment session`);

		let sessionRef: CyrusAgentSession | undefined;
		const wrappedShaping: CommentThreadOutputShaping | undefined = outputShaping
			? {
					...outputShaping,
					onThreadCreated: (createdRootId) => {
						if (sessionRef) {
							sessionRef.commentThread = {
								workspaceId,
								issueId: sessionRef.issueId ?? issue.id,
								rootCommentId: createdRootId,
							};
						}
						this.commentThreadToSession.set(createdRootId, sessionId);
						outputShaping.onThreadCreated?.(createdRootId);
					},
				}
			: undefined;

		const commentSink = this.createCommentThreadSink(
			workspaceId,
			issue.id,
			rootCommentId,
			wrappedShaping,
		);

		const fullIssue =
			(await this.fetchFullIssueDetails(issue.id, workspaceId)) ?? issue;

		// Create isolated session checkout — fails hard without empty-dir fallback
		const slugByRepoId = new Map(
			(writableRepoMetadata ?? []).map((m) => [m.repo.id, m.slug]),
		);
		const getGitEnv =
			mode === "writable" && this.gitHubAppTokenProvider
				? (repo: RepositoryConfig) =>
						buildGitHubAppEnv(
							this.gitHubAppTokenProvider!,
							slugByRepoId.get(repo.id),
						)
				: undefined;
		let workspace: import("cyrus-core").Workspace;
		let checkout: import("cyrus-core").SessionCheckout;
		try {
			const created = await this.gitService.createSessionCheckout({
				sessionKey,
				issue: fullIssue,
				repositories,
				mode,
				baseBranchOverrides,
				globalSetupScript: this.config.global_setup_script,
				getGitEnv,
			});
			workspace = created.workspace;
			checkout = created.checkout;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			log.error(`Failed to create session checkout: ${message}`);
			await commentSink?.postActivity(sessionId, {
				type: AgentActivityContentType.Error,
				body: `⚠️ Could not prepare repository checkout: ${message}`,
			});
			return;
		}

		const issueMinimal = this.convertLinearIssueToCore(fullIssue);
		const repositoryContexts = repositories.map((repo) => ({
			repositoryId: repo.id,
			branchName:
				checkout.mode === "writable"
					? checkout.repos[repo.id]?.branch
					: undefined,
			baseBranchName:
				checkout.repos[repo.id]?.baseBranch ??
				workspace.resolvedBaseBranches?.[repo.id]?.branch ??
				repo.baseBranch,
		}));

		const session = this.agentSessionManager.createCyrusAgentSession(
			sessionId,
			fullIssue.id,
			issueMinimal,
			workspace,
			"linear",
			repositoryContexts,
		);
		sessionRef = session;
		session.checkout = checkout;
		session.sessionKey = sessionKey;
		session.commentThread = {
			workspaceId,
			issueId: fullIssue.id,
			...(rootCommentId ? { rootCommentId } : {}),
		};
		if (
			rootCommentId &&
			bindThread &&
			!this.commentThreadToSession.has(rootCommentId)
		) {
			this.commentThreadToSession.set(rootCommentId, sessionId);
		}

		this.sessionRepositories.set(sessionId, primaryRepo.id);
		if (commentSink) {
			this.agentSessionManager.setActivitySink(sessionId, commentSink);
		}

		// Download attachments into per-session directory outside the worktree
		const attachmentsDir = this.getSessionAttachmentsDir(
			fullIssue.identifier,
			sessionKey,
		);
		await mkdir(attachmentsDir, { recursive: true });
		const attachmentResult = buildInitialPrompt
			? { manifest: "" }
			: await this.downloadIssueAttachments(
					fullIssue,
					workspaceId,
					`${fullIssue.identifier}-${sessionKey}`,
				);

		const allRepoPaths = repositories.map((repo) => repo.repositoryPath);
		const allowedDirectories: string[] = [
			...new Set([
				attachmentsDir,
				...allRepoPaths,
				...this.gitService.getGitMetadataDirectoriesForWorkspace(workspace),
			]),
		];

		const labels = await this.fetchIssueLabels(fullIssue);
		const isLabelBasedPromptRequested =
			!buildInitialPrompt && prompt.includes("/label-based-prompt");

		const team = await fullIssue.team;
		const syntheticAgentSession: WebhookAgentSession = {
			id: sessionId,
			issueId: fullIssue.id,
			issue: {
				id: fullIssue.id,
				identifier: fullIssue.identifier,
				title: fullIssue.title,
				description: fullIssue.description ?? null,
				url: fullIssue.url,
				teamId: team?.id,
				team: team
					? { id: team.id, key: team.key, name: team.name }
					: undefined,
			},
			commentId,
			comment: { id: commentId, body: prompt },
			creator,
		} as unknown as WebhookAgentSession;

		try {
			if (onCheckoutReady) {
				await onCheckoutReady(checkout, workspace);
			}

			const assembly = buildInitialPrompt
				? await buildInitialPrompt(checkout, workspace)
				: await this.assemblePrompt({
						session,
						fullIssue,
						repositories,
						repository: primaryRepo,
						userComment: prompt,
						attachmentManifest: attachmentResult.manifest,
						agentSession: syntheticAgentSession,
						labels,
						isNewSession: true,
						isStreaming: false,
						isMentionTriggered: true,
						isLabelBasedPromptRequested,
						resolvedBaseBranches: workspace.resolvedBaseBranches,
						linearWorkspaceId: workspaceId,
					});

			let systemPromptVersion: string | undefined;
			let promptType:
				| "debugger"
				| "builder"
				| "scoper"
				| "orchestrator"
				| undefined;

			if (isLabelBasedPromptRequested) {
				const systemPromptResult = await this.determineSystemPromptFromLabels(
					labels,
					primaryRepo,
				);
				systemPromptVersion = systemPromptResult?.version;
				promptType = systemPromptResult?.type;
			}

			const allowedTools = this.buildAllowedTools(
				repositories,
				promptType,
				mode,
			);
			const disallowedTools = this.buildDisallowedTools(
				repositories,
				promptType,
				mode,
			);

			const { config: runnerConfig, runnerType } =
				await this.buildAgentRunnerConfig(
					session,
					primaryRepo,
					sessionId,
					assembly.systemPrompt,
					allowedTools,
					allowedDirectories,
					disallowedTools,
					undefined, // resumeSessionId
					labels,
					fullIssue.description || undefined,
					undefined, // maxTurns
					workspaceId,
					this.buildSkillSessionContext(primaryRepo, fullIssue, session),
					"linear",
					mode,
				);

			const runner = this.createRunnerForType(runnerType, runnerConfig);
			this.agentSessionManager.addAgentRunner(sessionId, runner);
			await this.savePersistedState();

			this.emit("session:started", fullIssue.id, fullIssue, primaryRepo.id);
			this.config.handlers?.onSessionStart?.(
				fullIssue.id,
				fullIssue,
				primaryRepo.id,
			);

			if (
				systemPromptVersion &&
				"updatePromptVersions" in runner &&
				typeof runner.updatePromptVersions === "function"
			) {
				runner.updatePromptVersions({ systemPromptVersion });
			}

			const isBuildPublish =
				writableProfile === "build" && checkout.mode === "writable";
			if (isBuildPublish && checkout.mode === "writable" && commentSink) {
				commentSink.setDeferResponses(true);
			}

			if (runner.supportsStreamingInput && runner.startStreaming) {
				await runner.startStreaming(assembly.userPrompt);
			} else {
				await runner.start(assembly.userPrompt);
			}

			if (isBuildPublish && checkout.mode === "writable" && commentSink) {
				await this.agentSessionManager.waitForPendingMessages(sessionId);
				let deferred = commentSink.consumeDeferredResult();
				if (deferred.error) {
					throw new Error(deferred.error);
				}

				let report = parseBuildReport(deferred.response ?? null);
				for (let nudge = 1; !report && nudge <= 2; nudge++) {
					const runnerSessionId =
						session.opencodeSessionId ||
						session.claudeSessionId ||
						session.geminiSessionId ||
						session.codexSessionId ||
						session.cursorSessionId;
					if (!runnerSessionId) {
						break;
					}
					log.warn(
						`Build on ${fullIssue.identifier}: no JSON report in final message, nudging (${nudge}/2)`,
					);
					commentSink.setDeferResponses(true);
					const { config: nudgeConfig, runnerType: nudgeRunnerType } =
						await this.buildAgentRunnerConfig(
							session,
							primaryRepo,
							sessionId,
							assembly.systemPrompt,
							allowedTools,
							allowedDirectories,
							disallowedTools,
							runnerSessionId,
							labels,
							fullIssue.description || undefined,
							undefined,
							workspaceId,
							this.buildSkillSessionContext(primaryRepo, fullIssue, session),
							"linear",
							mode,
						);
					const nudgeRunner = this.createRunnerForType(
						nudgeRunnerType,
						nudgeConfig,
					);
					this.agentSessionManager.addAgentRunner(sessionId, nudgeRunner);
					const nudgePrompt =
						"Your final message was not the required JSON object. Reply now with only that JSON object, exactly as <final_message> specifies, and nothing else.";
					if (
						nudgeRunner.supportsStreamingInput &&
						nudgeRunner.startStreaming
					) {
						await nudgeRunner.startStreaming(nudgePrompt);
					} else {
						await nudgeRunner.start(nudgePrompt);
					}
					await this.agentSessionManager.waitForPendingMessages(sessionId);
					deferred = commentSink.consumeDeferredResult();
					if (deferred.error) {
						throw new Error(deferred.error);
					}
					report = parseBuildReport(deferred.response ?? null);
				}

				commentSink.setDeferResponses(false);
				const resolvedReport = report ?? {
					summary: "(the agent's final report could not be read)",
					assumptions: [],
					repos: {},
				};

				const tokenProvider = this.gitHubAppTokenProvider;
				if (!tokenProvider) {
					throw new Error(
						"couldn't get a GitHub App token: GITHUB_APP_ID / GITHUB_APP_INSTALLATION_ID are not set",
					);
				}
				const published = await publishWritableSessionChanges({
					issue: {
						identifier: fullIssue.identifier,
						title: fullIssue.title,
						url: fullIssue.url,
					},
					repositories,
					workspace: session.workspace,
					checkout,
					tokenProvider,
					existingPrs: session.openedPrs,
					report: resolvedReport,
					metadata: writableRepoMetadata,
					logger: log,
				});
				this.recordOpenedPrs(session, published.openedPrs);
				await commentSink.postImmediateResponse(
					sessionId,
					formatBuildReply(resolvedReport, published),
				);
				log.info(
					`Build on ${fullIssue.identifier} done: ${published.prs.map((p) => p.url).join(", ") || "no changes"}`,
				);
			} else if (nudgeOnEmptyResponse && commentSink) {
				await this.agentSessionManager.waitForPendingMessages(sessionId);
				for (let nudge = 1; nudge <= 2; nudge++) {
					if (commentSink.hasPostedActivity()) {
						break;
					}
					const runnerSessionId =
						session.opencodeSessionId ||
						session.claudeSessionId ||
						session.geminiSessionId ||
						session.codexSessionId ||
						session.cursorSessionId;
					if (!runnerSessionId) {
						break;
					}
					log.warn(
						`Empty final message from comment session ${sessionId}; nudging (${nudge}/2)`,
					);
					const { config: nudgeConfig, runnerType: nudgeRunnerType } =
						await this.buildAgentRunnerConfig(
							session,
							primaryRepo,
							sessionId,
							assembly.systemPrompt,
							allowedTools,
							allowedDirectories,
							disallowedTools,
							runnerSessionId,
							labels,
							fullIssue.description || undefined,
							undefined,
							workspaceId,
							this.buildSkillSessionContext(primaryRepo, fullIssue, session),
							"linear",
							mode,
						);
					const nudgeRunner = this.createRunnerForType(
						nudgeRunnerType,
						nudgeConfig,
					);
					this.agentSessionManager.addAgentRunner(sessionId, nudgeRunner);
					const nudgePrompt =
						"Your last message was empty. Reply now with the skill's complete final output, exactly as the skill specifies, and nothing else.";
					if (
						nudgeRunner.supportsStreamingInput &&
						nudgeRunner.startStreaming
					) {
						await nudgeRunner.startStreaming(nudgePrompt);
					} else {
						await nudgeRunner.start(nudgePrompt);
					}
					await this.agentSessionManager.waitForPendingMessages(sessionId);
				}

				if (!commentSink.hasPostedActivity()) {
					await commentSink.postActivity(sessionId, {
						type: AgentActivityContentType.Error,
						body: "the agent produced no output",
					});
				}
			}
		} catch (error) {
			log.error(`Error running ${mode} comment session:`, error);
			commentSink?.setDeferResponses(false);
			if (commentSink && !commentSink.hasPostedActivity()) {
				let message = error instanceof Error ? error.message : String(error);
				if (
					error instanceof WritablePublishError &&
					error.unpushedRepos.length > 0
				) {
					message = `${message}\n\nThe unpushed commit is kept on the local branch \`${error.branch}\` in ${error.unpushedRepos.join(", ")}.`;
				}
				await commentSink
					.postImmediateError(sessionId, message)
					.catch(() => {});
			}
			throw error;
		} finally {
			await this.finishSessionRun(sessionId);
		}
	}

	/**
	 * Deliver a follow-up prompt (or stop / AskUserQuestion answer) to an
	 * existing comment-thread session, recreating its disposable worktree from
	 * `session.checkout` if it was removed after the previous run.
	 */
	async promptSession(request: PromptCommentSessionRequest): Promise<void> {
		const {
			sessionId,
			workspaceId,
			issue,
			rootCommentId,
			commentId,
			prompt,
			creator,
		} = request;

		// Stop request
		if (/^\s*stop(\s+session|\s+working)?[\s.!?]*$/i.test(prompt)) {
			await this.handleStopSignal(sessionId, issue.title, creator?.name);
			return;
		}

		// Pending AskUserQuestion answer
		if (this.askUserQuestionHandler.hasPendingQuestion(sessionId)) {
			this.askUserQuestionHandler.handleUserResponse(sessionId, prompt);
			return;
		}

		const session = this.agentSessionManager.getSession(sessionId);
		if (!session) {
			this.logger.warn(
				`promptSession: no existing session found for ${sessionId}`,
			);
			return;
		}

		// Ensure activity sink is attached (e.g. after a restart)
		if (!this.agentSessionManager.getActivitySink(sessionId)) {
			const commentSink = this.createCommentThreadSink(
				workspaceId,
				issue.id,
				rootCommentId,
			);
			if (commentSink) {
				this.agentSessionManager.setActivitySink(sessionId, commentSink);
			}
		}

		// Resolve repositories owned by this session
		let repositories: RepositoryConfig[] = session.repositories
			.map((ctx) => this.repositories.get(ctx.repositoryId))
			.filter((r): r is RepositoryConfig => Boolean(r));
		if (repositories.length === 0) {
			repositories = this.getCachedRepositories(issue.id) ?? [];
		}
		if (repositories.length === 0) {
			const repoId = this.sessionRepositories.get(sessionId);
			const repo = repoId ? this.repositories.get(repoId) : undefined;
			if (repo) repositories = [repo];
		}
		if (repositories.length === 0) {
			await this.agentSessionManager.createResponseActivity(
				sessionId,
				"I couldn't process your message because the session's repository configuration was lost. Please start a new thread.",
			);
			return;
		}

		const primaryRepo = repositories[0]!;
		const accessResult = this.checkUserAccessForCreator(creator, primaryRepo);
		if (!accessResult.allowed) {
			this.logger.info(
				`User ${accessResult.userName} blocked from prompting session: ${accessResult.reason}`,
			);
			await this.handleBlockedCommentUser(
				workspaceId,
				issue.id,
				rootCommentId,
				creator,
				primaryRepo,
			);
			return;
		}

		const issueTracker = this.issueTrackers.get(workspaceId);
		const fullIssue =
			(await this.fetchFullIssueDetails(issue.id, workspaceId)) ?? issue;

		// Recreate disposable worktree if removed after the previous run
		const isCurrentlyRunning = session.agentRunner?.isRunning() || false;
		if (session.checkout && !isCurrentlyRunning) {
			const sessionKey =
				session.sessionKey ||
				rootCommentId.replace(/[^A-Za-z0-9._-]+/g, "").slice(0, 8) ||
				"session";
			try {
				const { workspace } = await this.gitService.createSessionCheckout({
					sessionKey,
					issue: fullIssue,
					repositories,
					mode: session.checkout.mode,
					existing: session.checkout,
					globalSetupScript: this.config.global_setup_script,
				});
				session.workspace = workspace;
				session.sessionKey = sessionKey;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.logger.error(
					`Failed to recreate session checkout for ${sessionId}: ${message}`,
				);
				await this.agentSessionManager.createErrorActivity(
					sessionId,
					`⚠️ Could not recreate repository checkout: ${message}`,
				);
				return;
			}
		}

		// Download any new attachments from this comment
		const attachmentsDir = this.getSessionAttachmentsDir(
			fullIssue.identifier,
			session.sessionKey ?? session.workspace.path,
		);
		await mkdir(attachmentsDir, { recursive: true });

		let attachmentManifest = "";
		let commentAuthor = creator?.name || creator?.email;
		let commentTimestamp = request.createdAt;

		if (issueTracker && commentId) {
			try {
				const comment = await issueTracker.fetchComment(commentId);
				if (comment) {
					const user = await comment.user;
					commentAuthor =
						user?.displayName || user?.name || user?.email || commentAuthor;
					commentTimestamp = comment.createdAt
						? comment.createdAt.toISOString()
						: (commentTimestamp ?? new Date().toISOString());
				}

				const existingFiles = await readdir(attachmentsDir).catch(() => []);
				const existingAttachmentCount = existingFiles.filter(
					(file) => file.startsWith("attachment_") || file.startsWith("image_"),
				).length;

				const linearTokenForAttachments =
					this.getLinearTokenForWorkspace(workspaceId);
				const downloadResult = comment
					? await this.downloadCommentAttachments(
							comment.body,
							attachmentsDir,
							linearTokenForAttachments,
							existingAttachmentCount,
						)
					: {
							totalNewAttachments: 0,
							newAttachmentMap: {},
							newImageMap: {},
							failedCount: 0,
						};

				if (downloadResult.totalNewAttachments > 0) {
					attachmentManifest =
						this.generateNewAttachmentManifest(downloadResult);
				}
			} catch (error) {
				this.logger.error("Failed to fetch comments for attachments:", error);
			}
		}

		try {
			await this.handlePromptWithStreamingCheck(
				session,
				primaryRepo,
				sessionId,
				this.agentSessionManager,
				prompt,
				attachmentManifest,
				false,
				[],
				"comment session follow-up",
				workspaceId,
				commentAuthor,
				commentTimestamp,
			);
		} catch (error) {
			this.logger.error(
				`Failed to handle follow-up prompt for ${sessionId}:`,
				error,
			);
		}
	}

	/**
	 * Handle stop signal for an active session.
	 */
	private async handleStopSignal(
		agentSessionId: string,
		issueTitle?: string,
		senderName?: string,
	): Promise<void> {
		const log = this.logger.withContext({ sessionId: agentSessionId });
		log.info(`Received stop signal for session ${agentSessionId}`);

		const foundSession = this.agentSessionManager.getSession(agentSessionId);
		const title = issueTitle || foundSession?.issue?.title || "this issue";
		const sender = senderName || "user";

		if (!foundSession) {
			log.info(`No session found for stop signal ${agentSessionId}`);
			await this.agentSessionManager.createResponseActivity(
				agentSessionId,
				`Stop signal received for ${title}. No active session was found (the session may have ended or the system was restarted). No further action is needed.`,
			);
			return;
		}

		const now = Date.now();
		const lastStop = this.lastStopTimeBySession.get(agentSessionId);
		const isDoubleStop = lastStop !== undefined && now - lastStop < 10_000;
		this.lastStopTimeBySession.set(agentSessionId, now);

		const existingRunner = foundSession.agentRunner;
		const supportsInterrupt = Boolean(
			existingRunner?.interrupt && existingRunner?.isWarm?.(),
		);

		if (isDoubleStop || !supportsInterrupt) {
			this.agentSessionManager.requestSessionStop(agentSessionId);
			if (existingRunner) {
				existingRunner.stop();
				log.info(
					isDoubleStop
						? `Double-stop: fully aborted session ${agentSessionId}`
						: `Stopped session ${agentSessionId} (interrupt not supported)`,
				);
			}
			this.lastStopTimeBySession.delete(agentSessionId);
			await this.agentSessionManager.createResponseActivity(
				agentSessionId,
				isDoubleStop
					? `I've fully stopped working on ${title}.\n\n**Stop Signal:** Received from ${sender} (second stop)\n**Action Taken:** Session terminated`
					: `I've stopped working on ${title}.\n\n**Stop Signal:** Received from ${sender}\n**Action Taken:** Session terminated`,
			);
		} else {
			await existingRunner!.interrupt!();
			log.info(
				`Interrupted current turn for session ${agentSessionId} (send stop again within 10s to fully terminate)`,
			);
			await this.agentSessionManager.createResponseActivity(
				agentSessionId,
				`Interrupted by ${sender}\n**Tip:** Type and send "stop" within 10 seconds to fully terminate the session.`,
			);
		}
	}

	/**
	 * Handle Claude messages
	 */
	private async handleClaudeMessage(
		sessionId: string,
		message: SDKMessage,
		_repositoryId: string,
	): Promise<void> {
		await this.agentSessionManager.handleClaudeMessage(sessionId, message);
	}

	/**
	 * Handle Claude session error
	 * Silently ignores AbortError (user-initiated stop), logs other errors
	 */
	private async handleClaudeError(error: Error): Promise<void> {
		// AbortError is expected when user stops Claude process, don't log it
		// Check by name since the SDK's AbortError class may not match our imported definition
		const isAbortError =
			error.name === "AbortError" || error.message.includes("aborted by user");

		// Also check for SIGTERM (exit code 143), which indicates graceful termination
		const isSigterm = error.message.includes(
			"Claude Code process exited with code 143",
		);

		if (isAbortError || isSigterm) {
			return;
		}
		this.logger.error("Unhandled claude error:", error);
	}

	/**
	 * Fetch issue labels for a given issue
	 */
	private async fetchIssueLabels(issue: Issue): Promise<string[]> {
		return this.promptBuilder.fetchIssueLabels(issue);
	}

	/**
	 * Build the session context used to evaluate per-skill scope restrictions.
	 *
	 * Skill scopes (persisted in `scope.json` sidecars by the config-updater)
	 * match against:
	 * - the active repository's Cyrus config ID,
	 * - the Linear team that owns the issue, and
	 * - the Linear label IDs attached to the issue.
	 *
	 * The session's repo working-tree path(s) are also captured so that
	 * repo-local skills (`<repoPath>/.claude/skills/*`) get unioned into the
	 * resolved whitelist. When a `session` is provided its workspace is used to
	 * resolve those paths (covering multi-repo sessions); otherwise the active
	 * repository's path is used.
	 */
	private buildSkillSessionContext(
		repository: RepositoryConfig,
		fullIssue?: Issue,
		session?: CyrusAgentSession,
	): SkillSessionContext {
		const context: SkillSessionContext = {
			repositoryId: repository.id,
			repoPaths: this.resolveSkillRepoPaths(repository, session),
		};
		if (fullIssue?.teamId) {
			context.linearTeamId = fullIssue.teamId;
		}
		if (
			Array.isArray(fullIssue?.labelIds) &&
			(fullIssue?.labelIds?.length ?? 0) > 0
		) {
			context.linearLabelIds = [...(fullIssue?.labelIds ?? [])];
		}
		return context;
	}

	/**
	 * Resolve the repo working-tree path(s) whose `.claude/skills/` directories
	 * should contribute to the skill whitelist for a session.
	 *
	 * - Multi-repo sessions: every sub-worktree in `workspace.repoPaths`.
	 * - Single-repo / GitHub-mention sessions: the active repository's path.
	 */
	private resolveSkillRepoPaths(
		repository: RepositoryConfig,
		session?: CyrusAgentSession,
	): string[] {
		const repoPaths = session?.workspace?.repoPaths;
		if (repoPaths) {
			const paths = Object.values(repoPaths).filter(
				(p): p is string => typeof p === "string" && p.length > 0,
			);
			if (paths.length > 0) {
				return [...new Set(paths)];
			}
		}
		return [repository.repositoryPath];
	}

	/**
	 * Instantiate the appropriate runner for the given type.
	 *
	 * Every runner is wrapped so its `start()`/`startStreaming()` hold a
	 * global concurrency slot for the session's lifetime — this is the single
	 * choke point that makes `maxConcurrentSessions` cover Linear and GitHub
	 * sessions alike.
	 */
	private createRunnerForType(
		runnerType: RunnerType,
		config: AgentRunnerConfig,
	): IAgentRunner {
		return capRunnerStarts(
			this.buildRunnerForType(runnerType, config),
			this.runnerSlots,
		);
	}

	private buildRunnerForType(
		runnerType: RunnerType,
		config: AgentRunnerConfig,
	): IAgentRunner {
		switch (runnerType) {
			case "claude": {
				// Inject the hosted SessionStore at the last moment so it only
				// attaches to Claude runners (the field is Claude-specific).
				const claudeConfig = this.claudeSessionStore
					? { ...config, sessionStore: this.claudeSessionStore }
					: config;
				return new ClaudeRunner(claudeConfig, this.isWarmSessionsEnabled());
			}
			case "gemini":
				return new GeminiRunner(config);
			case "codex":
				return new CodexRunner({
					...config,
					sandbox:
						(
							config as {
								sandbox?:
									| "read-only"
									| "workspace-write"
									| "danger-full-access";
							}
						).sandbox ??
						this.config.codexSandboxMode ??
						"workspace-write",
				});
			case "cursor":
				return new CursorRunner(config);
			case "opencode":
				return new OpenCodeRunner(config);
			default:
				throw new Error(`Unknown runner type: ${runnerType satisfies never}`);
		}
	}

	/**
	 * Determine system prompt based on issue labels and repository configuration
	 */
	private async determineSystemPromptFromLabels(
		labels: string[],
		repository: RepositoryConfig,
	): Promise<
		| {
				prompt: string;
				version?: string;
				type?: "debugger" | "builder" | "scoper" | "orchestrator";
		  }
		| undefined
	> {
		return this.promptBuilder.determineSystemPromptFromLabels(labels, [
			repository,
		]);
	}

	/**
	 * Build prompt for mention-triggered sessions
	 * @param issue Full Linear issue object
	 * @param repository Repository configuration
	 * @param agentSession The agent session containing the mention
	 * @param attachmentManifest Optional attachment manifest to append
	 * @param guidance Optional agent guidance rules from Linear
	 * @returns The constructed prompt and optional version tag
	 */
	private async buildMentionPrompt(
		issue: Issue,
		agentSession: WebhookAgentSession,
		attachmentManifest: string = "",
		guidance?: GuidanceRule[],
	): Promise<{ prompt: string; version?: string }> {
		return this.promptBuilder.buildMentionPrompt(
			issue,
			agentSession,
			attachmentManifest,
			guidance,
		);
	}

	/**
	 * Convert full Linear SDK issue to CoreIssue interface for Session creation
	 */
	private convertLinearIssueToCore(issue: Issue): IssueMinimal {
		return this.promptBuilder.convertLinearIssueToCore(issue);
	}

	/**
	 * Get connection status by repository ID
	 */
	getConnectionStatus(): Map<string, boolean> {
		const status = new Map<string, boolean>();
		// Single event transport is "connected" if it exists
		if (this.linearEventTransport) {
			// Mark all repositories as connected since they share the single transport
			for (const repoId of this.repositories.keys()) {
				status.set(repoId, true);
			}
		}
		return status;
	}

	/**
	 * Get event transport (for testing purposes)
	 * @internal
	 */
	_getClientByToken(_token: string): any {
		// Return the single shared event transport
		return this.linearEventTransport;
	}

	/**
	 * Start OAuth flow using the shared application server
	 */
	async startOAuthFlow(proxyUrl?: string): Promise<{
		linearToken: string;
		linearWorkspaceId: string;
		linearWorkspaceName: string;
	}> {
		const oauthProxyUrl = proxyUrl || this.config.proxyUrl;
		if (!oauthProxyUrl) {
			throw new Error(
				"No OAuth proxy configured. Use `jingbong self-auth-linear` instead.",
			);
		}
		return this.sharedApplicationServer.startOAuthFlow(oauthProxyUrl);
	}

	/**
	 * Get the server port
	 */
	getServerPort(): number {
		return this.config.serverPort || this.config.webhookPort || 3456;
	}

	/**
	 * Get the OAuth callback URL
	 */
	getOAuthCallbackUrl(): string {
		return this.sharedApplicationServer.getOAuthCallbackUrl();
	}

	/**
	 * Download attachments from Linear issue
	 * @param issue Linear issue object from webhook data
	 * @param repository Repository configuration
	 * @param workspacePath Path to workspace directory
	 */
	private async downloadIssueAttachments(
		issue: Issue,
		linearWorkspaceId: string,
		workspacePath: string,
	): Promise<{ manifest: string; attachmentsDir: string | null }> {
		const issueTracker = this.issueTrackers.get(linearWorkspaceId);
		return this.attachmentService.downloadIssueAttachments(
			issue,
			linearWorkspaceId,
			workspacePath,
			issueTracker,
		);
	}

	/**
	 * Download attachments from a specific comment
	 * @param commentBody The body text of the comment
	 * @param attachmentsDir Directory where attachments should be saved
	 * @param linearToken Linear API token
	 * @param existingAttachmentCount Current number of attachments already downloaded
	 */
	private async downloadCommentAttachments(
		commentBody: string,
		attachmentsDir: string,
		linearToken: string | null,
		existingAttachmentCount: number,
	): Promise<{
		newAttachmentMap: Record<string, string>;
		newImageMap: Record<string, string>;
		totalNewAttachments: number;
		failedCount: number;
	}> {
		return this.attachmentService.downloadCommentAttachments(
			commentBody,
			attachmentsDir,
			linearToken,
			existingAttachmentCount,
		);
	}

	/**
	 * Generate attachment manifest for new comment attachments
	 */
	private generateNewAttachmentManifest(result: {
		newAttachmentMap: Record<string, string>;
		newImageMap: Record<string, string>;
		totalNewAttachments: number;
		failedCount: number;
	}): string {
		return this.attachmentService.generateNewAttachmentManifest(result);
	}

	private async registerCyrusToolsMcpEndpoint(): Promise<void> {
		if (this.cyrusToolsMcpRegistered) {
			return;
		}

		const fastify = this.sharedApplicationServer.getFastifyInstance() as any;
		if (
			typeof fastify.register !== "function" ||
			typeof fastify.addHook !== "function"
		) {
			console.warn(
				"[EdgeWorker] Skipping cyrus-tools MCP endpoint registration: Fastify instance does not support register/addHook",
			);
			return;
		}

		fastify.addHook("onRequest", (request: any, _reply: any, done: any) => {
			const rawUrl =
				typeof request?.raw?.url === "string"
					? request.raw.url
					: typeof request?.url === "string"
						? request.url
						: "";
			const requestPath = rawUrl.split("?")[0];

			if (requestPath !== this.cyrusToolsMcpEndpoint) {
				done();
				return;
			}

			if (
				!this.mcpConfigService.isAuthorizationValid(
					request.headers?.authorization,
				)
			) {
				_reply.code(401).send({
					error: "Unauthorized cyrus-tools MCP request",
				});
				done();
				return;
			}

			const rawContextHeader = request.headers?.["x-cyrus-mcp-context-id"];
			const contextId = Array.isArray(rawContextHeader)
				? rawContextHeader[0]
				: rawContextHeader;

			this.cyrusToolsMcpRequestContext.run({ contextId }, () => {
				done();
			});
		});

		this.cyrusToolsMcpSessions.on("connected", (sessionId) => {
			console.log(
				`[EdgeWorker] cyrus-tools MCP session connected: ${sessionId}`,
			);
		});

		this.cyrusToolsMcpSessions.on("terminated", (sessionId) => {
			console.log(
				`[EdgeWorker] cyrus-tools MCP session terminated: ${sessionId}`,
			);
		});

		this.cyrusToolsMcpSessions.on("error", (error) => {
			console.error("[EdgeWorker] cyrus-tools MCP session error:", error);
		});

		await fastify.register(streamableHttp, {
			stateful: true,
			mcpEndpoint: this.cyrusToolsMcpEndpoint,
			sessions: this.cyrusToolsMcpSessions,
			createServer: async () => {
				const contextId =
					this.cyrusToolsMcpRequestContext.getStore()?.contextId;
				if (!contextId) {
					throw new Error(
						"Missing x-cyrus-mcp-context-id header for cyrus-tools MCP request",
					);
				}

				const context = this.mcpConfigService.getContext(contextId);
				if (!context) {
					throw new Error(
						`Unknown cyrus-tools MCP context '${contextId}'. Build MCP config before connecting.`,
					);
				}

				const sdkServer =
					context.prebuiltServer ||
					createCyrusToolsServer(
						context.linearClient,
						this.createCyrusToolsOptions(context.parentSessionId),
					);
				this.mcpConfigService.clearPrebuiltServer(contextId);

				return sdkServer.server;
			},
		});

		this.cyrusToolsMcpRegistered = true;
		console.log(
			`✅ Cyrus tools MCP endpoint registered at ${this.cyrusToolsMcpEndpoint}`,
		);
	}

	private createCyrusToolsOptions(parentSessionId?: string): CyrusToolsOptions {
		const publisherKey = process.env.CYRUS_API_KEY?.trim();
		const options: CyrusToolsOptions = {
			parentSessionId,
			postMessageToCodex: publisherKey
				? createCodexMessagePublisher({
						baseUrl: getCyrusAppUrl(),
						apiKey: publisherKey,
					})
				: undefined,
			onSessionCreated: (childSessionId: string, parentId: string) => {
				this.handleChildSessionMapping(childSessionId, parentId);
			},
			onFeedbackDelivery: async (childSessionId: string, message: string) => {
				return this.handleFeedbackDeliveryToChildSession(
					childSessionId,
					message,
				);
			},
		};
		return options;
	}

	private handleChildSessionMapping(
		childSessionId: string,
		parentSessionId: string,
	): void {
		console.log(
			`[EdgeWorker] Agent session created: ${childSessionId}, mapping to parent ${parentSessionId}`,
		);
		this.globalSessionRegistry.setParentSession(
			childSessionId,
			parentSessionId,
		);
		console.log(
			`[EdgeWorker] Parent-child mapping registered in GlobalSessionRegistry`,
		);
	}

	private async handleFeedbackDeliveryToChildSession(
		childSessionId: string,
		message: string,
	): Promise<boolean> {
		console.log(
			`[EdgeWorker] Processing feedback delivery to child session ${childSessionId}`,
		);

		// Find the parent session ID for context
		const parentSessionId =
			this.globalSessionRegistry.getParentSessionId(childSessionId);

		// Find the repository containing the child session
		const childRepoId = this.sessionRepositories.get(childSessionId);
		const childRepo = childRepoId
			? this.repositories.get(childRepoId)
			: undefined;

		if (
			!childRepo ||
			!this.agentSessionManager.hasAgentRunner(childSessionId)
		) {
			console.error(
				`[EdgeWorker] Child session ${childSessionId} not found in any repository`,
			);
			return false;
		}

		// Get the child session
		const childSession = this.agentSessionManager.getSession(childSessionId);
		if (!childSession) {
			console.error(`[EdgeWorker] Child session ${childSessionId} not found`);
			return false;
		}

		console.log(
			`[EdgeWorker] Found child session - Issue: ${childSession.issueId}`,
		);

		// Get parent session info for better context in the thought
		let parentIssueId: string | undefined;
		if (parentSessionId) {
			const parentSession =
				this.agentSessionManager.getSession(parentSessionId);
			if (parentSession) {
				parentIssueId =
					parentSession.issue?.identifier || parentSession.issueId;
			}
		}

		// Extract workspace ID once for all operations
		const childWorkspaceId = requireLinearWorkspaceId(childRepo);

		// Post thought to Linear showing feedback receipt
		const issueTracker = this.issueTrackers.get(childWorkspaceId);
		if (issueTracker) {
			const feedbackThought = parentIssueId
				? `Received feedback from orchestrator (${parentIssueId}):\n\n---\n\n${message}\n\n---`
				: `Received feedback from orchestrator:\n\n---\n\n${message}\n\n---`;

			try {
				const result = await issueTracker.createAgentActivity({
					agentSessionId: childSessionId,
					content: {
						type: "thought",
						body: feedbackThought,
					},
				});

				if (result.success) {
					console.log(
						`[EdgeWorker] Posted feedback receipt thought for child session ${childSessionId}`,
					);
				} else {
					console.error(
						`[EdgeWorker] Failed to post feedback receipt thought:`,
						result,
					);
				}
			} catch (error) {
				console.error(
					`[EdgeWorker] Error posting feedback receipt thought:`,
					error,
				);
			}
		}

		const feedbackPrompt = `## Received feedback from orchestrator\n\n---\n\n${message}\n\n---`;

		console.log(
			`[EdgeWorker] Handling feedback delivery to child session ${childSessionId}`,
		);

		this.handlePromptWithStreamingCheck(
			childSession,
			childRepo,
			childSessionId,
			this.agentSessionManager,
			feedbackPrompt,
			"",
			false,
			[],
			"give feedback to child",
			childWorkspaceId,
		)
			.then(() => {
				console.log(
					`[EdgeWorker] Child session ${childSessionId} completed processing feedback`,
				);
			})
			.catch((error) => {
				console.error(
					`[EdgeWorker] Failed to process feedback in child session:`,
					error,
				);
			});

		console.log(
			`[EdgeWorker] Feedback delivered successfully to child session ${childSessionId}`,
		);
		return true;
	}

	private getCyrusToolsMcpUrl(): string {
		const server = this.sharedApplicationServer as {
			getPort?: () => number;
		};
		const port =
			typeof server.getPort === "function"
				? server.getPort()
				: this.config.serverPort || this.config.webhookPort || 3456;
		return `http://127.0.0.1:${port}${this.cyrusToolsMcpEndpoint}`;
	}

	/**
	 * Build the complete prompt for a session - shows full prompt assembly in one place
	 *
	 * New session prompt structure:
	 * 1. Issue context (from buildIssueContextPrompt)
	 * 2. User comment
	 *
	 * Existing session prompt structure:
	 * 1. User comment
	 * 2. Attachment manifest (if present)
	 */
	private async buildSessionPrompt(
		isNewSession: boolean,
		session: CyrusAgentSession,
		fullIssue: Issue,
		repository: RepositoryConfig,
		promptBody: string,
		attachmentManifest?: string,
		commentAuthor?: string,
		commentTimestamp?: string,
	): Promise<string> {
		// Fetch labels for system prompt determination
		const labels = await this.fetchIssueLabels(fullIssue);

		// Create input for unified prompt assembly
		const input: PromptAssemblyInput = {
			session,
			fullIssue,
			repositories: [repository],
			repository,
			userComment: promptBody,
			commentAuthor,
			commentTimestamp,
			attachmentManifest,
			isNewSession,
			isStreaming: false, // This path is only for non-streaming prompts
			labels,
		};

		// Use unified prompt assembly
		const assembly = await this.assemblePrompt(input);

		// Log metadata for debugging
		this.logger.debug(
			`Built prompt - components: ${assembly.metadata.components.join(", ")}, type: ${assembly.metadata.promptType}`,
		);

		return assembly.userPrompt;
	}

	/**
	 * Assemble a complete prompt - unified entry point for all prompt building
	 * This method contains all prompt assembly logic in one place
	 */
	private async assemblePrompt(
		input: PromptAssemblyInput,
	): Promise<PromptAssembly> {
		// If actively streaming, just pass through the comment
		if (input.isStreaming) {
			return this.buildStreamingPrompt(input);
		}

		// If new session, build full prompt with all components
		if (input.isNewSession) {
			return this.buildNewSessionPrompt(input);
		}

		// Existing session continuation - just user comment + attachments
		return this.buildContinuationPrompt(input);
	}

	/**
	 * Build prompt for actively streaming session - pass through user comment as-is
	 */
	private buildStreamingPrompt(input: PromptAssemblyInput): PromptAssembly {
		const components: PromptComponent[] = ["user-comment"];
		if (input.attachmentManifest) {
			components.push("attachment-manifest");
		}

		const parts: string[] = [input.userComment];
		if (input.attachmentManifest) {
			parts.push(input.attachmentManifest);
		}

		return {
			systemPrompt: undefined,
			userPrompt: parts.join("\n\n"),
			metadata: {
				components,
				promptType: "continuation",
				isNewSession: false,
				isStreaming: true,
			},
		};
	}

	/**
	 * Build prompt for new session - includes issue context and user comment
	 */
	private async buildNewSessionPrompt(
		input: PromptAssemblyInput,
	): Promise<PromptAssembly> {
		const components: PromptComponent[] = [];
		const parts: string[] = [];

		// 1. Determine system prompt from labels
		// Only for delegation (not mentions) or when /label-based-prompt is requested
		const repositories = input.repositories ?? [input.repository];
		let labelBasedSystemPrompt: string | undefined;
		if (!input.isMentionTriggered || input.isLabelBasedPromptRequested) {
			const result = await this.promptBuilder.determineSystemPromptFromLabels(
				input.labels || [],
				repositories,
			);
			labelBasedSystemPrompt = result?.prompt;
		}

		// 2. Determine system prompt based on prompt type
		// Label-based: Use only the label-based system prompt
		// Fallback: Use scenarios system prompt (shared instructions)
		let systemPrompt: string;
		if (labelBasedSystemPrompt) {
			// Use label-based system prompt as-is (no shared instructions)
			systemPrompt = labelBasedSystemPrompt;
		} else {
			// Use scenarios system prompt for fallback cases
			const sharedInstructions = await this.loadSharedInstructions();
			systemPrompt = sharedInstructions;
		}

		// 3. Append skills guidance — instruct the agent to use skills based on context.
		// Skills hidden by per-skill scope (repo / Linear team / Linear label) are
		// omitted from the guidance so the model doesn't reference skills it
		// cannot invoke.
		const skillsContext = this.buildSkillSessionContext(
			repositories[0]!,
			input.fullIssue,
			input.session,
		);
		systemPrompt += await this.skillsPluginResolver.buildSkillsGuidance(
			undefined,
			skillsContext,
		);

		// 4. Append agent context — dynamic values for skills to reference
		systemPrompt += this.buildAgentContextBlock();

		// 5. Build issue context using appropriate builder
		// Use label-based prompt ONLY if we have a label-based system prompt
		const promptType = this.determinePromptType(
			input,
			!!labelBasedSystemPrompt,
		);
		// Build workspace repo paths map for prompt context.
		// For multi-repo sessions, workspace.repoPaths maps each repo ID to its worktree.
		// For single-repo sessions, use workspace.path as the worktree for the primary repo.
		const workspaceRepoPaths =
			input.session.workspace.repoPaths ??
			(repositories.length === 1
				? { [repositories[0]!.id]: input.session.workspace.path }
				: undefined);
		const issueContext = await this.buildIssueContextForPromptAssembly(
			input.fullIssue,
			repositories,
			promptType,
			input.attachmentManifest,
			input.guidance,
			input.agentSession,
			input.resolvedBaseBranches,
			workspaceRepoPaths,
		);

		parts.push(issueContext.prompt);
		components.push("issue-context");

		// 4. Add user comment (if present)
		// Skip for mention-triggered prompts since the comment is already in the mention block
		if (input.userComment.trim() && !input.isMentionTriggered) {
			// If we have author/timestamp metadata, include it for multi-player context
			if (input.commentAuthor || input.commentTimestamp) {
				const author = input.commentAuthor || "Unknown";
				const timestamp = input.commentTimestamp || new Date().toISOString();
				parts.push(`<user_comment>
  <author>${author}</author>
  <timestamp>${timestamp}</timestamp>
  <content>
${input.userComment}
  </content>
</user_comment>`);
			} else {
				// Legacy format without metadata
				parts.push(`<user_comment>\n${input.userComment}\n</user_comment>`);
			}
			components.push("user-comment");
		}

		// 6. Add guidance rules (if present)
		if (input.guidance && input.guidance.length > 0) {
			components.push("guidance-rules");
		}

		return {
			systemPrompt,
			userPrompt: parts.join("\n\n"),
			metadata: {
				components,
				promptType,
				isNewSession: true,
				isStreaming: false,
			},
		};
	}

	/**
	 * Build an <agent_context> block with dynamic values that skills can reference.
	 *
	 * Provides bot usernames so skills (e.g. verify-and-ship) can refer to the
	 * correct bot account without hardcoding.
	 */
	private buildAgentContextBlock(): string {
		const githubBot = process.env.GITHUB_BOT_USERNAME || "";

		if (!githubBot) {
			return "";
		}

		const lines: string[] = ["\n\n<agent_context>"];
		if (githubBot) {
			lines.push(`  <github_bot_username>${githubBot}</github_bot_username>`);
		}
		lines.push("</agent_context>");

		return lines.join("\n");
	}

	/**
	 * Build prompt for existing session continuation - user comment and attachments only
	 */
	private buildContinuationPrompt(input: PromptAssemblyInput): PromptAssembly {
		const components: PromptComponent[] = ["user-comment"];
		if (input.attachmentManifest) {
			components.push("attachment-manifest");
		}

		// Wrap comment in XML with author and timestamp for multi-player context
		const author = input.commentAuthor || "Unknown";
		const timestamp = input.commentTimestamp || new Date().toISOString();

		const commentXml = `<new_comment>
  <author>${author}</author>
  <timestamp>${timestamp}</timestamp>
  <content>
${input.userComment}
  </content>
</new_comment>`;

		const parts: string[] = [commentXml];
		if (input.attachmentManifest) {
			parts.push(input.attachmentManifest);
		}

		return {
			systemPrompt: undefined,
			userPrompt: parts.join("\n\n"),
			metadata: {
				components,
				promptType: "continuation",
				isNewSession: false,
				isStreaming: false,
			},
		};
	}

	/**
	 * Determine the prompt type based on input flags and system prompt availability
	 */
	private determinePromptType(
		input: PromptAssemblyInput,
		hasSystemPrompt: boolean,
	): PromptType {
		if (input.isMentionTriggered && input.isLabelBasedPromptRequested) {
			return "label-based-prompt-command";
		}
		if (input.isMentionTriggered) {
			return "mention";
		}
		if (hasSystemPrompt) {
			return "label-based";
		}
		return "fallback";
	}

	/**
	 * Load shared instructions that get appended to all system prompts
	 */
	private async loadSharedInstructions(): Promise<string> {
		return this.promptBuilder.loadSharedInstructions();
	}

	/**
	 * Adapter method for prompt assembly - routes to appropriate issue context builder
	 */
	private async buildIssueContextForPromptAssembly(
		issue: Issue,
		repositories: RepositoryConfig[],
		promptType: PromptType,
		attachmentManifest?: string,
		guidance?: GuidanceRule[],
		agentSession?: WebhookAgentSession,
		resolvedBaseBranches?: Record<string, BaseBranchResolution>,
		workspaceRepoPaths?: Record<string, string>,
	): Promise<IssueContextResult> {
		// Delegate to appropriate builder based on promptType
		if (promptType === "mention") {
			if (!agentSession) {
				throw new Error(
					"agentSession is required for mention-triggered prompts",
				);
			}
			return this.buildMentionPrompt(
				issue,
				agentSession,
				attachmentManifest,
				guidance,
			);
		}
		if (
			promptType === "label-based" ||
			promptType === "label-based-prompt-command"
		) {
			return this.promptBuilder.buildLabelBasedPrompt(
				issue,
				repositories,
				attachmentManifest,
				guidance,
				resolvedBaseBranches,
			);
		}
		// Fallback to standard issue context
		return this.promptBuilder.buildIssueContextPrompt(
			issue,
			repositories,
			undefined, // No new comment for initial prompt assembly
			attachmentManifest,
			guidance,
			resolvedBaseBranches,
			workspaceRepoPaths,
		);
	}

	/**
	 * Resolve the default runner type for SimpleRunner (classification) use.
	 * Uses config.defaultRunner if set, otherwise auto-detects from API keys,
	 * falling back to "claude".
	 */
	/**
	 * Build agent runner configuration with common settings.
	 * Delegates to RunnerConfigBuilder for shared config assembly.
	 * @returns Object containing the runner config and runner type to use
	 */
	private async buildAgentRunnerConfig(
		session: CyrusAgentSession,
		repository: RepositoryConfig,
		sessionId: string,
		systemPrompt: string | undefined,
		allowedTools: string[],
		allowedDirectories: string[],
		disallowedTools: string[],
		resumeSessionId?: string,
		labels?: string[],
		issueDescription?: string,
		maxTurns?: number,
		linearWorkspaceId?: string,
		skillContext?: SkillSessionContext,
		/**
		 * Which platform initiated the session — drives which
		 * `EdgeWorkerConfig.<platform>McpConfigs` override list applies.
		 * Defaults to `"linear"` (the pre-platform-aware behavior).
		 */
		sessionPlatform: "linear" | "github" = "linear",
		sessionMode?: SessionMode,
	): Promise<{ config: AgentRunnerConfig; runnerType: RunnerType }> {
		const log = this.logger.withContext({
			sessionId,
			platform: session.issueContext?.trackerId,
			issueIdentifier: session.issueContext?.issueIdentifier,
		});

		// Resolve plugins once so we can also derive the per-session scoped
		// skill allow-list from the same filesystem snapshot.
		const plugins = await this.skillsPluginResolver.resolve();
		const resolvedSkillContext: SkillSessionContext = skillContext ?? {
			repositoryId: repository.id,
			repoPaths: this.resolveSkillRepoPaths(repository, session),
		};
		const allowedSkillNames =
			await this.skillsPluginResolver.discoverSkillNames(
				plugins,
				resolvedSkillContext,
			);

		const effectiveSessionMode = sessionMode ?? session.checkout?.mode;
		const hiddenEnv =
			effectiveSessionMode === "writable"
				? await buildHiddenEnv(this.cyrusHome)
				: undefined;
		const gitMetadataDirectories =
			effectiveSessionMode === "writable"
				? [
						...new Set([
							...this.gitService.getGitMetadataDirectoriesForWorkspace(
								session.workspace,
							),
							...(session.repositories ?? [])
								.map((ctx) => this.repositories.get(ctx.repositoryId))
								.filter((r): r is RepositoryConfig => Boolean(r))
								.map((r) => join(r.repositoryPath, ".git")),
							join(repository.repositoryPath, ".git"),
						]),
					]
				: undefined;

		const result = this.runnerConfigBuilder.buildIssueConfig({
			session,
			repository,
			sessionId,
			systemPrompt,
			allowedTools,
			allowedDirectories,
			disallowedTools,
			resumeSessionId,
			labels,
			issueDescription,
			maxTurns,
			// Per-platform MCP config paths — GitHub uses the
			// `githubMcpConfigs` knob (single-repo PR contexts); Linear
			// gets `linearMcpConfigs`. Not a blanket override: the builder
			// uses `repository.mcpConfigPath` when this repo has its own
			// `allowedTools` override (so the repo's permission rules and
			// MCP server set travel as a unit), and only falls through to
			// this list when the repo inherits the platform allow-list.
			platformMcpConfigOverrides:
				sessionPlatform === "linear"
					? this.config.linearMcpConfigs
					: this.config.githubMcpConfigs,
			strictMcpConfig: this.config.strictMcpConfig,
			linearWorkspaceId,
			cyrusHome: this.cyrusHome,
			// Org-matched GitHub App installation token (pushed by cyrus-hosted):
			// exposed to the session as GH_TOKEN / CYRUS_GH_TOKEN so `gh` and
			// other tools authenticate against this repo's org. Undefined when
			// no token store entry matches — zero behavior change for self-host
			// users without the token file.
			githubToken: repository.githubUrl
				? this.githubTokenStore.getTokenForRepoUrl(repository.githubUrl)
				: undefined,
			sessionMode: effectiveSessionMode,
			hiddenEnv,
			gitMetadataDirectories,
			logger: log,
			plugins,
			opencodeGlobalConfig: this.config.opencode?.config,
			opencodeGlobalStateScope: this.config.opencode?.stateScope,
			skills: allowedSkillNames,
			sandboxSettings: this.sdkSandboxSettings ?? undefined,
			egressCaCertPath: this.egressCaCertPath ?? undefined,
			sandboxWritablePaths: resolveSandboxWritablePaths(
				this.config.sandbox?.writablePaths,
			),
			onMessage: (message: SDKMessage) => {
				this.handleClaudeMessage(sessionId, message, repository.id);
			},
			onError: (error: Error) => this.handleClaudeError(error),
			createAskUserQuestionCallback: (sid, wid) =>
				this.createAskUserQuestionCallback(sid, wid)!,
			requireLinearWorkspaceId,
		});

		// Attach pre-warmed session if available (only for Claude runner).
		// Skipped entirely when warm sessions are not enabled.
		if (result.runnerType === "claude" && this.isWarmSessionsEnabled()) {
			const warmSession = this.warmInstances.get(sessionId);
			if (warmSession) {
				this.warmInstances.delete(sessionId);
				(
					result.config as AgentRunnerConfig & { warmSession?: WarmQuery }
				).warmSession = warmSession;
				log.debug("Attaching pre-warmed session to runner config");
			}
		}

		return result;
	}

	/**
	 * Create an onAskUserQuestion callback for the ClaudeRunner.
	 * This callback delegates to the AskUserQuestionHandler which posts
	 * elicitations to Linear and waits for user responses.
	 *
	 * @param linearAgentSessionId - Linear agent session ID for tracking
	 * @param organizationId - Linear organization/workspace ID
	 */
	private createAskUserQuestionCallback(
		linearAgentSessionId: string,
		organizationId: string,
	): AgentRunnerConfig["onAskUserQuestion"] {
		return async (input, _sessionId, signal) => {
			// Note: We use linearAgentSessionId (from closure) instead of the passed sessionId
			// because the passed sessionId is the Claude session ID, not the Linear agent session ID
			return this.askUserQuestionHandler.handleAskUserQuestion(
				input,
				linearAgentSessionId,
				organizationId,
				signal,
			);
		};
	}

	/**
	 * Build disallowed tools list following the same hierarchy as allowed tools.
	 * Accepts single or multiple repositories (intersection for multi-repo).
	 */
	private buildDisallowedTools(
		repositories: RepositoryConfig | RepositoryConfig[],
		promptType?: "debugger" | "builder" | "scoper" | "orchestrator",
		sessionMode?: SessionMode,
	): string[] {
		return this.toolPermissionResolver.buildDisallowedTools(
			repositories,
			promptType,
			sessionMode,
		);
	}

	/**
	 * Build allowed tools list with Linear MCP tools automatically included.
	 * Accepts single or multiple repositories (union for multi-repo).
	 */
	private buildAllowedTools(
		repositories: RepositoryConfig | RepositoryConfig[],
		promptType?: "debugger" | "builder" | "scoper" | "orchestrator",
		sessionMode?: SessionMode,
	): string[] {
		return this.toolPermissionResolver.buildAllowedTools(
			repositories,
			promptType,
			sessionMode,
		);
	}

	/**
	 * Get Agent Sessions for an issue
	 */
	public getAgentSessionsForIssue(
		issueId: string,
		_repositoryId: string,
	): any[] {
		return this.agentSessionManager.getSessionsByIssueId(issueId);
	}

	// ========================================================================
	// User Access Control
	// ========================================================================

	/**
	 * Check if the user who triggered the webhook is allowed to interact.
	 * @param webhook The webhook containing user information
	 * @param repository The repository configuration
	 * @returns Access check result with allowed status and user name
	 */
	private checkUserAccessForCreator(
		creator: CommentSessionCreator | undefined,
		repository: RepositoryConfig,
	): { allowed: true } | { allowed: false; reason: string; userName: string } {
		const userId = creator?.id;
		const userEmail = creator?.email;
		const userName = creator?.name || userId || "Unknown";

		const result = this.userAccessControl.checkAccess(
			userId,
			userEmail,
			repository.id,
		);

		if (!result.allowed) {
			return { allowed: false, reason: result.reason, userName };
		}
		return { allowed: true };
	}

	/**
	 * Handle blocked user according to configured behavior by posting a reply
	 * in the originating comment thread when behavior is "comment".
	 */
	private async handleBlockedCommentUser(
		workspaceId: string,
		issueId: string,
		rootCommentId: string | undefined,
		creator: CommentSessionCreator | undefined,
		repository: RepositoryConfig,
	): Promise<void> {
		const issueTracker = this.issueTrackers.get(workspaceId);
		const behavior = this.userAccessControl.getBlockBehavior(repository.id);

		if (!issueTracker || behavior !== "comment") {
			return;
		}

		const userName = creator?.name || "User";
		const userId = creator?.id || "";

		let message = this.userAccessControl.getBlockMessage(repository.id);
		message = message
			.replace(/\{\{userName\}\}/g, userName)
			.replace(/\{\{userId\}\}/g, userId);

		await issueTracker.createComment(issueId, {
			body: message,
			parentId: rootCommentId,
		});
	}

	/**
	 * Load persisted EdgeWorker state for all repositories
	 */
	private async loadPersistedState(): Promise<void> {
		try {
			const state = await this.persistenceManager.loadEdgeWorkerState();
			if (state) {
				this.restoreMappings(state);
				this.logger.debug(
					`✅ Loaded persisted EdgeWorker state with ${Object.keys(state.agentSessions || {}).length} sessions`,
				);
			}
		} catch (error) {
			this.logger.error(`Failed to load persisted EdgeWorker state:`, error);
		}
	}

	/**
	 * Whether the warm-session feature is enabled.
	 *
	 * Warm sessions are an opt-in optimization that pre-spawns Claude Code
	 * subprocesses on startup so the first query after a restart skips the
	 * cold-start cost. Disabled by default; opt in by setting
	 * `CYRUS_ENABLE_WARM_SESSIONS=1` (or `=true`).
	 */
	private isWarmSessionsEnabled(): boolean {
		const raw = process.env.CYRUS_ENABLE_WARM_SESSIONS;
		if (!raw) return false;
		const v = raw.toLowerCase().trim();
		return v === "1" || v === "true";
	}

	/**
	 * Whether the remote Claude session store is explicitly disabled.
	 *
	 * The remote store mirrors SDK transcripts to the Cyrus hosted control
	 * plane and is on by default whenever `CYRUS_APP_URL`, `CYRUS_API_KEY`,
	 * and `CYRUS_TEAM_ID` are all set. Operators can opt out — without
	 * unsetting those vars (which other features depend on) — by setting
	 * `CYRUS_DISABLE_REMOTE_SESSION_STORE=1` (or `=true`).
	 */
	private isRemoteSessionStoreDisabled(): boolean {
		const raw = process.env.CYRUS_DISABLE_REMOTE_SESSION_STORE;
		if (!raw) return false;
		const v = raw.toLowerCase().trim();
		return v === "1" || v === "true";
	}

	/**
	 * Pre-warm the N most recently updated Claude sessions so the first query
	 * after a CLI restart has near-zero cold-start latency (~20x faster).
	 *
	 * Uses startup() from @anthropic-ai/claude-agent-sdk with MCP_CONNECTION_NONBLOCKING=true
	 * so the warm instances are ready in ~500ms rather than ~4s.
	 * Warm instances are stored in this.warmInstances keyed by agentSessionId and
	 * consumed by buildAgentRunnerConfig() when the first message arrives.
	 *
	 * Gated by `isWarmSessionsEnabled()` — callers should check before invoking.
	 */
	private async warmupRecentSessions(count = 30): Promise<void> {
		const allSessions = this.agentSessionManager.getAllSessions();

		// Only warm Claude sessions that have a persisted session ID and a workspace path
		const candidates = allSessions
			.filter((s) => s.claudeSessionId && s.workspace?.path)
			.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
			.slice(0, count);

		if (candidates.length === 0) {
			this.logger.debug("No Claude sessions to pre-warm");
			return;
		}

		this.logger.info(
			`Pre-warming ${candidates.length} most recent Claude sessions...`,
		);

		const { startup } = await import("@anthropic-ai/claude-agent-sdk");

		await Promise.all(
			candidates.map(async (session) => {
				try {
					const repoId = this.sessionRepositories.get(session.id);
					const repo = repoId ? this.repositories.get(repoId) : undefined;
					if (!repo) {
						this.logger.debug(
							`No repo for session ${session.id}, skipping warmup`,
						);
						return;
					}

					// Build MCP config for this session (same as the live runner would use)
					const linearWorkspaceId = requireLinearWorkspaceId(repo);
					const mcpConfig = this.mcpConfigService.buildMcpConfig(
						repo.id,
						linearWorkspaceId,
						session.id,
					);

					// Merge any file-based MCP configs (reuses shared normalization).
					// Warmup paths reconstruct Linear-triggered issue sessions:
					// if the repo has its own `allowedTools` override its
					// mcpConfigPath stays scoped to that repo, otherwise the
					// team-level `linearMcpConfigs` list applies. Same coupling
					// the live `buildIssueConfig` path uses.
					const mcpConfigPath = resolveIssueMcpConfigPath(
						repo,
						this.config.linearMcpConfigs,
						this.mcpConfigService.buildMergedMcpConfigPath.bind(
							this.mcpConfigService,
						),
					);
					let mcpServers: Record<string, McpServerConfig> = { ...mcpConfig };
					if (mcpConfigPath) {
						const paths = Array.isArray(mcpConfigPath)
							? mcpConfigPath
							: [mcpConfigPath];
						for (const filePath of paths) {
							try {
								if (existsSync(filePath)) {
									const fileContent = JSON.parse(
										readFileSync(filePath, "utf8"),
									);
									const servers = fileContent.mcpServers || {};
									normalizeMcpHttpTransport(servers);
									mcpServers = { ...mcpServers, ...servers };
								}
							} catch {
								// Ignore unreadable MCP config files
							}
						}
					}

					const repoConfig = repo as unknown as Record<string, unknown>;
					const model =
						(session.metadata?.model as string | undefined) ||
						(repoConfig.claudeDefaultModel as string | undefined) ||
						(repoConfig.model as string | undefined) ||
						"claude-opus-4-6";

					// Build allowed/disallowed tools — same as what buildAgentRunnerConfig() uses.
					// Without these, startup() inherits the user's defaultMode ("default"),
					// which causes macOS permission prompts for file writes.
					const allowedTools = this.buildAllowedTools(repo);
					const disallowedTools = this.buildDisallowedTools(repo);

					const warm = await startup({
						options: {
							resume: session.claudeSessionId,
							model,
							cwd: session.workspace.path,
							...(Object.keys(mcpServers).length > 0 && { mcpServers }),
							...(allowedTools.length > 0 && { allowedTools }),
							...(disallowedTools.length > 0 && { disallowedTools }),
							settingSources: ["user", "project", "local"],
							strictMcpConfig: this.config.strictMcpConfig ?? true,
							// CLAUDE_CODE_SUBPROCESS_ENV_SCRUB is intentionally not set here;
							// see CYPACK-1108 and ClaudeRunner.start() for context.
							env: buildBaseSessionEnv(),
						},
					});

					this.warmInstances.set(session.id, warm);
					this.logger.info(
						`Pre-warmed session ${session.id} (${session.issueContext?.issueIdentifier ?? "unknown"})`,
					);
				} catch (err) {
					this.logger.debug(`Failed to pre-warm session ${session.id}:`, err);
				}
			}),
		);

		this.logger.info(
			`Session pre-warm complete: ${this.warmInstances.size} sessions ready`,
		);
	}

	/**
	 * Save current EdgeWorker state for all repositories
	 */
	private async savePersistedState(): Promise<void> {
		try {
			const state = this.serializeMappings();
			await this.persistenceManager.saveEdgeWorkerState(state);
			this.logger.debug(
				`✅ Saved EdgeWorker state for ${Object.keys(state.agentSessions || {}).length} sessions`,
			);
		} catch (error) {
			this.logger.error(`Failed to save persisted EdgeWorker state:`, error);
		}
	}

	/**
	 * Serialize EdgeWorker mappings to a serializable format (v4.0 flat format)
	 */
	public serializeMappings(): SerializableEdgeWorkerState {
		// Serialize Agent Session state - flat structure from single ASM
		const serializedState = this.agentSessionManager.serializeState();

		// Serialize child to parent agent session mapping from GlobalSessionRegistry
		const registryState = this.globalSessionRegistry.serializeState();
		const childToParentAgentSession = registryState.childToParentMap;

		// Serialize issue to repository cache from RepositoryRouter
		const issueRepositoryCache = Object.fromEntries(
			this.repositoryRouter.getIssueRepositoryCache().entries(),
		);

		const commentThreadToSession = Object.fromEntries(
			this.commentThreadToSession.entries(),
		);
		const prToSession = Object.fromEntries(this.prToSession.entries());

		return {
			agentSessions: serializedState.sessions,
			agentSessionEntries: serializedState.entries,
			childToParentAgentSession,
			issueRepositoryCache,
			commentThreadToSession,
			prToSession,
		};
	}

	/**
	 * Restore EdgeWorker mappings from serialized state (v4.0 flat format)
	 */
	public restoreMappings(state: SerializableEdgeWorkerState): void {
		if (state.commentThreadToSession) {
			for (const [rootCommentId, sessionId] of Object.entries(
				state.commentThreadToSession,
			)) {
				this.commentThreadToSession.set(rootCommentId, sessionId);
			}
		}
		if (state.prToSession) {
			for (const [prKey, sessionId] of Object.entries(state.prToSession)) {
				this.prToSession.set(prKey.toLowerCase(), sessionId);
			}
		}

		// Restore Agent Session state from flat format
		if (state.agentSessions && state.agentSessionEntries) {
			this.agentSessionManager.restoreState(
				state.agentSessions,
				state.agentSessionEntries,
			);

			// Rebuild session-to-repo mapping and activity sinks for restored sessions
			for (const [sessionId, session] of Object.entries(state.agentSessions)) {
				const issueId =
					(session as any).issueContext?.issueId ?? (session as any).issueId;
				const repoId =
					session.repositories?.[0]?.repositoryId ??
					(issueId ? state.issueRepositoryCache?.[issueId]?.[0] : undefined);
				if (repoId) {
					this.sessionRepositories.set(sessionId, repoId);
				}

				if (session.openedPrs) {
					for (const pr of Object.values(session.openedPrs)) {
						const key = normalizePrKey(pr.slug, pr.prNumber);
						if (!this.prToSession.has(key)) {
							this.prToSession.set(key, sessionId);
						}
					}
				}

				if (session.commentThread?.rootCommentId) {
					if (
						!this.commentThreadToSession.has(
							session.commentThread.rootCommentId,
						)
					) {
						this.commentThreadToSession.set(
							session.commentThread.rootCommentId,
							sessionId,
						);
					}
					const commentSink = this.createCommentThreadSink(
						session.commentThread.workspaceId,
						session.commentThread.issueId,
						session.commentThread.rootCommentId,
					);
					if (commentSink) {
						this.agentSessionManager.setActivitySink(sessionId, commentSink);
					}
				} else if (!session.commentThread && repoId) {
					const activitySink = this.getActivitySinkForRepo(repoId);
					if (activitySink) {
						this.agentSessionManager.setActivitySink(sessionId, activitySink);
					}
				}
			}

			this.logger.debug(
				`Restored ${Object.keys(state.agentSessions).length} sessions`,
			);
		}

		// Restore child to parent agent session mapping into GlobalSessionRegistry
		if (state.childToParentAgentSession) {
			const entries = Object.entries(state.childToParentAgentSession);
			for (const [childId, parentId] of entries) {
				this.globalSessionRegistry.setParentSession(childId, parentId);
			}
			this.logger.debug(
				`Restored ${entries.length} child-to-parent agent session mappings`,
			);
		}

		// Restore issue to repository cache in RepositoryRouter
		// Handles migration from old Record<string, string> to Record<string, string[]>
		if (state.issueRepositoryCache) {
			const cache = new Map(
				Object.entries(state.issueRepositoryCache) as [
					string,
					string | string[],
				][],
			);
			this.repositoryRouter.restoreIssueRepositoryCache(cache);
			this.logger.debug(
				`Restored ${cache.size} issue-to-repository cache mappings`,
			);
		}
	}

	/**
	 * Post an activity directly via an issue tracker instance.
	 * Consolidates try/catch and success/error logging for EdgeWorker call sites
	 * that already have the issueTracker and agentSessionId resolved.
	 *
	 * @returns The activity ID when resolved, `null` otherwise.
	 */
	private async postActivityDirect(
		issueTracker: IIssueTrackerService,
		input: AgentActivityCreateInput,
		label: string,
	): Promise<string | null> {
		return this.activityPoster.postActivityDirect(issueTracker, input, label);
	}

	private async postParentResumeAcknowledgment(
		sessionId: string,
		linearWorkspaceId: string,
	): Promise<void> {
		return this.activityPoster.postParentResumeAcknowledgment(
			sessionId,
			linearWorkspaceId,
		);
	}

	/**
	 * Handle prompt with streaming check - centralized logic for all input types
	 *
	 * This method implements the unified pattern for handling prompts:
	 * 1. Check if runner is actively streaming
	 * 2. Add to stream if streaming, OR resume session if not
	 *
	 * @param session The Cyrus agent session
	 * @param repository Repository configuration
	 * @param sessionId Linear agent activity session ID
	 * @param agentSessionManager Agent session manager instance
	 * @param promptBody The prompt text to send
	 * @param attachmentManifest Optional attachment manifest to append
	 * @param isNewSession Whether this is a new session
	 * @param additionalAllowedDirs Additional directories to allow access to
	 * @param logContext Context string for logging (e.g., "prompted webhook", "parent resume")
	 * @returns true if message was added to stream, false if session was resumed
	 */
	private async handlePromptWithStreamingCheck(
		session: CyrusAgentSession,
		repository: RepositoryConfig,
		sessionId: string,
		agentSessionManager: AgentSessionManager,
		promptBody: string,
		attachmentManifest: string,
		isNewSession: boolean,
		additionalAllowedDirs: string[],
		logContext: string,
		linearWorkspaceId: string,
		commentAuthor?: string,
		commentTimestamp?: string,
	): Promise<boolean> {
		const log = this.logger.withContext({ sessionId });
		const existingRunner = session.agentRunner;

		// Handle running case - add message to existing stream (if supported)
		if (
			existingRunner?.isRunning() &&
			existingRunner.supportsStreamingInput &&
			existingRunner.addStreamMessage
		) {
			log.debug(
				`Adding prompt to existing stream for ${sessionId} (${logContext})`,
			);

			// Append attachment manifest to the prompt if we have one
			let fullPrompt = promptBody;
			if (attachmentManifest) {
				fullPrompt = `${promptBody}\n\n${attachmentManifest}`;
			}

			// `addStreamMessage` can reject the message if the turn ended in the
			// race window between "still running" and "turn finished" (e.g. the
			// Codex app-server backend, which only steers an active turn). Fall
			// through to the resume path so the comment is never dropped. Claude's
			// streaming input never throws here, so this is a no-op for Claude.
			try {
				existingRunner.addStreamMessage(fullPrompt);
				return true; // Message added to stream
			} catch (error) {
				log.warn(
					`Streaming message rejected for ${sessionId}; falling back to resume (${logContext})`,
					{ error: error instanceof Error ? error.message : String(error) },
				);
			}
		}

		// Not streaming (or streaming was rejected) - resume/start session
		log.debug(`Resuming Claude session for ${sessionId} (${logContext})`);

		await this.resumeAgentSession(
			session,
			repository,
			sessionId,
			agentSessionManager,
			promptBody,
			attachmentManifest,
			isNewSession,
			additionalAllowedDirs,
			linearWorkspaceId,
			undefined, // maxTurns
			commentAuthor,
			commentTimestamp,
		);

		return false; // Session was resumed
	}

	/**
	 * Resume or create an Agent session with the given prompt
	 * This is the core logic for handling prompted agent activities
	 * @param session The Cyrus agent session
	 * @param repository The repository configuration
	 * @param sessionId The Linear agent session ID
	 * @param agentSessionManager The agent session manager
	 * @param promptBody The prompt text to send
	 * @param attachmentManifest Optional attachment manifest
	 * @param isNewSession Whether this is a new session
	 */
	async resumeAgentSession(
		session: CyrusAgentSession,
		repository: RepositoryConfig,
		sessionId: string,
		agentSessionManager: AgentSessionManager,
		promptBody: string,
		attachmentManifest: string = "",
		isNewSession: boolean = false,
		additionalAllowedDirectories: string[] = [],
		linearWorkspaceId?: string,
		maxTurns?: number,
		commentAuthor?: string,
		commentTimestamp?: string,
	): Promise<void> {
		const log = this.logger.withContext({ sessionId });
		// Check for existing runner
		const existingRunner = session.agentRunner;

		// If there's an existing running runner that supports streaming, add to it
		if (
			existingRunner?.isRunning() &&
			existingRunner.supportsStreamingInput &&
			existingRunner.addStreamMessage
		) {
			let fullPrompt = promptBody;
			if (attachmentManifest) {
				fullPrompt = `${promptBody}\n\n${attachmentManifest}`;
			}
			// See handlePromptWithStreamingCheck: a steer-only backend can reject
			// the message if the turn just ended. Fall through to a fresh resume
			// turn rather than dropping the comment. No-op for Claude.
			try {
				existingRunner.addStreamMessage(fullPrompt);
				return;
			} catch (error) {
				log.warn(
					`Streaming message rejected for ${sessionId}; falling back to resume`,
					{ error: error instanceof Error ? error.message : String(error) },
				);
			}
		}

		// Stop existing runner if it's not running
		if (existingRunner) {
			existingRunner.stop();
		}

		// Get issueId from issueContext (preferred) or deprecated issueId field
		const issueIdForResume = session.issueContext?.issueId ?? session.issueId;
		if (!issueIdForResume) {
			log.error(`No issue ID found for session ${session.id}`);
			throw new Error(`No issue ID found for session ${session.id}`);
		}

		// Fetch full issue details using workspace ID (from webhook context or repo fallback)
		const resolvedWorkspaceId =
			linearWorkspaceId ?? requireLinearWorkspaceId(repository);
		const fullIssue = await this.fetchFullIssueDetails(
			issueIdForResume,
			resolvedWorkspaceId,
		);
		if (!fullIssue) {
			log.error(`Failed to fetch full issue details for ${issueIdForResume}`);
			throw new Error(
				`Failed to fetch full issue details for ${issueIdForResume}`,
			);
		}

		// Fetch issue labels early to determine runner type
		const labels = await this.fetchIssueLabels(fullIssue);

		// Determine which runner to use based on existing session IDs
		const hasClaudeSession = !isNewSession && Boolean(session.claudeSessionId);
		const hasGeminiSession = !isNewSession && Boolean(session.geminiSessionId);
		const hasCodexSession = !isNewSession && Boolean(session.codexSessionId);
		const hasCursorSession = !isNewSession && Boolean(session.cursorSessionId);
		const hasOpenCodeSession =
			!isNewSession && Boolean(session.opencodeSessionId);
		const needsNewSession =
			isNewSession ||
			(!hasClaudeSession &&
				!hasGeminiSession &&
				!hasCodexSession &&
				!hasCursorSession &&
				!hasOpenCodeSession);

		// Fetch system prompt based on labels
		const sessionMode = session.checkout?.mode;
		const sessionRepos = (session.repositories ?? [])
			.map((ctx) => this.repositories.get(ctx.repositoryId))
			.filter((r): r is RepositoryConfig => Boolean(r));
		const reposForTools = sessionRepos.length > 0 ? sessionRepos : [repository];

		const systemPromptResult = await this.determineSystemPromptFromLabels(
			labels,
			repository,
		);
		const systemPrompt = systemPromptResult?.prompt;
		const promptType = systemPromptResult?.type;

		// Build allowed and disallowed tools lists
		const allowedTools = this.buildAllowedTools(
			reposForTools,
			promptType,
			sessionMode,
		);
		const disallowedTools = this.buildDisallowedTools(
			reposForTools,
			promptType,
			sessionMode,
		);

		// Set up attachments directory
		const attachmentsDir = this.getSessionAttachmentsDir(
			fullIssue.identifier,
			session.sessionKey ?? session.workspace.path,
		);
		await mkdir(attachmentsDir, { recursive: true });

		const allowedDirectories = [
			...new Set([
				attachmentsDir,
				...reposForTools.map((r) => r.repositoryPath),
				...additionalAllowedDirectories,
				...this.gitService.getGitMetadataDirectoriesForWorkspace(
					session.workspace,
				),
			]),
		];

		const resumeSessionId = needsNewSession
			? undefined
			: session.claudeSessionId
				? session.claudeSessionId
				: session.geminiSessionId
					? session.geminiSessionId
					: session.codexSessionId
						? session.codexSessionId
						: session.cursorSessionId
							? session.cursorSessionId
							: session.opencodeSessionId;

		console.log(
			`[resumeAgentSession] needsNewSession=${needsNewSession}, resumeSessionId=${resumeSessionId ?? "none"}`,
		);

		// Create runner configuration
		// buildAgentRunnerConfig determines runner type from labels for new sessions
		// For existing sessions, we still need labels for model override but ignore runner type
		const { config: runnerConfig, runnerType } =
			await this.buildAgentRunnerConfig(
				session,
				repository,
				sessionId,
				systemPrompt,
				allowedTools,
				allowedDirectories,
				disallowedTools,
				resumeSessionId,
				labels, // Always pass labels to preserve model override
				fullIssue.description || undefined, // Description tags can override label selectors
				maxTurns, // Pass maxTurns if specified
				resolvedWorkspaceId,
				this.buildSkillSessionContext(repository, fullIssue, session),
				"linear",
				sessionMode,
			);

		// Create the appropriate runner based on session state
		const runner = this.createRunnerForType(runnerType, runnerConfig);

		// Store runner
		agentSessionManager.addAgentRunner(sessionId, runner);

		// Save state
		await this.savePersistedState();

		// Prepare the full prompt
		const fullPrompt = await this.buildSessionPrompt(
			isNewSession,
			session,
			fullIssue,
			repository,
			promptBody,
			attachmentManifest,
			commentAuthor,
			commentTimestamp,
		);

		const sink = agentSessionManager.getActivitySink(sessionId);
		const commentSink =
			sink instanceof CommentThreadActivitySink ? sink : undefined;
		const shouldPublishWritable = Boolean(
			session.checkout?.mode === "writable" &&
				this.gitHubAppTokenProvider &&
				commentSink,
		);

		// Start session - use streaming mode if supported for ability to add messages later
		try {
			if (shouldPublishWritable && commentSink) {
				commentSink.setDeferResponses(true);
			}
			if (runner.supportsStreamingInput && runner.startStreaming) {
				await runner.startStreaming(fullPrompt);
			} else {
				await runner.start(fullPrompt);
			}
			if (
				shouldPublishWritable &&
				commentSink &&
				session.checkout?.mode === "writable" &&
				this.gitHubAppTokenProvider
			) {
				await agentSessionManager.waitForPendingMessages(sessionId);
				const deferred = commentSink.consumeDeferredResult();
				commentSink.setDeferResponses(false);
				if (deferred.error) {
					throw new Error(deferred.error);
				}
				const published = await publishWritableSessionChanges({
					issue: {
						identifier: fullIssue.identifier,
						title: fullIssue.title,
						url: fullIssue.url,
					},
					repositories: reposForTools,
					workspace: session.workspace,
					checkout: session.checkout,
					tokenProvider: this.gitHubAppTokenProvider,
					existingPrs: session.openedPrs,
					defaultCommitSubject: `Update ${fullIssue.identifier}: ${fullIssue.title}`,
					logger: log,
				});
				this.recordOpenedPrs(session, published.openedPrs);
				const replyBody = formatWritableFollowUpReply(
					deferred.response,
					published,
				);
				if (replyBody) {
					await commentSink.postImmediateResponse(sessionId, replyBody);
				}
			}
		} catch (error) {
			log.error(`Failed to start streaming session for ${sessionId}:`, error);
			if (shouldPublishWritable && commentSink) {
				commentSink.setDeferResponses(false);
				let message = error instanceof Error ? error.message : String(error);
				if (
					error instanceof WritablePublishError &&
					error.unpushedRepos.length > 0
				) {
					message = `${message}\n\nThe unpushed commit is kept on the local branch \`${error.branch}\` in ${error.unpushedRepos.join(", ")}.`;
				}
				await commentSink
					.postImmediateError(sessionId, message)
					.catch(() => {});
			}
			throw error;
		} finally {
			await this.finishSessionRun(sessionId);
		}
	}

	/**
	 * Get the platform type for a workspace's issue tracker.
	 */
	private getRepositoryPlatform(linearWorkspaceId: string): string | undefined {
		try {
			return this.issueTrackers.get(linearWorkspaceId)?.getPlatformType();
		} catch {
			return undefined;
		}
	}

	/**
	 * Fetch complete issue details from Linear API
	 */
	public async fetchFullIssueDetails(
		issueId: string,
		linearWorkspaceId: string,
	): Promise<Issue | null> {
		const issueTracker = this.issueTrackers.get(linearWorkspaceId);
		if (!issueTracker) {
			this.logger.warn(
				`No issue tracker found for workspace ${linearWorkspaceId}`,
			);
			return null;
		}

		try {
			this.logger.debug(`Fetching full issue details for ${issueId}`);
			const fullIssue = await issueTracker.fetchIssue(issueId);
			this.logger.debug(`Successfully fetched issue details for ${issueId}`);

			// Check if issue has a parent
			try {
				const parent = await fullIssue.parent;
				if (parent) {
					this.logger.debug(
						`Issue ${issueId} has parent: ${parent.identifier}`,
					);
				}
			} catch (_error) {
				// Parent field might not exist, ignore error
			}

			return fullIssue;
		} catch (error) {
			this.logger.error(`Failed to fetch issue details for ${issueId}:`, error);
			return null;
		}
	}

	// ========================================================================
	// OAuth Token Refresh
	// ========================================================================

	/**
	 * Build OAuth config for LinearIssueTrackerService.
	 * Uses workspace-level token storage.
	 * Returns undefined if OAuth credentials are not available.
	 */
	private buildOAuthConfig(
		linearWorkspaceId: string,
	): LinearOAuthConfig | undefined {
		const clientId = process.env.LINEAR_CLIENT_ID;
		const clientSecret = process.env.LINEAR_CLIENT_SECRET;

		if (!clientId || !clientSecret) {
			this.logger.warn(
				"LINEAR_CLIENT_ID and LINEAR_CLIENT_SECRET not set, token refresh disabled",
			);
			return undefined;
		}

		const workspaceConfig = this.config.linearWorkspaces?.[linearWorkspaceId];
		if (!workspaceConfig?.linearRefreshToken) {
			this.logger.warn(
				`No refresh token for workspace ${linearWorkspaceId}, token refresh disabled`,
			);
			return undefined;
		}

		// Get workspace name from workspace-level config
		const workspaceName =
			this.config.linearWorkspaces?.[linearWorkspaceId]?.linearWorkspaceName ||
			linearWorkspaceId;

		return {
			clientId,
			clientSecret,
			refreshToken: workspaceConfig.linearRefreshToken,
			workspaceId: linearWorkspaceId,
			onTokenRefresh: async (tokens) => {
				// Update workspace config in memory
				if (this.config.linearWorkspaces?.[linearWorkspaceId]) {
					this.config.linearWorkspaces[linearWorkspaceId].linearToken =
						tokens.accessToken;
					this.config.linearWorkspaces[linearWorkspaceId].linearRefreshToken =
						tokens.refreshToken;
				}

				// Persist tokens to config.json
				await this.saveOAuthTokens({
					linearToken: tokens.accessToken,
					linearRefreshToken: tokens.refreshToken,
					linearWorkspaceId: linearWorkspaceId,
					linearWorkspaceName: workspaceName,
				});
			},
		};
	}

	/**
	 * Save OAuth tokens to config.json (workspace-level storage)
	 */
	private async saveOAuthTokens(tokens: {
		linearToken: string;
		linearRefreshToken?: string;
		linearWorkspaceId: string;
		linearWorkspaceName?: string;
	}): Promise<void> {
		if (!this.configPath) {
			this.logger.warn("No config path set, cannot save OAuth tokens");
			return;
		}

		try {
			const configContent = await readFile(this.configPath, "utf-8");
			const config = JSON.parse(configContent);

			// Ensure linearWorkspaces exists
			if (!config.linearWorkspaces) {
				config.linearWorkspaces = {};
			}

			// Update workspace-level token storage
			config.linearWorkspaces[tokens.linearWorkspaceId] = {
				linearToken: tokens.linearToken,
				...(tokens.linearRefreshToken
					? { linearRefreshToken: tokens.linearRefreshToken }
					: config.linearWorkspaces[tokens.linearWorkspaceId]
								?.linearRefreshToken
						? {
								linearRefreshToken:
									config.linearWorkspaces[tokens.linearWorkspaceId]
										.linearRefreshToken,
							}
						: {}),
				...(tokens.linearWorkspaceName
					? { linearWorkspaceName: tokens.linearWorkspaceName }
					: config.linearWorkspaces[tokens.linearWorkspaceId]
								?.linearWorkspaceName
						? {
								linearWorkspaceName:
									config.linearWorkspaces[tokens.linearWorkspaceId]
										.linearWorkspaceName,
							}
						: {}),
			};

			await writeFile(this.configPath, JSON.stringify(config, null, "\t"));
			this.logger.debug(
				`OAuth tokens saved to config for workspace ${tokens.linearWorkspaceId}`,
			);
		} catch (error) {
			this.logger.error("Failed to save OAuth tokens:", error);
		}
	}
}
