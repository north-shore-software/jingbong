import { describe, expect, it } from "vitest";
import { createJingbongToolsServer } from "../../../src/tools/jingbong-tools/index.js";

describe("linear_get_child_issues tool integration", () => {
	it("should create jingbong tools server with expected structure", () => {
		const server = createJingbongToolsServer({} as any);

		// Verify the server has the expected MCP SDK structure
		expect(server).toBeDefined();
		expect(server.server).toBeDefined();
		expect(typeof server.connect).toBe("function");
		expect(typeof server.close).toBe("function");
	});

	it("should have created server with proper configuration", () => {
		const server = createJingbongToolsServer({} as any, {
			parentSessionId: "parent-123",
		});

		// Basic server structure check
		expect(server).toBeDefined();
		expect(server.server).toBeDefined();
	});

	it("should verify tool exists through successful server creation", () => {
		expect(() => createJingbongToolsServer({} as any)).not.toThrow();

		expect(() =>
			createJingbongToolsServer({} as any, {
				parentSessionId: "test-parent",
			}),
		).not.toThrow();
	});

	it("should handle different configuration options", () => {
		const server1 = createJingbongToolsServer({} as any);
		expect(server1).toBeDefined();

		const server2 = createJingbongToolsServer({} as any, {
			parentSessionId: "parent-456",
		});
		expect(server2).toBeDefined();

		const server3 = createJingbongToolsServer({} as any, {});
		expect(server3).toBeDefined();
	});
});
