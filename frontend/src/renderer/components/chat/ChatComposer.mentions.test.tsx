import { act, fireEvent, render as rtlRender, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { $getRoot, $isTextNode, CONTROLLED_TEXT_INSERTION_COMMAND, type LexicalEditor } from "lexical";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sendTextToChat } from "../../lib/chat-context-bus";
import { chatDraftScopeKey, writeChatComposerText } from "../../lib/chat-drafts";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { readDraftMentions, writeDraftMentions } from "../../lib/chat-draft-mentions";
import type { CloudCpMentionCandidates } from "../../lib/cloud-cp/types";
import { useUiStore } from "../../stores/ui-store";
import type { ChatSkill } from "../../types/conversation";
import { deleteBackwardInLexicalEditor, lexicalEditorText, placeLexicalCaret, typeInLexicalEditor } from "../../test/lexical";
import { TooltipProvider } from "../ui/tooltip";
import { ChatComposer, type ComposerMentionSource } from "./ChatComposer";

function render(ui: ReactElement) {
	return rtlRender(ui, { wrapper: TooltipProvider });
}

const FILES = ["src/auth/session.ts", "src/auth/token.ts", "src/checkout/cart.ts", "README.md"];

// What the control plane answers for a member: people who can open the
// session (never the caller, though the menu also drops them), and teams.
const CANDIDATES: CloudCpMentionCandidates = {
	people: [
		{ userId: "u-ben", name: "Ben Ortiz", present: false, inSession: true },
		{ userId: "u-chen", name: "Chen Wei", present: true, inSession: true },
		{ userId: "u-cara", name: "Cara Diaz", present: false, inSession: false },
		{ userId: "u-me", name: "Asha Rao", present: true, inSession: true },
	],
	teams: [
		{ teamId: "t-checkout", name: "Checkout" },
		{ teamId: "t-platform", name: "Platform" },
	],
};

function mentions(overrides: Partial<ComposerMentionSource> = {}): ComposerMentionSource {
	return {
		onQuery: vi.fn(),
		candidates: CANDIDATES,
		workspaceName: "Northwind",
		selfUserId: "u-me",
		...overrides,
	};
}

function renderComposer(props: Partial<Parameters<typeof ChatComposer>[0]> = {}) {
	const onSend = vi.fn();
	const view = render(<ChatComposer onSend={onSend} filePaths={FILES} {...props} />);
	return { onSend, view, field: screen.getByLabelText("Message the agent") as HTMLElement };
}

/** Row labels, top to bottom, as the menu reads. */
function menuOutline(): string[] {
	const listbox = screen.getByRole("listbox");
	return [...listbox.querySelectorAll("[role=option]")].map((node) => (node.textContent ?? "").replace(/\s+/g, " ").trim());
}

/** A bare @ opens the tree; → goes into People, its first entry highlighted. */
async function openPeople(field: HTMLElement) {
	await typeInLexicalEditor(field, "check with @");
	await userEvent.keyboard("{ArrowRight}");
}

beforeEach(() => {
	localStorage.clear();
	useUiStore.setState({ chatSendKeyMode: "enter" });
});

