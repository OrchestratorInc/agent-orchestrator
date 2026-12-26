import { afterEach, describe, expect, it, vi } from "vitest";
import { anchorSpells, findAnchorTarget, flashHighlight, parseAppLink, planAppLink, quoted, revealAnchor } from "./app-links";
import { findSessionLinks, isAoLink, parseSessionLink } from "./session-links";

describe("parseAppLink", () => {
	it("reads every place link", () => {
		expect(parseAppLink("ao://settings")).toEqual({ kind: "settings" });
		expect(parseAppLink("ao://settings/agents")).toEqual({ kind: "settings", section: "agents" });
		expect(parseAppLink("ao://settings/mobile#keep-awake")).toEqual({ kind: "settings", section: "mobile", anchor: "keep-awake" });
		expect(parseAppLink("ao://artifacts")).toEqual({ kind: "artifacts" });
		expect(parseAppLink("ao://automations#runs")).toEqual({ kind: "automations", anchor: "runs" });
		expect(parseAppLink("ao://automations/automation-1")).toEqual({ kind: "automations", automation: "automation-1" });
		expect(parseAppLink("ao://projects/my%20app")).toEqual({ kind: "project", projectId: "my app" });
		expect(parseAppLink("ao://projects/app/settings")).toEqual({ kind: "projectSettings", projectId: "app" });
		expect(parseAppLink("ao://projects/app/settings/scripts#setup")).toEqual({ kind: "projectSettings", projectId: "app", section: "scripts", anchor: "setup" });
	});

	it("rejects everything else, leaving session links to session-links", () => {
		for (const link of [
			"ao://",
			"ao://sessions/p/s",
			"ao://settings/",
			"ao://settings//x",
			"ao://settings/a/b",
			"ao://artifacts/x",
			"ao://automations/a/b",
			"ao://projects",
			"ao://projects/app/board",
			"ao://projects/app/settings/a/b",
			"ao://projects/a%2Fb",
			"ao://settings?x=1",
			"ao://settings#",
			"ao://settings#%E0",
			"https://settings/agents",
		]) expect(parseAppLink(link), link).toBeUndefined();
		expect(parseSessionLink("ao://settings/agents")).toBeUndefined();
	});

	it("is an ao link and is found in prose without its punctuation", () => {
		expect(isAoLink("ao://settings/mobile")).toBe(true);
		const text = "Open ao://settings/mobile#keep-awake, then (ao://projects/app).";
		expect(findSessionLinks(text).map((link) => link.text)).toEqual(["ao://settings/mobile#keep-awake", "ao://projects/app"]);
		expect(findSessionLinks("ao://settingsx/y and ao://sessions/p/s").map((link) => link.text)).toEqual(["ao://sessions/p/s"]);
	});
});

describe("planAppLink", () => {
	const exists = (id: string) => id === "app" ? { cloud: false } : id === "cloud-app" ? { cloud: true } : undefined;

	it("maps section names to pages", () => {
		expect(planAppLink(parseAppLink("ao://settings/Agents")!)).toEqual({ open: "settings", section: "harness" });
		expect(planAppLink(parseAppLink("ao://settings/computer-use#x")!)).toEqual({ open: "settings", section: "computerUse", anchor: "x" });
		expect(planAppLink(parseAppLink("ao://settings/secrets")!)).toEqual({ open: "settings", section: "secrets" });
		expect(planAppLink(parseAppLink("ao://projects/app/settings/environment")!, exists)).toEqual({ open: "projectSettings", projectId: "app", section: "environment" });
		expect(planAppLink(parseAppLink("ao://artifacts#top")!)).toEqual({ open: "/artifacts", anchor: "top" });
		expect(planAppLink(parseAppLink("ao://automations/automation-1")!)).toEqual({ open: "/automations", automation: "automation-1" });
		expect(planAppLink(parseAppLink("ao://projects/app")!, exists)).toEqual({ open: "project", projectId: "app" });
	});

	it("lands on the nearest page and says so", () => {
		expect(planAppLink(parseAppLink("ao://settings/nope#a")!)).toEqual({ open: "settings", notice: expect.stringContaining("\"nope\"") });
		expect(planAppLink(parseAppLink("ao://projects/app/settings/nope")!, exists)).toEqual({ open: "projectSettings", projectId: "app", notice: expect.stringContaining("\"nope\"") });
		expect(planAppLink(parseAppLink("ao://projects/gone/settings")!, exists)).toEqual({ open: "/", notice: expect.stringContaining("\"gone\" no longer exists") });
		// A page only Cloud projects have, or one a remote host's project lacks.
		expect(planAppLink(parseAppLink("ao://projects/app/settings/sharing")!, exists)).toEqual({ open: "projectSettings", projectId: "app", notice: expect.stringContaining("\"sharing\"") });
		expect(planAppLink(parseAppLink("ao://projects/cloud-app/settings/sharing")!, exists)).toEqual({ open: "projectSettings", projectId: "cloud-app", section: "sharing" });
		expect(planAppLink(parseAppLink("ao://projects/cloud-app/settings/secrets")!, exists)).toEqual({ open: "projectSettings", projectId: "cloud-app", section: "secrets" });
		expect(planAppLink(parseAppLink("ao://projects/app/settings/secrets")!, exists)).toEqual({ open: "projectSettings", projectId: "app", notice: expect.stringContaining("\"secrets\"") });
		expect(planAppLink(parseAppLink("ao://projects/app/settings/scripts")!, exists, true)).toEqual({ open: "projectSettings", projectId: "app", notice: expect.stringContaining("\"scripts\"") });
		// Projects could not be listed: the link is trusted.
		expect(planAppLink(parseAppLink("ao://projects/gone")!)).toEqual({ open: "project", projectId: "gone" });
	});
});

