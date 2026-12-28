import { ChevronDown, Eye, EyeOff, FileText } from "@/components/app-icons";
import { Fragment, useEffect, useMemo, useRef, type ReactNode, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import type { CloudCpCollaboration, CloudCpSessionDraft, CloudCpWriteRequest } from "../../lib/cloud-cp";
import type { SharedPerson } from "../../lib/person-color";
import { PASTED_MARK } from "../../lib/shared-draft";
import { formatMessageTimestamp } from "./ChatTimelineItems";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { SharedPersonCircle, SharedPersonCircles } from "./SharedPersonCircle";

const MINE = "me";

export interface SharedComposerStripProps {
	people: readonly SharedPerson[];
	collaboration: CloudCpCollaboration;
	canWrite: boolean;
	/** They may already edit once they have a seat, so there is no write access to ask for. */
	seatRequired?: boolean;
	/** This person has text in their own composer, and whether they keep it to themselves. */
	writing: boolean;
	hidden: boolean;
	onHiddenChange: (hidden: boolean) => void;
	/** Whose draft is shown in place of this person's composer. */
	lookingAt?: string;
	onLookAt: (userId: string | undefined) => void;
	/** Who may answer what the agent is asking, when this person may not. */
	waitingFor?: string;
	asking?: boolean;
	onAskToWrite: () => void;
	decidingId?: string;
	onDecide: (request: CloudCpWriteRequest, decision: "approve" | "decline") => void;
	error?: string;
}

export function sharedComposerStripShows({ people, collaboration, canWrite, seatRequired, waitingFor }: Pick<SharedComposerStripProps, "people" | "collaboration" | "canWrite" | "seatRequired" | "waitingFor">): boolean {
	return people.length > 0 || (!canWrite && !seatRequired) || Boolean(waitingFor) || Boolean(collaboration.writeRequests?.length);
}

/**
 * The strip above the composer of a session people write in together: who is
 * here or typing, whose draft to look at, whether others may read this
 * person's own, and requests to write.
 */
export function SharedComposerStrip(props: SharedComposerStripProps) {
	const { people, collaboration, canWrite, seatRequired, waitingFor, onDecide, decidingId, error } = props;
	const { t } = useTranslation();
	return (
		<div
			data-shared-composer-notice
			data-shared-composer-strip
			data-composer-notice
			className="@container flex min-w-0 flex-col rounded-t-(--radius-chat-composer) border-b border-border bg-surface text-xs text-foreground"
		>
			{collaboration.writeRequests?.map((request) => {
				const person = people.find((entry) => entry.userId === request.requestedBy.userId);
				return (
					<div key={request.id} className="flex min-w-0 items-center gap-2 border-b border-border py-1.5 pr-1.5 pl-3 last:border-b-0" data-write-request={request.id}>
						{person ? <SharedPersonCircle person={person} /> : null}
						<p className="min-w-0 flex-1 truncate" role="status">{t("chat.together.asksToWrite", { name: request.requestedBy.name || t("chat.shared.someone") })}</p>
						<Button type="button" variant="ghost" size="sm" disabled={Boolean(decidingId)} onClick={() => onDecide(request, "decline")}>{t("chat.together.decline")}</Button>
						<Tooltip>
							<TooltipTrigger asChild>
								<Button type="button" variant="secondary" size="sm" disabled={Boolean(decidingId)} onClick={() => onDecide(request, "approve")}>{t("chat.together.allow")}</Button>
							</TooltipTrigger>
							<TooltipContent>{t("chat.together.allowHint")}</TooltipContent>
						</Tooltip>
					</div>
				);
			})}
			{waitingFor ? <p className="truncate border-b border-border px-3 py-2 text-muted-foreground last:border-b-0" role="status" data-waiting-for>{t("chat.together.waitingFor", { names: waitingFor })}</p> : null}
			{people.length > 0 || (!canWrite && !seatRequired) ? (
				<div className="flex min-h-10 min-w-0 items-center gap-2 py-1.5 pr-1.5 pl-3">
					<Presence people={people} />
					<span className="ml-auto flex shrink-0 items-center gap-0.5">
						{canWrite ? <WriterControls {...props} /> : seatRequired ? null : <AskToWrite {...props} />}
					</span>
				</div>
			) : null}
			{error ? <p role="alert" className="px-3 pb-2 text-destructive">{error}</p> : null}
		</div>
	);
}

function Presence({ people }: { people: readonly SharedPerson[] }) {
	const { t, i18n } = useTranslation();
	const names = useMemo(() => new Intl.ListFormat(i18n.language, { type: "conjunction" }), [i18n.language]);
	const typing = people.filter((person) => person.typing);
	const here = people.filter((person) => !person.typing);
	const spoken = [
		...(typing.length > 0 ? [t("chat.together.typingNames", { names: names.format(typing.map((person) => person.name)) })] : []),
		...(here.length > 0 ? [t("chat.together.hereNames", { names: names.format(here.map((person) => person.name)) })] : []),
	].join(" ");
	return (
		<>
			<span role="status" className="sr-only">{spoken}</span>
			<span aria-hidden="true" className="flex min-w-0 items-center gap-1.5 whitespace-nowrap" data-shared-presence>
				{typing.length > 0 ? (
					<>
						<SharedPersonCircles people={typing} />
						<span>{t("chat.together.typing", { count: typing.length })}</span>
					</>
				) : null}
				{here.length > 0 ? (
					<span className={typing.length > 0 ? "hidden items-center gap-1.5 text-muted-foreground @md:inline-flex" : "inline-flex items-center gap-1.5"}>
						{typing.length > 0 ? <span>·</span> : null}
						<SharedPersonCircles people={here} />
						<span>{t("chat.together.here", { count: here.length })}</span>
					</span>
				) : null}
			</span>
		</>
	);
}

function WriterControls({ people, writing, hidden, onHiddenChange, lookingAt, onLookAt }: SharedComposerStripProps) {
	const { t } = useTranslation();
	// By name, so nobody moves under the pointer when someone starts to type.
	const writers = people.filter((person) => person.canWrite || person.userId === lookingAt).sort((left, right) => left.name.localeCompare(right.name));
	const shown = writers.find((person) => person.userId === lookingAt);
	const EyeIcon = hidden ? EyeOff : Eye;
	return (
		<>
			{writing && !lookingAt && writers.length > 0 ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<Button type="button" variant="ghost" size="sm" aria-pressed={!hidden} aria-label={t(hidden ? "chat.together.onlyYou" : "chat.together.visible")} onClick={() => onHiddenChange(!hidden)} data-draft-visibility={hidden ? "hidden" : "visible"}>
							<EyeIcon aria-hidden="true" className="size-icon-sm" />
							<span className="hidden @md:inline">{t(hidden ? "chat.together.onlyYou" : "chat.together.visible")}</span>
						</Button>
					</TooltipTrigger>
					<TooltipContent className="max-w-64">{t(hidden ? "chat.together.onlyYouHint" : "chat.together.visibleHint")}</TooltipContent>
				</Tooltip>
			) : null}
			{writers.length > 0 ? (
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button type="button" variant="ghost" size="sm" aria-label={t("chat.together.picker", { name: shown?.name ?? t("chat.together.you") })} data-draft-picker>
							{shown ? <SharedPersonCircle person={shown} size="sm" /> : null}
							<span className="max-w-32 truncate">{shown?.name ?? t("chat.together.you")}</span>
							<ChevronDown aria-hidden="true" className="size-icon-xs" />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" side="top" className="w-58" aria-label={t("chat.together.pickerMenu")}>
						<DropdownMenuRadioGroup value={lookingAt ?? MINE} onValueChange={(value) => onLookAt(value === MINE ? undefined : value)}>
							<DropdownMenuRadioItem value={MINE}>{t("chat.together.you")}</DropdownMenuRadioItem>
							{writers.map((person) => (
								<DropdownMenuRadioItem key={person.userId} value={person.userId}>
									<SharedPersonCircle person={person} size="sm" />
									<span className="min-w-0 truncate">{person.name}</span>
									{person.typing ? <span className="ml-auto shrink-0 text-muted-foreground">{t("chat.together.typingState")}</span> : null}
								</DropdownMenuRadioItem>
							))}
						</DropdownMenuRadioGroup>
					</DropdownMenuContent>
				</DropdownMenu>
			) : null}
		</>
	);
}

