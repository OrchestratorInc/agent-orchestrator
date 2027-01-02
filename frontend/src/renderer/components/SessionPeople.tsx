import { Share2 } from "@/components/app-icons";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudSessionLive } from "../hooks/useCloudSessionLive";
import { useSessionAccessInbox } from "../hooks/useSessionAccessInbox";
import { useTeamsEnabled } from "../hooks/useTeamsEnabled";
import { orderSessionPeople, personInitials, SESSION_PEOPLE_SHOWN, sessionPeopleFromLive, type SessionPerson } from "../lib/session-people";
import { cn } from "../lib/utils";
import { useAccessRequestStore } from "../stores/access-request-store";
import { ShareSessionDialog } from "./ShareSessionDialog";
import { PersonPhoto } from "./teams/TeamVisuals";
import { Button } from "./ui/button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "./ui/hover-card";
import { Pressable } from "./ui/pressable";

const circleClassName =
	"inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-caption font-semibold leading-none text-muted-foreground ring-2";

/**
 * The people in a shared session as overlapping circles, at most two then
 * "+N", whoever is writing to the agent ringed in the working color. Hovering
 * lists everyone and what they are doing; with onActivate the circles are a
 * button.
 */
export function SessionPeopleStack({ people, list = people, me, onActivate, ringClassName = "ring-surface" }: {
	/** Who the circles show. */
	people: readonly SessionPerson[];
	/** Who the hover list names; the circles' people by default. */
	list?: readonly SessionPerson[];
	me?: string;
	onActivate?: () => void;
	/** The ring that separates overlapping circles, matched to the surface behind them. */
	ringClassName?: string;
}) {
	const { t } = useTranslation();
	const ordered = orderSessionPeople(people);
	const shown = ordered.slice(0, SESSION_PEOPLE_SHOWN);
	const more = ordered.length - shown.length;
	const listed = orderSessionPeople(list);
	const nameOf = (person: SessionPerson): string => {
		const name = person.name || t("chat.shared.someone");
		return person.userId === me ? t("share.people.you", { name }) : name;
	};
	const label = t("share.people.label", { names: listed.map(nameOf).join(", ") });
	const circles = (
		<>
			{shown.map((person, index) => (
				<span
					key={person.userId}
					className={cn(circleClassName, index > 0 && "-ml-1.5", person.state === "working" ? "ring-status-working" : ringClassName)}
					data-person-state={person.state}
				>
					<PersonPhoto key={person.avatarUrl} url={person.avatarUrl} fallback={personInitials(person.name)} />
				</span>
			))}
			{more > 0 ? (
				<span className={cn(circleClassName, "-ml-1.5 tabular-nums", ringClassName)}>{t("share.people.more", { count: more })}</span>
			) : null}
		</>
	);
	return (
		<HoverCard>
			<HoverCardTrigger asChild>
				{onActivate ? (
					<Pressable
						aria-label={label}
						className="inline-flex items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
						onClick={(event) => {
							event.stopPropagation();
							onActivate();
						}}
						data-session-people
					>
						{circles}
					</Pressable>
				) : (
					<span role="group" aria-label={label} tabIndex={0} className="inline-flex items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60" data-session-people>
						{circles}
					</span>
				)}
			</HoverCardTrigger>
			<HoverCardContent align="end" className="w-60 p-1" onClick={(event) => event.stopPropagation()}>
				<ul className="flex flex-col" data-session-people-list>
					{listed.map((person) => (
						<li key={person.userId} className="flex min-w-0 items-center justify-between gap-3 px-2 py-1.5 text-xs">
							<span className="min-w-0 truncate text-foreground">{nameOf(person)}</span>
							<span className={cn("shrink-0", person.state === "working" ? "text-status-working" : "text-muted-foreground")}>
								{t(`share.people.${person.state}`)}
							</span>
						</li>
					))}
				</ul>
			</HoverCardContent>
		</HoverCard>
	);
}

/**
 * The session header's sharing control, as Google Docs has it: one Share
 * button that opens the share dialog, which holds people and teams, their
 * access, General access and Copy link. While someone else has the session
 * open it shows who is there as circles instead, which open the same dialog
 * for the owner; a guest only sees who is there. The whole project is shared
 * from the dialog or from Project settings. An orchestrator is never shared on
 * its own: its Share shares the whole project.
 */
export function SessionPeopleControl({ orgId, projectId, sessionId, canShare, sessionName, projectName, standaloneAgent, shareProject = false, viewOnly }: {
	orgId: string;
	projectId: string;
	sessionId: string;
	canShare: boolean;
	sessionName?: string;
	projectName?: string;
	/** The session is a Cloud standalone agent's: shared on its own, never as a project. */
	standaloneAgent?: boolean;
	/** The session is the project's orchestrator: Share opens the whole project, with no session to switch to. */
	shareProject?: boolean;
	/** An AO Cloud automation run's session: shared only to watch, with teams and by link. */
	viewOnly?: boolean;
}) {
	const { t } = useTranslation();
	const { userId } = useCloudCp();
	const teams = useTeamsEnabled();
	const [open, setOpen] = useState(false);
	const live = useCloudSessionLive(orgId, sessionId, true);
	const me = live?.you || userId;
	const present = live ? sessionPeopleFromLive(live) : [];
	const others = present.filter((person) => person.userId !== me);
	const takesRequests = canShare && !shareProject && !viewOnly;
	const { inbox } = useSessionAccessInbox(orgId, sessionId, takesRequests);
	const waiting = inbox.isError ? 0 : inbox.data?.requests.length ?? 0;
	const asked = useAccessRequestStore((state) => state.sessionId === sessionId);
	useEffect(() => {
		if (asked && takesRequests) setOpen(true);
	}, [asked, takesRequests]);
	if (others.length === 0 && !canShare) return null;
	const badge = waiting > 0 ? (
		<span className="absolute -right-1 -top-1 min-w-4 rounded-full bg-primary px-1 text-center text-caption font-medium leading-4 text-primary-foreground" data-access-requests={waiting}>
			<span aria-hidden="true">{waiting}</span>
			<span className="sr-only">{t("sessionAccess.count", { total: waiting })}</span>
		</span>
	) : null;
	return (
		<>
			{others.length > 0 ? (
				<span className="relative inline-flex px-1.5">
					<SessionPeopleStack people={others} list={present} me={me} onActivate={canShare ? () => setOpen(true) : undefined} ringClassName="ring-background" />
					{badge}
				</span>
			) : (
				<Button type="button" size="sm" variant="secondary" className="relative" onClick={() => setOpen(true)} data-share-session-button>
					<Share2 className="size-icon-sm" aria-hidden="true" />
					<span data-compact-label>{t("share.button")}</span>
					{badge}
				</Button>
			)}
			{canShare ? (
				<ShareSessionDialog
					open={open}
					onOpenChange={setOpen}
					orgId={orgId}
					projectId={projectId}
					sessionId={shareProject ? undefined : sessionId}
					sessionName={shareProject ? undefined : sessionName}
					projectName={projectName}
					people={teams}
					standaloneAgent={standaloneAgent}
					viewOnly={viewOnly}
				/>
			) : null}
		</>
	);
}
