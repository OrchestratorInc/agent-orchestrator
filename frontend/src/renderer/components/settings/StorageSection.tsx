import type { TFunction } from "i18next";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { storageKey, useStorage, type StorageItem } from "../../hooks/useStorage";
import { workspaceQueryOptions } from "../../hooks/useWorkspaceQuery";
import { cn } from "../../lib/utils";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Pressable } from "../ui/pressable";
import { Skeleton } from "../ui/skeleton";
import { SettingsSection } from "./SettingsSection";

const GROUPS = [
	{ kind: "simulator", title: "settings.storage.simulators" },
	{ kind: "emulator", title: "settings.storage.emulators" },
	{ kind: "build", title: "settings.storage.builds" },
	{ kind: "session", title: "settings.storage.sessions" },
] as const;
const SESSIONS_SHOWN = 5;

const total = (items: StorageItem[]) => items.reduce((sum, item) => sum + (item.bytes ?? 0), 0);
const unmeasured = (items: StorageItem[]) => items.some((item) => item.bytes == null);

function formatSize(bytes: number, locale: string): string {
	const gigabytes = bytes >= 1e9;
	return new Intl.NumberFormat(locale, { style: "unit", unit: gigabytes ? "gigabyte" : "megabyte", maximumFractionDigits: gigabytes ? 1 : 0 })
		.format(gigabytes ? bytes / 1e9 : Math.max(bytes / 1e6, 1));
}

function formatDay(at: string, locale: string): string {
	const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
	const days = Math.round((midnight(new Date(at)) - midnight(new Date())) / 86_400_000);
	return new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(Math.min(days, 0), "day");
}

function itemStatus(item: StorageItem, t: TFunction, locale: string): string {
	const session = item.sessionTitle;
	if (item.state === "running") return t("settings.storage.running");
	if (item.state === "in_use") return item.kind !== "session" && session ? t("settings.storage.inUseBy", { session }) : t("settings.storage.inUse");
	if (item.kind !== "session" && session) {
		return item.deletesAt
			? t("settings.storage.madeForDeletes", { session, date: new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(new Date(item.deletesAt)) })
			: t("settings.storage.madeFor", { session });
	}
	if (!item.usedAt) return "";
	const when = formatDay(item.usedAt, locale);
	if (item.kind !== "session") return t("settings.storage.used", { when });
	return item.ended ? t("settings.storage.ended", { when }) : t("settings.storage.active", { when });
}

