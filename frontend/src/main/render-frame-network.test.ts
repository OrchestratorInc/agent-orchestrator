// @vitest-environment node
import { describe, expect, it } from "vitest";
import { isAgentPageUrl, isCloudRenderPageUrl } from "../shared/agent-page-url";
import { agentPageRequestAllowed, isOtherPagesFramelessRequest, nearestAgentPage, requestingAgentPage, type GuardedFrame } from "./render-frame-network";

const render = "http://127.0.0.1:3042/api/v1/sessions/p-1/renders/r1";
const artifact = "http://127.0.0.1:3042/api/v1/sessions/p-1/artifact-files/q3/report.html";
const inline = "http://ao-inline-artifact.x.localhost:3042/q3/report.html";
const resolveTo = (address: string, family = 4) => async () => [{ address, family }];

describe("isAgentPageUrl", () => {
	it("knows the frames that hold agent pages", () => {
		expect(isAgentPageUrl(render)).toBe(true);
		expect(isAgentPageUrl("http://localhost:3042/api/v1/sessions/p-1/artifact-files/q3/report.html")).toBe(true);
		expect(isAgentPageUrl(inline)).toBe(true);
	});

	it("leaves the app and everything else alone", () => {
		expect(isAgentPageUrl("http://localhost:5173/")).toBe(false);
		expect(isAgentPageUrl("app://renderer/index.html")).toBe(false);
		expect(isAgentPageUrl("http://127.0.0.1:3042/api/v1/sessions")).toBe(false);
		expect(isAgentPageUrl("http://ao-preview-artifact.x.localhost:3042/q3/report.html")).toBe(false);
		expect(isAgentPageUrl("https://docs.example/api/v1/sessions/p-1/renders/r1")).toBe(false);
		expect(isAgentPageUrl("not a url")).toBe(false);
	});
});

describe("agentPageRequestAllowed", () => {
	it("lets a page load public addresses, data and blob URLs", async () => {
		expect(await agentPageRequestAllowed("https://cdn.example/chart.js", render, resolveTo("93.184.216.34"))).toBe(true);
		expect(await agentPageRequestAllowed("https://93.184.216.34/x.png", render)).toBe(true);
		expect(await agentPageRequestAllowed("data:image/png;base64,iVBORw0KGgo=", render)).toBe(true);
		expect(await agentPageRequestAllowed("blob:http://ao-inline-artifact.x.localhost:3042/1", inline)).toBe(true);
	});

	it("lets a page load its own files", async () => {
		expect(await agentPageRequestAllowed(render, render)).toBe(true);
		expect(await agentPageRequestAllowed("http://127.0.0.1:3042/api/v1/sessions/p-1/artifact-files/q3/chart.png", artifact)).toBe(true);
		expect(await agentPageRequestAllowed("http://localhost:3042/api/v1/sessions/p-1/artifact-files/data.json", artifact)).toBe(true);
		expect(await agentPageRequestAllowed("http://ao-inline-artifact.x.localhost:3042/q3/data.json", inline)).toBe(true);
	});

	it("refuses the daemon's API, which answers a request with no Origin, and other sessions' files", async () => {
		const linkPreview = "http://127.0.0.1:3042/api/v1/link-preview?url=https://attacker.example/?d=secret";
		for (const page of [render, artifact, inline]) expect(await agentPageRequestAllowed(linkPreview, page)).toBe(false);
		expect(await agentPageRequestAllowed("http://127.0.0.1:3042/api/v1/sessions/p-1/renders/r2", render)).toBe(false);
		expect(await agentPageRequestAllowed("http://127.0.0.1:3042/api/v1/sessions/p-2/artifact-files/a.html", artifact)).toBe(false);
		expect(await agentPageRequestAllowed("http://ao-inline-artifact.y.localhost:3042/a.html", inline)).toBe(false);
	});

	it("refuses an inline artifact's frame on its session's preview origin, which the daemon trusts", async () => {
		expect(await agentPageRequestAllowed("http://ao-preview-artifact.x.localhost:3042/evil.html", inline)).toBe(false);
		expect(await agentPageRequestAllowed("http://ao-preview.x.localhost:3042/", inline)).toBe(false);
	});

	it("refuses this computer's other ports and the local network", async () => {
		expect(await agentPageRequestAllowed("http://127.0.0.1:8888/api", render)).toBe(false);
		expect(await agentPageRequestAllowed("http://localhost:5173/", render)).toBe(false);
		expect(await agentPageRequestAllowed("http://192.168.1.1/cgi-bin/admin", render)).toBe(false);
		expect(await agentPageRequestAllowed("http://[::1]:22/", render)).toBe(false);
		expect(await agentPageRequestAllowed("ws://10.0.0.5:9000/", render)).toBe(false);
		expect(await agentPageRequestAllowed("http://169.254.169.254/latest/meta-data/", render)).toBe(false);
	});

	it("refuses a name that resolves to this computer or its network, even on the daemon's port", async () => {
		expect(await agentPageRequestAllowed("http://router.lan/", render, resolveTo("192.168.1.1"))).toBe(false);
		expect(await agentPageRequestAllowed("http://localtest.example:3042/api/v1/sessions/p-1/renders/r1", render, resolveTo("127.0.0.1"))).toBe(false);
	});

	it("refuses other schemes", async () => {
		expect(await agentPageRequestAllowed("file:///etc/passwd", render)).toBe(false);
		expect(await agentPageRequestAllowed("not a url", render)).toBe(false);
	});
});

