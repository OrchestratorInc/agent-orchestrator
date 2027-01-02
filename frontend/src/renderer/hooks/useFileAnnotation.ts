import { apiErrorException } from "../lib/api-error-exception";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatFileAnnotationMessages } from "../../shared/file-annotations";
import { apiErrorMessage } from "../lib/api-client";
import { clientForSessionHost } from "../lib/host-clients";
import { fileAnnotationKey, type ActiveFileAnnotationTarget, type FileAnnotationModel, type FileAnnotationStatus } from "../components/WorkspaceDiffView";

type AnnotationEntry = { target: ActiveFileAnnotationTarget; draft: string };

type KeptDraft = AnnotationEntry & { open: boolean };

/** Artifact comments typed but not added, by file and place, kept while the app runs. */
const keptDrafts = new Map<string, Map<string, KeptDraft>>();

function keepDraft(draftsKey: string | undefined, entry: AnnotationEntry, open: boolean): void {
	if (draftsKey === undefined) return;
	const drafts = keptDrafts.get(draftsKey) ?? new Map<string, KeptDraft>();
	const key = fileAnnotationKey(entry.target);
	if (entry.draft.trim()) drafts.set(key, { ...entry, open });
	else drafts.delete(key);
	if (drafts.size > 0) keptDrafts.set(draftsKey, drafts);
	else keptDrafts.delete(draftsKey);
}

/** The boxes to bring back with a file. An element with no text cannot be found again: its draft waits for the next pick of it. */
function openDrafts(draftsKey: string | undefined): AnnotationEntry[] {
	if (draftsKey === undefined) return [];
	return [...(keptDrafts.get(draftsKey)?.values() ?? [])]
		.filter(({ open, target }) => open && target.element == null)
		.map(({ draft, target }) => ({ draft, target: { ...target, restored: true } }));
}

type UseFileAnnotationOptions = {
	/** Keeps written drafts under this key when a box closes unadded or its file goes. */
	draftsKey?: string;
	hostId?: string;
	source?: string;
	sendMessage?: (message: string) => Promise<void>;
};

