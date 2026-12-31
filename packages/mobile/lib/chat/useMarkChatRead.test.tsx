import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";
import { MARK_READ_RETRY_MS, useMarkChatRead, type ChatReadRow } from "./useMarkChatRead";

function Probe({ viewing, row, markRead }: { viewing: boolean; row: ChatReadRow | undefined; markRead: (id: string, replyAt: string) => Promise<void> }) {
	useMarkChatRead(viewing, row, markRead);
	return null;
}

const render = (props: Parameters<typeof Probe>[0]) => {
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(<Probe {...props} />); });
	return renderer;
};

describe("useMarkChatRead", () => {
	it("marks an unread worker read up to its reply while the chat is on screen", () => {
		const markRead = vi.fn(async () => {});
		const renderer = render({ viewing: true, row: { id: "w1", unread: true, replyAt: "2026-12-15T10:00:00Z" }, markRead });
		expect(markRead).toHaveBeenCalledWith("w1", "2026-12-15T10:00:00Z");
		act(() => renderer.unmount());
	});

	it("waits until the chat is on screen", () => {
		const markRead = vi.fn(async () => {});
		const row = { id: "w1", unread: true, replyAt: "2026-12-15T10:00:00Z" };
		const renderer = render({ viewing: false, row, markRead });
		expect(markRead).not.toHaveBeenCalled();
		act(() => renderer.update(<Probe viewing row={row} markRead={markRead} />));
		expect(markRead).toHaveBeenCalledTimes(1);
		act(() => renderer.unmount());
	});

	it("sends each reply once, and again for a newer reply that lands while reading", () => {
		const markRead = vi.fn(async () => {});
		const first = { id: "w1", unread: true, replyAt: "2026-12-15T10:00:00Z" };
		const renderer = render({ viewing: true, row: first, markRead });
		act(() => renderer.update(<Probe viewing row={{ ...first }} markRead={markRead} />));
		expect(markRead).toHaveBeenCalledTimes(1);
		act(() => renderer.update(<Probe viewing row={{ ...first, replyAt: "2026-12-15T10:05:00Z" }} markRead={markRead} />));
		expect(markRead).toHaveBeenLastCalledWith("w1", "2026-12-15T10:05:00Z");
		expect(markRead).toHaveBeenCalledTimes(2);
		act(() => renderer.unmount());
	});

	it("leaves a read worker, one with no reply, and an unknown row alone", () => {
		const markRead = vi.fn(async () => {});
		for (const row of [{ id: "w1", unread: false, replyAt: "2026-12-15T10:00:00Z" }, { id: "w1", unread: true, replyAt: null }, undefined]) {
			const renderer = render({ viewing: true, row, markRead });
			act(() => renderer.unmount());
		}
		expect(markRead).not.toHaveBeenCalled();
	});

	it("tries the same reply again after a failed send", async () => {
		const markRead = vi.fn(async () => { throw new Error("offline"); });
		const row = { id: "w1", unread: true, replyAt: "2026-12-15T10:00:00Z" };
		const renderer = render({ viewing: true, row, markRead });
		await act(async () => { await Promise.resolve(); });
		act(() => renderer.update(<Probe viewing={false} row={row} markRead={markRead} />));
		act(() => renderer.update(<Probe viewing row={row} markRead={markRead} />));
		expect(markRead).toHaveBeenCalledTimes(2);
		act(() => renderer.unmount());
	});

	it("reads the same reply again in a new visit after it was marked unread elsewhere", async () => {
		const markRead = vi.fn(async () => {});
		const row = { id: "w1", unread: true, replyAt: "2026-12-15T10:00:00Z" };
		const renderer = render({ viewing: true, row, markRead });
		await act(async () => { await Promise.resolve(); });
		act(() => renderer.update(<Probe viewing={false} row={row} markRead={markRead} />));
		act(() => renderer.update(<Probe viewing row={row} markRead={markRead} />));
		expect(markRead).toHaveBeenCalledTimes(2);
		act(() => renderer.unmount());
	});

	it("tries a failed send again by itself while the chat stays on screen, a bounded number of times", async () => {
		vi.useFakeTimers();
		try {
			const markRead = vi.fn(async () => { throw new Error("500"); });
			const row = { id: "w1", unread: true, replyAt: "2026-12-15T10:00:00Z" };
			const renderer = render({ viewing: true, row, markRead });
			for (const delay of MARK_READ_RETRY_MS) {
				await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
			}
			expect(markRead).toHaveBeenCalledTimes(MARK_READ_RETRY_MS.length + 1);
			await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
			expect(markRead).toHaveBeenCalledTimes(MARK_READ_RETRY_MS.length + 1);
			act(() => renderer.unmount());
		} finally {
			vi.useRealTimers();
		}
	});

	it("stops trying a failed send once the chat leaves the screen", async () => {
		vi.useFakeTimers();
		try {
			const markRead = vi.fn(async () => { throw new Error("500"); });
			const row = { id: "w1", unread: true, replyAt: "2026-12-15T10:00:00Z" };
			const renderer = render({ viewing: true, row, markRead });
			await act(async () => { await Promise.resolve(); });
			act(() => renderer.update(<Probe viewing={false} row={row} markRead={markRead} />));
			await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
			expect(markRead).toHaveBeenCalledTimes(1);
			act(() => renderer.unmount());
		} finally {
			vi.useRealTimers();
		}
	});

	it("drops an older reply's pending retry when a newer reply arrives", async () => {
		vi.useFakeTimers();
		try {
			const markRead = vi.fn(async (_id: string, _replyAt: string) => { throw new Error("500"); });
			const older = { id: "w1", unread: true, replyAt: "2026-12-15T10:00:00Z" };
			const newer = { ...older, replyAt: "2026-12-15T10:05:00Z" };
			const renderer = render({ viewing: true, row: older, markRead });
			for (const delay of MARK_READ_RETRY_MS.slice(0, 2)) await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
			act(() => renderer.update(<Probe viewing row={newer} markRead={markRead} />));
			for (let second = 0; second < 60; second += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
			expect(markRead.mock.calls.filter(([, replyAt]) => replyAt === newer.replyAt)).toHaveLength(MARK_READ_RETRY_MS.length + 1);
			act(() => renderer.unmount());
		} finally {
			vi.useRealTimers();
		}
	});
});
