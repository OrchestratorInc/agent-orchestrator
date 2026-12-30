import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { FileCodeReference } from "../../shared/file-annotations";
import { captureFileReference, isSupportedFileReference, type ChatFileReference } from "../../shared/chat-file-reference";
import { cloudHostOrg, sessionUiKey } from "./hosts";

// Lets a file or diff view hand a code reference, or the PR card a quoted
// comment, to the session's Chat composer without threading callbacks through
// the inspector and centre-pane trees. A composer registers while it can
// accept a new draft; the session view registers to bring the Chat surface
// forward when something arrives.
type ReferenceListener = (reference: ChatFileReference) => boolean | void;
type TextListener = (text: string) => boolean | void;
export type ChatDesktopAnnotation = {
	/** Cropped PNG of the selected Cloud Desktop region, attached to the chat draft. */
	file?: File;
	/** Structured coordinate reference and user comment appended to the chat draft. */
	text: string;
};
export type DesktopAnnotationRejectionReason = "attachment_limit" | "attachments_blocked" | "upload_failed" | "composer_busy";
export type DesktopAnnotationResult =
	| { accepted: true }
	| { accepted: false; reason?: DesktopAnnotationRejectionReason };
type DesktopAnnotationListener = (
	annotation: ChatDesktopAnnotation,
) => boolean | DesktopAnnotationResult | void | Promise<boolean | DesktopAnnotationResult | void>;
type RevealListener = () => void;

const composers = new Map<string, Set<ReferenceListener>>();
const textComposers = new Map<string, Set<TextListener>>();
const desktopAnnotationComposers = new Map<string, Set<DesktopAnnotationListener>>();
const revealers = new Map<string, Set<RevealListener>>();
const chatSurfaces = new Map<string, Set<symbol>>();
const availabilityListeners = new Set<() => void>();

function add<T>(registry: Map<string, Set<T>>, sessionId: string, listener: T): () => void {
	let listeners = registry.get(sessionId);
	if (!listeners) {
		listeners = new Set();
		registry.set(sessionId, listeners);
	}
	listeners.add(listener);
	return () => {
		const current = registry.get(sessionId);
		if (!current) return;
		current.delete(listener);
		if (current.size === 0) registry.delete(sessionId);
	};
}

function notifyAvailability(): void {
	for (const listener of availabilityListeners) listener();
}

/** Registers a composer listener, telling availability hooks as it comes and goes. */
function addComposer<T>(registry: Map<string, Set<T>>, sessionId: string, listener: T): () => void {
	const remove = add(registry, sessionId, listener);
	notifyAvailability();
	return () => {
		remove();
		notifyAvailability();
	};
}

/** Hands a value to the session's composers; accepted when one takes it, which brings Chat forward. */
function deliver<T>(registry: Map<string, Set<(value: T) => boolean | void>>, sessionId: string, value: T): boolean {
	const listeners = registry.get(sessionId);
	if (!listeners?.size) return false;
	let accepted = false;
	for (const listener of listeners) accepted = listener(value) !== false || accepted;
	if (accepted) for (const reveal of revealers.get(sessionId) ?? []) reveal();
	return accepted;
}

/** Registers the session's Chat composer as the destination for references. */
export function subscribeChatComposerReferences(sessionId: string, listener: ReferenceListener): () => void {
	return addComposer(composers, sessionId, listener);
}

/** Registers the session's Chat composer as the destination for quoted text (a PR comment). */
export function subscribeChatComposerText(sessionId: string, listener: TextListener): () => void {
	return addComposer(textComposers, sessionId, listener);
}

/** Registers the session's Chat composer as the destination for Cloud Desktop region annotations. */
export function subscribeChatComposerDesktopAnnotation(sessionId: string, listener: DesktopAnnotationListener): () => void {
	return addComposer(desktopAnnotationComposers, sessionId, listener);
}

/** Delivers a Cloud Desktop region crop and comment to the session's Chat composer. */
export async function sendDesktopAnnotationToChat(sessionId: string, annotation: ChatDesktopAnnotation): Promise<DesktopAnnotationResult> {
	const listeners = desktopAnnotationComposers.get(sessionId);
	if (!listeners?.size) return { accepted: false };
	let accepted = false;
	let reason: DesktopAnnotationRejectionReason | undefined;
	for (const listener of [...listeners]) {
		const result = await listener(annotation);
		if (typeof result === "object" && result !== null) {
			if (result.accepted) {
				accepted = true;
			} else if (!reason && result.reason) {
				reason = result.reason;
			}
		} else if (result !== false) {
			accepted = true;
		}
	}
	if (accepted) {
		for (const reveal of revealers.get(sessionId) ?? []) reveal();
		return { accepted: true };
	}
	return { accepted: false, reason };
}

