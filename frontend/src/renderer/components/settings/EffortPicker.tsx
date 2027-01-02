import type { TFunction } from "i18next";
import { Check } from "@/components/app-icons";
import { useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { OptionMenu, OptionMenuContent, OptionMenuItem, OptionMenuTrigger, useCloseOptionSubmenu } from "../ui/option-menu";
import { listsModelVariants } from "../../lib/model-variants";

export const FALLBACK_EFFORT_LEVELS = ["low", "medium", "high"] as const;
export const CUSTOM_EFFORT_MAX_LENGTH = 32;

const EFFORT_HARNESSES = new Set([
	"codex",
	"claude-code",
	"command-code",
	"hermes",
	"kiro",
	"pi",
	"prime-agent",
	"omp",
	"open-interpreter",
]);

const RAW_CUSTOM_EFFORT_HARNESSES = new Set(["command-code", "hermes"]);

export function allowsCustomEffortEntry(agentId: string | undefined): boolean {
	return Boolean(agentId && RAW_CUSTOM_EFFORT_HARNESSES.has(agentId));
}

const CUSTOM_EFFORT_ALIASES: Record<string, string> = {
	"extra high": "xhigh",
	"extra-high": "xhigh",
	"x-high": "xhigh",
	"x high": "xhigh",
};

/** A typed effort as the level that is sent, or undefined when it is not a usable effort. */
export function normalizeCustomEffort(value: string): string | undefined {
	const next = value.trim().toLowerCase().replace(/\s+/g, " ");
	if (!next || next === "default" || next.length > CUSTOM_EFFORT_MAX_LENGTH) return undefined;
	return Object.hasOwn(CUSTOM_EFFORT_ALIASES, next) ? CUSTOM_EFFORT_ALIASES[next] : next;
}

/** Unreported efforts are only guessed for a chosen model the catalog does not list, or a configured gateway. */
export function allowsUnverifiedEffortFallback(
	agentId: string | undefined,
	catalogLoaded: boolean,
	hasModel: boolean,
	modelListed: boolean,
	endpointCatalog: boolean,
): boolean {
	return catalogLoaded && hasModel && Boolean(agentId && EFFORT_HARNESSES.has(agentId)) && !listsModelVariants(agentId) && (!modelListed || endpointCatalog);
}

export function resolveEffortChoices(reportedEfforts: readonly string[] | undefined, offerFallback: boolean): {
	choices: string[];
	unverified: boolean;
} {
	if (reportedEfforts === undefined) {
		return offerFallback ? { choices: [...FALLBACK_EFFORT_LEVELS], unverified: true } : { choices: [], unverified: false };
	}
	const explicit = reportedEfforts.filter((value) => value && value.toLowerCase() !== "default");
	return { choices: explicit, unverified: false };
}

export type EffortChoice = { value: string; label?: string; /** A line under the level's name. */ hint?: string };
export type EffortAvailability = "supported" | "unsupported" | "unknown" | "launch-unavailable";
export type EffortMenuProps = {
	value: string;
	choices: EffortChoice[];
	onChange: (value: string) => void;
	defaultValue?: string | null;
	defaultEffort?: string;
	/** Reports a pick of defaultEffort as that level rather than as defaultValue. */
	keepDefaultPick?: boolean;
	availability?: EffortAvailability;
	/** True when effort levels fell back to a generic ladder because the model reported none. */
	unverified?: boolean;
	/** Limits custom effort entry to harnesses that pass raw levels through. */
	agentId?: string;
	/** Chat composer menus: 12px rows with muted inactive items, like the model list. */
	compact?: boolean;
	/** Called after a custom effort is applied, so the menu can close. */
	onApplied?: () => void;
};

const EFFORT_LEVEL_KEYS = {
	none: "settings.models.effortLevel.none",
	minimal: "settings.models.effortLevel.minimal",
	low: "settings.models.effortLevel.low",
	medium: "settings.models.effortLevel.medium",
	high: "settings.models.effortLevel.high",
	xhigh: "settings.models.effortLevel.xhigh",
	max: "settings.models.effortLevel.max",
	persistent: "settings.models.effortLevel.persistent",
} as const;

function effortLevelKey(value: string): (typeof EFFORT_LEVEL_KEYS)[keyof typeof EFFORT_LEVEL_KEYS] | undefined {
	return Object.hasOwn(EFFORT_LEVEL_KEYS, value) ? EFFORT_LEVEL_KEYS[value as keyof typeof EFFORT_LEVEL_KEYS] : undefined;
}

// Known levels are localized; anything else a provider reports is shown as-is,
// capitalized, because we cannot translate names we have never seen.
export function formatEffortLabel(value: string, t: TFunction): string {
	const key = effortLevelKey(value.trim().toLowerCase());
	return key ? t(key) : value.charAt(0).toUpperCase() + value.slice(1);
}

type EffortDisplayLabelInput = {
	value: string;
	choices: EffortChoice[];
	followLabel: string;
	t: TFunction;
	defaultEffort?: string;
};

export function effortDisplayLabel({ value, choices, followLabel, t, defaultEffort }: EffortDisplayLabelInput): string {
	if (value) return choices.find((choice) => choice.value === value)?.label || formatEffortLabel(value, t);
	const reported = defaultEffort?.trim().toLowerCase();
	if (!reported) return followLabel;
	const choice = choices.find(
		(item) => item.value.toLowerCase() !== "default" && (item.value.toLowerCase() === reported || item.label?.toLowerCase() === reported),
	);
	if (choice) return choice.label || formatEffortLabel(choice.value, t);
	// A provider's default description may be prose, so only a known level name
	// is trusted as a label.
	return effortLevelKey(reported) ? formatEffortLabel(reported, t) : followLabel;
}

export function EffortMenuItems({ value, choices, onChange, defaultValue = "", defaultEffort, keepDefaultPick = false, availability = "supported", unverified = false, agentId, compact = false, onApplied }: EffortMenuProps) {
	const { t } = useTranslation();
	const hintId = useId();
	const closeSubmenu = useCloseOptionSubmenu();
	const [customEffort, setCustomEffort] = useState("");
	const [customInputFocused, setCustomInputFocused] = useState(false);
	const normalizedCustomEffort = normalizeCustomEffort(customEffort);
	const customInputRef = useRef<HTMLInputElement>(null);
	const keepInputFocus = customInputFocused ? (event: { preventDefault: () => void }) => event.preventDefault() : undefined;
	const allowCustomEntry = !availability || availability === "supported" ? unverified && allowsCustomEffortEntry(agentId) : false;
	const rowSize = compact ? "text-xs" : "text-control";
	const levels = choices.filter((choice) => choice.value !== defaultValue && choice.value.toLowerCase() !== "default");
	const following = value === defaultValue || (!value && defaultValue === "default");
	const unknown = value && !following && !levels.some((choice) => choice.value === value);
	const unavailable = availability !== "supported";
	const reportedDefault = defaultEffort?.trim().toLowerCase();
	const defaultChoice = !unavailable && reportedDefault
		? levels.find((choice) => choice.value.toLowerCase() === reportedDefault || choice.label?.toLowerCase() === reportedDefault)
		: undefined;
	return <>
		{unverified ? <div className={cn("px-2 py-1 text-caption text-muted-foreground")}>{t("settings.models.unverifiedEfforts")}</div> : null}
		{unknown ? <OptionMenuItem disabled className={cn(rowSize, "text-muted-foreground")}>
			{t(availability === "unknown" || unverified ? "settings.models.currentEffort" : "settings.models.savedEffortUnavailable", { effort: formatEffortLabel(value, t) })}
		</OptionMenuItem> : null}
		{!unavailable && levels.map((choice) => {
			const isDefault = choice === defaultChoice;
			const active = choice.value === value || (following && isDefault);
			const label = choice.label || formatEffortLabel(choice.value, t);
			return <OptionMenuItem key={choice.value} radio active={active} {...(choice.hint ? { "aria-label": label, "aria-describedby": hintId } : {})}
				onPointerMove={keepInputFocus}
				onSelect={() => onChange(isDefault && defaultValue !== null && !keepDefaultPick ? defaultValue : choice.value)} className={cn(rowSize, compact && !active ? "text-muted-foreground" : "text-foreground")}>
				<span className="flex-1">
					{label}
					{choice.hint ? <span id={hintId} className="block text-caption leading-snug whitespace-normal text-muted-foreground">{choice.hint}</span> : null}
				</span>
				<Check aria-hidden="true" className={`ml-3 size-icon-xs shrink-0 ${active ? "" : "invisible"}`} />
			</OptionMenuItem>;
		})}
		{(unknown || (unverified && value && !following)) && defaultValue !== null ? <OptionMenuItem onPointerMove={keepInputFocus} onSelect={() => onChange(defaultValue)}>{t("settings.models.clearEffort")}</OptionMenuItem> : null}
		{allowCustomEntry ? (
			<>
				<OptionMenuItem
					onPointerMove={keepInputFocus}
					onSelect={(event) => {
						event.preventDefault();
						customInputRef.current?.focus();
					}}
				>
					{t("settings.models.customEffortPlaceholder")}
				</OptionMenuItem>
				<form
					className="mt-1 flex items-center gap-1 border-t border-border px-1 pt-1"
					onSubmit={(event) => {
						event.preventDefault();
						event.stopPropagation();
						if (!normalizedCustomEffort) return;
						onChange(normalizedCustomEffort);
						setCustomEffort("");
						onApplied?.();
						closeSubmenu?.();
					}}
				>
					<Input
						ref={customInputRef}
						value={customEffort}
						onFocus={() => setCustomInputFocused(true)}
						onBlur={() => setCustomInputFocused(false)}
						onChange={(event) => setCustomEffort(event.target.value)}
						onKeyDown={(event) => {
							if (event.key !== "Escape") event.stopPropagation();
						}}
						placeholder={t("settings.models.customEffortPlaceholder")}
						aria-label={t("settings.models.effort")}
						maxLength={CUSTOM_EFFORT_MAX_LENGTH}
						className="h-7 min-w-0 flex-1"
					/>
					<Button type="submit" size="sm" variant="secondary" disabled={!normalizedCustomEffort}>
						{t("common.apply")}
					</Button>
				</form>
			</>
		) : null}
	</>;
}

export function EffortPicker(props: EffortMenuProps & { disabled?: boolean; label?: string; triggerClassName?: string; triggerVariant?: "secondary" | "ghost"; menuClassName?: string; footer?: ReactNode; /** Trigger text while following the default; "Effort" when omitted. */ followLabel?: string }) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	const following = props.value === (props.defaultValue ?? "") || (!props.value && props.defaultValue === "default");
	const label = effortDisplayLabel({
		value: following ? "" : props.value,
		choices: props.choices,
		followLabel: props.followLabel || t("settings.models.effort"),
		t,
		defaultEffort: props.defaultEffort,
	});
	if (!props.choices.some((choice) => choice.value && choice.value.toLowerCase() !== "default") && (!props.value || following)) return null;
	return <OptionMenu open={open} onOpenChange={setOpen}>
		<OptionMenuTrigger variant={props.triggerVariant} disabled={props.disabled} aria-label={props.label || t("settings.models.effort")} title={props.unverified ? t("settings.models.unverifiedEfforts") : undefined} className={props.triggerClassName}>
			<span className="min-w-0 truncate">{label}</span>
		</OptionMenuTrigger>
		<OptionMenuContent align="end" className={cn("w-[min(16rem,calc(100vw-2rem))]! min-w-0! max-w-[calc(100vw-2rem)]!", props.menuClassName)}><EffortMenuItems {...props} onApplied={() => { props.onApplied?.(); setOpen(false); }} />{props.footer ? <div className="mt-1 border-t border-border pt-1">{props.footer}</div> : null}</OptionMenuContent>
	</OptionMenu>;
}
