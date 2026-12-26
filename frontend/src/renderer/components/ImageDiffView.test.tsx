import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { settingsQueryKey } from "../hooks/useSettings";
import { cloudHostId } from "../lib/hosts";
import { queryClient } from "../lib/query-client";
import { ImageDiffView } from "./ImageDiffView";

const bridge = vi.hoisted(() => ({ requestBinary: undefined as unknown, cancelBinary: () => {} }));
vi.mock("../lib/bridge", async (importOriginal) => ({
	aoBridge: { ...(await importOriginal<typeof import("../lib/bridge")>()).aoBridge, cloudCp: bridge },
}));
vi.mock("../lib/api-client", () => ({
	getApiBaseUrl: () => "",
}));

afterEach(() => {
	queryClient.clear();
	vi.unstubAllGlobals();
});

describe("ImageDiffView", () => {
	it("reads a Cloud image with the sign-in, and says so when it cannot", async () => {
		const requestBinary = vi.fn(async ({ path }: { path: string }) => path.includes("side=after")
			? { status: 200, headers: { "content-type": "image/png" }, body: new Uint8Array([1, 2]) }
			: { status: 404, headers: {}, body: new Uint8Array() });
		bridge.requestBinary = requestBinary;
		vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:after", revokeObjectURL: vi.fn() }));
		queryClient.setQueryData(settingsQueryKey, { cloudControlPlaneUrl: "https://cp.test" });
		render(<ImageDiffView hostId={cloudHostId("org_1")} path="docs/logo.png" sessionId="ses_1" split status="modified" version={1} />);

		expect(await screen.findByText("Image preview could not be loaded.")).toBeInTheDocument();
		await vi.waitFor(() => expect(screen.getByAltText("After version of docs/logo.png")).toHaveAttribute("src", "blob:after"));
		expect(requestBinary).toHaveBeenCalledWith(expect.objectContaining({
			baseUrl: "https://cp.test",
			path: "/api/cloud/v1/orgs/org_1/daemon/api/v1/sessions/ses_1/workspace/file/blob?path=docs%2Flogo.png&side=after&v=1",
		}));
	});

	it("clears a side's load failure once the image version changes", async () => {
		const { rerender } = render(
			<ImageDiffView path="docs/logo.png" sessionId="sess-1" split status="modified" version={1} />,
		);

		fireEvent.error(await screen.findByAltText("Before version of docs/logo.png"));
		expect(await screen.findByText("Image preview could not be loaded.")).toBeInTheDocument();

		// Re-saving the file bumps the detail load timestamp, which is what makes
		// the blob URL change. The pane has to retry that new URL instead of
		// staying stuck on the previous failure.
		rerender(<ImageDiffView path="docs/logo.png" sessionId="sess-1" split status="modified" version={2} />);

		const before = await screen.findByAltText("Before version of docs/logo.png");
		expect(before).toHaveAttribute("crossorigin", "anonymous");
		expect(before).toHaveAttribute("src", expect.stringContaining("side=before&v=2"));
		expect(screen.queryByText("Image preview could not be loaded.")).not.toBeInTheDocument();
	});
});
