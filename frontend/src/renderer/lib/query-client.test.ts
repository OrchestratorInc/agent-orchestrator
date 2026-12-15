import { afterEach, expect, it, vi } from "vitest";

const captureRendererException = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./telemetry", () => ({ captureRendererException }));

import { queryClient } from "./query-client";

afterEach(() => {
	queryClient.clear();
	vi.clearAllMocks();
});

// A query fetched with no queryFn (AO-ELECTRON-NA) failed inside TanStack
// Query and reached Sentry with no sign of which query it was.
it("reports a failed query with the root of its key", async () => {
	await queryClient.fetchQuery({ queryKey: ["session", "ses_private"], retry: false }).catch(() => undefined);
	expect(captureRendererException).toHaveBeenCalledWith(expect.any(Error), { operation: "query", query_key: "session" });
});

it("leaves out a key root that is not a plain name", async () => {
	await queryClient.fetchQuery({ queryKey: [{ path: "/private" }], retry: false }).catch(() => undefined);
	expect(captureRendererException).toHaveBeenCalledWith(expect.any(Error), { operation: "query" });
});
