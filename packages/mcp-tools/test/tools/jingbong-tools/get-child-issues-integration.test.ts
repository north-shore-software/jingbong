import { describe, expect, it } from "vitest";
import { createJingbongToolsServer } from "../../../src/tools/jingbong-tools/index.js";

describe("linear_get_child_issues tool integration", () => {
	it("should create jingbong tools server with expected structure", () => {
		const server = createJingbongToolsServer({} as any);

		expect(server).toBeDefined();
		expect(server.server).toBeDefined();
		expect(typeof server.connect).toBe("function");
		expect(typeof server.close).toBe("function");
	});

	it("should accept empty options object", () => {
		const server = createJingbongToolsServer({} as any, {});

		expect(server).toBeDefined();
		expect(server.server).toBeDefined();
	});
});
