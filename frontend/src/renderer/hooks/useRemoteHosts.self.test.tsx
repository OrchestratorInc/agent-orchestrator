import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useRemoteHosts } from "./useRemoteHosts";

it("does not restore previously paired devices on startup, refresh or retry", async () => {
	const connect = vi.fn();
	const list = vi.fn(async () => [{ hostId: "legacy", url: "https://legacy.invalid" }]);
	const previous = window.ao;
	try {
		Object.assign(window, { ao: { remotes: { list, connect } } });
		const { result } = renderHook(useRemoteHosts);
		await result.current.refresh();
		await result.current.retryNow();
		expect(result.current.settled).toBe(true);
		expect(result.current.hosts).toEqual([]);
		expect(list).not.toHaveBeenCalled();
		expect(connect).not.toHaveBeenCalled();
	} finally {
		Object.assign(window, { ao: previous });
	}
});
