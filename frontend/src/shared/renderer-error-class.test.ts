// @vitest-environment node
import { describe, expect, it } from "vitest";
import { rendererErrorClass, safeRendererErrorClass } from "./renderer-error-class";

describe("rendererErrorClass", () => {
	it.each([
		["Cannot read properties of undefined (reading 'id')", "null_property"],
		["x.map is not a function", "not_a_function"],
		["foo is not defined", "not_defined"],
		["Failed to fetch dynamically imported module: app://renderer/assets/x.js", "chunk_load"],
		["Failed to fetch", "network"],
		["Maximum call stack size exceeded", "stack_overflow"],
		["Unexpected token < in JSON at position 0", "json_parse"],
		["Failed to execute 'removeChild' on 'Node': The node to be removed is not a child", "dom_exception"],
	])("labels %j as %s", (message, expected) => {
		expect(rendererErrorClass(message, true)).toBe(expected);
	});

	it("separates an unmatched thrown error from a browser event with no error object", () => {
		expect(rendererErrorClass("something private about alice", true)).toBe("other");
		expect(rendererErrorClass("something private about alice", false)).toBe("no_error_object");
		expect(rendererErrorClass(undefined, false)).toBe("no_error_object");
	});

	it("only lets a listed class through", () => {
		expect(safeRendererErrorClass("chunk_load")).toBe("chunk_load");
		expect(safeRendererErrorClass("alice@example.com")).toBeUndefined();
		expect(safeRendererErrorClass(7)).toBeUndefined();
	});
});
