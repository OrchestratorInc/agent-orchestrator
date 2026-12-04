import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { watchArtifactFrameLinks, type ArtifactFrameLink, type ArtifactFrameLinkSource } from "./artifact-frame-links";

const SHARED = "https://abc123.orchestratorusercontent.com/index.html";
const LINK = "https://github.com/o/r/pull/1";

function setup() {
	const app = { url: "app://renderer/", processId: 1, routingId: 1, parent: null };
	const frame = { url: SHARED, processId: 2, routingId: 7, parent: app };
	const emitter = new EventEmitter();
	const contents = Object.assign(emitter, { mainFrame: app }) as unknown as ArtifactFrameLinkSource & EventEmitter;
	const reported: ArtifactFrameLink[] = [];
	let time = 0;
	const clock = { now: () => time, advance: (ms: number) => { time += ms; } };
	watchArtifactFrameLinks(contents, (link) => reported.push(link), clock.now);
	const start = (url: string, overrides: Record<string, unknown> = {}) =>
		emitter.emit("did-start-navigation", { url, isMainFrame: false, isSameDocument: false, frame, initiator: frame, ...overrides });
	const fail = (url: string, code = -30) => emitter.emit("did-fail-provisional-load", {}, code, "", url, false, 2, 7);
	return { app, frame, reported, start, fail, clock };
}

describe("watchArtifactFrameLinks", () => {
	it("reports a link from a framed artifact page once frame-src refuses it", () => {
		const { reported, start, fail } = setup();
		start(LINK);
		expect(reported).toEqual([]);
		fail(LINK);
		expect(reported).toEqual([{ url: LINK, frameUrl: SHARED }]);
		fail(LINK);
		expect(reported).toHaveLength(1);
	});

	it("does not report a navigation that failed otherwise, or was never noted", () => {
		const { reported, start, fail } = setup();
		start(LINK);
		fail(LINK, -3);
		fail("https://example.com/");
		expect(reported).toEqual([]);
	});

	it("ignores the app moving its frame, nested frames, the page's own site and stale starts", () => {
		const { app, frame, reported, start, fail, clock } = setup();
		start(LINK, { initiator: app });
		fail(LINK);
		start(LINK, { frame: { ...frame, parent: frame } });
		fail(LINK);
		start("https://abc123.orchestratorusercontent.com/other.html");
		fail("https://abc123.orchestratorusercontent.com/other.html");
		start(LINK, { isSameDocument: true });
		fail(LINK);
		start(LINK);
		clock.advance(11_000);
		fail(LINK);
		expect(reported).toEqual([]);
	});

	it("does not report from a frame that is not an artifact page", () => {
		const { frame, reported, start, fail } = setup();
		frame.url = "http://127.0.0.1:3001/api/v1/sessions/p-1/renders/r1";
		start(LINK);
		fail(LINK);
		expect(reported).toEqual([]);
	});
});