/** Settings › Storage: what simulators, emulators, saved app builds and session packages take on this computer, and deleting them. */
export function StorageSection() {
	const { t, i18n } = useTranslation();
	const locale = i18n.language;
	const { storage, isPending, refetch, remove, deleting, failed } = useStorage();
	const projects = useQuery({ ...workspaceQueryOptions, select: (list) => new Map(list.map(({ id, name }) => [id, name])) });
	const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
	const [showAll, setShowAll] = useState(false);
	const [asked, setAsked] = useState<StorageItem[]>([]);
	const [confirming, setConfirming] = useState(false);

	const items = storage?.items;
	// A row that became locked, or went, loses its tick for good.
	useEffect(() => {
		if (!items) return;
		const free = new Set(items.filter((item) => item.state === "free").map(storageKey));
		setTicked((prev) => ([...prev].every((key) => free.has(key)) ? prev : new Set([...prev].filter((key) => free.has(key)))));
	}, [items]);

	if (!storage || !items) {
		return isPending ? (
			<div className="settings-grouped-rows flex w-full flex-col" aria-busy="true">
				{[0, 1, 2].map((row) => (
					<div key={row} className="settings-row-bar"><Skeleton className="h-3 w-48" /></div>
				))}
			</div>
		) : (
			<div className="settings-grouped-rows flex w-full flex-col">
				<div className="settings-row-bar">
					<p role="alert" className="text-sm text-error">{t("settings.storage.loadFailed")}</p>
					<Button size="sm" variant="ghost" onClick={refetch}>{t("settings.storage.retry")}</Button>
				</div>
			</div>
		);
	}

	const deletable = (item: StorageItem) => item.state === "free" && !deleting.has(storageKey(item));
	const selected = items.filter((item) => ticked.has(storageKey(item)) && deletable(item));
	const tick = (rows: StorageItem[], on: boolean) => setTicked((prev) => {
		const next = new Set(prev);
		for (const row of rows) {
			if (on) next.add(storageKey(row));
			else next.delete(storageKey(row));
		}
		return next;
	});

	const free = storage.freeBytes > 0 ? formatSize(storage.freeBytes, locale) : "";
	const used = items.length > 0 && !storage.measuring ? formatSize(total(items), locale) : "";
	const groups = GROUPS.map((group) => ({ ...group, rows: items.filter((item) => item.kind === group.kind), unreadable: storage.errors?.[group.kind] }))
		.filter(({ kind, rows, unreadable }) => rows.length > 0 || unreadable || (kind === "session" && storage.measuring));
	const askedSessions = asked.filter((item) => item.kind === "session").length;
	const askedBuilds = asked.filter((item) => item.kind === "build").length;
	const askedDevices = asked.length - askedSessions - askedBuilds;
	const askedSize = formatSize(total(asked), locale);

	return (
		<>
			{free || used ? (
				<p className="px-(--settings-row-inset) text-control leading-4 text-settings-muted tabular-nums">
					{[used && t("settings.storage.usedTotal", { size: used }), free && t("settings.storage.freeTotal", { size: free })].filter(Boolean).join(" · ")}
				</p>
			) : null}
			{groups.length === 0 ? (
				<div className="settings-grouped-rows flex w-full flex-col">
					<div className="settings-row-bar text-sm text-settings-muted">{t("settings.storage.empty")}</div>
				</div>
			) : null}
			{groups.map(({ kind, title, rows, unreadable }) => {
				const choices = rows.filter(deletable);
				const chosen = choices.filter((row) => ticked.has(storageKey(row))).length;
				const inPlay = (key: string) => ticked.has(key) || deleting.has(key) || failed.has(key);
				const shown = kind === "session" && !showAll ? rows.filter((row, index) => index < SESSIONS_SHOWN || inPlay(storageKey(row))) : rows;
				return (
					<SettingsSection
						key={kind}
						title={t(title)}
						sectionId={`storage-${kind}`}
						grouped
						titleLeading={choices.length > 0 ? (
							<Checkbox
								aria-label={t("settings.storage.selectAll", { group: t(title) })}
								checked={chosen === 0 ? false : chosen === choices.length ? true : "indeterminate"}
								onCheckedChange={() => {
									tick(choices, chosen < choices.length);
									// Nothing is ticked unseen.
									if (kind === "session") setShowAll(true);
								}}
							/>
						) : <span className="size-4 shrink-0" />}
						action={rows.length > 0 ? (
							<span className="text-control text-settings-muted tabular-nums">
								{kind === "session" && storage.measuring ? t("settings.storage.measuring") : formatSize(total(rows), locale)}
							</span>
						) : undefined}
					>
						{unreadable ? <p className="settings-content-row text-control text-error">{t("settings.storage.unreadable", { reason: unreadable })}</p> : null}
						{!unreadable && rows.length === 0 ? <p className="settings-content-row text-control text-settings-muted">{t("settings.storage.measuring")}</p> : null}
						{shown.map((item) => {
							const key = storageKey(item);
							const project = (item.kind === "session" || item.kind === "build") && item.detail ? (projects.data?.get(item.detail) ?? item.detail) : undefined;
							return (
								<StorageRow
									key={key}
									name={item.kind === "build" && project ? project : item.name}
									place={item.kind === "build" ? item.name : (project ?? item.detail)}
									size={item.bytes == null ? "–" : formatSize(item.bytes, locale)}
									status={itemStatus(item, t, locale)}
									checked={ticked.has(key)}
									deletable={deletable(item)}
									deleting={deleting.has(key)}
									failure={failed.get(key)}
									onTick={(on) => tick([item], on)}
								/>
							);
						})}
						{shown.length < rows.length ? (
							<Pressable
								className="settings-content-row pl-11 text-control text-settings-muted hover:text-settings-label focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
								onClick={() => setShowAll(true)}
							>
								{t("settings.storage.showMore", { count: rows.length - shown.length })}
							</Pressable>
						) : null}
					</SettingsSection>
				);
			})}
			{selected.length > 0 ? (
				<div className="sticky bottom-3 z-10 flex items-center justify-end gap-2 rounded-welcome-panel border border-(--color-border-overlay) bg-(--color-bg-import-modal) px-(--settings-row-inset) py-2.5 shadow-(--shadow-import-modal)">
					<span role="status" className="min-w-0 flex-1 text-control text-settings-label tabular-nums">
						{t("settings.storage.selected", { count: selected.length })}
						{total(selected) > 0 ? ` · ${unmeasured(selected) ? t("settings.storage.atLeast", { size: formatSize(total(selected), locale) }) : formatSize(total(selected), locale)}` : ""}
					</span>
					<Button size="sm" variant="secondary" onClick={() => setTicked(new Set())}>{t("settings.storage.clear")}</Button>
					<Button
						size="sm"
						variant="destructive"
						onClick={() => {
							setAsked(selected);
							setConfirming(true);
						}}
					>
						{t("settings.storage.delete")}
					</Button>
				</div>
			) : null}
			<ConfirmDialog
				open={confirming}
				destructive
				initialFocus="cancel"
				title={total(asked) === 0 ? t("settings.storage.confirmUnmeasured") : t("settings.storage.confirm", { size: unmeasured(asked) ? t("settings.storage.atLeast", { size: askedSize }) : askedSize })}
				description={[
					askedDevices > 0 ? t("settings.storage.confirmDevices", { count: askedDevices }) : "",
					askedBuilds > 0 ? t("settings.storage.confirmBuilds", { count: askedBuilds }) : "",
					askedSessions > 0 ? t("settings.storage.confirmSessions", { count: askedSessions }) : "",
				].filter(Boolean).join(" ")}
				confirmLabel={t("settings.storage.delete")}
				onConfirm={() => {
					setConfirming(false);
					tick(asked, false);
					remove(asked);
				}}
				onOpenChange={setConfirming}
			/>
		</>
	);
}