function AskToWrite({ collaboration, asking, onAskToWrite }: SharedComposerStripProps) {
	const { t } = useTranslation();
	const request = collaboration.writeRequest;
	if (request?.status === "pending") return <span className="px-2 text-muted-foreground" role="status">{t("chat.together.asked")}</span>;
	if (request?.status === "declined" && request.canAskAgainAt && Date.parse(request.canAskAgainAt) > Date.now()) {
		return <span className="px-2 text-muted-foreground" role="status">{t("chat.together.declined", { time: formatMessageTimestamp(request.canAskAgainAt) })}</span>;
	}
	return <Button type="button" variant="secondary" size="sm" disabled={asking} onClick={onAskToWrite} data-ask-to-write>{t("chat.together.askToWrite")}</Button>;
}

/** Someone's draft in place of this person's composer, read only, with that person's caret. */
export function SharedDraftReader({ person, draft, onBack }: { person: SharedPerson; draft: CloudCpSessionDraft | undefined; onBack: () => void }) {
	const { t } = useTranslation();
	const back = useRef(onBack);
	back.current = onBack;
	// Typing goes to this person's own message, whatever they are looking at.
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing) return;
			const target = event.target instanceof HTMLElement ? event.target : undefined;
			if (target?.closest("input, textarea, [contenteditable='true'], [role='menu'], [role='dialog']")) return;
			const types = event.key.length === 1 && event.key !== " " && !event.metaKey && !event.ctrlKey && !event.altKey;
			if (event.key === "Escape" || types) back.current();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);
	const keptPrivate = draft?.hidden || person.draft === "hidden";
	const empty = keptPrivate || !draft?.text;
	return (
		<div className="cursor-chat-composer relative flex flex-col gap-2 p-3" data-shared-draft={person.userId}>
			<div
				role="region"
				aria-label={t("chat.shared.draftOf", { name: person.name })}
				tabIndex={0}
				className="max-h-60 min-h-12 overflow-y-auto px-1.5 pt-1 text-sm leading-relaxed break-words whitespace-pre-wrap"
			>
				{empty ? (
					<p className="text-muted-foreground">
						{draft ? t(keptPrivate ? "chat.together.keptPrivate" : "chat.together.notWriting", { name: person.name }) : null}
					</p>
				) : <DraftText text={draft.text} cursor={draft.cursor} color={person.color} />}
			</div>
			<div className="flex min-h-7 items-center justify-between gap-2">
				<span className="min-w-0 truncate px-1.5 text-xs text-muted-foreground">{t("chat.together.readOnly", { name: person.name })}</span>
				<Button type="button" variant="secondary" size="sm" onClick={onBack}>{t("chat.together.backToMine")}</Button>
			</div>
		</div>
	);
}

function DraftText({ text, cursor, color }: { text: string; cursor: number; color: string }) {
	const at = Math.min(Math.max(cursor, 0), text.length);
	return (
		<>
			<WithPastes text={text.slice(0, at)} />
			<span aria-hidden="true" className="relative inline-block h-4 w-0 align-text-bottom" data-draft-caret>
				<span className="absolute inset-y-0 -left-px w-0.5 rounded-full bg-(--person-color) motion-safe:animate-pulse" style={{ "--person-color": color } as CSSProperties} />
			</span>
			<WithPastes text={text.slice(at)} />
		</>
	);
}

function WithPastes({ text }: { text: string }): ReactNode {
	const { t } = useTranslation();
	return text.split(PASTED_MARK).map((part, index) => (
		<Fragment key={index}>
			{index > 0 ? (
				<span className="mx-0.5 inline-flex items-center gap-1 rounded-sm bg-muted px-1.5 align-text-bottom text-xs leading-5 text-muted-foreground" data-pasted-text>
					<FileText aria-hidden="true" className="size-icon-xs" />
					{t("chat.together.pastedText")}
				</span>
			) : null}
			{part}
		</Fragment>
	));
}
