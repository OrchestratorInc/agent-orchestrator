import type { Node } from "prosemirror-model";
import { TextSelection, type EditorState, type Transaction } from "prosemirror-state";
import type { ArtifactPageChange } from "../hooks/useArtifactPageEdits";
import { MAX_ARTIFACT_TEXT_BYTES } from "./artifacts";
import { canonicalBlocks, childrenOf, misplacedMarks, nodeKey, placeOf, rawKey, readDoc, type DocFile } from "./doc-file";
import { mergeDoc } from "./doc-merge";
import { docSchema } from "./doc-schema";
import { imageMarkdown, writeWhatFits, type WrittenDoc } from "./doc-write";

/** Typing is saved once it pauses, and at least this often while it does not. */
const SAVE_PAUSE_MS = 800;
const SAVE_AT_LEAST_MS = 5000;
/** A save that failed is tried again after this, then twice that, up to the longest. */
const RETRY_MS = 1000;
const RETRY_AT_MOST_MS = 30_000;
/** A closed document stops trying after this many, and hands its text over instead. */
const CLOSED_TRIES = 6;

/** `conflict`: the file changed in a way the edits do not fit into. `formatting`: saved without it. `part`: some of it is not saved. */
export type DocTrouble = "conflict" | "tooBig" | "formatting" | "part";

export type DocSession = {
	view: { composing: boolean; readonly state: EditorState; updateState: (state: EditorState) => void };
	state: EditorState;
	/** The file the open document was last the same as. */
	base: DocFile;
	/** The file as someone else last wrote it, and what it has had for each block, so an undone change brings back exactly that. */
	origin: DocFile;
	known: Map<string, string>;
	/** What the file has in place of a block it cannot hold as it is, by that block's key. */
	stands: Map<string, Node>;
	/** Blocks the last save had to leave out, by key, and the whole document's keys then: no use trying the same again. */
	left: ReadonlySet<string>;
	leftOf: string | null;
	/** Saves on their way: more than one only when the document is handed over. */
	saving: number;
	/** The document in the save on its way, once that has read it. */
	sending: Node | null;
	failures: number;
	closed: boolean;
	timer: ReturnType<typeof setTimeout> | undefined;
	unsavedSince: number;
};

export type DocHost = {
	change: (change: ArtifactPageChange) => void;
	/** The open document is now this. */
	onState: (state: EditorState) => void;
	onUnsaved: (unsaved: boolean) => void;
	/** Someone else's version of the file is in the open document. */
	onTaken: (file: DocFile) => void;
	/** They changed the same words as the person, and both are there. */
	onBothKept: () => void;
	onTrouble: (trouble: DocTrouble) => void;
	/** Text of the open document may not reach the file: close and quit must ask, until a save succeeds or it is typed back. */
	onAtRisk: () => void;
	/** The document is closed and this text of it could not be saved: empty when only something taken out was not. */
	onLost: (text: string) => void;
};

const emptyDoc = () => docSchema.nodes.doc!.create(null, [docSchema.nodes.paragraph!.create()]);
export const docOf = (file: DocFile) => (file.nodes.length ? docSchema.nodes.doc!.create(null, file.nodes) : emptyDoc());

function remember(known: Map<string, string>, file: DocFile): void {
	file.nodes.forEach((node, i) => {
		const { end, start } = placeOf(node)!;
		if (!known.has(file.keys[i]!)) known.set(file.keys[i]!, file.source.slice(start, end));
	});
}

export function openDocSession<View extends DocSession["view"]>(base: DocFile, state: EditorState, view: View): DocSession & { view: View } {
	const known = new Map<string, string>();
	remember(known, base);
	return { base, origin: base, known, stands: new Map(), left: new Set(), leftOf: null, closed: false, saving: 0, sending: null, failures: 0, state, timer: undefined, unsavedSince: 0, view };
}

/** The blocks as the file is to have them. */
const stoodIn = ({ stands }: DocSession, blocks: readonly Node[]) => blocks.map((node) => stands.get(rawKey(node)) ?? node);
const blocksOf = (session: DocSession): Node[] => stoodIn(session, canonicalBlocks(childrenOf(session.state.doc)));
const keyOf = (session: DocSession, blocks = blocksOf(session)) => JSON.stringify(blocks.map(rawKey));