function StorageRow({ name, place, size, status, checked, deletable, deleting, failure, onTick }: {
	name: string;
	place?: string;
	size: string;
	status: string;
	checked: boolean;
	deletable: boolean;
	deleting: boolean;
	failure?: string;
	onTick: (on: boolean) => void;
}) {
	const { t } = useTranslation();
	const failedNow = failure !== undefined && !deleting;
	const detail = deleting ? t("settings.storage.deleting")
		: failedNow ? t("settings.storage.notDeleted", { reason: failure })
		: [place, status].filter(Boolean).join(" · ");
	return (
		<label className={cn("settings-row-bar gap-3", deletable && "transition-colors duration-(--duration-fast) hover:bg-(--color-bg-settings-row-hover)")}>
			{deletable ? <Checkbox checked={checked} onCheckedChange={(on) => onTick(on === true)} /> : <span className="size-4 shrink-0" />}
			<span className="min-w-0 flex-1">
				<span className="block truncate text-sm leading-5 text-settings-label">{name}</span>
				<span role={failedNow ? "alert" : undefined} className={cn("mt-0.5 block text-control leading-4", failedNow ? "text-pretty text-error" : "truncate text-settings-muted")}>{detail}</span>
			</span>
			<span className="shrink-0 text-control text-settings-muted tabular-nums">{size}</span>
		</label>
	);
}