describe("the @ menu", () => {
	it("turns a chip with letters typed against it into the plain text it reads as, and sends no mention of it", async () => {
		const { field, onSend } = renderComposer({ mentions: mentions() });
		await typeInLexicalEditor(field, "Ask @che");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(field.querySelector('[data-composer-token="person"]')).not.toBeNull());
		// The space after the chip goes, and letters follow it directly.
		await deleteBackwardInLexicalEditor(field);
		expect(lexicalEditorText(field)).toBe("Ask @Chen Wei");
		await typeInLexicalEditor(field, "n");
		await waitFor(() => expect(field.querySelector('[data-composer-token="person"]')).toBeNull());
		expect(lexicalEditorText(field)).toBe("Ask @Chen Wein");
		act(() => field.focus());
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalled());
		expect(onSend.mock.calls[0]![0]).toBe("Ask @Chen Wein");
		expect(onSend.mock.calls[0]![7] ?? []).toEqual([]);
	});

	it("offers files but no people or teams while editing a queued message, whose edit carries no mentions", async () => {
		const source = mentions();
		const { field } = renderComposer({ mentions: source, editingQueuedTurnId: "turn-queued", draftSeed: { id: "turn-queued:owner", text: "" } });
		await typeInLexicalEditor(field, "check with @c");
		const outline = menuOutline();
		expect(outline.join("\n")).toContain("cart.ts");
		expect(outline.join("\n")).not.toMatch(/Chen Wei|Checkout|Cara Diaz/);
		// Nor does it ask the control plane for people.
		expect(source.onQuery).not.toHaveBeenCalledWith("c");
	});

	it("puts People first on a bare @, ahead of Files", async () => {
		const { field } = renderComposer({ mentions: mentions() });
		await typeInLexicalEditor(field, "check with @");
		const outline = menuOutline();
		expect(outline[0]).toMatch(/^People/);
		expect(outline[1]).toMatch(/^Files/);
		expect(screen.getAllByRole("option")[0]).toHaveAttribute("aria-expanded", "false");
	});

	it("lists the session's people, teams, then the workspace's people inside People", async () => {
		const { field } = renderComposer({ mentions: mentions() });
		await openPeople(field);
		const outline = menuOutline();
		// A back row, then those here now first; the signed-in person is never offered.
		expect(outline.slice(1)).toEqual([
			expect.stringContaining("Chen Wei"),
			expect.stringContaining("Ben Ortiz"),
			expect.stringContaining("Checkout"),
			expect.stringContaining("Platform"),
			expect.stringContaining("Cara Diaz"),
		]);
		expect(outline.join("\n")).not.toContain("Asha Rao");
	});

	it("labels no row: no section headings, no Here now, no team sizes", async () => {
		const { field } = renderComposer({ mentions: mentions() });
		await openPeople(field);
		const listbox = screen.getByRole("listbox");
		expect(within(listbox).queryAllByRole("group")).toEqual([]);
		expect(listbox.textContent).not.toMatch(/Here now|In this session|\d+ (people|person)|can't open/i);
	});

	it("gives a guest only the people in the session, as the control plane answers for one", async () => {
		const guest = { people: [{ userId: "u-chen", name: "Chen Wei", present: true, inSession: true }], teams: [] };
		const { field } = renderComposer({ mentions: mentions({ candidates: guest, workspaceName: undefined }) });
		await openPeople(field);
		expect(menuOutline().slice(1)).toEqual([expect.stringContaining("Chen Wei")]);
	});

	it("leaves People out when the control plane returned no one", async () => {
		const { field } = renderComposer({ mentions: mentions({ candidates: { people: [], teams: [] } }) });
		await typeInLexicalEditor(field, "@");
		expect(menuOutline()[0]).toMatch(/^Files/);
		expect(menuOutline().some((line) => line.startsWith("People"))).toBe(false);
	});

	it("shows at most five of the session's people", async () => {
		const people = Array.from({ length: 8 }, (_, index) => ({ userId: `u-${index}`, name: `Person ${index}`, present: false, inSession: true }));
		const { field } = renderComposer({ mentions: mentions({ candidates: { people, teams: [] } }) });
		await openPeople(field);
		expect(menuOutline().slice(1)).toHaveLength(5);
	});

	it("narrows people and teams by what follows @, and reports the query", async () => {
		const source = mentions();
		const { field } = renderComposer({ mentions: source });
		await typeInLexicalEditor(field, "@pla");
		const outline = menuOutline();
		expect(outline.some((line) => line.includes("Platform"))).toBe(true);
		expect(outline.some((line) => line.includes("Chen Wei"))).toBe(false);
		await waitFor(() => expect(source.onQuery).toHaveBeenLastCalledWith("pla"));
	});

	it("shows only files for a query with a slash or a dot, and stops asking for people", async () => {
		const source = mentions();
		const { field } = renderComposer({ mentions: source });
		await typeInLexicalEditor(field, "@src/auth/");
		const outline = menuOutline();
		expect(outline.join("\n")).not.toMatch(/Chen Wei|Ben Ortiz|Checkout|Platform/);
		await waitFor(() => expect(source.onQuery).toHaveBeenLastCalledWith(undefined));
	});

	it("never opens inside an email address", async () => {
		const source = mentions();
		const { field } = renderComposer({ mentions: source });
		await typeInLexicalEditor(field, "write to ana@north");
		expect(screen.queryByRole("listbox")).toBeNull();
		expect(source.onQuery).not.toHaveBeenCalledWith(expect.any(String));
	});

	it("keeps files only, as before, without a mention source", async () => {
		const { field } = renderComposer();
		await typeInLexicalEditor(field, "@");
		expect(menuOutline()).toEqual([expect.stringMatching(/^Files/)]);
	});
});

