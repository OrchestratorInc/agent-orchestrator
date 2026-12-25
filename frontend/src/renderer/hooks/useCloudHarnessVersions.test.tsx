import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { CloudCpError, type CloudCpClient } from "../lib/cloud-cp";
import { cloudHarnessEntry } from "../test/cloud-harness-fixtures";
import { useCloudHarnessVersions } from "./useCloudHarnessVersions";

const scope = vi.hoisted(() => ({ client: {} as Partial<CloudCpClient> }));
vi.mock("./useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true, localEnabled: true, client: "", loading: false }) }));
vi.mock("./useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org-1" }, isLoading: false, error: null, ready: true }) }));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ client: scope.client, ready: true, baseUrl: "https://cp.test", userId: "user-1" }) }));

function wrapper({ children }: { children: ReactNode }) {
	return <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>;
}

describe("useCloudHarnessVersions", () => {
	it("reads the organization's versions, and nothing from a control plane that predates them", async () => {
		const versions = { editable: true, agents: [cloudHarnessEntry("codex", { current: "0.165.0", latest: "0.167.0", editable: true })] };
		scope.client = { listOrgHarnessVersions: vi.fn(async () => versions) };
		const { result } = renderHook(() => useCloudHarnessVersions(), { wrapper });
		await waitFor(() => expect(result.current.data).toEqual(versions));
		expect(scope.client.listOrgHarnessVersions).toHaveBeenCalledWith("org-1", undefined, expect.anything());

		scope.client = { listOrgHarnessVersions: vi.fn(async () => { throw new CloudCpError("not found", { status: 404 }); }) };
		const older = renderHook(() => useCloudHarnessVersions(), { wrapper });
		await waitFor(() => expect(older.result.current.data).toBeNull());
	});
});
