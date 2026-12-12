import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type {
	CyrusAgentSession,
	Issue,
	RepositoryConfig,
	SessionCheckout,
} from "jingbong-core";
import { LinearIssueTrackerService } from "jingbong-linear-event-transport";
import type { CommentThreadOutputShaping } from "../sinks/CommentThreadActivitySink.js";
import {
	buildBuildSkillPrompt,
	inspectReposGitHubMetadata,
} from "../writableSession.js";
import { applyCheckpoint, postOpenQuestions } from "./checkpoint.js";
import {
	formatDiscussion,
	formatIssueThread,
	OPEN_QUESTION_MARKER,
} from "./issueThread.js";
import {
	fetchIssueComments,
	graphql,
	humanReactors,
	isCheckMark,
	isThinking,
	type LinearCommentNode,
} from "./linearApi.js";
import { commentHandle, mentionsHandle, stripMentions } from "./mentions.js";
import { openCodeSessionModel } from "./openCodeModel.js";
import { commentSkillDirs, loadCommentSkill, replyRules } from "./skills.js";
import {
	type CommentModeHost,
	type CommentSessionCreator,
	errorMessage,
	type PromptCommentSessionRequest,
	type RoutedRepositories,
	type SkillRequest,
	type StartCommentSessionRequest,
	workspaceRepos,
} from "./types.js";

const run = promisify(execFile);

/** What comment mode needs from the EdgeWorker beyond CommentModeHost. */
export interface CommentModeSessions {
	getTracker(workspaceId: string): unknown;
	getSession(sessionId: string): CyrusAgentSession | undefined;
	/** Persisted mapping from comment thread rootCommentId to sessionId. */
	getSessionForThread(rootCommentId: string): string | undefined;
	/** True while the session waits for an answer to its own question. */
	awaitingAnswer(sessionId: string): boolean;
	startSession(request: StartCommentSessionRequest): Promise<void>;
	promptSession(request: PromptCommentSessionRequest): Promise<void>;
	/** The issue's repositories by the routing rules, or null when none match. */
	routeRepositories(
		workspaceId: string,
		issue: Issue,
		repos: RepositoryConfig[],
	): Promise<RoutedRepositories | null>;
	/** Makes these the repositories later sessions on the issue use. */
	pinRepositories(issueId: string, repos: RepositoryConfig[]): Promise<void>;
}

interface CommentWebhookData {
	id?: string;
	issueId?: string;
	parentId?: string;
	body?: string;
	userId?: string;
	botActor?: unknown;
	createdAt?: string;
}

interface LinearWebhook {
	type?: string;
	action?: string;
	organizationId?: string;
	createdAt?: string;
	actor?: { id?: string; type?: string; name?: string; email?: string };
	data?: Record<string, unknown>;
	notification?: {
		type?: string;
		commentId?: string;
		reactionEmoji?: string;
	};
}

/**
 * Build the initial prompt for a `mode: readonly` skill (`cp`, `opt`, 🤔),
 * matching the session checkout layout (single-repo worktree vs N-repo
 * subfolders) and embedding the formatted issue thread and optional discussion.
 */
