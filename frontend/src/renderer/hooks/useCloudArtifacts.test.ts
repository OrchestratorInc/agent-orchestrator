import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { CloudCpSession } from "../lib/cloud-cp/types";
import { cloudArtifactFileUrl, usePinnedArtifactUrl } from "./useCloudArtifacts";
import { toCloudWorkspaceSession } from "./useWorkspaceQuery";

function cloudSession(overrides: Partial<CloudCpSession> = {}): CloudCpSession {
	return {
		id: "s-1",
		orgId: "org-1",
		projectId: "p-1",
		kind: "worker",
		harness: "claude-code",
		displayName: "Report",
		branch: "ao/s-1",
		mode: "trusted",
		interfaceMode: "tui",
		deniedCommands: [],
		activityState: "idle",
		status: "idle",
		runtimeConnected: false,
		isTerminated: false,
		prs: [],
		createdAt: "2026-10-16T00:00:00Z",
		updatedAt: "2026-10-16T00:00:00Z",
		...overrides,
	};
}

describe("cloudArtifactFileUrl", () => {
	it("escapes each path segment under the access root", () => {
		expect(cloudArtifactFileUrl("https://cp.test/api/cloud/v1/artifact-files/t/", "my docs/r#1.html")).toBe(
			"https://cp.test/api/cloud/v1/artifact-files/t/my%20docs/r%231.html",
		);
	});

	it("adds the file version as a query parameter", () => {
		expect(cloudArtifactFileUrl("https://cp.test/files/t/", "report.html", "2026-10-16T09:55:07.878689Z")).toBe(
			"https://cp.test/files/t/report.html?v=2026-10-16T09%3A55%3A07.878689Z",
		);
	});
});

describe("toCloudWorkspaceSession artifacts", () => {
	it("maps the output fields and lists files without URLs", () => {
		const session = toCloudWorkspaceSession(
			cloudSession({
				requestedOutput: "artifact",
				outputType: "artifact",
				artifactFiles: [
					{ path: "report.html", name: "report.html", kind: "html", contentType: "text/html; charset=utf-8", size: 12, sha256: "a".repeat(64), updatedAt: "2026-10-16T01:00:00Z" },
				],
			}),
			{ id: "p-1", displayName: "Project" },
			"org-1",
		);
		expect(session.requestedOutput).toBe("artifact");
		expect(session.outputType).toBe("artifact");
		expect(session.artifactFiles).toEqual([
			// Its SHA-256 lets the Publish button tell it changed since publishing without reading it.
			{ kind: "html", name: "report.html", path: "report.html", size: 12, updatedAt: "2026-10-16T01:00:00Z", sha256: "a".repeat(64) },
		]);
	});

	it("leaves artifact fields empty for an older control plane", () => {
		const session = toCloudWorkspaceSession(cloudSession(), { id: "p-1", displayName: "Project" }, "org-1");
		expect(session.artifactFiles).toBeUndefined();
		expect(session.outputType).toBeUndefined();
	});

	it("marks the artifact list pending while a session counts files it has not loaded", () => {
		const project = { id: "p-1", displayName: "Project" };
		const file = { path: "report.md", name: "report.md", kind: "markdown" as const, contentType: "text/markdown", size: 1, sha256: "a".repeat(64), updatedAt: "2026-10-16T01:00:00Z" };
		expect(toCloudWorkspaceSession(cloudSession({ artifactCount: 1 }), project, "org-1").artifactFilesPending).toBe(true);
		expect(toCloudWorkspaceSession(cloudSession({ artifactCount: 1, artifactFiles: [file] }), project, "org-1").artifactFilesPending).toBeUndefined();
		expect(toCloudWorkspaceSession(cloudSession({ artifactCount: 0 }), project, "org-1").artifactFilesPending).toBeUndefined();
		expect(toCloudWorkspaceSession(cloudSession({ artifactCount: 1, isTerminated: true }), project, "org-1").artifactFilesPending).toBe(true);
		const failed = toCloudWorkspaceSession(cloudSession({ artifactCount: 1, artifactFilesError: true }), project, "org-1");
		expect(failed.artifactFilesPending).toBeUndefined();
		expect(failed.artifactFilesError).toBe(true);
	});
});

describe("usePinnedArtifactUrl", () => {
	const first = "https://cp.test/api/cloud/v1/artifact-files/one/";
	const second = "https://cp.test/api/cloud/v1/artifact-files/two/";

	it("keeps a refused URL until the root gives a different one", () => {
		const { result, rerender } = renderHook(({ root }) => usePinnedArtifactUrl(root, "a.png", "v1"), { initialProps: { root: first } });
		expect(result.current.url).toBe(`${first}a.png?v=v1`);
		act(() => result.current.repin());
		// A refresh in the same second gives the same root: the file keeps its URL.
		rerender({ root: first });
		expect(result.current.url).toBe(`${first}a.png?v=v1`);
		rerender({ root: second });
		expect(result.current.url).toBe(`${second}a.png?v=v1`);
	});

	it("keeps an unrefused URL while the root is refreshed", () => {
		const { result, rerender } = renderHook(({ root }) => usePinnedArtifactUrl(root, "a.png", "v1"), { initialProps: { root: first } });
		rerender({ root: second });
		expect(result.current.url).toBe(`${first}a.png?v=v1`);
	});

	// The open file's viewer starts over when its onAccessRefused changes,
	// which would drop an edit begun from the file's menu.
	it("keeps repin and refresh the same across renders", () => {
		const { result, rerender } = renderHook(({ root }) => usePinnedArtifactUrl(root, "a.md", "v1"), { initialProps: { root: first } });
		const { repin, refresh } = result.current;
		rerender({ root: second });
		expect(result.current.repin).toBe(repin);
		expect(result.current.refresh).toBe(refresh);
	});
});
