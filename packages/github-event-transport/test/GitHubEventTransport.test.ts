import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubEventTransport } from "../src/GitHubEventTransport.js";
import type { GitHubEventTransportConfig } from "../src/types.js";
import {
	issueCommentPayload,
	prReviewCommentPayload,
	prReviewPayload,
} from "./fixtures.js";

function createMockFastify() {
	const routes: Record<
		string,
		(request: unknown, reply: unknown) => Promise<void>
	> = {};
	return {
		post: vi.fn((path: string, ...args: unknown[]) => {
			const handler =
				args.length === 1
					? (args[0] as (request: unknown, reply: unknown) => Promise<void>)
					: (args[1] as (request: unknown, reply: unknown) => Promise<void>);
			routes[path] = handler;
		}),
		routes,
	};
}

function createSignedRequest(
	body: unknown,
	secret: string,
	headers: Record<string, string> = {},
	ip: string = "127.0.0.1",
) {
	const rawBody = JSON.stringify(body);
	const signature = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
	return {
		body,
		rawBody,
		headers: {
			"x-hub-signature-256": signature,
			...headers,
		},
		ip,
	};
}

function createMockRequest(
	body: unknown,
	headers: Record<string, string> = {},
	ip: string = "127.0.0.1",
) {
	const rawBody = JSON.stringify(body);
	return {
		body,
		rawBody,
		headers,
		ip,
	};
}

function createMockReply() {
	return {
		code: vi.fn().mockReturnThis(),
		send: vi.fn().mockReturnThis(),
	};
}