export function buildReadonlySkillPrompt({
	issue,
	skill,
	repos,
	checkout,
	creatorName,
	comments,
	botId,
	commentId,
}: {
	issue: Issue;
	skill: SkillRequest;
	repos: RepositoryConfig[];
	checkout: SessionCheckout;
	creatorName: string | null;
	comments: LinearCommentNode[];
	botId: string | undefined;
	commentId: string;
}): string {
	const thread = formatIssueThread({
		issue,
		creatorName,
		comments,
		botId,
		excludeCommentId: skill.fromReaction ? null : commentId,
	});

	const commitFor = (repo: RepositoryConfig) => {
		const rec = checkout.repos[repo.id];
		const baseBranch = rec?.baseBranch ?? repo.baseBranch ?? "main";
		const sha =
			checkout.mode === "readonly"
				? ((rec as { commit?: string } | undefined)?.commit ?? "unknown")
				: ((rec as { startCommit?: string } | undefined)?.startCommit ??
					"unknown");
		return { baseBranch, sha };
	};

	const checkoutLines =
		repos.length === 1
			? (() => {
					const repo = repos[0]!;
					const { baseBranch, sha } = commitFor(repo);
					return [
						`The current directory holds a read-only checkout of ${repo.name} at ${baseBranch} (commit ${sha}).`,
						"You can read and search files to understand the code. You cannot change anything, so don't try.",
					];
				})()
			: [
					"The current directory holds read-only checkouts of the issue's repositories, one subfolder each:",
					...repos.map((repo) => {
						const { baseBranch, sha } = commitFor(repo);
						return `- ${repo.name}/: ${repo.name} at ${baseBranch} (commit ${sha})`;
					}),
					"You can read and search files to understand the code. You cannot change anything, so don't try. When you name a file, start its path with the repository folder.",
				];

	return [
		`You are Jingbong, running the "${skill.name}" skill on Linear issue ${issue.identifier}.`,
		"",
		...checkoutLines,
		"",
		"Your final message is posted verbatim as a reply on the issue, so it must contain only the skill's output.",
		"",
		replyRules(),
		"",
		`<skill name="${skill.name}">`,
		skill.text,
		"</skill>",
		"",
		"<requester_guidance>",
		skill.args || "(none)",
		"</requester_guidance>",
		"",
		"<issue>",
		thread,
		"</issue>",
		...(skill.discussion
			? [
					"",
					"<discussion>",
					skill.fromReaction
						? "The requester asked for this by reacting to the last comment below, which is a reply in this comment thread. That comment is the focus; the earlier comments in the thread are its context, whoever wrote them."
						: "The requester asked for this from inside the comment thread below. It is the discussion this is about: work out what it is trying to decide. Every comment is context, whoever wrote it; the requester's own request is not shown.",
					"",
					formatDiscussion(comments, skill.discussion, commentId),
					"</discussion>",
				]
			: []),
	].join("\n");
}

/**
 * Comment mode: the bot works like a plain Linear integration instead of a
 * Linear agent. "@handle" in an ordinary comment starts (or continues) work,
 * and answers are posted as replies in that comment's thread.
 *
 * - "@handle <text>" starts or resumes a read-only comment-thread session
 *   whose responses are posted as thread replies via CommentThreadActivitySink.
 * - "@handle <skill> [args]" runs a skill (see skills.ts). Readonly skills
 *   (`cp`, `opt`, 🤔) run as read-only sessions with output shaping in the sink.
 * - A person's ✅ on a cp write-up applies it to the issue; 🤔 on any
 *   comment runs opt with that comment as the question.
 * - Work goes to the repositories the routing rules pick for the issue
 *   (description tag, project, catch-all…). When none match, the bot says so
 *   and holds the request until "@handle repo <name…>" picks them.
 */
export class CommentModeHandler {
	private botIds = new Map<string, string>();
	/** 🤔 runs claimed in this process (Linear can deliver one reaction twice). */
	private optClaimed = new Set<string>();
	/** Requests per issue waiting for "@handle repo" (in memory: lost on restart). */
	private awaitingRepo = new Map<string, (() => Promise<void>)[]>();

	constructor(
		private readonly host: CommentModeHost,
		private readonly sessions: CommentModeSessions,
	) {}

	private get logger() {
		return this.host.logger;
	}

	private linearTracker(workspaceId: string | undefined) {
		if (!workspaceId) return null;
		const tracker = this.sessions.getTracker(workspaceId);
		return tracker instanceof LinearIssueTrackerService ? tracker : null;
	}

	private async botId(
		workspaceId: string,
		tracker: LinearIssueTrackerService,
	): Promise<string | undefined> {
		if (!this.botIds.has(workspaceId)) {
			try {
				const me = await tracker.fetchCurrentUser();
				if (me?.id) this.botIds.set(workspaceId, me.id);
			} catch (error) {
				this.logger.warn(`Could not look up bot user: ${errorMessage(error)}`);
			}
		}
		return this.botIds.get(workspaceId);
	}

	/**
	 * Handles comment-mode webhooks. Returns true when the webhook was a
	 * Comment, Reaction or comment-reaction notification (handled or
	 * deliberately ignored), false when the EdgeWorker should handle it.
	 */
	async handleWebhook(
		raw: unknown,
		repos: RepositoryConfig[],
	): Promise<boolean> {
		const webhook = raw as LinearWebhook;
		if (
			webhook?.type === "AppUserNotification" &&
			webhook.notification?.type === "issueCommentReaction"
		) {
			await this.handleReactionNotification(webhook, repos);
			return true;
		}
		// 🤔 on any comment (reactions on the bot's own comments also arrive as the notification above)
		if (webhook?.type === "Reaction") {
			this.handleReaction(webhook, repos);
			return true;
		}
		if (webhook?.type !== "Comment" || webhook.action !== "create") {
			return false;
		}
		await this.handleComment(webhook, repos);
		return true;
	}

