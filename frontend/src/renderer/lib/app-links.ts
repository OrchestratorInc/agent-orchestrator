import type { GlobalSettingsSection, ProjectSettingsSection } from "../stores/ui-store";
import { findSettingsTarget, SETTINGS_FOCUS_HIGHLIGHT_MS } from "./settings-focus";

// In-app links to places in the app, on the ao:// scheme session links use
// (session-links.ts). A link opens in place when clicked inside the app:
//
//   ao://settings[/{section}]                       Settings, or one of its pages
//   ao://artifacts                                  the Artifacts page
//   ao://automations                                the Automations page
//   ao://projects/{project-id}                      a project's board
//   ao://projects/{project-id}/settings[/{section}] a project's settings
//
// Any of them may end in `#{anchor}`: a section of the page (its heading or a
// setting's label, lowercase with hyphens, or an element id), scrolled to and
// briefly outlined. Agents learn this format from their prompt and the
// using-ao skill (backend/internal/session_manager/prompt.go and
// backend/internal/skillassets/using-ao/commands/links.md); keep them in step.

export type AppLinkTarget =
	| { kind: "settings"; section?: string; anchor?: string }
	| { kind: "artifacts"; anchor?: string }
	| { kind: "automations"; automation?: string; anchor?: string }
	| { kind: "project"; projectId: string; anchor?: string }
	| { kind: "projectSettings"; projectId: string; section?: string; anchor?: string };

const PREFIX = "ao://";

/** Settings pages by the name a link uses: each page id, its kebab-case form, and the name the page shows. */
const GLOBAL_SECTIONS: Record<string, GlobalSettingsSection> = {
	general: "general",
	agents: "harness",
	harness: "harness",
	connectors: "connectors",
	teams: "teams",
	notifications: "notifications",
	billing: "billing",
	upgrade: "billing",
	"remote-hosts": "remoteHosts",
	remotehosts: "remoteHosts",
	coder: "coder",
	mobile: "mobile",
	secrets: "secrets",
	shortcuts: "shortcuts",
	"keyboard-shortcuts": "shortcuts",
	browser: "browserProfiles",
	"browser-profiles": "browserProfiles",
	browserprofiles: "browserProfiles",
	"computer-use": "computerUse",
	computeruse: "computerUse",
	diagnostics: "diagnostics",
	updates: "updates",
	help: "help",
};

const PROJECT_SECTIONS: readonly ProjectSettingsSection[] = ["general", "agents", "sandbox", "environment", "scripts", "repositories", "instructions", "secrets", "sharing"];
/**
 * Project settings pages only a Cloud project has, and pages a remote host's
 * project lacks (SettingsDialog's list). Instructions can be on any project,
 * depending on the daemon; the dialog itself shows General when it is not.
 */
const CLOUD_ONLY_SECTIONS: ReadonlySet<ProjectSettingsSection> = new Set(["repositories", "sandbox", "secrets", "sharing"]);
const LOCAL_MACHINE_SECTIONS: ReadonlySet<ProjectSettingsSection> = new Set(["scripts", "environment"]);

/** What a link needs to know about the project it names. */
export type AppLinkProject = { cloud: boolean };

/** The Settings page a link's section names, case-insensitively. */
export function globalSettingsSection(name: string): GlobalSettingsSection | undefined {
	return Object.hasOwn(GLOBAL_SECTIONS, name.toLowerCase()) ? GLOBAL_SECTIONS[name.toLowerCase()] : undefined;
}

/** The project settings page a link's section names, case-insensitively. */
export function projectSettingsSection(name: string): ProjectSettingsSection | undefined {
	return PROJECT_SECTIONS.find((section) => section === name.toLowerCase());
}

/**
 * Strictly parse an in-app place link. Session and artifact links are
 * session-links.ts's; anything else, a query, or an empty segment is not a
 * place link. A section the app does not have still parses: opening it lands
 * on the nearest page and says so.
 */