describe("GitHubEventTransport", () => {
	let mockFastify: ReturnType<typeof createMockFastify>;
	const testSecret = "test-webhook-secret-123";

	beforeEach(() => {
		vi.clearAllMocks();
		mockFastify = createMockFastify();
		delete process.env.GITHUB_WEBHOOK_SECRET;
	});

	afterEach(() => {
		vi.restoreAllMocks();
		delete process.env.GITHUB_WEBHOOK_SECRET;
	});

	describe("register", () => {
		it("registers POST /github-webhook endpoint", () => {
			const config: GitHubEventTransportConfig = {
				fastifyServer:
					mockFastify as unknown as GitHubEventTransportConfig["fastifyServer"],
				secret: testSecret,
			};

			const transport = new GitHubEventTransport(config);
			transport.register();

			expect(mockFastify.post).toHaveBeenCalledWith(
				"/github-webhook",
				expect.any(Object),
				expect.any(Function),
			);
		});
	});

	describe("signature verification", () => {
		let transport: GitHubEventTransport;

		beforeEach(() => {
			const config: GitHubEventTransportConfig = {
				fastifyServer:
					mockFastify as unknown as GitHubEventTransportConfig["fastifyServer"],
				secret: testSecret,
			};
			transport = new GitHubEventTransport(config);
			transport.register();
		});

		it("accepts valid HMAC-SHA256 signature and emits event", async () => {
			const eventListener = vi.fn();
			transport.on("event", eventListener);

			const request = createSignedRequest(issueCommentPayload, testSecret, {
				"x-github-event": "issue_comment",
				"x-github-delivery": "delivery-456",
			});
			const reply = createMockReply();

			const handler = mockFastify.routes["/github-webhook"]!;
			await handler(request, reply);

			expect(reply.code).toHaveBeenCalledWith(200);
			expect(reply.send).toHaveBeenCalledWith({ success: true });
			expect(eventListener).toHaveBeenCalledWith(
				expect.objectContaining({
					eventType: "issue_comment",
					deliveryId: "delivery-456",
				}),
			);
		});

		it("rejects missing x-hub-signature-256 header", async () => {
			const request = createMockRequest(issueCommentPayload, {
				"x-github-event": "issue_comment",
				"x-github-delivery": "delivery-456",
			});
			const reply = createMockReply();

			const handler = mockFastify.routes["/github-webhook"]!;
			await handler(request, reply);

			expect(reply.code).toHaveBeenCalledWith(401);
			expect(reply.send).toHaveBeenCalledWith({
				error: "Missing x-hub-signature-256 header",
			});
		});

		it("rejects invalid signature", async () => {
			const request = createMockRequest(issueCommentPayload, {
				"x-hub-signature-256": "sha256=invalid_signature_here",
				"x-github-event": "issue_comment",
				"x-github-delivery": "delivery-456",
			});
			const reply = createMockReply();

			const handler = mockFastify.routes["/github-webhook"]!;
			await handler(request, reply);

			expect(reply.code).toHaveBeenCalledWith(401);
			expect(reply.send).toHaveBeenCalledWith({
				error: "Invalid webhook signature",
			});
		});

		it("rejects when webhook secret is not configured", async () => {
			const unconfiguredFastify = createMockFastify();
			const unconfiguredTransport = new GitHubEventTransport({
				fastifyServer:
					unconfiguredFastify as unknown as GitHubEventTransportConfig["fastifyServer"],
				secret: "",
			});
			unconfiguredTransport.register();

			const request = createSignedRequest(issueCommentPayload, testSecret, {
				"x-github-event": "issue_comment",
				"x-github-delivery": "delivery-no-secret",
			});
			const reply = createMockReply();

			const handler = unconfiguredFastify.routes["/github-webhook"]!;
			await handler(request, reply);

			expect(reply.code).toHaveBeenCalledWith(401);
			expect(reply.send).toHaveBeenCalledWith({
				error: "GitHub webhook secret not configured",
			});
		});

		it("picks up GITHUB_WEBHOOK_SECRET from env when config secret is empty", async () => {
			const runtimeSecret = "runtime-github-webhook-secret";
			const envFastify = createMockFastify();
			const envTransport = new GitHubEventTransport({
				fastifyServer:
					envFastify as unknown as GitHubEventTransportConfig["fastifyServer"],
				secret: "",
			});
			const eventListener = vi.fn();
			envTransport.on("event", eventListener);
			envTransport.register();

			process.env.GITHUB_WEBHOOK_SECRET = runtimeSecret;

			const request = createSignedRequest(issueCommentPayload, runtimeSecret, {
				"x-github-event": "issue_comment",
				"x-github-delivery": "delivery-runtime-001",
			});
			const reply = createMockReply();

			const handler = envFastify.routes["/github-webhook"]!;
			await handler(request, reply);

			expect(reply.code).toHaveBeenCalledWith(200);
			expect(eventListener).toHaveBeenCalledWith(
				expect.objectContaining({
					eventType: "issue_comment",
					deliveryId: "delivery-runtime-001",
				}),
			);
		});
	});

	describe("event filtering", () => {
		let transport: GitHubEventTransport;

		beforeEach(() => {
			const config: GitHubEventTransportConfig = {
				fastifyServer:
					mockFastify as unknown as GitHubEventTransportConfig["fastifyServer"],
				secret: testSecret,
			};
			transport = new GitHubEventTransport(config);
			transport.register();
		});

		it("ignores unsupported event types", async () => {
			const eventListener = vi.fn();
			transport.on("event", eventListener);

			const request = createSignedRequest({ action: "created" }, testSecret, {
				"x-github-event": "deployment",
				"x-github-delivery": "delivery-789",
			});
			const reply = createMockReply();

			const handler = mockFastify.routes["/github-webhook"]!;
			await handler(request, reply);

			expect(reply.code).toHaveBeenCalledWith(200);
			expect(reply.send).toHaveBeenCalledWith({
				success: true,
				ignored: true,
			});
			expect(eventListener).not.toHaveBeenCalled();
		});

		it("rejects events without x-github-event header", async () => {
			const request = createSignedRequest(issueCommentPayload, testSecret, {
				"x-github-delivery": "delivery-789",
			});
			const reply = createMockReply();

			const handler = mockFastify.routes["/github-webhook"]!;
			await handler(request, reply);

			expect(reply.code).toHaveBeenCalledWith(400);
			expect(reply.send).toHaveBeenCalledWith({
				error: "Missing x-github-event header",
			});
		});

		it("ignores non-created actions (edited, deleted)", async () => {
			const eventListener = vi.fn();
			transport.on("event", eventListener);

			const editedPayload = {
				...issueCommentPayload,
				action: "edited" as const,
			};

			const request = createSignedRequest(editedPayload, testSecret, {
				"x-github-event": "issue_comment",
				"x-github-delivery": "delivery-789",
			});
			const reply = createMockReply();

			const handler = mockFastify.routes["/github-webhook"]!;
			await handler(request, reply);

			expect(reply.code).toHaveBeenCalledWith(200);
			expect(reply.send).toHaveBeenCalledWith({
				success: true,
				ignored: true,
			});
			expect(eventListener).not.toHaveBeenCalled();
		});

		it("processes pull_request_review_comment events", async () => {
			const eventListener = vi.fn();
			transport.on("event", eventListener);

			const request = createSignedRequest(prReviewCommentPayload, testSecret, {
				"x-github-event": "pull_request_review_comment",
				"x-github-delivery": "delivery-pr-001",
			});
			const reply = createMockReply();

			const handler = mockFastify.routes["/github-webhook"]!;
			await handler(request, reply);

			expect(reply.code).toHaveBeenCalledWith(200);
			expect(eventListener).toHaveBeenCalledWith(
				expect.objectContaining({
					eventType: "pull_request_review_comment",
					deliveryId: "delivery-pr-001",
					payload: prReviewCommentPayload,
				}),
			);
		});

		it("processes pull_request_review events with submitted action", async () => {
			const eventListener = vi.fn();
			transport.on("event", eventListener);

			const request = createSignedRequest(prReviewPayload, testSecret, {
				"x-github-event": "pull_request_review",
				"x-github-delivery": "delivery-pr-review-001",
			});
			const reply = createMockReply();

			const handler = mockFastify.routes["/github-webhook"]!;
			await handler(request, reply);

			expect(reply.code).toHaveBeenCalledWith(200);
			expect(eventListener).toHaveBeenCalledWith(
				expect.objectContaining({
					eventType: "pull_request_review",
					deliveryId: "delivery-pr-review-001",
					payload: prReviewPayload,
				}),
			);
		});

		it("ignores pull_request_review events with edited action", async () => {
			const eventListener = vi.fn();
			transport.on("event", eventListener);

			const editedReviewPayload = {
				...prReviewPayload,
				action: "edited" as const,
			};

			const request = createSignedRequest(editedReviewPayload, testSecret, {
				"x-github-event": "pull_request_review",
				"x-github-delivery": "delivery-pr-review-002",
			});
			const reply = createMockReply();

			const handler = mockFastify.routes["/github-webhook"]!;
			await handler(request, reply);

			expect(reply.code).toHaveBeenCalledWith(200);
			expect(reply.send).toHaveBeenCalledWith({
				success: true,
				ignored: true,
			});
			expect(eventListener).not.toHaveBeenCalled();
		});

		it("ignores pull_request_review events with dismissed action", async () => {
			const eventListener = vi.fn();
			transport.on("event", eventListener);

			const dismissedReviewPayload = {
				...prReviewPayload,
				action: "dismissed" as const,
			};

			const request = createSignedRequest(dismissedReviewPayload, testSecret, {
				"x-github-event": "pull_request_review",
				"x-github-delivery": "delivery-pr-review-003",
			});
			const reply = createMockReply();

			const handler = mockFastify.routes["/github-webhook"]!;
			await handler(request, reply);

			expect(reply.code).toHaveBeenCalledWith(200);
			expect(reply.send).toHaveBeenCalledWith({
				success: true,
				ignored: true,
			});
			expect(eventListener).not.toHaveBeenCalled();
		});
	});

	describe("error handling", () => {
		it("emits error and returns 500 for unexpected errors in outer handler", async () => {
			const config: GitHubEventTransportConfig = {
				fastifyServer:
					mockFastify as unknown as GitHubEventTransportConfig["fastifyServer"],
				secret: testSecret,
			};
			const transport = new GitHubEventTransport(config);
			transport.register();

			const errorListener = vi.fn();
			transport.on("error", errorListener);

			const request = {
				body: issueCommentPayload,
				get headers() {
					throw new Error("Unexpected headers access error");
				},
			};
			const reply = createMockReply();

			const handler = mockFastify.routes["/github-webhook"]!;
			await handler(request, reply);

			expect(reply.code).toHaveBeenCalledWith(500);
			expect(reply.send).toHaveBeenCalledWith({
				error: "Internal server error",
			});
			expect(errorListener).toHaveBeenCalledWith(expect.any(Error));
		});
	});

	describe("IP allowlist validation", () => {
		it("rejects webhook from unauthorized IP when allowlist is configured", async () => {
			const secret = "test-github-webhook-secret";
			const config: GitHubEventTransportConfig = {
				fastifyServer:
					mockFastify as unknown as GitHubEventTransportConfig["fastifyServer"],
				secret,
				ipAllowlist: ["10.0.0.1", "10.0.0.2"],
			};

			const transport = new GitHubEventTransport(config);
			transport.register();

			const request = createSignedRequest(
				issueCommentPayload,
				secret,
				{
					"x-github-event": "issue_comment",
					"x-github-delivery": "delivery-ip-test",
				},
				"192.168.1.100",
			);
			const reply = createMockReply();

			const handler = mockFastify.routes["/github-webhook"]!;
			await handler(request, reply);

			expect(reply.code).toHaveBeenCalledWith(403);
			expect(reply.send).toHaveBeenCalledWith({
				error: "Forbidden: unauthorized source IP",
			});
		});

		it("accepts webhook from authorized IP when allowlist is configured", async () => {
			const secret = "test-github-webhook-secret";
			const config: GitHubEventTransportConfig = {
				fastifyServer:
					mockFastify as unknown as GitHubEventTransportConfig["fastifyServer"],
				secret,
				ipAllowlist: ["10.0.0.0/8"],
			};

			const transport = new GitHubEventTransport(config);
			const eventListener = vi.fn();
			transport.on("event", eventListener);
			transport.register();

			const request = createSignedRequest(
				issueCommentPayload,
				secret,
				{
					"x-github-event": "issue_comment",
					"x-github-delivery": "delivery-ip-ok",
				},
				"10.5.3.1",
			);
			const reply = createMockReply();

			const handler = mockFastify.routes["/github-webhook"]!;
			await handler(request, reply);

			expect(reply.code).toHaveBeenCalledWith(200);
			expect(eventListener).toHaveBeenCalled();
		});

		it("skips IP validation when no allowlist is configured", async () => {
			const secret = "test-github-webhook-secret";
			const config: GitHubEventTransportConfig = {
				fastifyServer:
					mockFastify as unknown as GitHubEventTransportConfig["fastifyServer"],
				secret,
			};

			const transport = new GitHubEventTransport(config);
			const eventListener = vi.fn();
			transport.on("event", eventListener);
			transport.register();

			const request = createSignedRequest(
				issueCommentPayload,
				secret,
				{
					"x-github-event": "issue_comment",
					"x-github-delivery": "delivery-no-allowlist",
				},
				"1.2.3.4",
			);
			const reply = createMockReply();

			const handler = mockFastify.routes["/github-webhook"]!;
			await handler(request, reply);

			expect(reply.code).toHaveBeenCalledWith(200);
			expect(eventListener).toHaveBeenCalled();
		});
	});
});
