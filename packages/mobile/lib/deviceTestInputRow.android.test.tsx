// @vitest-environment node
import React, { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ View: "View", StyleSheet: { create: (s: object) => s } }));
vi.mock("@expo/ui/jetpack-compose", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return { RNHostView: host("RNHostView") };
});

describe("DeviceTestInputRow.android", () => {
	it("wraps the input row in RNHostView with vertical matchContents", async () => {
		const { DeviceTestInputRow } = await import("./deviceTestInputRow.android");
		const style = { paddingHorizontal: 16, paddingVertical: 8 };
		const child = createElement("TextInput") as React.ReactElement;
		let renderer!: ReactTestRenderer;
		act(() => { renderer = create(createElement(DeviceTestInputRow, { style, children: child })); });
		const root = renderer.root;
		const hostView = root.findByType("RNHostView" as any);
		expect(hostView.props.matchContents).toEqual({ vertical: true });
		const view = hostView.findByType("View" as any);
		expect(view.props.style).toEqual(style);
		expect(view.findAllByType("TextInput" as any)).toHaveLength(1);
	});

	it("preserves children callbacks", async () => {
		const { DeviceTestInputRow } = await import("./deviceTestInputRow.android");
		const onChangeText = vi.fn();
		const child = createElement("TextInput", { onChangeText }) as React.ReactElement;
		let renderer!: ReactTestRenderer;
		act(() => { renderer = create(createElement(DeviceTestInputRow, { style: {}, children: child })); });
		const input = renderer.root.findByType("TextInput" as any);
		expect(input.props.onChangeText).toBe(onChangeText);
	});
});