export function useFileAnnotation(sessionId: string, options: UseFileAnnotationOptions = {}): FileAnnotationModel {
	const { draftsKey, hostId, source, sendMessage } = options;
	const { t } = useTranslation();
	// The ref is the source of truth so a draft handed over on blur is already
	// there when the click that caused the blur opens or sends a comment.
	const entriesRef = useRef<AnnotationEntry[]>([]);
	const [entries, setEntries] = useState<AnnotationEntry[]>([]);
	const [status, setStatus] = useState<FileAnnotationStatus>("idle");
	const statusRef = useRef<FileAnnotationStatus>("idle");
	const [error, setError] = useState("");
	const generationRef = useRef(0);
	// The comments the current send (or its result) is about.
	const activeKeysRef = useRef(new Set<string>());
	const sentTimerRef = useRef<number | null>(null);

	const commitEntries = (next: AnnotationEntry[]) => {
		entriesRef.current = next;
		setEntries(next);
	};
	const commitStatus = (next: FileAnnotationStatus, nextError = "") => {
		statusRef.current = next;
		setStatus(next);
		setError(nextError);
	};
	const clearSentTimer = () => {
		if (sentTimerRef.current !== null) window.clearTimeout(sentTimerRef.current);
		sentTimerRef.current = null;
	};
	const reset = () => {
		generationRef.current += 1;
		clearSentTimer();
		activeKeysRef.current = new Set();
		commitEntries([]);
		commitStatus("idle");
	};

	useEffect(() => {
		reset();
		const open = openDrafts(draftsKey);
		if (open.length > 0) commitEntries(open);
	}, [draftsKey, hostId, sessionId, source]);
	useEffect(() => clearSentTimer, []);

	// A finished send leaves its boxes up for a moment; anything the user does
	// next closes them straight away and keeps the other comments.
	const settleSent = () => {
		if (statusRef.current !== "sent") return;
		clearSentTimer();
		const sentKeys = activeKeysRef.current;
		activeKeysRef.current = new Set();
		commitEntries(entriesRef.current.filter((entry) => !sentKeys.has(fileAnnotationKey(entry.target))));
		commitStatus("idle");
	};

	const begin = (nextTarget: ActiveFileAnnotationTarget) => {
		// The comments in flight keep their boxes until the send settles.
		if (statusRef.current === "sending") return;
		settleSent();
		const key = fileAnnotationKey(nextTarget);
		const current = entriesRef.current;
		activeKeysRef.current = new Set();
		commitStatus("idle");
		const open = current.find((entry) => fileAnnotationKey(entry.target) === key);
		if (open?.target.restored) {
			// Picked again, it is on the file as it is now.
			const next = { ...open, target: { ...nextTarget, source } };
			keepDraft(draftsKey, next, true);
			commitEntries([...current.filter((entry) => entry !== open), next]);
			return;
		}
		if (open) {
			keepDraft(draftsKey, open, false);
			commitEntries(current.filter((entry) => fileAnnotationKey(entry.target) !== key));
			return;
		}
		// Boxes left empty close, so only comments with text stay open alongside the new one.
		const draft = draftsKey === undefined ? "" : keptDrafts.get(draftsKey)?.get(key)?.draft ?? "";
		const next = { target: { ...nextTarget, source }, draft };
		keepDraft(draftsKey, next, true);
		commitEntries([...current.filter((entry) => entry.draft.trim()), next]);
	};
	const setDraft = (target: ActiveFileAnnotationTarget, draft: string) => {
		const key = fileAnnotationKey(target);
		const current = entriesRef.current;
		const open = current.find((entry) => fileAnnotationKey(entry.target) === key);
		if (!open || open.draft === draft) return;
		keepDraft(draftsKey, { ...open, draft }, true);
		commitEntries(current.map((entry) => (fileAnnotationKey(entry.target) === key ? { ...entry, draft } : entry)));
	};
	const cancel = (target?: ActiveFileAnnotationTarget) => {
		if (!target) {
			reset();
			return;
		}
		if (statusRef.current === "sending") return;
		settleSent();
		const key = fileAnnotationKey(target);
		const open = entriesRef.current.find((entry) => fileAnnotationKey(entry.target) === key);
		if (!open) return;
		keepDraft(draftsKey, open, false);
		const next = entriesRef.current.filter((entry) => entry !== open);
		commitEntries(next);
		activeKeysRef.current = new Set();
		commitStatus("idle");
	};
	const send = async (message: string) => {
		if (sendMessage) {
			await sendMessage(message);
			return;
		}
		const { error: responseError } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/send", {
			params: { path: { sessionId } },
			body: { message, userAuthored: true },
		});
		if (responseError) throw apiErrorException(responseError, t("files.feedbackError"));
	};
	const submit = async (target?: ActiveFileAnnotationTarget, text?: string) => {
		if (statusRef.current === "sending") return;
		settleSent();
		if (target && text !== undefined) setDraft(target, text);
		// A box sends its own comment; without a target, every written comment goes.
		const targetKey = target ? fileAnnotationKey(target) : null;
		const pending = entriesRef.current.filter((entry) => entry.draft.trim() && (targetKey === null || fileAnnotationKey(entry.target) === targetKey));
		if (pending.length === 0) return;
		generationRef.current += 1;
		const generation = generationRef.current;
		activeKeysRef.current = new Set(pending.map((entry) => fileAnnotationKey(entry.target)));
		commitStatus("sending");
		const messages = formatFileAnnotationMessages(pending.map((entry) => ({ target: entry.target, feedback: entry.draft })));
		let delivered = 0;
		try {
			for (const { message, count } of messages) {
				await send(message);
				delivered += count;
			}
			if (generation !== generationRef.current) return;
			commitStatus("sent");
			sentTimerRef.current = window.setTimeout(() => {
				sentTimerRef.current = null;
				settleSent();
			}, 1_200);
		} catch (submitError) {
			if (generation !== generationRef.current) return;
			// Comments that already reached the agent close; the rest stay to retry.
			const deliveredKeys = new Set(pending.slice(0, delivered).map((entry) => fileAnnotationKey(entry.target)));
			if (deliveredKeys.size > 0) commitEntries(entriesRef.current.filter((entry) => !deliveredKeys.has(fileAnnotationKey(entry.target))));
			activeKeysRef.current = new Set([...activeKeysRef.current].filter((key) => !deliveredKeys.has(key)));
			commitStatus("error", apiErrorMessage(submitError, t("files.feedbackError")));
		}
	};
	const statusFor = (target: ActiveFileAnnotationTarget): FileAnnotationStatus =>
		activeKeysRef.current.has(fileAnnotationKey(target)) ? statusRef.current : "idle";
	const draftFor = (target: ActiveFileAnnotationTarget) => {
		const key = fileAnnotationKey(target);
		return entriesRef.current.find((entry) => fileAnnotationKey(entry.target) === key)?.draft ?? "";
	};
	// Saving a draft replaces its entry but not its target, so the list the
	// diffs key their open boxes on only changes when a box opens or closes.
	const targetsRef = useRef<ActiveFileAnnotationTarget[]>([]);
	if (targetsRef.current.length !== entries.length || entries.some((entry, index) => entry.target !== targetsRef.current[index])) {
		targetsRef.current = entries.map((entry) => entry.target);
	}

	return { targets: targetsRef.current, status, statusFor, error, begin, draftFor, setDraft, cancel, submit };
}