export function parseAppLink(value: string): AppLinkTarget | undefined {
	if (!value.startsWith(PREFIX) || value.includes("?")) return undefined;
	const hash = value.indexOf("#");
	const path = hash < 0 ? value.slice(PREFIX.length) : value.slice(PREFIX.length, hash);
	let anchor: string | undefined;
	if (hash >= 0) {
		anchor = decode(value.slice(hash + 1))?.trim();
		if (!anchor || anchor.length > 120 || /[\u0000-\u001f]/.test(anchor)) return undefined;
	}
	const raw = path.split("/");
	if (raw.some((segment) => segment.length === 0)) return undefined;
	const segments = raw.map(decode);
	if (segments.some((segment) => !segment?.trim() || segment.includes("/"))) return undefined;
	const [head, id, sub, section, ...rest] = segments as string[];
	const withAnchor = <T extends object>(target: T) => (anchor ? { ...target, anchor } : target);
	if (head === "settings" && sub === undefined) return withAnchor({ kind: "settings" as const, ...(id ? { section: id } : {}) });
	if (head === "artifacts" && id === undefined) return withAnchor({ kind: "artifacts" as const });
	if (head === "automations" && sub === undefined) return withAnchor({ kind: "automations" as const, ...(id ? { automation: id } : {}) });
	if (head !== "projects" || !id || rest.length > 0) return undefined;
	if (sub === undefined) return withAnchor({ kind: "project" as const, projectId: id });
	if (sub !== "settings") return undefined;
	return withAnchor({ kind: "projectSettings" as const, projectId: id, ...(section ? { section } : {}) });
}

export function isAppLink(value: string): boolean {
	return parseAppLink(value) !== undefined;
}

/** Where an in-app link opens, and what to tell the person when it lands somewhere else. */
export type AppLinkPlan =
	| { open: "settings"; section?: GlobalSettingsSection; anchor?: string; notice?: string }
	| { open: "projectSettings"; projectId: string; section?: ProjectSettingsSection; anchor?: string; notice?: string }
	| { open: "project"; projectId: string; anchor?: string }
	| { open: "/artifacts" | "/automations"; automation?: string; anchor?: string }
	| { open: "/"; notice: string };

/**
 * Resolve a parsed link against what exists: a section the app or the project
 * lacks opens its page's first section, and a project that no longer exists
 * opens Home, each with a notice. `findProject` is undefined when projects
 * could not be listed: the link is then trusted. `remote` is a remote host's project.
 */
export function planAppLink(target: AppLinkTarget, findProject?: (projectId: string) => AppLinkProject | undefined, remote = false): AppLinkPlan {
	const anchor = target.anchor ? { anchor: target.anchor } : {};
	switch (target.kind) {
		case "settings": {
			if (!target.section) return { open: "settings", ...anchor };
			const section = globalSettingsSection(target.section);
			return section
				? { open: "settings", section, ...anchor }
				: { open: "settings", notice: `Settings has no ${quoted(target.section)} section, so it opened on General.` };
		}
		case "artifacts":
			return { open: "/artifacts", ...anchor };
		case "automations":
			return { open: "/automations", ...(target.automation ? { automation: target.automation } : {}), ...anchor };
		case "project":
		case "projectSettings": {
			const project = findProject?.(target.projectId);
			if (findProject && !project) return { open: "/", notice: `Project ${quoted(target.projectId)} no longer exists, so Home opened instead.` };
			if (target.kind === "project") return { open: "project", projectId: target.projectId, ...anchor };
			if (!target.section) return { open: "projectSettings", projectId: target.projectId, ...anchor };
			const known = projectSettingsSection(target.section);
			const section = known
				&& !(project && CLOUD_ONLY_SECTIONS.has(known) && !project.cloud)
				&& !(remote && LOCAL_MACHINE_SECTIONS.has(known))
				? known
				: undefined;
			return section
				? { open: "projectSettings", projectId: target.projectId, section, ...anchor }
				: { open: "projectSettings", projectId: target.projectId, notice: `This project's settings have no ${quoted(target.section)} section, so they opened on General.` };
		}
	}
}

/** The notice for a section anchor that never showed up on its page. */
export function missingAnchorNotice(anchor: string): string {
	return `Couldn't find ${quoted(anchor)} on this page, so it opened at the top.`;
}

/** Longest piece of a link shown in a notice: a link is agent-written text, never the app's own words. */
const NOTICE_VALUE_MAX = 40;

/** A link's value quoted for a notice, cut to NOTICE_VALUE_MAX code points. */
export function quoted(value: string): string {
	const chars = [...value.replace(/\s+/g, " ").trim()];
	return `"${chars.length > NOTICE_VALUE_MAX ? `${chars.slice(0, NOTICE_VALUE_MAX - 1).join("")}…` : chars.join("")}"`;
}

function decode(segment: string): string | undefined {
	try {
		return decodeURIComponent(segment);
	} catch {
		return undefined;
	}
}

// A page's sections can render after it opens (Settings pages load their
// rows), so the lookup retries for a few seconds, as settings focus does.
const ANCHOR_RETRY_MS = 100;
const ANCHOR_ATTEMPTS = 40;

