import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkFromAddress, openAddressLink, takePendingShare } from "./links";
import { createRemotesBridge } from "./remotes";

const at = (address: string) => linkFromAddress(new URL(address, "https://app.example"));

describe("addresses the desktop app also answers", () => {
	it("open the same thing on the web", () => {
		expect(at("/s/AbCdEfGhIjKlMnOpQrStUv")).toEqual({ share: "ao-app://share/AbCdEfGhIjKlMnOpQrStUv" });
		expect(at("/app/share#org/token")).toEqual({ share: "ao-app://share/org/token" });
		expect(at("/open/session/p/s")).toEqual({ route: "/projects/p/sessions/s" });
		expect(at("/open/session/p/s?host=h_1")).toEqual({ route: "/host/h_1/project/p/session/s" });
		expect(at("/open/session/p/s?host=../../evil")).toEqual({ route: "/projects/p/sessions/s" });
		expect(at("/#/projects/p")).toBeNull();
	});

	it("keep a share token out of the address, and give it once", () => {
		history.replaceState(null, "", "/app/share#org/secret-token");
		openAddressLink();
		expect(location.href).not.toContain("secret-token");
		expect(takePendingShare()).toBe("ao-app://share/org/secret-token");
		expect(takePendingShare()).toBeNull();
	});
});

describe("machines", () => {
	const machine = { hostId: "h_1", label: "Box", url: "https://box.example" };
	let answers: Record<string, unknown>;

	beforeEach(() => {
		answers = { "/machines": { hosts: [machine] } };
		vi.stubGlobal("fetch", vi.fn(async (path: string) => (path in answers ? Response.json(answers[path]) : new Response(null, { status: 503 }))));
	});
	afterEach(() => vi.unstubAllGlobals());

	it("show the last known list when Cloud cannot answer", async () => {
		const remotes = createRemotesBridge();
		expect(await remotes.list!()).toEqual([machine]);
		vi.useFakeTimers({ now: Date.now() + 60_000 });
		answers = {};
		expect(await remotes.list!()).toEqual([machine]);
		vi.useRealTimers();
	});

	it("fail to connect in the words the host list reads", async () => {
		const remotes = createRemotesBridge();
		await remotes.list!();
		for (const status of ["offline", "unauthorized", "incompatible"]) {
			answers["/machines/h_1/connect"] = { status };
			await expect(remotes.connect!(machine.url, "h_1")).rejects.toThrow(new RegExp(` is ${status}$`));
		}
	});

	it("open a machine's files only through its own preview address", async () => {
		const remotes = createRemotesBridge();
		await remotes.list!();
		answers["/machines/h_1/preview"] = { bases: { s1: "/preview/v.k" } };
		const preview = (url: string) => remotes.previewUrl!("h_1", "s1", url);
		expect(await preview("http://ao-preview-artifact.s1.localhost:3001/report.html?artifactVersion=2")).toBe(`${location.origin}/preview/v.k/report.html?artifactVersion=2`);
		expect(await preview("/api/v1/sessions/s1/renders/r1")).toBe(`${location.origin}/host/h_1/api/v1/sessions/s1/renders/r1`);
		await expect(preview("http://localhost:5173/")).rejects.toThrow("desktop app");
	});
});