describe("mention chips", () => {
	it("inserts a person chip, sends its name as text and the person as a typed token", async () => {
		const { field, onSend } = renderComposer({ mentions: mentions() });
		await typeInLexicalEditor(field, "@che");
		await userEvent.keyboard("{Enter}");
		expect(field.querySelector('[data-composer-token="person"]')).toHaveTextContent("Chen Wei");
		await typeInLexicalEditor(field, "can you look?");
		expect(lexicalEditorText(field)).toBe("@Chen Wei can you look?");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalled());
		const call = onSend.mock.calls[0]!;
		// The agent reads the text; the person travels beside it.
		expect(call[0]).toBe("@Chen Wei can you look?");
		expect(call[7]).toEqual([{ kind: "person", id: "u-chen", name: "Chen Wei" }]);
	});

	it.each(["{Enter}", "{Tab}"])("inserts the highlighted person's chip with %s", async (key) => {
		const { field } = renderComposer({ mentions: mentions() });
		await openPeople(field);
		await userEvent.keyboard("{ArrowDown}");
		await userEvent.keyboard(key);
		expect(field.querySelector('[data-composer-token="person"]')).toHaveTextContent("Ben Ortiz");
	});

	it("inserts a team chip by click; a team is mentioned like a person, with nothing asked", async () => {
		const { field, onSend } = renderComposer({ mentions: mentions() });
		await typeInLexicalEditor(field, "@");
		fireEvent.click(within(screen.getByRole("listbox")).getByText("People"));
		fireEvent.click(within(screen.getByRole("listbox")).getByText("Platform"));
		expect(field.querySelector('[data-composer-token="team"]')).toHaveTextContent("Platform");
		await typeInLexicalEditor(field, "heads up");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalled());
		expect(onSend.mock.calls[0]![0]).toBe("@Platform heads up");
		expect(onSend.mock.calls[0]![7]).toEqual([{ kind: "team", id: "t-platform", name: "Platform" }]);
	});

	it("replaces the live trigger range on pointer pick before the deferred snapshot runs", async () => {
		const { field, onSend } = renderComposer({ mentions: mentions() });
		await typeInLexicalEditor(field, "@");
		fireEvent.click(within(screen.getByRole("listbox")).getByText("People"));
		const benRow = within(screen.getByRole("listbox")).getByText("Ben Ortiz");
		const editor = (field as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor!;
		await act(async () => {
			field.focus();
			editor.update(() => $getRoot().selectEnd(), { discrete: true });
			editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "B");
		});
		fireEvent.mouseDown(benRow);
		fireEvent.click(benRow);
		expect(field.querySelector('[data-composer-token="person"]')).toHaveTextContent("Ben Ortiz");
		expect(lexicalEditorText(field)).toBe("@Ben Ortiz ");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalled());
		expect(onSend.mock.calls[0]![0]).toBe("@Ben Ortiz");
		expect(onSend.mock.calls[0]![7]).toEqual([{ kind: "person", id: "u-ben", name: "Ben Ortiz" }]);
	});

	it("rejects a stale pointer pick when the live trigger moved to a different key", async () => {
		const candidates = {
			people: [
				{ userId: "u-alice", name: "Alice", present: true, inSession: true },
				{ userId: "u-bob", name: "Bob", present: true, inSession: true },
			],
			teams: [],
		};
		const { field } = renderComposer({ mentions: mentions({ candidates }) });
		await typeInLexicalEditor(field, "@A");
		const aliceRow = within(screen.getByRole("listbox")).getByText("Alice");
		const editor = (field as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor!;
		await act(async () => {
			field.focus();
			editor.update(() => $getRoot().selectEnd(), { discrete: true });
			editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, " @B");
		});
		fireEvent.mouseDown(aliceRow);
		fireEvent.click(aliceRow);
		expect(field.querySelector("[data-composer-token]")).toBeNull();
		expect(lexicalEditorText(field)).toBe("@A @B");
	});

	it("sends a message without chips as before, with no tokens", async () => {
		const { field, onSend } = renderComposer({ mentions: mentions() });
		await typeInLexicalEditor(field, "no one named");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalledWith("no one named"));
	});

	it("keeps a file pick as a file chip", async () => {
		const { field, onSend } = renderComposer({ mentions: mentions() });
		await typeInLexicalEditor(field, "@cart");
		await userEvent.keyboard("{Enter}{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalledWith("src/checkout/cart.ts"));
	});

	it("carries the chips on a steer", async () => {
		const onSteer = vi.fn().mockResolvedValue(undefined);
		const { field, onSend } = renderComposer({ mentions: mentions(), onSteer, canSteer: true, willQueue: true });
		await typeInLexicalEditor(field, "@che");
		await userEvent.keyboard("{Enter}");
		await typeInLexicalEditor(field, "try the fake clock");
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", metaKey: true }));
		});
		await userEvent.click(screen.getByRole("button", { name: "Steer message" }));
		await waitFor(() => expect(onSteer).toHaveBeenCalled());
		const call = onSteer.mock.calls[0]!;
		expect(call[0]).toBe("@Chen Wei try the fake clock");
		expect(call[4]).toEqual([{ kind: "person", id: "u-chen", name: "Chen Wei" }]);
		expect(onSend).not.toHaveBeenCalled();
	});

	it("holds a send that names more than 20 people and teams", async () => {
		const people = Array.from({ length: 21 }, (_, index) => ({ userId: `u-${index}`, name: `Person${index}`, present: false, inSession: false }));
		const scope = chatDraftScopeKey({ sessionId: "session-many", incarnation: "session-many" });
		writeDraftMentions(scope, people.map((person) => ({ kind: "person" as const, id: person.userId, name: person.name })));
		const { field, onSend } = renderComposer({
			mentions: mentions({ candidates: { people, teams: [] } }),
			draftSeed: { id: "seed", text: people.map((person) => `@${person.name}`).join(" "), mentions: people.map((person) => ({ kind: "person" as const, id: person.userId, name: person.name })) },
		});
		await waitFor(() => expect(field.querySelectorAll('[data-composer-token="person"]')).toHaveLength(21));
		act(() => field.focus());
		await userEvent.keyboard("{Enter}");
		await screen.findByText("Mention at most 20 people and teams at once.");
		expect(onSend).not.toHaveBeenCalled();
	});

	it("brings a saved draft's chips back when the composer mounts again", async () => {
		const first = renderComposer({ mentions: mentions(), draftSessionId: "session-1" });
		await typeInLexicalEditor(first.field, "@che");
		await userEvent.keyboard("{Enter}");
		await typeInLexicalEditor(first.field, "hi");
		await waitFor(() => expect(readDraftMentions(chatDraftScopeKey({ sessionId: "session-1", incarnation: "session-1" }))).toEqual([
			{ kind: "person", id: "u-chen", name: "Chen Wei" },
		]));
		first.view.unmount();
		const second = renderComposer({ mentions: mentions(), draftSessionId: "session-1" });
		await waitFor(() => expect(second.field.querySelector('[data-composer-token="person"]')).toHaveTextContent("Chen Wei"));
		expect(lexicalEditorText(second.field)).toBe("@Chen Wei hi");
	});

	it("keeps where a saved orchestrator chip lives, so a restored draft still reaches Cloud or the other machine", () => {
		const bots = [
			{ kind: "bot" as const, id: "p1", name: "Nova", host: "Cloud", cloudOrgId: "org" },
			{ kind: "bot" as const, id: "p2", name: "Max", hostId: "h1", host: "Mac mini" },
		];
		writeDraftMentions("draft-bots", bots);
		expect(readDraftMentions("draft-bots")).toEqual(bots);
	});

	it("clears the saved chips once the draft is sent, so a later draft never revives them", async () => {
		const scope = chatDraftScopeKey({ sessionId: "session-chips", incarnation: "session-chips" });
		const first = renderComposer({ mentions: mentions(), draftSessionId: "session-chips" });
		await typeInLexicalEditor(first.field, "@che");
		await userEvent.keyboard("{Enter}");
		await typeInLexicalEditor(first.field, "hi");
		await waitFor(() => expect(readDraftMentions(scope)).toHaveLength(1));
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(first.onSend).toHaveBeenCalled());
		await waitFor(() => expect(localStorage.getItem(`ao.chatDraftMentions:${scope}`)).toBeNull());
	});
});

