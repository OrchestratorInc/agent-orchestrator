// @vitest-environment node
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { browserProfilePartition } from "../shared/browser-profiles";
import { sessionBrowserPartition } from "./browser-host/utils";
import { isLoopbackCookieDomain, startLiveCopy, type LiveCopySession } from "./browser-live-copy";
import type { RepairCookie } from "./browser-cookie-repair";

const PROFILE = "6f2c1a8e-4b3d-4c1e-9a7f-2d5e8b1c0a93";

class FakeJar extends EventEmitter {
	readonly store = new Map<string, RepairCookie>();
	readonly cookies = {
		get: async () => [...this.store.values()],
		set: async (details: { url: string; name: string; value: string; domain?: string; path?: string; expirationDate?: number }) => {
			const domain = details.domain ?? new URL(details.url).hostname;
			const key = `${domain}\0${details.name}\0${details.path ?? "/"}`;
			if (details.expirationDate === 1) this.store.delete(key);
			else this.store.set(key, { domain, name: details.name, value: details.value, path: details.path ?? "/" });
		},
		on: (event: "changed", listener: (...args: unknown[]) => void) => this.on(event, listener),
		removeListener: (event: "changed", listener: (...args: unknown[]) => void) => this.removeListener(event, listener),
	};

	value(name: string): string | undefined {
		return [...this.store.values()].find((cookie) => cookie.name === name)?.value;
	}

	change(cookie: RepairCookie, removed = false) {
		if (removed) this.store.delete(`${cookie.domain}\0${cookie.name}\0${cookie.path ?? "/"}`);
		else this.store.set(`${cookie.domain}\0${cookie.name}\0${cookie.path ?? "/"}`, cookie);
		this.emit("changed", {}, cookie, removed ? "explicit" : "inserted", removed);
	}
}

function setup() {
	const jars = new Map<string, FakeJar>();
	const jar = (partition: string) => {
		let found = jars.get(partition);
		if (!found) jars.set(partition, (found = new FakeJar()));
		return found;
	};
	const profileIds = [PROFILE];
	const copy = startLiveCopy({ profileIds: () => profileIds, session: (partition) => jar(partition) as unknown as LiveCopySession });
	const mac = jar(browserProfilePartition(PROFILE));
	const host = (hostId: string, profile = PROFILE) => jar(sessionBrowserPartition(profile, hostId));
	return { copy, mac, host, profileIds, jar };
}

const cookie = (name: string, value: string, domain = ".example.com"): RepairCookie => ({ name, value, domain, path: "/", secure: true });

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("browser live copy", () => {
	it("copies all profile cookies on switch-on", async () => {
		const { copy, mac, host } = setup();
		mac.change(cookie("sid", "mac"));
		mac.change(cookie("pref", "dark", "app.example.com"));
		await copy.setHosts(["h1"]);
		expect(host("h1").value("sid")).toBe("mac");
		expect(host("h1").value("pref")).toBe("dark");
	});

	it("holds ready until the initial copy for a new host finishes", async () => {
		const { copy, mac, host } = setup();
		mac.change(cookie("sid", "mac"));
		void copy.setHosts(["h1"]);
		await copy.ready();
		expect(host("h1").value("sid")).toBe("mac");
	});

	it("stops an initial copy when the host's browser row turns off", async () => {
		const { copy, mac, host } = setup();
		mac.change(cookie("sid", "mac"));
		mac.change(cookie("pref", "dark", "app.example.com"));
		const copying = copy.setHosts(["h1"]);
		await copy.setHosts([]);
		await copying;
		expect(host("h1").store.size).toBe(0);
	});

	it("skips loopback cookies", async () => {
		const { copy, mac, host } = setup();
		for (const domain of ["localhost", ".app.localhost", "127.0.0.1", "[::1]"]) mac.change(cookie(`c-${domain}`, "x", domain));
		await copy.setHosts(["h1"]);
		mac.change(cookie("late", "x", "localhost"));
		await settle();
		expect(host("h1").store.size).toBe(0);
		expect(["localhost", ".app.localhost", "127.0.0.5", "::1", "[::1]"].every(isLoopbackCookieDomain)).toBe(true);
		expect(["example.com", "localhost.example.com", "128.0.0.1"].some(isLoopbackCookieDomain)).toBe(false);
	});

	it("mirrors set and remove", async () => {
		const { copy, mac, host } = setup();
		await copy.setHosts(["h1", "h2"]);
		mac.change(cookie("sid", "mac"));
		await settle();
		expect(host("h1").value("sid")).toBe("mac");
		expect(host("h2").value("sid")).toBe("mac");
		mac.change(cookie("sid", "mac"), true);
		await settle();
		expect(host("h1").value("sid")).toBeUndefined();
	});

	it("a change during the first copy wins over the copy's snapshot", async () => {
		const { copy, mac, host } = setup();
		mac.change(cookie("a", "1"));
		mac.change(cookie("sid", "old"));
		const target = host("h1");
		const set = target.cookies.set;
		let first = true;
		target.cookies.set = async (details) => {
			if (first) {
				first = false;
				mac.change(cookie("sid", "old"), true);
			}
			return set(details);
		};
		await copy.setHosts(["h1"]);
		await settle();
		expect(target.value("a")).toBe("1");
		expect(target.value("sid")).toBeUndefined();
	});

	it("Mac wins", async () => {
		const { copy, mac, host } = setup();
		host("h1").change(cookie("sid", "agent"));
		await copy.setHosts(["h1"]);
		mac.change(cookie("sid", "mac"));
		await settle();
		expect(host("h1").value("sid")).toBe("mac");
	});

	it("switch-off keeps the jar", async () => {
		const { copy, mac, host } = setup();
		mac.change(cookie("sid", "mac"));
		await copy.setHosts(["h1"]);
		await copy.setHosts([]);
		mac.change(cookie("sid", "later"));
		await settle();
		expect(host("h1").value("sid")).toBe("mac");
	});

	it("agent sign-in stays in the host jar", async () => {
		const { copy, mac, host } = setup();
		await copy.setHosts(["h1"]);
		host("h1").change(cookie("agent", "signed-in"));
		await settle();
		expect(mac.value("agent")).toBeUndefined();
	});

	it("copies a profile added later for every host that is on", async () => {
		const { copy, profileIds, jar, host } = setup();
		await copy.setHosts(["h1"]);
		const later = "0b6f0c1e-9d2a-4d8e-8a51-3f0c9e7d2b14";
		profileIds.push(later);
		jar(browserProfilePartition(later)).change(cookie("sid", "second"));
		await copy.setHosts(["h1"]);
		expect(host("h1", later).value("sid")).toBe("second");
	});
});
