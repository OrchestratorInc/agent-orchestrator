import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { AccountPickerEntry, AccountPickerState } from "./chat/chatSheetRegistry";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("expo-router", () => ({ useRouter: () => ({ back: vi.fn() }), useLocalSearchParams: () => ({ sheetKey: lab.key }) }));
vi.mock("./backNavigation", () => ({ backOr: vi.fn() }));
vi.mock("./haptics", () => ({ haptics: { select: vi.fn() } }));
vi.mock("./chat/useSheetEntryPresent", () => ({ useSheetEntryPresent: () => {} }));
vi.mock("./RouteErrorBoundary", () => ({ SheetErrorBoundary: () => null }));
vi.mock("./chat/ConversationUsageSheet", () => ({ ConversationUsageSheet: "ConversationUsageSheet" }));
vi.mock("./ui", () => ({ SheetHeader: () => null }));
vi.mock("./NativePickerList", async () => {
	const React = await import("react");
	return { NativePickerList: (props: { children?: ReactNode }) => React.createElement("NativePickerList", props) };
});
const lab = vi.hoisted(() => ({ key: "" }));

import { parkChatSheet, resetChatSheets } from "./chat/chatSheetRegistry";
import type { ConversationSnapshot } from "./chat/types";
import ConversationUsageRoute from "../app/sheets/conversation-usage";
import AccountSheetRoute from "../app/sheets/account";

let renderer: ReactTestRenderer | undefined;
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; resetChatSheets(); });

describe("account sheet", () => {
	it("refreshes paired usage on pull, keeps rows on failure and retries", async () => {
		const pending = Promise.withResolvers<void>();
		const reload = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(undefined);
		const entry: AccountPickerEntry = { kind: "account-picker", subtitle: "Lab", options: [{ id: "a", title: "Work" }], selected: "a", reload, onSelect: vi.fn() };
		lab.key = parkChatSheet(entry);
		act(() => { renderer = create(<AccountSheetRoute />); });
		const list = () => renderer!.root.findByType("NativePickerList" as never);
		expect(reload).not.toHaveBeenCalled();
		act(() => { void list().props.onRefresh(); void list().props.onRefresh(); });
		expect(reload).toHaveBeenCalledOnce();
		expect(list().props.refreshing).toBe(true);
		await act(async () => { pending.reject(new Error("offline")); });
		expect(list().props.refreshing).toBe(false);
		expect(list().props.options).toEqual(entry.options);
		expect(list().props.header.props.subtitle).not.toBe("Lab");
		await act(async () => { await list().props.onRefresh(); });
		expect(reload).toHaveBeenCalledTimes(2);
		expect(list().props.header.props.subtitle).toBe("Lab");
	});

	it("never sends a previous machine's row to the new picker's handler", () => {
		const onSelect = vi.fn();
		const entry = (id: string): AccountPickerEntry => ({ kind: "account-picker", subtitle: id, options: [{ id, title: id }], selected: id, onSelect });
		lab.key = parkChatSheet(entry("a"));
		act(() => { renderer = create(<AccountSheetRoute />); });
		lab.key = parkChatSheet(entry("b"));
		act(() => renderer!.update(<AccountSheetRoute />));
		const list = renderer!.root.findByType("NativePickerList" as never);
		expect(list.props.selected).toBe("b");
		expect(list.props.options).toEqual(entry("b").options);
		act(() => list.props.onSelect("a"));
		expect(onSelect).not.toHaveBeenCalled();
	});

	it("keeps a late usage snapshot with its original paired conversation", () => {
		let late!: (snapshot: ConversationSnapshot) => void;
		const snapshot = (id: string) => ({ id } as unknown as ConversationSnapshot);
		const show = (id: string) => {
			lab.key = parkChatSheet({ kind: "conversation-usage", sessionTitle: id, snapshot: snapshot(id), subscribeSnapshot: (publish) => {
				publish(snapshot(id));
				if (id === "a") late = publish;
				return () => {};
			} });
			act(() => { if (renderer) renderer.update(<ConversationUsageRoute />); else renderer = create(<ConversationUsageRoute />); });
		};
		show("a");
		show("b");
		act(() => late(snapshot("a")));
		expect(renderer!.root.findByType("ConversationUsageSheet" as never).props).toMatchObject({ sessionTitle: "b", snapshot: snapshot("b") });
	});

	it("follows the accounts while it is up, and stops following once closed", () => {
		let publish: ((state: AccountPickerState) => void) | undefined;
		const onSelect = vi.fn();
		lab.key = parkChatSheet({
			kind: "account-picker",
			subtitle: "Claude Code on Lab Mac",
			options: [{ id: "a", title: "a@x.dev", detail: "Session (5h) 42%" }, { id: "b", title: "b@x.dev" }],
			selected: "a",
			subscribe: (listener) => { publish = listener; return () => { publish = undefined; }; },
			onSelect,
		});
		act(() => { renderer = create(<AccountSheetRoute />); });
		const list = () => renderer!.root.findByType("NativePickerList" as never);
		expect(list().props.options[0].detail).toBe("Session (5h) 42%");
		// The reload the sheet started lands: usage moved and "b" signed out
		// (drawn disabled; NativePickerList takes no tap on a disabled row).
		act(() => publish!({ options: [{ id: "a", title: "a@x.dev", detail: "Session (5h) 61%" }, { id: "b", title: "b@x.dev", detail: "Signed out", disabled: true }], selected: "a" }));
		expect(list().props.options[0].detail).toBe("Session (5h) 61%");
		expect(list().props.options[1].disabled).toBe(true);
		// The pick follows too: the account picked now is the one that moves nothing.
		act(() => publish!({ options: [{ id: "a", title: "a@x.dev" }, { id: "c", title: "c@x.dev" }], selected: "c" }));
		expect(list().props.selected).toBe("c");
		act(() => list().props.onSelect("c"));
		expect(onSelect).not.toHaveBeenCalled();
		act(() => list().props.onSelect("a"));
		expect(onSelect).toHaveBeenCalledWith("a");
		act(() => renderer!.unmount());
		renderer = undefined;
		expect(publish).toBeUndefined();
	});
});
