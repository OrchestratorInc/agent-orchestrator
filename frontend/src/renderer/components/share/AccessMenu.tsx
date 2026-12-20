import { Check, Eye, PencilLine, X } from "@/components/app-icons";
import { createContext, useContext } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import type { CloudCpShareRole } from "../../lib/cloud-cp";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { capLabel, roleLabel, type ShareModeCap, type ShareScope } from "./accessLabels";
import { SETTINGS_MENU_SURFACE, SettingsMenuTrigger } from "../settings/SettingsMenuTrigger";

const ALL_CAPS: readonly ShareModeCap[] = ["read-only", "standard", "trusted"];

/** Set around a share surface whose session may only be watched (an AO Cloud automation run's): menus offer viewer access only. */
export const ShareViewerOnlyContext = createContext(false);

/**
 * One row's access, as a Settings dropdown trigger: the level, and for
 * writing the agent's permissions. The menu holds the two
 * levels, the agent's permissions while writing, and removing access.
 */
export function AccessMenu({
	role,
	modeCap,
	scope,
	onChange,
	onStop,
	stopLabel,
	disabled,
	showCap = true,
	triggerLabel,
	align = "end",
	caps = ALL_CAPS,
	describedBy,
	viewerOnly,
	variant = "secondary",
	className,
}: {
	role: CloudCpShareRole;
	modeCap: ShareModeCap;
	scope: ShareScope;
	onChange: (next: { role: CloudCpShareRole; modeCap: ShareModeCap }) => void;
	onStop?: () => void;
	stopLabel?: string;
	disabled?: boolean;
	/** Shows the limit in the trigger while writing. */
	showCap?: boolean;
	triggerLabel?: string;
	align?: "start" | "end";
	/** The agent permissions offered while writing; a link never offers Trusted. */
	caps?: readonly ShareModeCap[];
	/** The id of text that explains this access, read with the trigger. */
	describedBy?: string;
	/** Offers viewer access only; defaults to ShareViewerOnlyContext. */
	viewerOnly?: boolean;
	/** The Settings trigger's filled face, or ghost inside a field. */
	variant?: "secondary" | "ghost";
	className?: string;
}) {
	const { t } = useTranslation();
	const onlyViewer = useContext(ShareViewerOnlyContext) || viewerOnly === true;
	const level = roleLabel(t, role, scope);
	const label = triggerLabel ?? level;
	// Picking what is already set changes nothing, so it asks for nothing.
	const choose = (next: { role: CloudCpShareRole; modeCap: ShareModeCap }) => {
		if (next.role === role && next.modeCap === modeCap) return;
		onChange(next);
	};
	return (
		<DropdownMenu modal={false}>
			<DropdownMenuTrigger asChild disabled={disabled}>
				<SettingsMenuTrigger
					type="button"
					variant={variant}
					className={className}
					aria-label={t("share.changeAccess", { access: label })}
					aria-describedby={describedBy}
					data-access-menu=""
				>
					<span className="truncate">{label}</span>
					{/* Standard is what writing means by default; only another cap is worth naming. */}
					{showCap && role === "editor" && modeCap !== "standard" ? <span className="text-passive">· {capLabel(t, modeCap)}</span> : null}
				</SettingsMenuTrigger>
			</DropdownMenuTrigger>
			<DropdownMenuContent align={align} className={cn(SETTINGS_MENU_SURFACE, "w-68")}>
				<AccessOption
					icon={<Eye />}
					label={roleLabel(t, "viewer", scope)}
					description={t("share.accessViewerDescription")}
					selected={role === "viewer"}
					onSelect={() => choose({ role: "viewer", modeCap: "read-only" })}
				/>
				{onlyViewer ? null : (
					<AccessOption
						icon={<PencilLine />}
						label={roleLabel(t, "editor", scope)}
						description={scope === "project" ? t("share.accessStartSessionsDescription") : t("share.accessEditorDescription")}
						selected={role === "editor"}
						onSelect={() => choose({ role: "editor", modeCap: role === "editor" && caps.includes(modeCap) ? modeCap : "standard" })}
					/>
				)}
				{role === "editor" && !onlyViewer ? (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuLabel>{t("share.modeCap")}</DropdownMenuLabel>
						{caps.map((cap) => (
							<DropdownMenuItem key={cap} onSelect={() => choose({ role: "editor", modeCap: cap })} data-access-cap={cap}>
								<span className={cn("flex-1", cap === modeCap ? "text-foreground" : "")}>{capLabel(t, cap)}</span>
								{cap === modeCap ? <Check className="text-foreground!" aria-hidden="true" /> : null}
							</DropdownMenuItem>
						))}
					</>
				) : null}
				{onStop ? (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuItem onSelect={onStop} className="text-destructive focus:text-destructive [&_svg]:text-destructive!" data-access-stop="">
							{/* Wrapped like the options' icons: Interface v2 drops a menu row's bare leading icon. */}
							<span className="flex"><X aria-hidden="true" /></span>
							<span>{stopLabel ?? t("share.removeAccess")}</span>
						</DropdownMenuItem>
					</>
				) : null}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function AccessOption({ icon, label, description, selected, onSelect }: {
	icon: React.ReactNode;
	label: string;
	description: string;
	selected: boolean;
	onSelect: () => void;
}) {
	return (
		<DropdownMenuItem onSelect={onSelect} className={cn("items-start py-1.5", selected && "bg-interactive-active")} data-access-level={selected ? "selected" : ""}>
			<span className="mt-0.5 flex">{icon}</span>
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="text-foreground">{label}</span>
				<span className="text-xs text-muted-foreground">{description}</span>
			</span>
			{selected ? <Check className="mt-0.5 text-foreground!" aria-hidden="true" /> : null}
		</DropdownMenuItem>
	);
}

/** Just the limit while writing, for the share dialog's confirm step. */
export function CapMenu({ value, onChange }: { value: ShareModeCap; onChange: (cap: ShareModeCap) => void }) {
	const { t } = useTranslation();
	return (
		<DropdownMenu modal={false}>
			<DropdownMenuTrigger asChild>
				<SettingsMenuTrigger type="button" aria-label={t("share.modeCap")} data-cap-menu="">
					<span className="truncate">{capLabel(t, value)}</span>
				</SettingsMenuTrigger>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className={cn(SETTINGS_MENU_SURFACE, "w-48")}>
				{(["read-only", "standard", "trusted"] as const).map((cap) => (
					<DropdownMenuItem key={cap} onSelect={() => onChange(cap)}>
						<span className={cn("flex-1", cap === value ? "text-foreground" : "")}>{capLabel(t, cap)}</span>
						{cap === value ? <Check className="text-foreground!" aria-hidden="true" /> : null}
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
