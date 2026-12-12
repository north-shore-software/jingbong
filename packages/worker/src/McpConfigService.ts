import type { LinearClient } from "@linear/sdk";
import type { McpServerConfig } from "jingbong-claude-runner";
import {
	createJingbongToolsServer,
	type JingbongToolsOptions,
} from "jingbong-mcp-tools";
import type { IIssueTrackerService, RepositoryConfig } from "jingbong-shared";

type JingbongToolsMcpContextEntry = {
	contextId: string;
	linearToken: string;
	linearClient: LinearClient;
	prebuiltServer?: ReturnType<typeof createJingbongToolsServer>;
	createdAt: number;
};

/**
 * Dependencies injected into McpConfigService from the EdgeWorker.
 */
export interface McpConfigServiceDeps {
	/** Retrieve the stored Linear API token for a workspace */
	getLinearTokenForWorkspace: (workspaceId: string) => string | null;
	/** Retrieve the issue tracker service for a workspace (must expose getClient()) */
	getIssueTracker: (
		workspaceId: string,
	) => (IIssueTrackerService & { getClient?: () => LinearClient }) | undefined;
	/** Get the HTTP URL where the jingbong-tools MCP endpoint is registered */
	getJingbongToolsMcpUrl: () => string;
	/** Factory that creates JingbongToolsOptions */
	createJingbongToolsOptions: () => JingbongToolsOptions;
}

/**
 * Single source of truth for MCP server configuration assembly.
 *
 * Handles:
 * - Building inline MCP server configs (Linear, jingbong-tools)
 * - Merging file-based MCP config paths from repositories
 * - jingbong-tools MCP context lifecycle management
 */
export class McpConfigService {
	private deps: McpConfigServiceDeps;
	private contexts = new Map<string, JingbongToolsMcpContextEntry>();

	constructor(deps: McpConfigServiceDeps) {
		this.deps = deps;
	}

	/**
	 * Build MCP configuration with automatic Linear server injection and jingbong-tools over Fastify MCP.
	 * Workspace-level servers (Linear, jingbong-tools) are configured once using workspace-level token.
	 *
	 * @param repoId - Repository ID for MCP context scoping
	 * @param linearWorkspaceId - Linear workspace ID (from webhook.organizationId or repo config)
	 * @param sessionId - Optional session ID for jingbong-tools context scoping
	 */
	buildMcpConfig(
		repoId: string,
		linearWorkspaceId: string,
		sessionId?: string,
	): Record<string, McpServerConfig> {
		const contextId = this.buildContextId(repoId, sessionId);

		// Prebuild one SDK server for this context so wiring remains deterministic.
		const linearToken = this.deps.getLinearTokenForWorkspace(linearWorkspaceId);
		const issueTracker = this.deps.getIssueTracker(linearWorkspaceId);
		if (!linearToken || !issueTracker?.getClient) {
			return {};
		}
		const linearClient = issueTracker.getClient();
		const prebuiltServer = createJingbongToolsServer(
			linearClient,
			this.deps.createJingbongToolsOptions(),
		);

		this.contexts.set(contextId, {
			contextId,
			linearToken,
			linearClient,
			prebuiltServer,
			createdAt: Date.now(),
		});
		this.pruneContexts();

		const jingbongToolsAuthorizationHeader = this.getAuthorizationHeaderValue();

		// Workspace-level MCP servers — configured once regardless of repo count
		// https://linear.app/docs/mcp
		const mcpConfig: Record<string, McpServerConfig> = {
			linear: {
				type: "http",
				url: "https://mcp.linear.app/mcp",
				headers: {
					Authorization: `Bearer ${linearToken}`,
				},
			},
			"jingbong-tools": {
				type: "http",
				url: this.deps.getJingbongToolsMcpUrl(),
				headers: {
					"x-jingbong-mcp-context-id": contextId,
					...(jingbongToolsAuthorizationHeader
						? {
								Authorization: jingbongToolsAuthorizationHeader,
							}
						: {}),
				},
			},
		};

		return mcpConfig;
	}

	/**
	 * Merge mcpConfigPath from multiple repositories into a single list.
	 * For same-name .mcp.json servers across repos, last wins (handled by Claude's merge behavior).
	 */
	buildMergedMcpConfigPath(
		repositories: RepositoryConfig | RepositoryConfig[],
	): string | string[] | undefined {
		const repoArray = Array.isArray(repositories)
			? repositories
			: [repositories];

		if (repoArray.length === 1) {
			return repoArray[0]!.mcpConfigPath;
		}

		// Collect all mcpConfigPaths from each repo into a flat list
		const allPaths: string[] = [];
		for (const repo of repoArray) {
			if (!repo.mcpConfigPath) continue;
			if (Array.isArray(repo.mcpConfigPath)) {
				allPaths.push(...repo.mcpConfigPath);
			} else {
				allPaths.push(repo.mcpConfigPath);
			}
		}

		if (allPaths.length === 0) return undefined;
		if (allPaths.length === 1) return allPaths[0];
		return allPaths;
	}

	/**
	 * Look up a stored jingbong-tools MCP context by its ID.
	 * Used by the MCP endpoint handler to retrieve prebuilt servers.
	 */
	getContext(contextId: string): JingbongToolsMcpContextEntry | undefined {
		return this.contexts.get(contextId);
	}

	/**
	 * Clear the prebuilt server from a context entry (after first use).
	 */
	clearPrebuiltServer(contextId: string): void {
		const context = this.contexts.get(contextId);
		if (context) {
			context.prebuiltServer = undefined;
		}
	}

	/**
	 * Clear all stored contexts. Used during shutdown.
	 */
	clearAllContexts(): void {
		this.contexts.clear();
	}

	/**
	 * Get the authorization header value for jingbong-tools MCP requests.
	 */
	getAuthorizationHeaderValue(): string | undefined {
		const apiKey = process.env.JINGBONG_API_KEY?.trim();
		if (!apiKey) {
			return undefined;
		}
		return `Bearer ${apiKey}`;
	}

	/**
	 * Validate an incoming authorization header against the expected value.
	 */
	isAuthorizationValid(rawAuthorizationHeader: unknown): boolean {
		const expectedHeader = this.getAuthorizationHeaderValue();
		if (!expectedHeader) {
			return true;
		}

		const authorizationHeader = Array.isArray(rawAuthorizationHeader)
			? rawAuthorizationHeader[0]
			: rawAuthorizationHeader;

		return authorizationHeader === expectedHeader;
	}

	private buildContextId(repoId: string, parentSessionId?: string): string {
		if (parentSessionId) {
			return `${repoId}:${parentSessionId}`;
		}

		return `${repoId}:anon:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
	}

	private pruneContexts(maxEntries: number = 500): void {
		if (this.contexts.size <= maxEntries) {
			return;
		}

		const entriesByAge = Array.from(this.contexts.entries()).sort(
			(a, b) => a[1].createdAt - b[1].createdAt,
		);

		const pruneCount = this.contexts.size - maxEntries;
		for (let i = 0; i < pruneCount; i++) {
			const entry = entriesByAge[i];
			if (!entry) {
				break;
			}
			const [contextId] = entry;
			this.contexts.delete(contextId);
		}
	}
}