describe("mention chips that share a name", () => {
	const TWINS: CloudCpMentionCandidates = {
		people: [
			{ userId: "u-alex-1", name: "Alex Kim", present: false, inSession: true },
			{ userId: "u-alex-2", name: "Alex Kim", present: false, inSession: false },
		],
		teams: [],
	};

	it("keeps two people with one name distinct through a remount and the send", async () => {
		const first = renderComposer({ mentions: mentions({ candidates: TWINS }), draftSessionId: "session-twins" });
		await typeInLexicalEditor(first.field, "@ale");
		await userEvent.keyboard("{Enter}");
		await typeInLexicalEditor(first.field, "and @ale");
		await userEvent.keyboard("{ArrowDown}{Enter}");
		await typeInLexicalEditor(first.field, "look");
		first.view.unmount();
		const second = renderComposer({ mentions: mentions({ candidates: TWINS }), draftSessionId: "session-twins" });
		await waitFor(() => expect(second.field.querySelectorAll('[data-composer-token="person"]')).toHaveLength(2));
		act(() => second.field.focus());
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(second.onSend).toHaveBeenCalled());
		expect(second.onSend.mock.calls[0]![7]).toEqual([
			{ kind: "person", id: "u-alex-1", name: "Alex Kim" },
			{ kind: "person", id: "u-alex-2", name: "Alex Kim" },
		]);
	});

	it("keeps which person each chip names, in order, when one is named twice around the other", async () => {
		const scope = chatDraftScopeKey({ sessionId: "session-twice", incarnation: "session-twice" });
		const first = renderComposer({ mentions: mentions({ candidates: TWINS }), draftSessionId: "session-twice" });
		await typeInLexicalEditor(first.field, "@ale");
		await userEvent.keyboard("{Enter}");
		await typeInLexicalEditor(first.field, "and @ale");
		await userEvent.keyboard("{ArrowDown}{Enter}");
		await typeInLexicalEditor(first.field, "then @ale");
		await userEvent.keyboard("{Enter}");
		const ids = () => readDraftMentions(scope).map((mention) => mention.id);
		await waitFor(() => expect(ids()).toEqual(["u-alex-1", "u-alex-2", "u-alex-1"]));
		first.view.unmount();
		const second = renderComposer({ mentions: mentions({ candidates: TWINS }), draftSessionId: "session-twice" });
		await waitFor(() => expect(second.field.querySelectorAll('[data-composer-token="person"]')).toHaveLength(3));
		await typeInLexicalEditor(second.field, " ok");
		await waitFor(() => expect(lexicalEditorText(second.field)).toMatch(/ok$/));
		expect(ids()).toEqual(["u-alex-1", "u-alex-2", "u-alex-1"]);
	});

	it("brings the draft's chips back when browsing sent messages returns to it", async () => {
		const { field, onSend } = renderComposer({ mentions: mentions(), sentMessages: ["earlier question"] });
		await typeInLexicalEditor(field, "hi @che");
		await userEvent.keyboard("{Enter}");
		await placeLexicalCaret(field, 0);
		expect(!fireEvent.keyDown(field, { key: "ArrowUp" })).toBe(true);
		expect(lexicalEditorText(field)).toBe("earlier question");
		expect(!fireEvent.keyDown(field, { key: "ArrowDown" })).toBe(true);
		expect(field.querySelector('[data-composer-token="person"]')).toHaveTextContent("Chen Wei");
		act(() => field.focus());
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalled());
		expect(onSend.mock.calls[0]![7]).toEqual([{ kind: "person", id: "u-chen", name: "Chen Wei" }]);
	});
});

