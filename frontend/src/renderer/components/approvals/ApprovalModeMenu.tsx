import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronRight, ShieldCheck } from "@/components/app-icons";
import { fetchApprovalPolicy, setApprovalMode, type ApprovalMode } from "../../lib/approvals";
import { cn } from "../../lib/utils";
import { DropdownMenuItem, DropdownMenuSeparator } from "../ui/dropdown-menu";
import { SETTINGS_MENU_ITEM, SETTINGS_MENU_ROW } from "../settings/SettingsMenuTrigger";

const MODES: ApprovalMode[] = ["off", "risky", "every-submit"];

/**
 * The session's approval mode, read when the Browser menu opens. The menu
 * lives outside any query provider in some hosts, so it reads directly and
 * refreshes shared queries only when a client exists. hostId is the remote
 * host that runs the session, whose daemon holds its mode.
 */
export function useSessionApprovalMode(sessionId: string, hostId?: string, enabled = true) {
	const queryClient = useContext(QueryClientContext);
	const [mode, setMode] = useState<ApprovalMode>();
	// Bumped to read again, e.g. as a host's menu is about to open.
	const [reads, setReads] = useState(0);
	// Only the newest read may set the mode, and a save that succeeds sets it
	// and voids every read still in flight, so a read that started before the
	// save landed cannot put back the older mode. A newer successful save
	// outranks an older one; a save that fails changes nothing.
	const latestRead = useRef(0);
	const latestSave = useRef(0);
	const appliedSave = useRef(0);
	useEffect(() => {
		if (!enabled) return;
		let cancelled = false;
		const ticket = ++latestRead.current;
		fetchApprovalPolicy(sessionId, hostId).then(
			(policy) => !cancelled && ticket === latestRead.current && setMode(policy.mode),
			() => undefined,
		);
		return () => {
			cancelled = true;
		};
	}, [sessionId, hostId, enabled, reads]);
	const refresh = () => setReads((count) => count + 1);
	/** Resolves to the saved mode, or undefined when saving failed. */
	const choose = (next: ApprovalMode): Promise<ApprovalMode | undefined> => {
		const ticket = ++latestSave.current;
		return setApprovalMode(sessionId, next, queryClient, hostId).then(
			(policy) => {
				if (ticket > appliedSave.current) {
					appliedSave.current = ticket;
					latestRead.current++;
					setMode(policy.mode);
				}
				return policy.mode;
			},
			() => undefined,
		);
	};
	return { mode, choose, refresh };
}

type SessionModeState = ReturnType<typeof useSessionApprovalMode>;

/**
 * How a host names the mode menu. The Browser menu uses the defaults; an
 * approval prompt names it "This session" and lists its options in its own
 * words, and passes the mode it already read so its menu opens complete.
 */
export type ApprovalModeMenuLook = {
	label?: string;
	icon?: boolean;
	options?: ApprovalMode[];
	optionLabel?: (mode: ApprovalMode) => string;
	/** The short form shown on the root row. */
	modeLabel?: (mode: ApprovalMode) => string;
	state?: SessionModeState;
	/** A one-line hint under each option. */
	optionHint?: (mode: ApprovalMode) => string;
	/** Draw entries with the Settings menu rhythm (SETTINGS_MENU_*), for a host on that surface. */
	settings?: boolean;
	/** Called with the saved mode after a choice. */
	onChosen?: (mode: ApprovalMode) => void;
};

function useModeState(sessionId: string, hostId: string | undefined, state?: SessionModeState): SessionModeState {
	const own = useSessionApprovalMode(sessionId, hostId, !state);
	return state ?? own;
}

/** Root row of the Browser menu: this session's approval mode. */
export function ApprovalModeMenuRow({
	sessionId,
	hostId,
	onOpen,
	look = {},
}: {
	sessionId: string;
	hostId?: string;
	onOpen: () => void;
	look?: ApprovalModeMenuLook;
}) {
	const { t } = useTranslation();
	const { mode } = useModeState(sessionId, hostId, look.state);
	const label = look.label ?? t("browser.approvals.label");
	const modeText = mode ? (look.modeLabel ? look.modeLabel(mode) : t(`approvals.mode.${mode}`)) : "";
	return (
		<DropdownMenuItem
			className={look.settings ? cn(SETTINGS_MENU_ITEM, "gap-2") : "gap-2"}
			onSelect={(event) => {
				event.preventDefault();
				onOpen();
			}}
		>
			{look.icon === false ? null : <ShieldCheck aria-hidden="true" className="size-icon-md shrink-0" />}
			{/* The label keeps its width and the mode gives way first; a label longer
			    than the whole space (some translations) ellipsizes instead of
			    pushing the mode and chevron out of the menu. */}
			<span className={cn("flex min-w-0 flex-1 gap-2 overflow-hidden", look.settings ? "items-center" : "items-baseline")}>
				<span className="max-w-full shrink-0 truncate" title={label}>
					{label}
				</span>
				{mode ? (
					<span className={cn("ml-auto min-w-0 truncate text-caption text-passive", look.label ? "max-w-32" : "max-w-20")} title={modeText}>
						{modeText}
					</span>
				) : null}
			</span>
			<ChevronRight aria-hidden="true" className="size-icon-sm shrink-0 text-passive" />
		</DropdownMenuItem>
	);
}

/** The approval-mode sub-view: back, then the three modes. */
export function ApprovalModeMenuItems({
	sessionId,
	hostId,
	onBack,
	look = {},
}: {
	sessionId: string;
	hostId?: string;
	onBack: () => void;
	look?: ApprovalModeMenuLook;
}) {
	const { t } = useTranslation();
	const { mode, choose } = useModeState(sessionId, hostId, look.state);
	const label = look.label ?? t("browser.approvals.label");
	const choose_ = async (option: ApprovalMode) => {
		const saved = await choose(option);
		if (saved) look.onChosen?.(saved);
	};
	return (
		<>
			<DropdownMenuItem
				className={look.settings ? cn(SETTINGS_MENU_ITEM, "gap-1.5") : "gap-1.5"}
				onSelect={(event) => {
					event.preventDefault();
					onBack();
				}}
			>
				<ChevronRight aria-hidden="true" className="size-icon-sm rotate-180 text-passive" />
				{label}
			</DropdownMenuItem>
			{look.settings ? <DropdownMenuSeparator /> : <div className="my-1 h-px bg-border" role="separator" />}
			{(look.options ?? MODES).map((option) => {
				const hint = look.optionHint?.(option);
				return (
					<DropdownMenuItem
						key={option}
						className={look.settings ? cn(SETTINGS_MENU_ROW, "flex items-start gap-2", mode === option && "text-foreground") : "gap-2"}
						disabled={!mode}
						onSelect={() => void choose_(option)}
					>
						{/* The check column; the label and its hint share one left edge after it. */}
						<span className={cn("flex size-4 shrink-0 items-center justify-center", hint && "h-5")}>
							{mode === option ? <Check aria-hidden="true" className="text-accent" /> : null}
						</span>
						<span className="flex min-w-0 flex-1 flex-col">
							<span className={cn("truncate", look.settings && "text-settings-label")}>
								{look.optionLabel ? look.optionLabel(option) : t(`approvals.mode.${option}`)}
							</span>
							{hint ? <span className="text-pretty text-caption text-settings-muted">{hint}</span> : null}
						</span>
					</DropdownMenuItem>
				);
			})}
		</>
	);
}