	private async handleReactionNotification(
		webhook: LinearWebhook,
		repos: RepositoryConfig[],
	): Promise<void> {
		const workspaceId = webhook.organizationId!;
		const tracker = this.linearTracker(workspaceId);
		const { commentId, reactionEmoji: emoji = "" } = webhook.notification!;
		if (!tracker || !commentId) return;
		if (isCheckMark(emoji)) {
			await applyCheckpoint({
				tracker,
				commentId,
				botId: await this.botId(workspaceId, tracker),
				logger: this.logger,
			}).catch((error) => {
				this.logger.error(
					`Could not apply checkpoint ${commentId}: ${errorMessage(error)}`,
				);
			});
		} else if (isThinking(emoji)) {
			void this.optFromReaction(tracker, workspaceId, commentId, repos);
		}
	}

	private handleReaction(webhook: LinearWebhook, repos: RepositoryConfig[]) {
		const workspaceId = webhook.organizationId;
		const tracker = this.linearTracker(workspaceId);
		const data = (webhook.data ?? {}) as {
			emoji?: string;
			commentId?: string;
			comment?: { id?: string };
		};
		if (
			!tracker ||
			webhook.action !== "create" ||
			!isThinking(data.emoji ?? "")
		) {
			return;
		}
		const commentId = data.commentId || data.comment?.id;
		if (!commentId) {
			this.logger.warn(
				`🤔 Reaction webhook without a comment id (fields: ${Object.keys(data).join(", ")})`,
			);
			return;
		}
		void this.optFromReaction(tracker, workspaceId!, commentId, repos);
	}