describe("picking a suggestion with the caret inside a word", () => {
	const skill = (name: string): ChatSkill => ({ name, displayName: name, description: "Look it over", source: "repo" });
	const DEPLOY = skill("deploy");

	it.each([
		["skill", "/deploy the diff", 4, "/deploy the diff"],
		["file", "open @cart.ts now", 9, "open src/checkout/cart.ts now"],
		["file before a comma", "open @cart.ts, now", 9, "open src/checkout/cart.ts , now"],
		["word typed against the next one", "fix @carthe bug", 8, "fix src/checkout/cart.ts the bug"],
		["skill typed against the next word", "/depthe diff", 4, "/deploy the diff"],
	])("replaces only the picked word: %s", async (_kind, typed, caret, sent) => {
		const { field, onSend } = renderComposer({ skills: [DEPLOY] });
		await typeInLexicalEditor(field, typed);
		await placeLexicalCaret(field, caret);
		await screen.findByRole("listbox");
		await userEvent.keyboard("{Enter}");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalled());
		expect(onSend.mock.calls[0]![0]).toBe(sent);
	});

	it("keeps the next word when only a separator in the file name makes it match", async () => {
		const { field, onSend } = renderComposer({ filePaths: ["src/car-the.ts"] });
		await typeInLexicalEditor(field, "fix @carthe bug");
		await placeLexicalCaret(field, 8);
		await screen.findByRole("listbox");
		await userEvent.keyboard("{Enter}");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalled());
		expect(onSend.mock.calls[0]![0]).toBe("fix src/car-the.ts the bug");
	});

	it.each([
		["keeps the next word when only a separator makes it match", "dep-theme", "/depthe diff", "/dep-theme the diff"],
		["replaces a whole name typed without its separators", "run-ao-fast", "/runaofast now", "/run-ao-fast now"],
	])("%s: skill", async (_case, name, typed, sent) => {
		const { field, onSend } = renderComposer({ skills: [skill(name)] });
		await typeInLexicalEditor(field, typed);
		await placeLexicalCaret(field, 4);
		await screen.findByRole("listbox");
		await userEvent.keyboard("{Enter}");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalled());
		expect(onSend.mock.calls[0]![0]).toBe(sent);
	});

	it("does not complete an exact skill name on its own while the word goes on past the caret", async () => {
		const { field } = renderComposer({ skills: [DEPLOY] });
		await typeInLexicalEditor(field, "/deployer");
		await placeLexicalCaret(field, 7);
		expect(field.querySelector('[data-composer-token="skill"]')).toBeNull();
		expect(lexicalEditorText(field)).toBe("/deployer");
	});

	it("does not complete a skill that loads after the word grew past the caret", async () => {
		const { field, onSend, view } = renderComposer({ skills: [] });
		await typeInLexicalEditor(field, "/deploy er");
		await placeLexicalCaret(field, 7);
		const editor = (field as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor!;
		await act(async () => {
			editor.update(() => {
				const node = $getRoot().getFirstDescendant();
				if (!$isTextNode(node)) throw new Error("Expected composer text");
				node.setTextContent("/deployer");
				node.select(7, 7);
			}, { discrete: true });
		});
		view.rerender(<ChatComposer onSend={onSend} filePaths={FILES} skills={[DEPLOY]} />);
		expect(field.querySelector('[data-composer-token="skill"]')).toBeNull();
		expect(lexicalEditorText(field)).toBe("/deployer");
	});
});