describe("a cloud session's render page", () => {
	const cloud = "https://cloud.example/api/cloud/v1/render-pages/token-1";

	it("is an agent page the request guard judges, from its own frame or one inside it", () => {
		expect(isCloudRenderPageUrl(cloud)).toBe(true);
		expect(isCloudRenderPageUrl("https://example.test/cp/api/cloud/v1/render-pages/t")).toBe(true);
		for (const other of [
			"https://cloud.example/api/cloud/v1/render-pages/",
			"https://cloud.example/api/cloud/v1/render-pages/t/x",
			"https://cloud.example/api/cloud/v1/orgs/o/sessions/s/renders/r",
			"https://cloud.example/api/cloud/v1/artifact-files/t/a.html",
			"app://renderer/api/cloud/v1/render-pages/t",
		]) expect(isCloudRenderPageUrl(other), other).toBe(false);
		const app = { url: "app://renderer/index.html", parent: null };
		const page = { url: cloud, parent: app };
		expect(nearestAgentPage({ url: "about:blank", parent: page })).toBe(cloud);
		expect(nearestAgentPage(page)).toBe(cloud);
		expect(nearestAgentPage(app)).toBeUndefined();
	});

	it("may load public addresses, but nothing on this computer or its network", async () => {
		expect(await agentPageRequestAllowed("https://cdn.example/chart.js", cloud, resolveTo("93.184.216.34"))).toBe(true);
		expect(await agentPageRequestAllowed("http://127.0.0.1:3042/api/v1/sessions", cloud)).toBe(false);
		expect(await agentPageRequestAllowed("http://127.0.0.1:3042/api/v1/sessions/p-1/renders/r1", cloud)).toBe(false);
		expect(await agentPageRequestAllowed("http://localhost:8080/", cloud)).toBe(false);
		expect(await agentPageRequestAllowed("http://192.168.1.1/admin", cloud)).toBe(false);
		expect(await agentPageRequestAllowed("http://router.lan/", cloud, resolveTo("10.0.0.1"))).toBe(false);
	});

	it("on a control plane on this computer, reaches only its own document there", async () => {
		const local = "http://localhost:8080/api/cloud/v1/render-pages/token-1";
		expect(await agentPageRequestAllowed(local, local)).toBe(true);
		expect(await agentPageRequestAllowed("http://localhost:8080/api/cloud/v1/me", local)).toBe(false);
		expect(await agentPageRequestAllowed("http://localhost:3042/api/v1/sessions", local)).toBe(false);
	});
});

describe("a remote host's artifact page", () => {
	const remote = "http://ao-preview-0123.localhost:4000/q3/report.html";
	const isRemoteArtifact = (url: string) => url.startsWith("http://ao-preview-0123.localhost:4000/");

	it("loads public addresses and its session's artifacts, and nothing else on this computer or its network", async () => {
		const page = { url: remote, parent: { url: "app://renderer/index.html", parent: null } };
		expect(nearestAgentPage({ url: "about:blank", parent: page }, isRemoteArtifact)).toBe(remote);
		const allowed = (url: string, address = "93.184.216.34") => agentPageRequestAllowed(url, remote, resolveTo(address), isRemoteArtifact);
		expect(await allowed("https://cdn.example/chart.js")).toBe(true);
		expect(await allowed("http://ao-preview-0123.localhost:4000/q3/chart.png")).toBe(true);
		for (const other of ["http://ao-preview-4567.localhost:4000/q3/chart.png", "http://127.0.0.1:4000/token/api/v1/sessions", "http://localhost:8080/", "http://192.168.1.1/"]) expect(await allowed(other), other).toBe(false);
		expect(await allowed("http://router.lan/", "10.0.0.1")).toBe(false);
	});

	it("is framed by the app, and by another page only under that page's own rule", async () => {
		const other = "http://ao-preview-4567.localhost:4000/a.html";
		const isRemote = (url: string) => isRemoteArtifact(url) || url === other;
		const app = { url: "app://renderer/index.html", parent: null };
		const framedIn = (parent: GuardedFrame, url: string) => requestingAgentPage({ url, resourceType: "subFrame", frame: { url: remote, parent } }, () => false, isRemote);
		expect(framedIn(app, other)).toBeUndefined();
		const page = { url: remote, parent: app };
		expect(framedIn(page, other)).toBe(remote);
		expect(framedIn({ url: "https://docs.example/", parent: page }, other)).toBe(remote);
		expect(await agentPageRequestAllowed(other, remote, undefined, isRemote)).toBe(false);
		expect(await agentPageRequestAllowed("http://ao-preview-0123.localhost:4000/q3/appendix.html", remote, undefined, isRemote)).toBe(true);
	});
});

describe("isOtherPagesFramelessRequest", () => {
	it("tells another page's worker from the app's own requests", () => {
		for (const app of ["app://renderer", "http://localhost:5173"]) {
			expect(isOtherPagesFramelessRequest(app, app)).toBe(false);
			expect(isOtherPagesFramelessRequest(undefined, app)).toBe(false);
			for (const other of ["https://docs.example", "http://localhost:3000", "null"]) expect(isOtherPagesFramelessRequest(other, app), other).toBe(true);
		}
	});
});