export function isUnsaved(session: DocSession): boolean {
	const blocks = blocksOf(session);
	const { keys } = session.base;
	return blocks.length !== keys.length || blocks.some((node, i) => rawKey(node) !== keys[i]);
}

/** Whether a block of the document is not in the file as it shows. */
export const isMarked = ({ left, stands }: DocSession, block: Node): boolean => (left.size > 0 || stands.size > 0) && (left.has(nodeKey(block)) || stands.has(nodeKey(block)));

/** What a picture or a part only drawn has in the file, in place of the text it has none of. */
const leafSource = (leaf: Node): string => (leaf.type === docSchema.nodes.image ? imageMarkdown(leaf, true) : (leaf.attrs.markdown as string | undefined) ?? "\n");

/** A file over this size could be written, but never edited again. */
const isTooBig = (source: string) => source.length > MAX_ARTIFACT_TEXT_BYTES || new TextEncoder().encode(source).length > MAX_ARTIFACT_TEXT_BYTES;

/** Saves a document and brings in what others write to its file. */
export function docEngine(host: DocHost) {
	const dispatch = (session: DocSession, tr: Transaction) => {
		// The view's own state has the plugins that came with its menus since.
		session.state = (session.closed ? session : session.view).state.apply(tr);
		if (session.closed) return;
		session.view.updateState(session.state);
		host.onState(session.state);
		if (tr.docChanged) check(session);
	};
	const later = (session: DocSession, wait: number) => {
		clearTimeout(session.timer);
		session.timer = setTimeout(() => save(session), wait);
	};
	const check = (session: DocSession) => {
		const unsaved = isUnsaved(session);
		if (!session.closed) host.onUnsaved(unsaved);
		clearTimeout(session.timer);
		if (!unsaved) {
			session.unsavedSince = 0;
			return;
		}
		if (session.leftOf === keyOf(session)) {
			if (session.closed) lose(session);
			else host.onAtRisk();
			return;
		}
		if (session.closed) host.onAtRisk();
		session.unsavedSince ||= performance.now();
		const wait = Math.min(SAVE_PAUSE_MS, session.unsavedSince + SAVE_AT_LEAST_MS - performance.now());
		later(session, session.closed ? 0 : Math.max(0, wait));
	};
	/** Hands over what is only in a document that is closed. */
	const lose = (session: DocSession) => {
		const saved = new Set(session.base.keys);
		const text = blocksOf(session).filter((node) => !saved.has(rawKey(node))).map((node) => (node.isLeaf ? leafSource(node) : node.textBetween(0, node.content.size, "\n", leafSource))).filter((each) => each.trim()).join("\n\n");
		host.onLost(text);
	};
	/** Brings a newer version of the file into the open document. False when it is none, or does not fit what was typed. */
	const takeIn = (session: DocSession, source: string): boolean => {
		const theirs = readDoc(source);
		if (!theirs) return false;
		let both = false;
		const taken = () => {
			session.base = theirs;
			session.origin = theirs;
			session.leftOf = null;
			remember(session.known, theirs);
		};
		if (!isUnsaved(session) && (!theirs.nodes.length || !session.base.nodes.length)) {
			const { doc } = session.state;
			taken();
			dispatch(session, session.state.tr.replaceWith(0, doc.content.size, docOf(theirs).content).setMeta("addToHistory", false));
		} else {
			const merged = mergeDoc(() => session.state.tr, session.base.nodes, theirs.nodes);
			// Emptied by someone else with nothing typed in what was left: it is empty here too.
			if (!merged && theirs.nodes.length) return false;
			both = merged?.both ?? false;
			taken();
			const { doc, tr } = session.state;
			dispatch(session, (merged?.tr ?? tr.replaceWith(0, doc.content.size, docOf(theirs).content)).setMeta("addToHistory", false));
		}
		if (!session.closed) host.onTaken(theirs);
		if (both) host.onBothKept();
		check(session);
		return true;
	};
	/** Shows bold, italic and struck words as the file has them, but not in the line being typed in. */
	const tidy = (session: DocSession, all: boolean) => {
		const { selection, tr } = session.state;
		const typedIn = !all && selection instanceof TextSelection ? selection.$cursor?.parent : undefined;
		for (const { at, line, type } of misplacedMarks(session.state.doc)) if (line !== typedIn) tr.removeMark(at, at + 1, type);
		if (tr.docChanged) dispatch(session, tr.setMeta("addToHistory", false));
	};
	/** `leaving`: the person is no longer typing in the document. `now`: asked for before this returns, whatever is on its way. */
	const save = (session: DocSession, leaving = false, now = false) => {
		if (session.saving && !now) return;
		const composing = !session.closed && session.view.composing;
		if (composing && !now) return later(session, SAVE_PAUSE_MS);
		if (!composing) tidy(session, leaving || session.closed);
		if (!isUnsaved(session)) return;
		if (session.leftOf === keyOf(session)) {
			if (session.closed) lose(session);
			return;
		}
		clearTimeout(session.timer);
		session.saving += 1;
		session.unsavedSince = 0;
		let written: WrittenDoc | null = null;
		let trouble: DocTrouble = "part";
		let tried = "";
		let blocks: Node[] = [];
		const done = () => {
			session.saving -= 1;
			session.sending = null;
		};
		const refused = () => {
			done();
			session.leftOf = tried;
			if (session.closed) return lose(session);
			host.onAtRisk();
			host.onTrouble(trouble);
		};
		host.change({
			apply: (source) => {
				if (source !== session.base.source && !takeIn(session, source)) {
					trouble = "conflict";
					tried = keyOf(session);
					return null;
				}
				blocks = blocksOf(session);
				session.sending = session.state.doc;
				tried = keyOf(session, blocks);
				written = writeWhatFits(session.base, blocks, session.origin, session.known);
				if (!written) {
					const saved = new Set(session.base.keys);
					session.left = new Set(blocks.map(rawKey).filter((key) => !saved.has(key)));
					if (!session.closed) session.view.updateState(session.view.state);
					return null;
				}
				if (!isTooBig(written.file.source)) return written.file.source;
				trouble = "tooBig";
				return null;
			},
			rebase: "adopt",
			shown: () => true,
			quiet: session.failures > 0,
			onSaved: () => {
				done();
				session.failures = 0;
				if (written) {
					const already = childrenOf(session.state.doc).some((block) => isMarked(session, block));
					session.base = written.file;
					for (const [key, stand] of written.stands) session.stands.set(key, stand);
					session.left = written.left;
					session.leftOf = written.left.size ? keyOf(session, stoodIn(session, blocks)) : null;
					if (!session.closed) {
						session.view.updateState(session.view.state);
						if (!already && written.left.size) host.onTrouble("part");
						else if (!already && written.stands.size) host.onTrouble("formatting");
					}
				}
				check(session);
			},
			onRefused: refused,
			onFailed: () => {
				done();
				session.failures += 1;
				if (session.closed) host.onAtRisk();
				if (session.closed && session.failures >= CLOSED_TRIES) lose(session);
				else later(session, Math.min(RETRY_AT_MOST_MS, RETRY_MS * 2 ** (session.failures - 1)));
			},
		});
	};
	/** Saves what was typed so far. False when some of it is still only in the document. */
	const settle = async (session: DocSession, settled: () => Promise<void>): Promise<boolean> => {
		await settled();
		for (let before: DocFile | null = null; isUnsaved(session) && before !== session.base;) {
			before = session.base;
			save(session, true);
			await settled();
		}
		return !isUnsaved(session);
	};
	/** Sends what no save on its way has, at once: the page may be about to go away. */
	const handOver = (session: DocSession) => {
		if (session.saving && (!session.sending || session.sending === session.state.doc)) return host.onAtRisk();
		save(session, true, true);
	};
	const close = (session: DocSession) => {
		clearTimeout(session.timer);
		session.closed = true;
		// Saved from the state it leaves, or by the save under way once that is done.
		save(session, true);
	};
	return { close, dispatch, handOver, save, settle, takeIn };
}
