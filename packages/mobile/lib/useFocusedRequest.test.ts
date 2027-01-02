import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it } from "vitest";
import { useFocusedRequest } from "./useFocusedRequest";

describe("useFocusedRequest", () => {
	const mount = (initial: string) => {
		const blurListeners = new Set<() => void>();
		const navigation = {
			addListener: (_event: "blur", listener: () => void) => {
				blurListeners.add(listener);
				return () => { blurListeners.delete(listener); };
			},
		};
		let begin!: ReturnType<typeof useFocusedRequest>;
		function Probe({ id }: { id: string }) {
			begin = useFocusedRequest(id, navigation);
			return null;
		}
		let renderer!: ReactTestRenderer;
		act(() => { renderer = create(createElement(Probe, { id: initial })); });
		return {
			begin: () => begin(),
			blur: () => { for (const listener of [...blurListeners]) listener(); },
			show: (id: string) => act(() => renderer.update(createElement(Probe, { id }))),
			unmount: () => act(() => renderer.unmount()),
			listeners: () => blurListeners.size,
		};
	};

	it("keeps the latest request while the screen stays on the same session", () => {
		const probe = mount("A");
		const current = probe.begin();
		probe.show("A");
		expect(current()).toBe(true);
		probe.unmount();
	});

	it("drops a request once a newer one starts", () => {
		const probe = mount("A");
		const first = probe.begin();
		const second = probe.begin();
		expect(first()).toBe(false);
		expect(second()).toBe(true);
		probe.unmount();
	});

	it("drops a request started before the screen lost focus, even after it regains focus", () => {
		const probe = mount("A");
		const current = probe.begin();
		probe.blur();
		expect(current()).toBe(false);
		const afterReturn = probe.begin();
		expect(current()).toBe(false);
		expect(afterReturn()).toBe(true);
		probe.unmount();
	});

	it("drops a request after switching session or unmounting, and stops listening", () => {
		const probe = mount("A");
		const beforeSwitch = probe.begin();
		probe.show("B");
		expect(beforeSwitch()).toBe(false);
		const beforeUnmount = probe.begin();
		probe.unmount();
		expect(beforeUnmount()).toBe(false);
		expect(probe.listeners()).toBe(0);
	});
});
