import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Archive, Box, ChevronLeft, FolderOpen, Plus, Trash2 } from "@/components/app-icons";
import { useCloudCp } from "../../hooks/useCloudCp";
import { cloudSkillLibraryQueryKey, cloudSkillSyncQueryKey, SKILL_FOLDER, useSyncPersonalSkillsToCloud, type SkillSyncSkip } from "../../hooks/useSyncPersonalSkillsToCloud";
import { apiClient } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import type { CloudCpPersonalSkill, CloudCpPersonalSkillLibrary } from "../../lib/cloud-cp";
import { CloudSkillUploadError, uploadCloudPersonalSkill } from "../../lib/cloud-personal-skills";
import { ConfirmDialog } from "../ConfirmDialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { SettingsRow } from "./SettingsRow";
import { SettingsSearch } from "./SettingsSearch";
import { SettingsSection } from "./SettingsSection";
import { isWebApp } from "../../lib/web-app";

function megabytes(bytes: number): string {
	return (bytes / (1 << 20)).toFixed(1);
}

/** A packed skill the person picked, before it goes to Cloud. */
export interface PickedSkill {
	folder: string;
	bytes: number;
}

/**
 * Why a picked skill cannot be added, by the rules the control plane applies:
 * the folder name, a skill from a computer already in that folder, the size of
 * one skill, and the room and count left in the library. Null when it may go.
 */
export function addRefusal(t: TFunction, picked: PickedSkill, library: Pick<CloudCpPersonalSkillLibrary, "skills" | "usedBytes" | "limitBytes" | "maxSkills">): string | null {
	const { folder } = picked;
	if (!SKILL_FOLDER.test(folder)) return t("settings.cloudSkills.addError.folder", { folder });
	const current = library.skills.find((skill) => skill.folder === folder);
	if (current?.source === "laptop") return t("settings.cloudSkills.addError.taken", { folder });
	if (picked.bytes > library.limitBytes) return t("settings.cloudSkills.addError.tooLarge", { folder, size: megabytes(picked.bytes), limit: megabytes(library.limitBytes) });
	if (!current && library.skills.length >= library.maxSkills) return t("settings.cloudSkills.addError.count", { max: library.maxSkills });
	// Replacing a skill frees its room. The list gives a skill's unpacked size
	// and usedBytes counts packed ones, so this can let a replacement through
	// that the control plane then refuses with its own message.
	const free = Math.max(library.limitBytes - library.usedBytes + (current?.bytes ?? 0), 0);
	if (picked.bytes > free) return t("settings.cloudSkills.addError.full", { folder, size: megabytes(picked.bytes), free: megabytes(free) });
	return null;
}

/** Search across a skill's name, folder and description. */
export function matchesSkill(skill: Pick<CloudCpPersonalSkill, "name" | "folder" | "description">, query: string): boolean {
	const needle = query.trim().toLocaleLowerCase();
	if (needle === "") return true;
	return [skill.name, skill.folder, skill.description].some((text) => text.toLocaleLowerCase().includes(needle));
}

function skipReason(t: TFunction, skip: SkillSyncSkip): string {
	if (skip.reason === "unreadable" && skip.message) return t("settings.cloudSkills.skipReason.unreadableBecause", { reason: skip.message });
	if (skip.reason === "refused" && skip.message) return t("settings.cloudSkills.skipReason.refusedBecause", { reason: skip.message });
	return t(`settings.cloudSkills.skipReason.${skip.reason}`);
}

type AddState = { kind: "idle" } | { kind: "adding"; folder: string } | { kind: "error"; message: string };

/**
 * Every skill the person's Cloud sessions can use, opened from General's
 * Cloud section: search, add a skill folder or .zip from disk as one added in
 * Cloud, remove one added in Cloud or by another computer, and the skills on
 * this computer that were left out and why.
 */
