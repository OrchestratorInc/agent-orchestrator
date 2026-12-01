// The panel runtime's answer to the daemon's internal "describe" action: what
// a click or Enter would act on, so the approval gate can decide whether
// to ask the user first. Refs live inside agent-browser, so the element's role
// and name come from its snapshot, and the DOM facts (form, fields, position)
// from the visible control with that role and name.

import {
	approvalCropRect,
	approvalDescribeScript,
	type ApprovalDescribeRequest,
	type ApprovalElementFacts,
} from "../shared/browser-approval-describe";
import { sanitizeBrowserTitle, sanitizeBrowserURL } from "../shared/browser-sanitize";

type SnapshotEntry = { role: string; name: string; ref: string };

// The role and name of each ref in agent-browser's structured refs map, in ref
// order.
export function parseSnapshotEntries(snapshotRefs: unknown): SnapshotEntry[] {
	const entries: SnapshotEntry[] = [];
	if (!snapshotRefs || typeof snapshotRefs !== "object" || Array.isArray(snapshotRefs)) return entries;
	for (const [ref, value] of Object.entries(snapshotRefs)) {
		if (!/^e\d+$/.test(ref) || !value || typeof value !== "object" || Array.isArray(value)) continue;
		const { role, name } = value as { role?: unknown; name?: unknown };
		if (typeof role !== "string" || typeof name !== "string") continue;
		entries.push({ role, name, ref });
	}
	return entries.sort((a, b) => Number(a.ref.slice(1)) - Number(b.ref.slice(1)));
}

export type PanelApprovalPage = {
	url: string;
	title: string;
	/** Evaluate source text in the page (an isolated world). */
	evaluate: (code: string) => Promise<unknown>;
	/** Capture a viewport rectangle as base64 PNG, or undefined if unavailable. */
	capture: (rect: { x: number; y: number; width: number; height: number }) => Promise<string | undefined>;
};

export type PanelApprovalInput = {
	action: string;
	ref?: string;
	/** Capture the element too. The daemon asks only once it will prompt. */
	image?: boolean;
	/** The interactive snapshot: its refs, and its text for the engine's hints. */
	snapshot: () => Promise<{ refs: unknown; text?: string }>;
	/** The box of the exact element a ref names, from the engine; undefined when it cannot say. */
	box?: (ref: string) => Promise<{ x: number; y: number; width: number; height: number } | undefined>;
	page: PanelApprovalPage;
};

// What an unnamed element shows, from the engine's snapshot hint
// (`hint="icon:icon-zoom-out; in:Seat map"`), as words the gate can classify
// ("zoom out"). Its icon, image, and id say what the control does; `in:` only
// says where it sits.
export function snapshotIconName(text: string | undefined, ref: string): string {
	const line = text?.split("\n").find((entry) => entry.includes(`[ref=${ref}]`) || entry.includes(`ref=${ref},`));
	const hint = line?.match(/hint="([^"]+)"/)?.[1];
	if (!hint) return "";
	return hint
		.split(";")
		.map((part) => part.trim().match(/^(icon|img|id):(.+)$/)?.[2] ?? "")
		.flatMap((value) => value.split(/[\s_.\/-]+/))
		.filter((word) => word && !/^(icon|ico|fa|fas|far|bi|mdi|material|symbols?|btn|svg|png|jpg|img)$/i.test(word))
		.join(" ")
		.trim();
}

export type PanelApprovalDescription = {
	target: Partial<ApprovalElementFacts> & { pageUrl: string; pageTitle: string };
	/**
	 * The element was named but its form could not be read, or it has neither
	 * a name nor an icon to judge it by; the daemon asks rather than trust a
	 * benign verdict.
	 */
	partial?: true;
	/** For Enter: the id marked on the focused element, checked again at dispatch. */
	focus?: string;
	image?: string;
	untrustedExternalContent: true;
};

export async function describePanelApprovalTarget(input: PanelApprovalInput): Promise<PanelApprovalDescription> {
	const page = { pageUrl: sanitizeBrowserURL(input.page.url), pageTitle: sanitizeBrowserTitle(input.page.title) };
	let role = "";
	let name = "";
	let request: ApprovalDescribeRequest = { mode: "focused" };
	let unnamedWithoutIcon = false;
	if (input.action !== "press") {
		const { refs, text } = await input.snapshot();
		const entries = parseSnapshotEntries(refs);
		if (input.ref) {
			const wanted = input.ref.replace(/^@/, "");
			const hit = entries.find((entry) => entry.ref === wanted);
			if (hit) ({ role, name } = hit);
		}
		if (!role && !name) {
			return { target: page, untrustedExternalContent: true };
		}
		const ref = input.ref?.replace(/^@/, "");
		// An element with no name is judged by the icon it shows; with neither,
		// the gate asks.
		if (!name && ref) {
			name = snapshotIconName(text, ref);
			unnamedWithoutIcon = name === "";
		}
		// The exact element the engine resolves the ref to, found by its box:
		// a repeated name, a clickable div, or a name the page's own text does
		// not spell (an image's alt) cannot hide it.
		const box = ref && input.box ? await input.box(ref).catch(() => undefined) : undefined;
		if (box && box.width > 0 && box.height > 0) {
			request = { mode: "box", box, role, name };
		} else {
			// The DOM read finds the first visible control with this role and
			// name; when several share them it could describe another control's
			// form. Report only what the snapshot knows about the chosen one.
			if (entries.filter((entry) => entry.role === role && entry.name === name).length > 1) {
				return {
					target: { role, name, ...page },
					partial: true,
					untrustedExternalContent: true,
				};
			}
			request = { mode: "match", role, name };
		}
	}

	let facts: ApprovalElementFacts | null = null;
	let viewport = { width: 0, height: 0 };
	let focus: string | undefined;
	try {
		const evaluated = (await input.page.evaluate(approvalDescribeScript(request))) as
			| { facts?: ApprovalElementFacts | null; viewport?: { width: number; height: number }; focus?: string }
			| undefined;
		facts = evaluated?.facts ?? null;
		viewport = evaluated?.viewport ?? viewport;
		focus = evaluated?.focus;
	} catch {
		// A page that refuses scripts still has its accessibility role and name.
	}
	const target = {
		...(facts ?? {}),
		// The accessibility tree's role and name are what the agent addressed.
		...(role ? { role } : {}),
		...(name ? { name } : {}),
		...page,
	};
	const crop = input.image ? approvalCropRect(facts?.rect, viewport) : undefined;
	let image: string | undefined;
	if (crop) {
		try {
			image = await input.page.capture(crop);
		} catch {
			image = undefined;
		}
	}
	return {
		target,
		// A named element whose DOM could not be read has no form facts, and an
		// element with neither a name nor an icon cannot be judged.
		...((!facts && (role || name)) || unnamedWithoutIcon ? { partial: true as const } : {}),
		...(focus ? { focus } : {}),
		...(image ? { image } : {}),
		untrustedExternalContent: true,
	};
}