describe("a refused send with chips", () => {
	it("saves its chips beside the restored text, so a remount still draws them", async () => {
		const scope = chatDraftScopeKey({ sessionId: "session-refused", incarnation: "session-refused" });
		const onSend = vi.fn().mockRejectedValue(Object.assign(new Error("Someone you mentioned can't open this session."), { code: "validation_error", status: 422 }));
		const first = render(<ChatComposer onSend={onSend} filePaths={FILES} mentions={mentions()} draftSessionId="session-refused" />);
		const field = screen.getByLabelText("Message the agent") as HTMLElement;
		await typeInLexicalEditor(field, "@che");
		await userEvent.keyboard("{Enter}");
		await typeInLexicalEditor(field, "look");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalled());
		await waitFor(() => expect(field.querySelector('[data-composer-token="person"]')).toHaveTextContent("Chen Wei"));
		await waitFor(() => expect(readDraftMentions(scope)).toEqual([{ kind: "person", id: "u-chen", name: "Chen Wei" }]));
		first.unmount();
		const second = renderComposer({ mentions: mentions(), draftSessionId: "session-refused" });
		await waitFor(() => expect(second.field.querySelector('[data-composer-token="person"]')).toHaveTextContent("Chen Wei"));
	});

	it("skips redundant localStorage writes for repeated empty mention lists", () => {
		const scope = "mentions-empty-cache";
		const removeSpy = vi.spyOn(window.localStorage, "removeItem");
		const setSpy = vi.spyOn(window.localStorage, "setItem");
		try {
			writeDraftMentions(scope, []);
			expect(removeSpy).toHaveBeenCalledTimes(1);
			expect(setSpy).not.toHaveBeenCalled();
			removeSpy.mockClear();
			setSpy.mockClear();
			writeDraftMentions(scope, []);
			writeDraftMentions(scope, []);
			expect(removeSpy).not.toHaveBeenCalled();
			expect(setSpy).not.toHaveBeenCalled();
		} finally {
			removeSpy.mockRestore();
			setSpy.mockRestore();
		}
	});

	it("preserves pending debounced mentions when external text is added to the chat", async () => {
		const sessionId = "session-add-to-chat-mentions";
		const scope = chatDraftScopeKey({ sessionId, incarnation: sessionId });
		const first = renderComposer({ mentions: mentions(), draftSessionId: sessionId });
		await typeInLexicalEditor(first.field, "@che");
		await userEvent.keyboard("{Enter}");
		await typeInLexicalEditor(first.field, "check this");
		const rafSpy = vi.spyOn(window, "requestAnimationFrame");
		const cancelSpy = vi.spyOn(window, "cancelAnimationFrame");
		try {
			act(() => {
				expect(sendTextToChat(sessionId, "quoted line")).toBe(true);
			});
			expect(readDraftMentions(scope)).toEqual([{ kind: "person", id: "u-chen", name: "Chen Wei" }]);
			expect(first.field.querySelector('[data-composer-token="person"]')).toHaveTextContent("Chen Wei");
			first.view.unmount();
			expect(rafSpy).toHaveBeenCalled();
			for (const result of rafSpy.mock.results) {
				expect(cancelSpy).toHaveBeenCalledWith(result.value);
			}
		} finally {
			rafSpy.mockRestore();
			cancelSpy.mockRestore();
		}
	});
});

