import { createElement, useEffect } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { forgetFrames, readFrame, refreshFrame, type Attempt } from "./artifactFrames";
import type { ArtifactsBackend } from "./artifactsBackend";
import { useInlinedArtifactPage } from "./useInlinedArtifactPage";

vi.mock("./api", () => ({}));
vi.mock("./config", () => ({}));
vi.mock("./request", () => ({}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true });

afterEach(() => forgetFrames());

it.each([
	['<img src="logo.png">', { status: 404 }],
	['<link rel="stylesheet" href="site.css">', { cause: { code: "CLOUD_ARTIFACT_GONE" } }],
	['<script src="main.js"></script>', { status: 410 }],
	['<img src="slow.png">', { status: 503 }],
	['<script src="offline.js"></script>', new TypeError("offline")],
] as const)("allows partial cold pages but preserves warm pages on failed dependencies for %s", async (tag, error) => {
	const missing = async () => { throw error; };
	const backend = {
		key: "host",
		page: async () => "<p>Report</p>" + tag,
		assetLoader: () => ({ text: missing, asset: missing }),
	} as unknown as ArtifactsBackend;
	const file = { backend, sessionId: "session", path: "report.html" };
	const good = { __expo_shared_object_id__: 1, bytes: 100 };
	const partial = { ...good, __expo_shared_object_id__: 2 };
	function Page({ attempt }: { attempt: Attempt }) {
		const { html, failed, error } = useInlinedArtifactPage({
			...file, enabled: true, signal: attempt.signal, preservePreview: attempt.hasPreview,
		});
		useEffect(() => {
			if (failed) attempt.finish(undefined, error);
			else if (html) attempt.finish(partial);
		}, [attempt, failed, error, html]);
		return null;
	}
	async function load() {
		let renderer!: ReactTestRenderer;
		let leave!: () => void;
		await act(async () => {
			leave = refreshFrame("report", file, (attempt) => {
				if (attempt) renderer = create(createElement(Page, { attempt }));
			});
		});
		act(() => { renderer.unmount(); leave(); });
	}
	await load();
	expect(readFrame("report")).toBe(partial);
	refreshFrame("report", file, (attempt) => attempt?.finish(good))();
	await load();
	expect(readFrame("report")).toBe(good);
	backend.page = async () => { throw { status: 404 }; };
	await load();
	expect(readFrame("report")).toBeUndefined();
});