export function CloudSkillsPage({ onBack }: { onBack: () => void }) {
	const { t } = useTranslation();
	const { client, ready, baseUrl, userId } = useCloudCp();
	const queryClient = useQueryClient();
	const sync = useSyncPersonalSkillsToCloud();
	const libraryKey = [...cloudSkillLibraryQueryKey, baseUrl, userId];
	const library = useQuery({ queryKey: libraryKey, enabled: ready, queryFn: ({ signal }) => client.listPersonalSkills({ signal }) });
	const [query, setQuery] = useState("");
	const [add, setAdd] = useState<AddState>({ kind: "idle" });
	const [removing, setRemoving] = useState<CloudCpPersonalSkill | null>(null);
	const [removeBusy, setRemoveBusy] = useState(false);
	const [removeError, setRemoveError] = useState<string | null>(null);
	const backRef = useRef<HTMLButtonElement>(null);
	// The signed-in person now, and a signal that ends with the page: an add
	// started for one account never uploads after leaving or for another.
	const signedIn = useRef(userId);
	const pageAlive = useRef<AbortController | null>(null);

	useEffect(() => {
		signedIn.current = userId;
	}, [userId]);

	useEffect(() => {
		backRef.current?.focus();
		const alive = new AbortController();
		pageAlive.current = alive;
		return () => alive.abort();
	}, []);

	const refresh = async () => {
		await queryClient.invalidateQueries({ queryKey: libraryKey });
		await queryClient.invalidateQueries({ queryKey: cloudSkillSyncQueryKey });
	};

	const addFrom = async (kind: "folder" | "zip") => {
		const current = library.data;
		const signal = pageAlive.current?.signal;
		if (!current || !signal) return;
		const startedBy = userId;
		const stillSameAccount = () => !signal.aborted && signedIn.current === startedBy;
		const path = kind === "folder"
			? await aoBridge.app.chooseDirectory({ title: t("settings.cloudSkills.chooseFolderTitle") })
			: await aoBridge.app.chooseZipFile(t("settings.cloudSkills.chooseZipTitle"));
		if (!path || !stillSameAccount()) return;
		setAdd({ kind: "adding", folder: "" });
		try {
			const packed = await apiClient.POST("/api/v1/settings/cloud-skills/pack", { body: { path }, parseAs: "arrayBuffer", signal });
			if (!stillSameAccount()) {
				if (!signal.aborted) setAdd({ kind: "idle" });
				return;
			}
			const sha256 = packed.response.headers.get("X-AO-Skill-SHA256");
			const folder = packed.response.headers.get("X-AO-Skill-Folder") ?? "";
			if (packed.error || !(packed.data instanceof ArrayBuffer) || !sha256) {
				const reason = packed.error?.message || t("settings.cloudSkills.addError.failed");
				setAdd({ kind: "error", message: folder ? t("settings.cloudSkills.addError.unpackable", { folder, reason }) : reason });
				return;
			}
			const bundle = new Uint8Array(packed.data);
			const refusal = addRefusal(t, { folder, bytes: bundle.byteLength }, current);
			if (refusal) {
				setAdd({ kind: "error", message: refusal });
				return;
			}
			setAdd({ kind: "adding", folder });
			await uploadCloudPersonalSkill(baseUrl, folder, { source: "cloud" }, bundle, sha256, signal, startedBy);
			if (signal.aborted) return;
			setAdd({ kind: "idle" });
			await refresh();
		} catch (failure) {
			if (signal.aborted) return;
			const message = failure instanceof CloudSkillUploadError
				? t("settings.cloudSkills.addError.refused", { reason: failure.message })
				: t("settings.cloudSkills.addError.failed");
			setAdd({ kind: "error", message });
		}
	};

	const confirmRemove = async () => {
		if (!removing) return;
		setRemoveBusy(true);
		setRemoveError(null);
		try {
			await client.deletePersonalSkill(removing.folder);
			setRemoving(null);
			await refresh();
		} catch {
			setRemoveError(t("settings.cloudSkills.removeFailed", { name: removing.name }));
		} finally {
			setRemoveBusy(false);
		}
	};

	const back = (
		<Button ref={backRef} type="button" variant="quiet" size="sm" className="-ml-2 self-start" onClick={onBack} data-cloud-skills-back="">
			<ChevronLeft aria-hidden="true" />
			{t("settings.general")}
		</Button>
	);
	const data = library.data;
	const device = sync.data?.device ?? "";
	const skills = data?.skills ?? [];
	const shown = skills.filter((skill) => matchesSkill(skill, query));
	const skipped = data?.enabled ? sync.data?.skipped ?? [] : [];
	const adding = add.kind === "adding";

	const addMenu = (
		<DropdownMenu>
			<Tooltip>
				<TooltipTrigger asChild>
					<DropdownMenuTrigger asChild>
						<Button type="button" variant="secondary" size="icon" disabled={!data || adding} aria-label={t("settings.cloudSkills.add")} data-cloud-skills-add="">
							<Plus className="size-icon-md" aria-hidden="true" />
						</Button>
					</DropdownMenuTrigger>
				</TooltipTrigger>
				<TooltipContent>{t("settings.cloudSkills.add")}</TooltipContent>
			</Tooltip>
			<DropdownMenuContent align="end" className="min-w-44">
				<DropdownMenuItem onSelect={() => void addFrom("folder")}>
					<FolderOpen aria-hidden="true" />
					{t("settings.cloudSkills.addFolder")}
				</DropdownMenuItem>
				<DropdownMenuItem onSelect={() => void addFrom("zip")}>
					<Archive aria-hidden="true" />
					{t("settings.cloudSkills.addZip")}
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);

	return (
		<div className="flex flex-col gap-(--size-settings-section-gap,24px)" data-cloud-skills-page="">
			<div className="flex flex-col gap-2 px-(--settings-row-inset)">
				{back}
				<div className="flex flex-col gap-0.5">
					<h2 className="text-subtitle font-semibold leading-6 text-settings-label">{t("settings.cloudSkills.page.title")}</h2>
					<p className="text-pretty text-control leading-4 text-settings-muted">{t("settings.cloudSkills.page.description")}</p>
				</div>
			</div>
			<SettingsSection
				title={t("settings.cloudSkills.library")}
				sectionId="cloudSkills"
				grouped
				action={data ? <span className="text-control tabular-nums text-settings-muted">{t("settings.cloudSkills.usage", { used: megabytes(data.usedBytes), limit: megabytes(data.limitBytes) })}</span> : null}
				toolbar={
					<>
						<SettingsSearch value={query} onChange={setQuery} placeholder={t("settings.cloudSkills.search")} aria-label={t("settings.cloudSkills.search")} trailing={isWebApp ? undefined : addMenu} />
						{data && !data.enabled ? (
							<p className="-mt-1 pb-3 text-control text-settings-muted" data-cloud-skills-off="">{t("settings.cloudSkills.offNote")}</p>
						) : null}
						{add.kind === "adding" ? (
							<p role="status" className="-mt-1 pb-3 text-control text-settings-muted">{add.folder ? t("settings.cloudSkills.adding", { folder: add.folder }) : t("settings.cloudSkills.packing")}</p>
						) : add.kind === "error" ? (
							<p role="alert" className="-mt-1 pb-3 text-control text-error wrap-anywhere" data-cloud-skills-add-error="">{add.message}</p>
						) : null}
					</>
				}
			>
				{!data ? (
					<div className="settings-content-row text-control text-settings-muted">{library.isError ? t("settings.cloudSkills.loadFailed") : t("settings.cloudSkills.loading")}</div>
				) : skills.length === 0 ? (
					<div className="settings-content-row flex flex-col items-center gap-1 py-8 text-center" data-cloud-skills-empty="">
						<Box className="size-icon-display text-settings-muted" aria-hidden="true" />
						<span className="mt-1 text-sm font-medium text-settings-label">{t("settings.cloudSkills.emptyTitle")}</span>
						{isWebApp ? null : <span className="text-control text-settings-muted">{t("settings.cloudSkills.emptyBody")}</span>}
					</div>
				) : shown.length === 0 ? (
					<div className="settings-content-row text-control text-settings-muted">{t("settings.cloudSkills.noMatches")}</div>
				) : shown.map((skill) => {
					const mine = skill.source === "laptop" && skill.device === device && device !== "";
					const origin = skill.source === "cloud" ? t("settings.cloudSkills.fromCloud") : mine ? t("settings.cloudSkills.fromThisComputer") : t("settings.cloudSkills.fromOtherComputer");
					return (
						<SettingsRow key={skill.folder} label={skill.name} description={skill.description || undefined} data-cloud-skill={skill.folder}>
							<div className="flex items-center gap-2">
								<Badge variant={mine ? "neutral" : "outline"}>{origin}</Badge>
								{mine ? null : (
									<Tooltip>
										<TooltipTrigger asChild>
											<Button variant="destructive-ghost" size="icon-sm" aria-label={t("settings.cloudSkills.remove", { name: skill.name })} onClick={() => { setRemoveError(null); setRemoving(skill); }}>
												<Trash2 className="size-icon-sm" aria-hidden="true" />
											</Button>
										</TooltipTrigger>
										<TooltipContent>{t("settings.cloudSkills.remove", { name: skill.name })}</TooltipContent>
									</Tooltip>
								)}
							</div>
						</SettingsRow>
					);
				})}
			</SettingsSection>
			{skipped.length > 0 ? (
				<SettingsSection title={t("settings.cloudSkills.skipped")} description={t("settings.cloudSkills.skippedDescription")} sectionId="cloudSkillsSkipped" grouped>
					{skipped.map((skip) => (
						<SettingsRow key={skip.folder} className="wrap-anywhere" label={skip.folder} description={skipReason(t, skip)} data-cloud-skill-skipped={skip.folder} />
					))}
				</SettingsSection>
			) : null}
			<ConfirmDialog
				open={removing !== null}
				title={t("settings.cloudSkills.removeTitle", { name: removing?.name ?? "" })}
				description={t("settings.cloudSkills.removeBody")}
				confirmLabel={t("settings.cloudSkills.removeConfirm")}
				destructive
				busy={removeBusy}
				error={removeError}
				onConfirm={() => void confirmRemove()}
				onOpenChange={(open) => { if (!open) setRemoving(null); }}
			/>
		</div>
	);
}
