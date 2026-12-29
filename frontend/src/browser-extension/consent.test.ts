// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { ChromeApi } from "./chrome-api";
import { ConsentManager } from "./consent";

function fakeChrome() {
	const data: Record<string, unknown> = {};
	const removed = new Set<(id: number) => void>();
	const messages = new Set<(message: unknown, sender: unknown, respond: (value?: unknown) => void) => unknown>();
	const created: string[] = [];
	const chrome = {
		runtime: {
			id: "ext",
			getURL: (path: string) => `chrome-extension://ext/${path}`,
			onMessage: { addListener: (cb: never) => messages.add(cb), removeListener: () => undefined },
		},
		windows: {
			create: async ({ url }: { url: string }) => {
				created.push(url);
				return { id: 7, focused: true };
			},
			remove: async () => undefined,
			onRemoved: { addListener: (cb: never) => removed.add(cb), removeListener: () => undefined },
		},
		storage: {
			local: {
				get: async (key: string) => (key in data ? { [key]: structuredClone(data[key]) } : {}),
				set: async (items: Record<string, unknown>) => {
					await new Promise((resolve) => setTimeout(resolve, 5));
					Object.assign(data, structuredClone(items));
				},
			},
		},
	} as unknown as ChromeApi;
	const send = (message: unknown, url = "chrome-extension://ext/consent.html?session=s1") =>
		new Promise((resolve) => {
			for (const cb of messages) cb(message, { id: "ext", url }, resolve);
		});
	const closeWindow = () => removed.forEach((cb) => cb(7));
	return { chrome, created, send, closeWindow };
}

describe("ConsentManager", () => {
	it("is not fooled by the consent window closing while Allow is stored", async () => {
		const fake = fakeChrome();
		const consent = new ConsentManager(fake.chrome);
		consent.start();
		const pending = consent.ensure("s1");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(fake.created[0]).toContain("consent.html?session=s1");
		const ack = fake.send({ type: "ao-consent-decision", sessionId: "s1", allow: true, trusted: true });
		fake.closeWindow(); // The page closes itself right after clicking.
		await expect(pending).resolves.toMatchObject({ trusted: true });
		await expect(ack).resolves.toEqual({ ok: true });
		await expect(consent.ensure("s1")).resolves.toMatchObject({ trusted: true });
	});

	it("treats closing the window without answering as a denial", async () => {
		const fake = fakeChrome();
		const consent = new ConsentManager(fake.chrome);
		consent.start();
		const pending = consent.ensure("s2");
		await new Promise((resolve) => setTimeout(resolve, 0));
		fake.closeWindow();
		await expect(pending).rejects.toMatchObject({ code: "BROWSER_CHROME_CONSENT_DENIED" });
	});

	it("ignores decisions that do not come from the consent page", async () => {
		const fake = fakeChrome();
		const consent = new ConsentManager(fake.chrome);
		consent.start();
		const pending = consent.ensure("s3");
		await new Promise((resolve) => setTimeout(resolve, 0));
		void fake.send({ type: "ao-consent-decision", sessionId: "s3", allow: true, trusted: true }, "https://evil.test/");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(await consent.approvals()).toEqual({});
		await consent.revoke();
		await expect(pending).rejects.toMatchObject({ code: "BROWSER_CHROME_STOPPED" });
	});

	it("remembers allowing every session until a person revokes it, not when a session ends", async () => {
		const { chrome, created } = fakeChrome();
		const consent = new ConsentManager(chrome);
		consent.start();
		const first = consent.ensure("s1");
		await waitForPrompt(created, 1);
		await consent.decide({ type: "ao-consent-decision", sessionId: "s1", allow: true, trusted: true, allSessions: true });
		await first;

		await expect(consent.ensure("s2")).resolves.toMatchObject({ trusted: true });
		expect(created).toHaveLength(1);

		// A session ending keeps the choice.
		await consent.revoke("s1");
		await expect(consent.ensure("s3")).resolves.toMatchObject({ trusted: true });
		expect(created).toHaveLength(1);

		// A person revoking one session ends it, and the next session asks again.
		await consent.revoke("s3", true);
		const asked = consent.ensure("s4");
		await waitForPrompt(created, 2);
		await consent.decide({ type: "ao-consent-decision", sessionId: "s4", allow: false, trusted: false });
		await expect(asked).rejects.toMatchObject({ code: "BROWSER_CHROME_CONSENT_DENIED" });
	});

	it("does not treat allowing one session as allowing every session", async () => {
		const { chrome, created } = fakeChrome();
		const consent = new ConsentManager(chrome);
		consent.start();
		const first = consent.ensure("s1");
		await waitForPrompt(created, 1);
		await consent.decide({ type: "ao-consent-decision", sessionId: "s1", allow: true, trusted: true });
		await first;
		const second = consent.ensure("s2");
		await waitForPrompt(created, 2);
		await consent.decide({ type: "ao-consent-decision", sessionId: "s2", allow: false, trusted: false });
		await expect(second).rejects.toMatchObject({ code: "BROWSER_CHROME_CONSENT_DENIED" });
	});

	it("the kill switch ends allowing every session", async () => {
		const { chrome, created } = fakeChrome();
		const consent = new ConsentManager(chrome);
		consent.start();
		const first = consent.ensure("s1");
		await waitForPrompt(created, 1);
		await consent.decide({ type: "ao-consent-decision", sessionId: "s1", allow: true, trusted: true, allSessions: true });
		await first;
		await consent.revoke();
		expect(consent.approvalFor(await consent.approvals(), "s2")).toBeUndefined();
	});

	it("keeps the kill switch's result when a session ends at the same moment", async () => {
		const { chrome, created } = fakeChrome();
		const consent = new ConsentManager(chrome);
		consent.start();
		const first = consent.ensure("s1");
		await waitForPrompt(created, 1);
		await consent.decide({ type: "ao-consent-decision", sessionId: "s1", allow: true, trusted: true, allSessions: true });
		await first;
		await Promise.all([consent.revoke("s1"), consent.revoke()]);
		expect(await consent.approvals()).toEqual({});
	});
});