/**
 * The element an anchor names inside `root`: an element id, else a heading or
 * setting showing one of `labels` (the anchor's label in the app's language),
 * else one whose label the anchor spells.
 */
export function findAnchorTarget(root: ParentNode, anchor: string, labels: readonly string[] = []): HTMLElement | null {
	const byId = root.querySelector<HTMLElement>(`[id="${CSS.escape(anchor)}"]`);
	if (byId) return byId;
	for (const label of labels) {
		const match = findSettingsTarget(root, label);
		if (match) return match;
	}
	return findSettingsTarget(root, anchor.replace(/[-_]+/g, " "));
}

/** Whether an English label is the one an anchor spells (`#built-in-browser` for "Built-in browser"). */
export function anchorSpells(anchor: string, label: string): boolean {
	const words = (text: string) => text.replace(/[-_\s]+/g, " ").trim().toLocaleLowerCase();
	return words(anchor) !== "" && words(anchor) === words(label);
}

/**
 * Scroll to the section `anchor` names inside the root `getRoot` returns and
 * outline it briefly. Resolves false when it never appears.
 */
let settingsNavigationSeq = 0;

export function currentSettingsNavigation(): number {
	return settingsNavigationSeq;
}

export function noteSettingsNavigation(): void {
	settingsNavigationSeq += 1;
}

export function revealAnchor(
	anchor: string,
	getRoot: () => ParentNode | null,
	labels: readonly string[] = [],
	shouldContinue: () => boolean = () => true,
): Promise<boolean> {
	return new Promise((resolve) => {
		let attempts = 0;
		const attempt = () => {
			if (!shouldContinue()) {
				resolve(false);
				return;
			}
			const root = getRoot();
			const target = root ? findAnchorTarget(root, anchor, labels) : null;
			if (target) {
				target.scrollIntoView({ block: target.tagName === "SECTION" ? "start" : "center" });
				flashHighlight(target);
				focusSection(target);
				resolve(true);
			} else if (++attempts < ANCHOR_ATTEMPTS && shouldContinue()) window.setTimeout(attempt, ANCHOR_RETRY_MS);
			else resolve(false);
		};
		// The first look waits a beat so a page that is switching is not read before it changes.
		window.setTimeout(attempt, ANCHOR_RETRY_MS);
	});
}

/**
 * Moves focus to the revealed section, as a fragment link does, so a screen
 * reader announces where the link went (the ring itself is aria-hidden). An
 * element that takes no focus gets tabindex -1 until focus leaves it.
 */
function focusSection(target: HTMLElement): void {
	const added = target.tabIndex < 0 && !target.hasAttribute("tabindex");
	if (added) {
		target.setAttribute("tabindex", "-1");
		target.addEventListener("blur", () => target.removeAttribute("tabindex"), { once: true });
	}
	target.focus({ preventScroll: true });
}

/**
 * The in-app link ring: a 2px accent ring 4px outside the
 * element, drawn on a layer above the app so no scroller clips it. Here it is
 * a brief "here it is": it fades in, holds, and fades out on opacity only
 * (none under reduced motion), and never takes a click.
 */
export function flashHighlight(element: HTMLElement, durationMs = SETTINGS_FOCUS_HIGHLIGHT_MS): () => void {
	const ring = document.createElement("div");
	ring.setAttribute("aria-hidden", "true");
	ring.dataset.aoLinkHighlight = "";
	Object.assign(ring.style, {
		position: "fixed",
		pointerEvents: "none",
		zIndex: "2147483647",
		borderRadius: "var(--radius-lg)",
		boxShadow: "0 0 0 2px var(--color-accent)",
	});
	const place = () => {
		const rect = element.getBoundingClientRect();
		Object.assign(ring.style, {
			left: `${rect.left - 4}px`,
			top: `${rect.top - 4}px`,
			width: `${rect.width + 8}px`,
			height: `${rect.height + 8}px`,
		});
	};
	place();
	document.body.append(ring);
	window.addEventListener("scroll", place, { capture: true, passive: true });
	window.addEventListener("resize", place);
	const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
	const fade = reduceMotion ? undefined : ring.animate?.([{ opacity: 0 }, { opacity: 1, offset: 0.1 }, { opacity: 1, offset: 0.75 }, { opacity: 0 }], { duration: durationMs, easing: "ease-out" });
	const timer = window.setTimeout(() => clear(), durationMs);
	const clear = () => {
		window.clearTimeout(timer);
		window.removeEventListener("scroll", place, { capture: true });
		window.removeEventListener("resize", place);
		fade?.cancel();
		ring.remove();
	};
	return clear;
}