describe("mentioning another orchestrator", () => {
	const BOTS = [{ id: "web", name: "Bo", look: "blue" }, { id: "docs", name: "Dee", look: "green" }];

	it("lists the other orchestrators under Orchestrators on a bare @, and picks one as its bot chip", async () => {
		const { field, onSend } = renderComposer({ bots: BOTS });
		await typeInLexicalEditor(field, "ask @");
		expect(menuOutline().slice(0, 2)).toEqual(["Orchestrators", "Files"]);
		await userEvent.keyboard("{ArrowRight}");
		await waitFor(() => expect(menuOutline()).toEqual(["Orchestrators", "Bo", "Dee"]));
		await userEvent.keyboard("{ArrowDown}{Enter}");
		await waitFor(() => expect(field.querySelector('[data-composer-token="bot"]')).not.toBeNull());
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalled());
		expect(onSend.mock.calls[0]![7]).toEqual([{ kind: "bot", id: "docs", name: "Dee", look: "green", at: 0 }]);
	});

	it("narrows the other orchestrators as the name is typed", async () => {
		const { field } = renderComposer({ bots: BOTS });
		await typeInLexicalEditor(field, "ask @");
		await typeInLexicalEditor(field, "de");
		expect(menuOutline().join("\n")).toContain("Dee");
		expect(menuOutline().join("\n")).not.toContain("Bo");
	});

	it("offers a bot whose name has a dot beside the files that match", async () => {
		const { field } = renderComposer({ bots: [{ id: "api", name: "api.v2", look: "blue" }], filePaths: ["docs/api.v2.md"] });
		await typeInLexicalEditor(field, "ask @api.v2");
		await waitFor(() => expect(menuOutline().join("\n")).toContain("api.v2.md"));
		expect(menuOutline()[0]).toBe("api.v2");
	});

	it("sends a picked bot beside the text, and nothing for a name that was only typed or pasted", async () => {
		const { field, onSend } = renderComposer({ bots: BOTS });
		await typeInLexicalEditor(field, "ask @Bo");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(field.querySelector('[data-composer-token="bot"]')).not.toBeNull());
		await typeInLexicalEditor(field, "and quote \"@Dee\" too ");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalled());
		expect(onSend.mock.calls[0]![7]).toEqual([{ kind: "bot", id: "web", name: "Bo", look: "blue", at: 0 }]);
	});

	it("saves a picked bot when picking it leaves the text as it was", async () => {
		const scope = chatDraftScopeKey({ sessionId: "session-bot-pick", incarnation: "session-bot-pick" });
		const { field, view } = renderComposer({ bots: BOTS, draftSessionId: "session-bot-pick" });
		await typeInLexicalEditor(field, "@Bo ");
		await waitFor(() => expect(lexicalEditorText(field)).toBe("@Bo "));
		await placeLexicalCaret(field, 3);
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(field.querySelector('[data-composer-token="bot"]')).not.toBeNull());
		expect(lexicalEditorText(field)).toBe("@Bo ");
		view.unmount();
		expect(readDraftMentions(scope)).toEqual([{ kind: "bot", id: "web", name: "Bo", look: "blue", at: 0 }]);
	});

	it("never turns a typed name into a second bot chip when a draft is restored", () => {
		const scope = chatDraftScopeKey({ sessionId: "session-bot-restore", incarnation: "session-bot-restore" });
		writeChatComposerText({ sessionId: "session-bot-restore", incarnation: "session-bot-restore" }, "quote @Bo and ask @Bo ");
		writeDraftMentions(scope, [{ kind: "bot", id: "web", name: "Bo" }]);
		const { field } = renderComposer({ bots: BOTS, draftSessionId: "session-bot-restore" });
		expect(field.querySelectorAll('[data-composer-token="bot"]')).toHaveLength(1);
		expect(lexicalEditorText(field)).toBe("quote @Bo and ask @Bo ");
	});

	it("restores a picked bot onto the name it was picked at, not a typed one before it", async () => {
		const scope = chatDraftScopeKey({ sessionId: "session-bot-position", incarnation: "session-bot-position" });
		const first = renderComposer({ bots: BOTS, draftSessionId: "session-bot-position" });
		await typeInLexicalEditor(first.field, "quote @Bo and ask @Bo");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(first.field.querySelector('[data-composer-token="bot"]')).not.toBeNull());
		first.view.unmount();
		expect(readDraftMentions(scope)).toEqual([{ kind: "bot", id: "web", name: "Bo", look: "blue", at: 1 }]);
		const { field } = renderComposer({ bots: BOTS, draftSessionId: "session-bot-position" });
		const chip = field.querySelector('[data-composer-token="bot"]')!;
		const before = document.createRange();
		before.setStart(field, 0);
		before.setEndBefore(chip);
		expect(before.toString()).toContain("ask");
	});

	it("returns a message a bot refused to the box instead of holding it for retry", async () => {
		const onSend = vi.fn().mockRejectedValue(new AoError("BOT_PAUSED", "Bo is paused."));
		const { field } = renderComposer({ bots: BOTS, onSend, draftSessionId: "session-bot-refused" });
		await typeInLexicalEditor(field, "ask @Bo");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(field.querySelector('[data-composer-token="bot"]')).not.toBeNull());
		await userEvent.keyboard("{Enter}");
		expect(await screen.findByRole("alert")).toHaveTextContent("Bo is paused.");
		expect(lexicalEditorText(field)).toContain("ask @Bo");
		expect(field).toHaveAttribute("contenteditable", "true");
		expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
	});

	it("refuses a staged file beside a bot before anything is sent", async () => {
		const onSend = vi.fn();
		const { field } = renderComposer({ onSend, bots: BOTS, onStageAttachments: vi.fn().mockResolvedValue([".ao/attachments/notes.txt"]) });
		await typeInLexicalEditor(field, "ask @Bo");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(field.querySelector('[data-composer-token="bot"]')).not.toBeNull());
		fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(["hello"], "notes.txt", { type: "text/plain" })] } });
		await screen.findByRole("button", { name: "Remove notes.txt" });
		await userEvent.click(screen.getByRole("button", { name: "Send message" }));
		expect(await screen.findByText(/Files cannot be shared with another orchestrator/)).toBeTruthy();
		expect(onSend).not.toHaveBeenCalled();
	});

	it("stops offering to steer once a bot is picked", async () => {
		useUiStore.setState({ chatFollowUpMode: "steer" });
		const { field } = renderComposer({ bots: BOTS, onSteer: vi.fn(), willQueue: true, canSteer: true });
		await typeInLexicalEditor(field, "ask ");
		expect(screen.getByRole("button", { name: "Steer message" })).toBeInTheDocument();
		await typeInLexicalEditor(field, "@Bo");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(screen.getByRole("button", { name: "Queue message" })).toBeInTheDocument());
		expect(screen.queryByRole("button", { name: /steer/i })).toBeNull();
	});

	it("queues rather than steers a message that mentions a bot", async () => {
		const onSteer = vi.fn();
		const { field, onSend } = renderComposer({ bots: BOTS, onSteer, willQueue: true, canSteer: true });
		await typeInLexicalEditor(field, "ask @Bo");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(field.querySelector('[data-composer-token="bot"]')).not.toBeNull());
		await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
		await waitFor(() => expect(onSend).toHaveBeenCalled());
		expect(onSteer).not.toHaveBeenCalled();
	});
});