async function waitForPrompt(created: string[], count: number): Promise<void> {
	await vi.waitFor(() => expect(created).toHaveLength(count));
}

describe("ConsentManager cancellation", () => {
	it("stops a cancelled command's wait but keeps the prompt for the others", async () => {
		const fake = fakeChrome();
		const consent = new ConsentManager(fake.chrome);
		consent.start();
		const controller = new AbortController();
		const cancelled = consent.ensure("s1", controller.signal);
		const other = consent.ensure("s1");
		await new Promise((resolve) => setTimeout(resolve, 0));
		controller.abort();
		await expect(cancelled).rejects.toMatchObject({ code: "BROWSER_COMMAND_CANCELED" });
		expect(fake.created).toHaveLength(1);
		await fake.send({ type: "ao-consent-decision", sessionId: "s1", allow: true, trusted: false });
		await expect(other).resolves.toMatchObject({ trusted: false });
	});

	it("refuses at once when the command was already cancelled", async () => {
		const fake = fakeChrome();
		const consent = new ConsentManager(fake.chrome);
		const controller = new AbortController();
		controller.abort();
		await expect(consent.ensure("s1", controller.signal)).rejects.toMatchObject({ code: "BROWSER_COMMAND_CANCELED" });
		expect(fake.created).toHaveLength(0);
	});

	it("opens no prompt when the session was revoked while its consent was being read", async () => {
		const fake = fakeChrome();
		const consent = new ConsentManager(fake.chrome);
		const controller = new AbortController();
		const cancelled = consent.ensure("s1", controller.signal);
		const other = consent.ensure("s1");
		const unrelated = consent.ensure("s2");
		unrelated.catch(() => undefined);
		controller.abort();
		const revoked = consent.revoke("s1");
		await expect(cancelled).rejects.toMatchObject({ code: "BROWSER_COMMAND_CANCELED" });
		await expect(other).rejects.toMatchObject({ code: "BROWSER_CHROME_STOPPED" });
		await revoked;
		expect(fake.created.map((url) => new URL(url).searchParams.get("session"))).toEqual(["s2"]);
	});

	it.each(["before", "after"])("closes the prompt of a session revoked %s its window opened", async (when) => {
		const fake = fakeChrome();
		const closed: number[] = [];
		let open!: () => void;
		const opened = new Promise<void>((resolve) => { open = resolve; });
		const create = fake.chrome.windows.create;
		fake.chrome.windows.create = async (options) => {
			const window = await create(options);
			await opened;
			return window;
		};
		fake.chrome.windows.remove = async (id) => { closed.push(id); };
		const consent = new ConsentManager(fake.chrome);
		const asked = expect(consent.ensure("s1")).rejects.toMatchObject({ code: "BROWSER_CHROME_STOPPED" });
		await waitForPrompt(fake.created, 1);
		if (when === "after") open();
		await new Promise((resolve) => setTimeout(resolve, 0));
		await consent.revoke("s1");
		open();
		await asked;
		await vi.waitFor(() => expect(closed).toEqual([7]));
	});
});