/** Adds a Cloud Desktop region selection + comment to the session's Chat composer draft. */
export function useAddDesktopAnnotationToChat(
	sessionId: string,
	hostId?: string,
): ((annotation: ChatDesktopAnnotation) => Promise<DesktopAnnotationResult>) | undefined {
	const key = sessionUiKey(sessionId, hostId);
	const getSnapshot = useCallback(() => (desktopAnnotationComposers.get(key)?.size ?? 0) > 0, [key]);
	const available = useSyncExternalStore(subscribeAvailability, getSnapshot, () => false);
	return useMemo(() => (available ? (annotation: ChatDesktopAnnotation) => sendDesktopAnnotationToChat(key, annotation) : undefined), [available, key]);
}

/** Text is accepted only when a listening composer adds it to its draft. */
export function sendTextToChat(sessionId: string, text: string): boolean {
	return deliver(textComposers, sessionId, text);
}

/**
 * Adds text to the session's Chat composer draft, below what is already
 * typed, so the person can say what to do with it before sending; undefined
 * while the session has no Chat composer (a TUI session).
 */
export function useAddTextToChat(sessionId: string, hostId?: string): ((text: string) => boolean) | undefined {
	const key = sessionUiKey(sessionId, hostId);
	const getSnapshot = useCallback(() => (textComposers.get(key)?.size ?? 0) > 0, [key]);
	const available = useSyncExternalStore(subscribeAvailability, getSnapshot, () => false);
	return useMemo(() => (available ? (text: string) => sendTextToChat(key, text) : undefined), [available, key]);
}

/**
 * A follow-up typed on the new chat page while its session was being created.
 * `send` when Enter was pressed on exactly this text there: the session's
 * composer then sends it as soon as it can, into the queue behind the brief.
 */
export type ComposerHandoff = { text: string; send: boolean };

const handoffs = new Map<string, ComposerHandoff>();
const handoffWatchers = new Map<string, Set<() => void>>();

/** Leaves a draft for the session's Chat composer, which takes it when it mounts or, already mounted, at once. */
export function handOffComposerDraft(sessionId: string, handoff: ComposerHandoff): void {
	handoffs.set(sessionId, handoff);
	for (const watch of handoffWatchers.get(sessionId) ?? []) watch();
}

/** Tells a mounted composer when a draft is left for its session, without bringing Chat forward. */
export function watchComposerHandoff(sessionId: string, listener: () => void): () => void {
	return add(handoffWatchers, sessionId, listener);
}

/** The draft left for this session's composer, once: taking it removes it. */
export function takeComposerHandoff(sessionId: string): ComposerHandoff | undefined {
	const handoff = handoffs.get(sessionId);
	handoffs.delete(sessionId);
	return handoff;
}

/** Registers a callback that brings the session's Chat surface on screen. */
export function subscribeChatReveal(sessionId: string, listener: RevealListener): () => void {
	return add(revealers, sessionId, listener);
}

export function hasChatComposer(sessionId: string): boolean {
	return (composers.get(sessionId)?.size ?? 0) > 0;
}

/** A reference is accepted only when a listening composer acknowledges it. */
export function sendReferenceToChat(sessionId: string, reference: ChatFileReference): boolean {
	return deliver(composers, sessionId, reference);
}

function subscribeAvailability(listener: () => void): () => void {
	availabilityListeners.add(listener);
	return () => availabilityListeners.delete(listener);
}

/** True while the session has a Chat composer that can take a reference. */
export function useHasChatComposer(sessionId: string): boolean {
	const getSnapshot = useCallback(() => hasChatComposer(sessionId), [sessionId]);
	return useSyncExternalStore(subscribeAvailability, getSnapshot, () => false);
}

/** Registers a session's own chat while mounted, even while its box takes no draft (a queued edit). */
export function registerChatSurface(sessionId: string): () => void {
	return addComposer(chatSurfaces, sessionId, Symbol(sessionId));
}

/** True while the session's own chat is mounted, which a session run in a terminal has none of. */
export function hasChatSurface(sessionId: string): boolean {
	return (chatSurfaces.get(sessionId)?.size ?? 0) > 0;
}

export function useHasChatSurface(sessionId: string): boolean {
	const getSnapshot = useCallback(() => hasChatSurface(sessionId), [sessionId]);
	return useSyncExternalStore(subscribeAvailability, getSnapshot, () => false);
}

/**
 * Puts highlighted code into the session's Chat composer as a reference chip,
 * or is undefined while the session has no Chat composer (a TUI session). The
 * composer registers under the host-scoped UI key, not the raw session ID.
 */
export function useAskInChat(sessionId: string, hostId?: string): ((reference: FileCodeReference) => boolean) | undefined {
	const key = sessionUiKey(sessionId, hostId);
	const available = useHasChatComposer(key);
	return useMemo(
		() => (available ? (reference: FileCodeReference) => {
			const captured = captureFileReference(reference, sessionId, cloudHostOrg(hostId) ? undefined : hostId);
			return isSupportedFileReference(captured) && sendReferenceToChat(key, captured);
		} : undefined),
		[available, key, sessionId, hostId],
	);
}