	private async handleComment(
		webhook: LinearWebhook,
		repos: RepositoryConfig[],
	): Promise<void> {
		const data = (webhook.data ?? {}) as CommentWebhookData;
		const workspaceId = webhook.organizationId;
		const tracker = this.linearTracker(workspaceId);
		if (!tracker || !workspaceId || !data.id || !data.issueId) return;
		if (
			data.botActor ||
			(webhook.actor?.type && webhook.actor.type !== "user")
		) {
			return;
		}
		const botId = await this.botId(workspaceId, tracker);
		if (data.userId && data.userId === botId) return;

		const body = data.body || "";
		const rootId = data.parentId || data.id;
		const existingThreadSessionId = this.sessions.getSessionForThread(rootId);
		const awaitingAnswer = existingThreadSessionId
			? this.sessions.awaitingAnswer(existingThreadSessionId)
			: false;
		const mentioned = mentionsHandle(body);
		// every new request needs the mention; only an answer to the bot's own question doesn't
		if (!mentioned && !awaitingAnswer) return;

		let prompt = stripMentions(body);
		const repoCommand =
			mentioned && !awaitingAnswer
				? /^repos?(?:\s+([\s\S]*))?$/i.exec(prompt)
				: null;
		if (repoCommand) {
			await this.chooseRepositories(
				tracker,
				workspaceId,
				data.issueId,
				rootId,
				(repoCommand[1] ?? "").trim(),
				repos,
			);
			return;
		}
		// "@handle <skill> args": a first word naming a skill runs it; anything else is an ordinary prompt
		const skillMatch =
			mentioned && !awaitingAnswer
				? /^([a-z0-9][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i.exec(prompt)
				: null;
		const loaded = skillMatch
			? await loadCommentSkill(
					skillMatch[1]!,
					commentSkillDirs(this.host.jingbongHome),
				)
			: null;
		let skill: SkillRequest | null = null;
		if (loaded) {
			const args = (skillMatch?.[2] ?? "").trim();
			if (loaded.build || loaded.readonly) {
				// "thread-context: yes" skills asked from inside a thread: everything said in it so far is the discussion
				const discussion =
					loaded.readonly && loaded.threadContext && data.parentId
						? {
								rootId: data.parentId,
								until: data.createdAt || new Date().toISOString(),
							}
						: null;
				skill = { ...loaded, args, discussion };
			} else {
				prompt = `Run the "${loaded.name}" skill. Follow its instructions exactly.\n\n<skill name="${loaded.name}">\n${loaded.text}\n</skill>\n\nArguments: ${args || "(none)"}`;
			}
			this.logger.info(
				`Skill "${loaded.name}"${loaded.build ? " (build)" : loaded.readonly ? " (readonly)" : ""} requested in comment ${data.id}`,
			);
		}
		// language and no-status-change rules go with every ordinary prompt except an answer to the bot's own question
		if (!skill && !awaitingAnswer) {
			prompt = `${prompt}\n\n${replyRules({ session: true })}`;
		}

		const issue = await tracker.fetchIssue(data.issueId);
		const continuing =
			!skill &&
			(awaitingAnswer ||
				Boolean(
					existingThreadSessionId &&
						this.sessions.getSession(existingThreadSessionId),
				));
		const sessionId = continuing
			? existingThreadSessionId!
			: skill
				? `skill-${skill.name}-${data.issueId}-${data.id}`
				: `comment-${data.issueId}-${data.id}`;

		this.logger.info(
			`${mentioned ? "Mention" : "Answer"} in comment ${data.id} on ${issue.identifier} -> ${skill ? `skill ${skill.name} (${sessionId})` : `session ${sessionId}`}`,
		);
		tracker
			.getClient()
			.createReaction({ commentId: data.id, emoji: "eyes" })
			.catch((error) => {
				this.logger.debug(
					`Could not react to comment ${data.id}: ${errorMessage(error)}`,
				);
			});

		// a new piece of work needs its repositories; prompts to an existing session keep the session's
		const routed = continuing
			? { repositories: repos }
			: await this.sessions.routeRepositories(workspaceId, issue, repos);
		if (!routed) {
			await this.holdForRepository(
				tracker,
				workspaceId,
				issue,
				rootId,
				repos,
				() => this.handleComment(webhook, repos),
			);
			return;
		}

		const userId = data.userId || webhook.actor?.id;
		let creator: CommentSessionCreator | undefined = webhook.actor?.id
			? {
					id: webhook.actor.id,
					name: webhook.actor.name,
					email: webhook.actor.email,
				}
			: undefined;
		if (userId && !creator?.email) {
			try {
				const user = await tracker.fetchUser(userId);
				creator = { id: user.id, name: user.name, email: user.email };
			} catch {
				// keep whatever the webhook gave us
			}
		}

		if (skill?.build) {
			await this.startBuildSkillSession({
				tracker,
				workspaceId,
				issue,
				commentId: data.id,
				rootId,
				skill,
				routed,
				creator,
				createdAt: data.createdAt,
				existingThreadSessionId,
			});
			return;
		}

		if (skill?.readonly) {
			await this.startReadonlySkillSession({
				tracker,
				workspaceId,
				issue,
				commentId: data.id,
				rootId,
				skill,
				routed,
				botId,
				creator,
				createdAt: data.createdAt,
				existingThreadSessionId,
			});
			return;
		}

		if (continuing) {
			await this.sessions.promptSession({
				sessionId,
				workspaceId,
				issue,
				rootCommentId: rootId,
				commentId: data.id,
				prompt,
				creator,
				createdAt: data.createdAt,
			});
		} else {
			const sessionKey =
				data.id.replace(/[^A-Za-z0-9._-]+/g, "").slice(0, 8) || "session";
			await this.sessions.startSession({
				sessionId,
				sessionKey,
				mode: "readonly",
				workspaceId,
				issue,
				rootCommentId: rootId,
				commentId: data.id,
				prompt,
				repositories: routed.repositories,
				baseBranchOverrides: routed.baseBranchOverrides,
				routingMethod: routed.routingMethod,
				creator,
				createdAt: data.createdAt,
			});
		}
	}

	/**
	 * Start a read-only session for a `mode: readonly` skill (`cp`, `opt`, 🤔)
	 * with per-request session ID, issue-thread prompt assembly, and sink output
	 * shaping (`<<<reply>>>`, `thread: new`, `open-questions: threads`, quote).
	 */
	private async startReadonlySkillSession({
		tracker,
		workspaceId,
		issue,
		commentId,
		rootId,
		skill,
		routed,
		botId,
		creator,
		createdAt,
		existingThreadSessionId,
	}: {
		tracker: LinearIssueTrackerService;
		workspaceId: string;
		issue: Issue;
		commentId: string;
		rootId: string | null;
		skill: SkillRequest;
		routed: RoutedRepositories;
		botId: string | undefined;
		creator?: CommentSessionCreator;
		createdAt?: string;
		existingThreadSessionId?: string;
	}): Promise<void> {
		if (skill.argsRequired && !skill.args && !skill.discussion) {
			await tracker.createComment(issue.id, {
				body: `⚠️ \`${skill.name}\` needs something to work on: add it after the skill name.`,
				parentId: rootId ?? undefined,
			});
			return;
		}

		const safeCommentId =
			commentId.replace(/[^A-Za-z0-9._-]+/g, "").slice(0, 8) || "skill";
		const sessionId = `skill-${skill.name}-${issue.id}-${commentId}`;
		const sessionKey = `${skill.name}-${safeCommentId}`;

		const outputShaping: CommentThreadOutputShaping = {
			splitReplies: true,
			newThread: skill.newThread,
			errorPrefix: `\`${skill.name}\` failed: `,
			errorParentId: rootId ?? undefined,
			...(skill.fromReaction
				? {
						quotedPrefix: `${skill.args
							.split("\n")
							.map((line) => `> ${line}`)
							.join("\n")}\n\n`,
					}
				: {}),
			...(skill.openQuestionThreads
				? {
						openQuestionThreads: {
							postOpenQuestions: async (questions) => {
								const result = await postOpenQuestions({
									tracker,
									issueId: issue.id,
									questions,
									botId,
								});
								this.logger.info(
									`Posted ${result.posted} open question(s) on ${issue.identifier}, resolved ${result.resolved} earlier one(s)`,
								);
								return result;
							},
						},
					}
				: {}),
		};

		try {
			await this.sessions.startSession({
				sessionId,
				sessionKey,
				mode: "readonly",
				workspaceId,
				issue,
				rootCommentId: skill.newThread ? undefined : (rootId ?? undefined),
				commentId,
				prompt: skill.args,
				repositories: routed.repositories,
				baseBranchOverrides: routed.baseBranchOverrides,
				routingMethod: routed.routingMethod,
				creator,
				createdAt,
				bindThread: !skill.newThread && !existingThreadSessionId,
				nudgeOnEmptyResponse: true,
				outputShaping,
				buildInitialPrompt: async (checkout) => {
					const { creatorName, comments } = await fetchIssueComments(
						tracker,
						issue.id,
					);
					return {
						userPrompt: buildReadonlySkillPrompt({
							issue,
							skill,
							repos: routed.repositories,
							checkout,
							creatorName,
							comments,
							botId,
							commentId,
						}),
					};
				},
			});
		} catch (error) {
			this.logger.error(
				`Readonly skill "${skill.name}" failed on ${issue.identifier}: ${errorMessage(error)}`,
			);
		}
	}

	/**
	 * Start an isolated writable session for a `mode: build` skill.
	 * The agent edits and tests inside the writable isolation boundary (bubblewrap,
	 * secrets stripped, no `git push` or `gh`), and Jingbong commits, pushes, and
	 * opens PRs as the GitHub App bot on completion.
	 */
	private async startBuildSkillSession({
		tracker,
		workspaceId,
		issue,
		commentId,
		rootId,
		skill,
		routed,
		creator,
		createdAt,
		existingThreadSessionId,
	}: {
		tracker: LinearIssueTrackerService;
		workspaceId: string;
		issue: Issue;
		commentId: string;
		rootId: string;
		skill: SkillRequest;
		routed: RoutedRepositories;
		creator?: CommentSessionCreator;
		createdAt?: string;
		existingThreadSessionId?: string;
	}): Promise<void> {
		let metadata: Awaited<ReturnType<typeof inspectReposGitHubMetadata>>;
		try {
			const tokenProvider = this.host.gitHubAppTokenProvider();
			if (!tokenProvider) {
				throw new Error(
					"couldn't get a GitHub App token: GITHUB_APP_ID / GITHUB_APP_INSTALLATION_ID are not set",
				);
			}
			if (!process.env.GITHUB_BOT_USERNAME) {
				throw new Error("GITHUB_BOT_USERNAME is not set");
			}

			metadata = await inspectReposGitHubMetadata(
				routed.repositories,
				tokenProvider,
			);
		} catch (error) {
			const message = errorMessage(error);
			this.logger.error(`Build on ${issue.identifier} failed: ${message}`);
			await tracker
				.createComment(issue.id, {
					parentId: rootId,
					body: `⚠️ \`${skill.name}\` failed: ${message.slice(0, 1000)}`,
				})
				.catch(() => {});
			return;
		}

		const safeCommentId =
			commentId.replace(/[^A-Za-z0-9._-]+/g, "").slice(0, 8) || "build";
		const sessionId = `skill-${skill.name}-${issue.id}-${commentId}`;
		const sessionKey = `${skill.name}-${safeCommentId}`;

		try {
			await this.sessions.startSession({
				sessionId,
				sessionKey,
				mode: "writable",
				workspaceId,
				issue,
				rootCommentId: rootId,
				commentId,
				prompt: skill.args,
				repositories: routed.repositories,
				baseBranchOverrides: routed.baseBranchOverrides,
				routingMethod: routed.routingMethod,
				creator,
				createdAt,
				bindThread: !existingThreadSessionId,
				writableProfile: "build",
				writableRepoMetadata: metadata,
				outputShaping: {
					errorPrefix: `\`${skill.name}\` failed: `,
					errorParentId: rootId,
				},
				onCheckoutReady: async (checkout) => {
					if (checkout.mode !== "writable") return;
					const firstRec = checkout.repos[routed.repositories[0]!.id];
					const branch = firstRec?.branch ?? "unknown";
					const commits = routed.repositories
						.map((repo) => {
							const rec = checkout.repos[repo.id];
							return `${repo.name} \`${(rec?.startCommit ?? "unknown").slice(0, 7)}\` (${rec?.baseBranch ?? repo.baseBranch ?? "main"})`;
						})
						.join(", ");
					this.logger.info(
						`Build on ${issue.identifier}: branch ${branch} at ${commits.replaceAll("`", "")}`,
					);
					await tracker.createComment(issue.id, {
						parentId: rootId,
						body: `🔨 Building on \`${branch}\` from ${commits}.`,
					});
				},
				buildInitialPrompt: async (checkout) => ({
					userPrompt: buildBuildSkillPrompt({
						issue,
						skill,
						repos: routed.repositories,
						checkout,
						metadata,
					}),
				}),
			});
		} catch (error) {
			this.logger.error(
				`Build on ${issue.identifier} failed: ${errorMessage(error)}`,
			);
		}
	}

	/**
	 * A person's 🤔 on any comment runs the opt skill with that comment's text
	 * as the question, once per comment: `<jingbongHome>/state/opt-reactions.json`
	 * remembers which comments already ran (delete an entry to allow a rerun).
	 */
	private async optFromReaction(
		tracker: LinearIssueTrackerService,
		workspaceId: string,
		commentId: string,
		repos: RepositoryConfig[],
	): Promise<void> {
		// the bot's own comments arrive as both a Reaction webhook and a notification; claim before any await
		if (this.optClaimed.has(commentId)) return;
		this.optClaimed.add(commentId);
		try {
			const ledger = join(
				this.host.jingbongHome,
				"state",
				"opt-reactions.json",
			);
			let done: Record<string, string> = {};
			try {
				done = JSON.parse(await readFile(ledger, "utf8"));
			} catch {
				// first run
			}
			if (done[commentId]) {
				this.logger.info(
					`🤔 on comment ${commentId}: opt already ran for it at ${done[commentId]}`,
				);
				return;
			}
			const { comment: c } = await graphql<{
				comment: (LinearCommentNode & { issue: { id: string } | null }) | null;
			}>(
				tracker,
				`query ($id: String!) {
					comment(id: $id) {
						id body createdAt
						parent { id }
						issue { id }
						reactions { emoji user { name app } }
					}
				}`,
				{ id: commentId },
			);
			const thinkers = c ? humanReactors(c, isThinking) : [];
			// a comment's first line may be a reply header or the open-question marker
			const question = (c?.body || "")
				.replace(/^commits? [^\n]*· session `[^\n]*\n+/, "")
				.replace(
					new RegExp(
						`^${OPEN_QUESTION_MARKER.replace(/\*/g, "\\*")}[^\\n]*\\n+`,
					),
					"",
				)
				.trim();
			if (!c?.issue || thinkers.length === 0 || !question) {
				this.optClaimed.delete(commentId);
				return;
			}
			const skill = await loadCommentSkill(
				"opt",
				commentSkillDirs(this.host.jingbongHome),
			);
			if (!skill?.readonly) {
				this.logger.warn("🤔 ignored: no readonly opt skill");
				this.optClaimed.delete(commentId);
				return;
			}
			const issue = await tracker.fetchIssue(c.issue.id);
			const routed = await this.sessions.routeRepositories(
				workspaceId,
				issue,
				repos,
			);
			if (!routed) {
				this.optClaimed.delete(commentId);
				await this.holdForRepository(
					tracker,
					workspaceId,
					issue,
					c.parent?.id ?? c.id,
					repos,
					() => this.optFromReaction(tracker, workspaceId, commentId, repos),
				);
				return;
			}
			done[commentId] = new Date().toISOString();
			await mkdir(dirname(ledger), { recursive: true });
			await writeFile(ledger, JSON.stringify(done, null, 2));
			this.logger.info(
				`🤔 by ${thinkers.join(", ")} on comment ${commentId} (${issue.identifier}): running opt`,
			);
			// a reply in a thread: the thread up to and including it is the discussion; the reply stays the focus
			const discussion =
				skill.threadContext && c.parent
					? { rootId: c.parent.id, until: c.createdAt }
					: null;
			await this.startReadonlySkillSession({
				tracker,
				workspaceId,
				issue,
				commentId,
				rootId: null,
				skill: { ...skill, args: question, fromReaction: true, discussion },
				routed,
				botId: await this.botId(workspaceId, tracker),
			});
		} catch (error) {
			this.logger.error(
				`🤔 on comment ${commentId} failed: ${error instanceof Error ? error.stack : String(error)}`,
			);
		}
	}

	/**
	 * Nothing routes the issue to a repository: says so in the thread and keeps
	 * the request, which runs once "@handle repo <name…>" picks the repositories.
	 */
	private async holdForRepository(
		tracker: LinearIssueTrackerService,
		workspaceId: string,
		issue: Issue,
		rootId: string,
		repos: RepositoryConfig[],
		retry: () => Promise<void>,
	): Promise<void> {
		this.awaitingRepo.set(issue.id, [
			...(this.awaitingRepo.get(issue.id) ?? []),
			retry,
		]);
		const project = await issue.project;
		const why = project?.name
			? `its project **${project.name}** isn't mapped to a repository`
			: "it has no project that maps to a repository";
		this.logger.info(
			`No repository for ${issue.identifier} (project: ${project?.name ?? "none"}); holding the request`,
		);
		await tracker.createComment(issue.id, {
			parentId: rootId,
			body: [
				`🤷 I don't know which repository ${issue.identifier} belongs to: ${why}.`,
				"",
				`Reply \`@${commentHandle()} repo <name>\` (several: \`@${commentHandle()} repo <name> <name>\`) and I'll carry on with this request. Repositories: ${repoList(workspaceRepos(repos, workspaceId))}.`,
			].join("\n"),
		});
	}

	/**
	 * "@handle repo <name…>": tags the issue description with [repo=…] (the
	 * routing rule that beats every other), pins the repositories for later
	 * sessions and runs the requests that were waiting for them.
	 * "@handle repo" alone says which repositories the issue uses.
	 */
	private async chooseRepositories(
		tracker: LinearIssueTrackerService,
		workspaceId: string,
		issueId: string,
		rootId: string,
		args: string,
		repos: RepositoryConfig[],
	): Promise<void> {
		const reply = (body: string) =>
			tracker.createComment(issueId, { body, parentId: rootId });
		const available = workspaceRepos(repos, workspaceId);
		const issue = await tracker.fetchIssue(issueId);
		const names = args.split(/[\s,]+/).filter(Boolean);
		if (names.length === 0) {
			const current = await this.sessions.routeRepositories(
				workspaceId,
				issue,
				repos,
			);
			await reply(
				current
					? `${issue.identifier} uses ${repoList(current.repositories)}. To change it: \`@${commentHandle()} repo <name>\`. Repositories: ${repoList(available)}.`
					: `${issue.identifier} has no repository yet. Choose one with \`@${commentHandle()} repo <name>\`. Repositories: ${repoList(available)}.`,
			);
			return;
		}
		const chosen: RepositoryConfig[] = [];
		const unknown: string[] = [];
		for (const name of names) {
			const wanted = name.toLowerCase().replace(/\.git$/, "");
			const repo = available.find(
				(r) =>
					r.name.toLowerCase() === wanted ||
					r.githubUrl?.toLowerCase().endsWith(`/${wanted}`),
			);
			if (!repo) unknown.push(name);
			else if (!chosen.includes(repo)) chosen.push(repo);
		}
		if (unknown.length > 0) {
			await reply(
				`⚠️ No repository called ${unknown.map((n) => `\`${n}\``).join(", ")} in this workspace. Repositories: ${repoList(available)}.`,
			);
			return;
		}
		const description =
			`${stripRepoTags(issue.description || "")}\n\n${chosen.map((r) => `[repo=${r.name}]`).join(" ")}`.trim();
		await tracker.updateIssue(issueId, { description });
		await this.sessions.pinRepositories(issueId, chosen);
		this.logger.info(
			`${issue.identifier} routed to ${chosen.map((r) => r.name).join(", ")} by a repo command`,
		);
		const waiting = this.awaitingRepo.get(issueId) ?? [];
		this.awaitingRepo.delete(issueId);
		await reply(
			`📌 ${issue.identifier} now uses ${repoList(chosen)} (tagged in the description).${waiting.length > 0 ? ` Carrying on with ${waiting.length === 1 ? "the waiting request" : `the ${waiting.length} waiting requests`}.` : ""}`,
		);
		for (const retry of waiting) {
			await retry().catch((error) => {
				this.logger.error(
					`Waiting request on ${issue.identifier} failed: ${errorMessage(error)}`,
				);
			});
		}
	}

	/** "commit · session · model" line put at the top of every session reply. */
	async commentHeader(sessionId: string): Promise<string> {
		const session = this.sessions.getSession(sessionId);
		const cwd = session?.workspace?.path;
		const repoPathsMap = session?.workspace?.repoPaths ?? {};
		const commitOf = async (dir: string) => {
			try {
				let commit = (
					await run("git", ["-C", dir, "rev-parse", "--short", "HEAD"])
				).stdout.trim();
				const dirty = (
					await run("git", ["-C", dir, "status", "--porcelain"])
				).stdout.trim();
				if (dirty) commit += "-dirty";
				return commit;
			} catch {
				return "unknown";
			}
		};
		let commits = "commit `unknown`";
		if (session?.checkout?.mode === "readonly") {
			const entries = Object.entries(session.checkout.repos);
			if (entries.length > 1) {
				commits = `commits ${entries
					.map(
						([repoId, rec]) =>
							`${basename(repoPathsMap[repoId] ?? repoId)} \`${rec.commit.slice(0, 7)}\``,
					)
					.join(", ")}`;
			} else if (entries.length === 1) {
				commits = `commit \`${entries[0]![1].commit.slice(0, 7)}\``;
			}
		} else if (session?.checkout?.mode === "writable") {
			const entries = Object.entries(session.checkout.repos);
			if (entries.length > 1) {
				const each = await Promise.all(
					entries.map(async ([repoId, rec]) => {
						const dir = repoPathsMap[repoId];
						const sha =
							dir && existsSync(dir)
								? await commitOf(dir)
								: rec.startCommit.slice(0, 7);
						return `${basename(dir ?? repoId)} \`${sha}\``;
					}),
				);
				commits = `commits ${each.join(", ")}`;
			} else if (entries.length === 1) {
				const [repoId, rec] = entries[0]!;
				const dir = repoPathsMap[repoId] ?? cwd;
				const sha =
					dir && existsSync(dir)
						? await commitOf(dir)
						: rec.startCommit.slice(0, 7);
				commits = `commit \`${sha}\``;
			}
		} else {
			// Legacy sessions without SessionCheckout
			const repoPaths = Object.values(repoPathsMap);
			if (repoPaths.length > 1) {
				const each = await Promise.all(
					repoPaths.map(
						async (dir) => `${basename(dir)} \`${await commitOf(dir)}\``,
					),
				);
				commits = `commits ${each.join(", ")}`;
			} else if (repoPaths[0] || cwd) {
				commits = `commit \`${await commitOf((repoPaths[0] || cwd)!)}\``;
			}
		}
		const runnerSessionId =
			session?.opencodeSessionId ||
			session?.claudeSessionId ||
			session?.geminiSessionId ||
			session?.codexSessionId ||
			sessionId;
		const existingCwd = cwd && existsSync(cwd) ? cwd : undefined;
		const model =
			(await openCodeSessionModel(
				session?.opencodeSessionId,
				existingCwd,
			).catch((error) => {
				this.logger.warn(
					`Could not read model from OpenCode session ${session?.opencodeSessionId}: ${errorMessage(error)}`,
				);
				return null;
			})) ||
			(session?.metadata as { model?: string } | undefined)?.model ||
			"unknown";
		return `${commits} · session \`${runnerSessionId}\` · model \`${model}\``;
	}
}

function repoList(repos: RepositoryConfig[]): string {
	return repos.map((r) => `\`${r.name}\``).join(", ") || "(none configured)";
}

/** The description without [repo=…] / repo=… routing tags (see RepositoryRouter.parseRepoTagsFromDescription). */
export function stripRepoTags(description: string): string {
	return description
		.replace(/\\?\[repo=[a-zA-Z0-9_\-/.#]+\\?\]/g, "")
		.replace(/(^|[ \t])repos?=[a-zA-Z0-9_\-/.#,]+/gm, "$1")
		.replace(/[ \t]+$/gm, "")
		.trim();
}
