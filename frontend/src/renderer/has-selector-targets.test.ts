// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A `:has()` on an ancestor (`X:has(…) … target`) makes Chromium re-check the
 * target under X whenever the `:has()` might change, and it finds targets by
 * their rarest key: id, then class, then attribute name, then tag. A target
 * that is only a tag (`div`, `button`, `svg`) or only `[data-slot]` (on nearly
 * every shadcn element) matches most of the page, so every streamed chat row
 * restyled the whole transcript: sending a message dropped most frames of the
 * glide. Give such a target its own class or attribute instead.
 *
 * The element that carries the `:has()` needs a key too. Chromium tests a bare
 * `:has(…)` on every element it reaches, so each node added to a streaming
 * reply restyled all of its ancestors (10 ms per node). Write
 * `:where(.key):has(…)`, which adds no specificity.
 */

const css = readFileSync(resolve(process.cwd(), "src/renderer/styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Splits at top-level commas or combinators, ignoring those inside parentheses and brackets. */
function splitTopLevel(text: string, at: (char: string) => boolean, keepEmpty = false): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < text.length; i += 1) {
		const char = text[i]!;
		if (char === "(" || char === "[") depth += 1;
		else if (char === ")" || char === "]") depth -= 1;
		else if (depth === 0 && at(char)) {
			parts.push(text.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(text.slice(start));
	return parts.map((part) => part.trim()).filter((part) => keepEmpty || part);
}

/** Takes the named pseudo-classes out of `text`, at any nesting depth, returning what is left, their arguments and their names. */
function extractPseudo(text: string, names: string[]): { rest: string; args: string[]; found: string[] } {
	const args: string[] = [];
	const found: string[] = [];
	let rest = "";
	let i = 0;
	while (i < text.length) {
		const name = names.find((candidate) => text.startsWith(`:${candidate}(`, i));
		if (!name) {
			rest += text[i];
			i += 1;
			continue;
		}
		const start = i + name.length + 2;
		let depth = 1;
		let end = start;
		while (end < text.length && depth > 0) {
			if (text[end] === "(") depth += 1;
			else if (text[end] === ")") depth -= 1;
			end += 1;
		}
		args.push(text.slice(start, end - 1));
		found.push(name);
		i = end;
	}
	return { rest, args, found };
}

/** Whether a compound carries a key rarer than a tag or `data-slot`, counting each `:is()`/`:where()` branch. */
function hasSpecificKey(compound: string): boolean {
	const own = extractPseudo(compound, ["not", "has"]).rest;
	const { rest: outside, args: branches } = extractPseudo(own, ["is", "where"]);
	const keyed = (text: string) => /[.#]-?[_a-zA-Z\\]/.test(text) || /\[(?!data-slot\b)[a-zA-Z-]+/.test(text);
	if (keyed(outside)) return true;
	return branches.length > 0 && branches.every((branch) => splitTopLevel(branch, (char) => char === ",").every(keyed));
}

const compoundsOf = (selector: string) => splitTopLevel(selector.replace(/\s*([>+~])\s*/g, "$1"), (char) => /[\s>+~]/.test(char));

/** A compound's own text, whether it carries a `:has()`, and the branches of its `:is()`/`:where()` (`naming`) and of those plus `:not()` (`all`), each as compounds. */
function topLevel(compound: string) {
	const { rest, args, found } = extractPseudo(compound, ["is", "where", "not", "has"]);
	const lists = (names: string[]) => args.filter((_, index) => names.includes(found[index]!)).map((list) => splitTopLevel(list, (char) => char === ",", true).map(compoundsOf));
	return { rest, has: found.includes("has"), naming: lists(["is", "where"]), all: lists(["is", "where", "not"]) };
}

/** Whether a compound names a class, an id or an attribute other than a bare `[data-slot]`, in itself or in the last compound of every `:is()`/`:where()` branch. */
function namesKey(compound: string): boolean {
	const { rest, naming } = topLevel(compound);
	return /[.#]-?[_a-zA-Z\\]|\[(?!data-slot\])[a-zA-Z-]+/.test(rest) || (naming.length > 0 && naming.every((branches) => branches.every((branch) => namesKey(branch.at(-1) ?? ""))));
}

/** Whether every element that carries a `:has()` in a compound has a key. A `:has()` on an earlier compound of a branch sits on another element, which needs its own. */
function hasAnchorKey(compound: string, named = false): boolean {
	const { has, all } = topLevel(compound);
	const keyed = named || namesKey(compound);
	if (has && !keyed) return false;
	return all.every((branches) => branches.every((branch) => branch.every((inner, index) => !inner.includes(":has(") || hasAnchorKey(inner, keyed && index === branch.length - 1))));
}

function hasAnchors(): { selector: string; anchor: string }[] {
	const found: { selector: string; anchor: string }[] = [];
	for (const match of css.matchAll(/([^{};]+)\{/g)) {
		const prelude = match[1]!.trim();
		if (prelude.startsWith("@") || !prelude.includes(":has(")) continue;
		for (const selector of splitTopLevel(prelude, (char) => char === ",")) {
			for (const anchor of compoundsOf(selector)) if (anchor.includes(":has(")) found.push({ selector, anchor });
		}
	}
	return found;
}

function ancestorHasTargets(): { selector: string; target: string }[] {
	const found: { selector: string; target: string }[] = [];
	for (const match of css.matchAll(/([^{};]+)\{/g)) {
		const prelude = match[1]!.trim();
		if (prelude.startsWith("@") || !prelude.includes(":has(")) continue;
		for (const selector of splitTopLevel(prelude, (char) => char === ",")) {
			const compounds = compoundsOf(selector);
			const target = compounds.at(-1)!;
			// The target's own `:has()` does not key it; hasSpecificKey looks past it.
			if (!compounds.slice(0, -1).some((compound) => compound.includes(":has("))) continue;
			found.push({ selector, target });
		}
	}
	return found;
}

describe("styles.css :has() rules", () => {
	it("finds the ancestor-:has() rules it checks", () => {
		expect(ancestorHasTargets().length).toBeGreaterThan(10);
	});

	it("gives every element matched under an ancestor :has() a class or a rare attribute", () => {
		const broad = ancestorHasTargets().filter(({ target }) => !hasSpecificKey(target.replace(/::?(?:before|after|marker|placeholder)$/, "")));
		expect(broad).toEqual([]);
	});

	it("gives every element that carries a :has() a class or an attribute", () => {
		expect(hasAnchors().length).toBeGreaterThan(40);
		expect(hasAnchors().filter(({ anchor }) => !hasAnchorKey(anchor))).toEqual([]);
	});

	it("flags a :has() that every element is tested for", () => {
		expect(hasAnchorKey(":has(>.chat-question-card)")).toBe(false);
		expect(hasAnchorKey(":has(+* [data-terminal-tab-frame][data-active])")).toBe(false);
		expect(hasAnchorKey("div:has(>input)")).toBe(false);
		expect(hasAnchorKey(":where(.browser-panel__tab, section):has(+*)")).toBe(false);
		expect(hasAnchorKey(":not(.safe):has([data-open])")).toBe(false);
		expect(hasAnchorKey(":where([data-bubble-stack]>*):has(>.chat-question-card)")).toBe(false);
		expect(hasAnchorKey(":is(:has(.b), .c)")).toBe(false);
		expect(hasAnchorKey(":where(:has(>.x))")).toBe(false);
		expect(hasAnchorKey("[data-slot]:has(.x)")).toBe(false);
		expect(hasAnchorKey(":where(:has(>.chat-question-card) [data-new-messages])")).toBe(false);
		expect(hasAnchorKey(":where(.card:has(>.chat-question-card) [data-new-messages])")).toBe(true);
		expect(hasAnchorKey(":where(.strip .tab, [data-dock]>[data-tab]):has(+*)")).toBe(true);
		expect(hasAnchorKey(":where([data-bubble-row]):has(>.chat-question-card)")).toBe(true);
		expect(hasAnchorKey(":where([data-bot-question], [data-answered-questions]):has(>[data-bubble-row]>.chat-question-card)")).toBe(true);
		expect(hasAnchorKey('[data-slot="inspector-container"]:has(.browser-panel)')).toBe(true);
		expect(hasAnchorKey(".toast-card[data-openable]:has([data-toast-open]:focus-visible)")).toBe(true);
	});

	it("flags the shapes that restyled the whole chat", () => {
		expect(hasSpecificKey("div")).toBe(false);
		expect(hasSpecificKey("svg:not(.ml-auto, .open-target-icon)")).toBe(false);
		expect(hasSpecificKey('[data-slot="session-content"]')).toBe(false);
		expect(hasSpecificKey(':is([data-slot="dialog-header"], [data-slot="dialog-title"]):not(.dialog-section-header)')).toBe(false);
		expect(hasSpecificKey("[data-session-content]")).toBe(true);
		expect(hasSpecificKey(":is([data-dialog-header], [data-dialog-title]):not(.dialog-section-header)")).toBe(true);
		expect(hasSpecificKey(".topbar-divider")).toBe(true);
		expect(hasSpecificKey("svg:has(> path)")).toBe(false);
		expect(hasSpecificKey("div:has(:is(.selected, :not(.hidden)))")).toBe(false);
		expect(hasSpecificKey(":is(.a, .b):not(:is(.c, :not(.d)))")).toBe(true);
	});
});
