import { createContext, useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { apiErrorMessage } from "../../lib/api-client";
import { cn } from "../../lib/utils";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";

type FieldPhase = "idle" | "saving" | "saved" | "failed";
type FieldState = { dirty: boolean; phase: FieldPhase; blocked: boolean };
type AutosaveFields = {
	report: (id: string, state?: FieldState, submit?: () => void) => void;
	run: <T>(save: () => Promise<T>) => Promise<T>;
};

const keptDrafts = new Map<string, string>();
type RunningSave = { target: string; stored: Promise<string> };
const runningSaves = new Map<string, RunningSave>();

const AutosaveFieldsContext = createContext<AutosaveFields>({ report: () => {}, run: (save) => save() });
export const AutosaveFieldsProvider = AutosaveFieldsContext.Provider;

/** What the text fields on a settings page are doing, and one queue for their saves and the page's own. */
export function useAutosaveFields() {
	const [states, setStates] = useState<Record<string, FieldState>>({});
	const latest = useRef(new Map<string, { state: FieldState; submit: () => void }>());
	const tail = useRef<Promise<unknown>>(undefined);
	const [context] = useState<AutosaveFields>(() => ({
		report: (id, state, submit) => {
			if (state && submit) latest.current.set(id, { state, submit });
			else latest.current.delete(id);
			setStates(Object.fromEntries([...latest.current].map(([key, field]) => [key, field.state])));
		},
		run: (save) => {
			// A save started before the page was closed may still be running.
			tail.current ??= Promise.allSettled([...runningSaves.values()].map((running) => running.stored));
			const result = tail.current.then(save);
			tail.current = result.catch(() => undefined);
			return result;
		},
	}));
	const fields = Object.values(states);
	return {
		context,
		dirty: fields.some((field) => field.dirty),
		blocked: fields.some((field) => field.blocked),
		saving: fields.some((field) => field.phase === "saving"),
		failed: fields.some((field) => field.phase === "failed"),
		saved: fields.some((field) => field.phase === "saved"),
		flush: () => {
			const unsaved = [...latest.current.values()].filter((field) => field.state.dirty);
			for (const field of unsaved) field.submit();
			return unsaved.length > 0;
		},
	};
}

export type AutosaveConfirmation = {
	title: string;
	description: string;
	confirmLabel: string;
};

/** A multi-line setting that saves when you click away, with Escape and Undo to take the edit back. */
export function AutosaveTextField({ id, draftKey, label, hint, placeholder, value, normalize, validate, save, confirm, readOnlyMessage, inCard = false }: {
	id: string;
	/** Names the field across projects and hosts, so text that could not be saved is still there on reopening. */
	draftKey: string;
	label: string;
	hint?: string;
	placeholder?: string;
	value: string;
	normalize: (text: string) => string;
	validate?: (text: string) => string | undefined;
	/** Resolves to the text as stored. */
	save: (text: string) => Promise<string>;
	/** What to ask before saving this text. Cancelling puts the saved text back; a confirmed save offers no Undo. */
	confirm?: (next: string, saved: string) => AutosaveConfirmation | undefined;
	readOnlyMessage?: string;
	/** The last item of a settings card, rather than a section of its own. */
	inCard?: boolean;
}) {
	const { t } = useTranslation();
	const { report, run } = useContext(AutosaveFieldsContext);
	const [kept] = useState(() => keptDrafts.get(draftKey));
	const [leftRunning] = useState(() => runningSaves.get(draftKey));
	const [saved, setSaved] = useState(value);
	const [text, setText] = useState(kept ?? value);
	const [phase, setPhase] = useState<FieldPhase>(leftRunning ? "saving" : kept !== undefined && normalize(kept) !== normalize(value) ? "failed" : "idle");
	const [error, setError] = useState<string>();
	const [undo, setUndo] = useState<string>();
	const [asking, setAsking] = useState<AutosaveConfirmation>();
	const [confirmOpen, setConfirmOpen] = useState(false);
	const field = useRef<HTMLTextAreaElement>(null);
	const saving = useRef(false);
	const queued = useRef(false);

	const next = normalize(text);
	const dirty = next !== normalize(saved);
	const invalid = dirty ? validate?.(next) : undefined;
	const blocked = dirty && Boolean(invalid || confirm?.(next, normalize(saved)));

	const seenValue = useRef(value);
	useEffect(() => {
		if (dirty || phase === "saving" || seenValue.current === value) return;
		seenValue.current = value;
		if (value === saved) return;
		setSaved(value);
		setText(value);
		setUndo(undefined);
		setPhase("idle");
	}, [dirty, phase, saved, value]);

	const latestText = useRef(next);
	latestText.current = next;
	const follow = async (running: RunningSave, undoTo?: string, reopened = false) => {
		const { target } = running;
		saving.current = true;
		setPhase("saving");
		setError(undefined);
		try {
			const stored = await running.stored;
			const unsent = keptDrafts.get(draftKey);
			if (unsent !== undefined && normalize(unsent) === target) keptDrafts.delete(draftKey);
			setSaved(stored);
			setText((current) => normalize(current) === target ? stored : current);
			setUndo(undoTo);
			setPhase(reopened && latestText.current !== target && !queued.current ? "failed" : "saved");
			return true;
		} catch (cause) {
			setError(apiErrorMessage(cause, t("settings.project.saveFailed")));
			setPhase("failed");
			return false;
		} finally {
			saving.current = false;
			if (runningSaves.get(draftKey) === running) runningSaves.delete(draftKey);
		}
	};
	const persist = (target: string, offerUndo = false) => {
		// Someone else may have changed the setting while this text was being edited.
		const replaced = seenValue.current === value ? saved : value;
		seenValue.current = value;
		setSaved(replaced);
		const running = { target, stored: run(() => save(target)) };
		runningSaves.set(draftKey, running);
		return follow(running, offerUndo ? replaced : undefined);
	};
	const followLatest = useRef(follow);
	followLatest.current = follow;
	useEffect(() => {
		if (leftRunning) void followLatest.current(leftRunning, undefined, true);
	}, [leftRunning]);
	const submit = () => {
		if (saving.current) {
			queued.current = true;
			return;
		}
		if (!dirty || readOnlyMessage) return;
		if (invalid) {
			field.current?.focus();
			return;
		}
		const question = confirm?.(next, normalize(saved));
		if (question) {
			setError(undefined);
			setAsking(question);
			setConfirmOpen(true);
			return;
		}
		void persist(next, true);
	};
	const revert = () => {
		setText(saved);
		setError(undefined);
		setPhase("idle");
	};

	const submitLatest = useRef(submit);
	submitLatest.current = submit;
	useEffect(() => {
		if (saving.current || !queued.current) return;
		queued.current = false;
		submitLatest.current();
	}, [phase]);
	const unsaveable = Boolean(readOnlyMessage);
	// Text kept from an earlier visit is sent only when asked: the setting may have changed since.
	const reopenedDraft = phase === "failed" && error === undefined;
	useEffect(() => report(id, {
		// Leaving waits for a running save, whose result may differ from the text by now.
		dirty: phase === "saving" || (dirty && !unsaveable && !reopenedDraft),
		phase: reopenedDraft ? "idle" : phase,
		blocked: blocked && !unsaveable && !reopenedDraft,
	}, () => submitLatest.current()), [blocked, dirty, id, phase, reopenedDraft, report, unsaveable]);
	useEffect(() => () => report(id), [id, report]);

	const unsaved = useRef<string>(undefined);
	unsaved.current = dirty || phase === "saving" ? text : undefined;
	useEffect(() => {
		keptDrafts.delete(draftKey);
		return () => { if (unsaved.current !== undefined) keptDrafts.set(draftKey, unsaved.current); };
	}, [draftKey]);

	const status = phase === "saving" ? t("settings.project.saving")
		: dirty ? phase === "failed" || invalid ? null : t("settings.field.savesOnClickAway")
		: phase === "saved" ? <>
			{t("settings.project.saved")}
			{undo !== undefined ? <> · <Button type="button" variant="link" onClick={() => {
				setText(undo);
				void persist(normalize(undo));
			}}>{t("settings.field.undo")}</Button></> : null}
		</> : null;
	const problem = invalid ?? (dirty && !confirmOpen && phase === "failed" ? error ?? t("settings.project.unsavedChanges") : undefined);

	const heading = <div className="flex items-baseline justify-between gap-4">
		<label className={cn("min-w-0", inCard ? "text-sm leading-5 text-settings-label" : "text-subtitle font-semibold text-foreground")} htmlFor={id}>{label}</label>
		<span role="status" className="shrink-0 text-control text-muted-foreground">{status}</span>
	</div>;
	const control = <textarea
		ref={field}
		id={id}
		className={cn(
			"block w-full resize-none bg-transparent text-foreground outline-none field-sizing-content placeholder:text-muted-foreground disabled:opacity-50",
			inCard ? "max-h-80 text-sm" : "max-h-96 min-h-20 px-(--settings-row-inset) py-4 text-subtitle leading-6",
		)}
		aria-describedby={[hint ? `${id}-hint` : "", problem ? `${id}-problem` : ""].filter(Boolean).join(" ") || undefined}
		aria-invalid={invalid ? true : undefined}
		data-settings-inline-edit={dirty ? "" : undefined}
		disabled={Boolean(readOnlyMessage)}
		placeholder={placeholder}
		value={text}
		onChange={(event) => {
			setText(event.target.value);
			setError(undefined);
			if (!saving.current) setPhase("idle");
		}}
		onBlur={(event) => { if (document.activeElement !== event.target && !invalid && !reopenedDraft) submit(); }}
		onKeyDown={(event) => {
			if (event.key !== "Escape" || event.nativeEvent.isComposing || !dirty || saving.current) return;
			event.preventDefault();
			event.stopPropagation();
			revert();
		}}
	/>;
	const notes = <>
		{readOnlyMessage ? <p role="note" className="text-control text-muted-foreground">{readOnlyMessage}</p> : null}
		{problem ? <div id={`${id}-problem`} role="alert" className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-control text-error">
			<span className="min-w-0">{problem}</span>
			{invalid ? null : <span className="flex shrink-0 gap-3 text-muted-foreground" onMouseDown={(event) => event.preventDefault()}>
				<Button type="button" variant="link" onClick={submit}>{t("settings.field.tryAgain")}</Button>
				<Button type="button" variant="link" onClick={revert}>{t("settings.field.discard")}</Button>
			</span>}
		</div> : null}
	</>;
	const question = <ConfirmDialog
		open={confirmOpen}
		title={asking?.title ?? ""}
		description={asking?.description}
		confirmLabel={asking?.confirmLabel ?? ""}
		destructive
		initialFocus="cancel"
		busy={phase === "saving"}
		busyLabel={t("settings.project.saving")}
		error={error}
		onConfirm={() => void persist(next).then((done) => { if (done) setConfirmOpen(false); })}
		onOpenChange={(open) => {
			if (open) return;
			revert();
			setConfirmOpen(false);
		}}
	/>;

	if (inCard) {
		return <div className="settings-content-row flex flex-col gap-1.5 rounded-b-(--radius-control) focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/55">
			{heading}
			{control}
			{notes}
			{question}
		</div>;
	}
	return <section className="flex flex-col gap-(--size-settings-section-inner-gap)">
		<div className="flex flex-col gap-1">
			{heading}
			{hint ? <p id={`${id}-hint`} className="text-pretty text-body text-muted-foreground">{hint}</p> : null}
		</div>
		<div className="settings-grouped-rows py-0 focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/55">{control}</div>
		{notes}
		{question}
	</section>;
}
