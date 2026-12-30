// @vitest-environment node
import React, { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ View: "View", StyleSheet: { create: (s: object) => s } }));

describe("DeviceTestInputRow", () => {
	it("renders children inside a View with the given style", async () => {
		const { DeviceTestInputRow } = await import("./deviceTestInputRow");
		const style = { paddingHorizontal: 16, paddingVertical: 8 };
		const child = createElement("TextInput") as React.ReactElement;
		let renderer!: ReactTestRenderer;
		act(() => { renderer = create(createElement(DeviceTestInputRow, { style, children: child })); });
		const root = renderer.root;
		expect(root.findByType("View" as any).props.style).toEqual(style);
		expect(root.findAllByType("TextInput" as any)).toHaveLength(1);
	});
});
