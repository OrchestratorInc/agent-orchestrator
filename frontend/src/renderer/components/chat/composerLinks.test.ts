import { describe, expect, it } from "vitest";
import {
	continuesComposerUrl,
	isComposerWebUrl,
	isInsideInlineCode,
	precedesComposerUrlInvalidly,
	splitComposerLinks,
} from "./composerLinks";

describe("composerLinks", () => {
	it("splits a standalone pasted URL", () => {
		expect(splitComposerLinks("https://katagami.kevinliu.studio/")).toEqual([
			{
				text: "https://katagami.kevinliu.studio/",
				href: "https://katagami.kevinliu.studio/",
				start: 0,
				end: 33,
			},
		]);
		expect(splitComposerLinks("<https://example.com>")).toEqual([
			{ text: "<", start: 0, end: 1 },
			{ text: "https://example.com", href: "https://example.com", start: 1, end: 20 },
			{ text: ">", start: 20, end: 21 },
		]);
	});

	it("splits URLs in prose and strips trailing sentence punctuation", () => {
		expect(splitComposerLinks("Check https://example.com/docs, and (https://foo.bar/baz).")).toEqual([
			{ text: "Check ", start: 0, end: 6 },
			{ text: "https://example.com/docs", href: "https://example.com/docs", start: 6, end: 30 },
			{ text: ", and (", start: 30, end: 37 },
			{ text: "https://foo.bar/baz", href: "https://foo.bar/baz", start: 37, end: 56 },
			{ text: ").", start: 56, end: 58 },
		]);
	});

	it("preserves balanced parentheses inside URLs", () => {
		expect(splitComposerLinks("See https://en.wikipedia.org/wiki/Foo_(bar) for details")).toEqual([
			{ text: "See ", start: 0, end: 4 },
			{
				text: "https://en.wikipedia.org/wiki/Foo_(bar)",
				href: "https://en.wikipedia.org/wiki/Foo_(bar)",
				start: 4,
				end: 43,
			},
			{ text: " for details", start: 43, end: 55 },
		]);
	});

	it("accepts localhost and IP URLs while rejecting incomplete hosts", () => {
		expect(isComposerWebUrl("http://localhost:3000/app")).toBe(true);
		expect(isComposerWebUrl("http://127.0.0.1:8080")).toBe(true);
		expect(isComposerWebUrl("https://example.")).toBe(false);
		expect(isComposerWebUrl("https://a")).toBe(false);
		expect(isComposerWebUrl("https://")).toBe(false);
		expect(isComposerWebUrl("ftp://example.com")).toBe(false);
	});

	it("skips URLs inside inline code spans (including multi-backtick and multi-line spans) and markdown link targets", () => {
		expect(splitComposerLinks("Run `https://example.com` now")).toEqual([
			{ text: "Run `https://example.com` now", start: 0, end: 29 },
		]);
		expect(splitComposerLinks("Run ``a ` https://example.com`` now")).toEqual([
			{ text: "Run ``a ` https://example.com`` now", start: 0, end: 35 },
		]);
		expect(splitComposerLinks("Run `curl\nhttps://inside.example` and https://outside.example")).toEqual([
			{ text: "Run `curl\nhttps://inside.example` and ", start: 0, end: 38 },
			{ text: "https://outside.example", href: "https://outside.example", start: 38, end: 61 },
		]);
		for (const text of [
			"See [docs](https://example.com/docs)",
			"See [Release [draft]](<https://example.com/a_(b)>)",
			"See [Release [draft]]( https://example.com/a_(b))",
		]) {
			expect(splitComposerLinks(text)).toEqual([{ text, start: 0, end: text.length }]);
		}
	});

	it("skips URLs without a leading boundary", () => {
		expect(splitComposerLinks("prefixhttps://example.com")).toEqual([
			{ text: "prefixhttps://example.com", start: 0, end: 25 },
		]);
	});

	it("distinguishes URL continuation characters from trailing prose punctuation", () => {
		expect(continuesComposerUrl("/about")).toBe(true);
		expect(continuesComposerUrl("?q=1")).toBe(true);
		expect(continuesComposerUrl(":8080")).toBe(true);
		expect(continuesComposerUrl("#top")).toBe(true);
		expect(continuesComposerUrl("a")).toBe(true);
		expect(continuesComposerUrl("?")).toBe(false);
		expect(continuesComposerUrl(":")).toBe(false);
		expect(continuesComposerUrl(": next")).toBe(false);
		expect(continuesComposerUrl(" hello")).toBe(false);
		expect(continuesComposerUrl(".")).toBe(false);
		expect(continuesComposerUrl(",")).toBe(false);
		expect(continuesComposerUrl(")")).toBe(false);
	});

	it("detects invalid leading context and inline backticks (including multi-backtick runs)", () => {
		expect(precedesComposerUrlInvalidly("check ")).toBe(false);
		expect(precedesComposerUrlInvalidly("(")).toBe(false);
		expect(precedesComposerUrlInvalidly("<")).toBe(false);
		expect(precedesComposerUrlInvalidly("[docs](")).toBe(true);
		expect(precedesComposerUrlInvalidly("[docs](<")).toBe(true);
		expect(precedesComposerUrlInvalidly("[docs]( ")).toBe(true);
		expect(precedesComposerUrlInvalidly("foo")).toBe(true);
		expect(isInsideInlineCode("run `curl ", 10)).toBe(true);
		expect(isInsideInlineCode("run `curl` ", 11)).toBe(false);
		expect(isInsideInlineCode("run ``curl ", 11)).toBe(true);
		expect(isInsideInlineCode("run ``a ` b ", 12)).toBe(true);
		expect(isInsideInlineCode("run ``a ` b`` ", 14)).toBe(false);
	});
});