describe("quoted", () => {
	it("bounds agent text shown in a notice", () => {
		expect(quoted("mobile")).toBe("\"mobile\"");
		expect([...quoted("x".repeat(200))]).toHaveLength(42);
		expect(quoted("a\n\nb")).toBe("\"a b\"");
	});
});

describe("section anchors", () => {
	afterEach(() => {
		document.body.innerHTML = "";
		vi.useRealTimers();
	});

	it("finds an id, a heading, or a setting by its hyphenated label", () => {
		document.body.innerHTML = `<main>
			<section id="s"><h2>Keep awake</h2><div class="settings-row-bar" id="row"><span>Built-in browser</span></div></section>
			<div id="runs"></div></main>`;
		expect(findAnchorTarget(document.body, "runs")?.id).toBe("runs");
		expect(findAnchorTarget(document.body, "keep-awake")?.id).toBe("s");
		expect(findAnchorTarget(document.body, "built-in-browser")?.id).toBe("row");
		expect(findAnchorTarget(document.body, "missing")).toBeNull();
	});

	it("finds a section by its label in the app's language", () => {
		document.body.innerHTML = `<main><section id="s"><h2>Apparence</h2></section></main>`;
		expect(findAnchorTarget(document.body, "appearance")).toBeNull();
		expect(findAnchorTarget(document.body, "appearance", ["Apparence"])?.id).toBe("s");
		expect(anchorSpells("built-in-browser", "Built-in browser")).toBe(true);
		expect(anchorSpells("appearance", "Appearances")).toBe(false);
	});

	it("scrolls to the section and draws the brief ring, or reports it missing", async () => {
		vi.useFakeTimers();
		document.body.innerHTML = `<main><h2 id="later-host"></h2></main>`;
		const scrolled = vi.fn();
		const found = revealAnchor("keep-awake", () => document.querySelector("main"));
		// The section renders after the link opens the page.
		const section = document.createElement("section");
		section.innerHTML = "<h2>Keep awake</h2>";
		section.scrollIntoView = scrolled;
		document.querySelector("main")!.append(section);
		await vi.advanceTimersByTimeAsync(200);
		await expect(found).resolves.toBe(true);
		expect(scrolled).toHaveBeenCalledWith({ block: "start" });
		// Focus follows, so a screen reader announces the section; the temporary tabindex goes when focus leaves.
		expect(document.activeElement).toBe(section);
		expect(section.getAttribute("tabindex")).toBe("-1");
		section.blur();
		expect(section.hasAttribute("tabindex")).toBe(false);
		const ring = document.querySelector<HTMLElement>("[data-ao-link-highlight]");
		expect(ring?.style.boxShadow).toBe("0 0 0 2px var(--color-accent)");
		expect(ring?.style.pointerEvents).toBe("none");
		await vi.advanceTimersByTimeAsync(2_000);
		expect(document.querySelector("[data-ao-link-highlight]")).toBeNull();

		const missing = revealAnchor("nowhere", () => document.querySelector("main"));
		await vi.advanceTimersByTimeAsync(5_000);
		await expect(missing).resolves.toBe(false);
	});

	it("clears the ring early on request", () => {
		const clear = flashHighlight(document.body, 10_000);
		expect(document.querySelector("[data-ao-link-highlight]")).not.toBeNull();
		clear();
		expect(document.querySelector("[data-ao-link-highlight]")).toBeNull();
	});
});
