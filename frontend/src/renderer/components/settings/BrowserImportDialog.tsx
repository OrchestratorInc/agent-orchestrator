import { CheckCircle2, CircleMinus, Cookie, History as HistoryIcon, LoaderCircle } from "@/components/app-icons";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AoBridge } from "../../../preload";
import type {
	BrowserImportProgress,
	BrowserImportResult,
	BrowserImportSource,
	BrowserImportWarning,
} from "../../../shared/browser-profile-import";
import { aoBridge } from "../../lib/bridge";
import { ipcErrorMessage } from "../../lib/ipc-error-message";
import { appI18n, type MessageKey } from "../../i18n";
import { Button } from "../ui/button";
import { CloseButton } from "../ui/close-button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogTitle,
	settingsDialogBodyClass,
	settingsDialogContentClass,
	settingsDialogFooterClass,
	settingsDialogHeaderClass,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";

type ImportBridge = AoBridge["browserProfiles"];
type View = "form" | "running" | "result";
type ImportFailure = { message: string; recoverable: boolean };

export function BrowserImportDialog({
	open,
	onOpenChange,
	onImported,
	initialSourceId,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onImported: (result?: BrowserImportResult) => void;
	initialSourceId?: string;
}) {
	const { t } = useTranslation();
	const bridge = (aoBridge as Partial<AoBridge>).browserProfiles as ImportBridge | undefined;
	const [view, setView] = useState<View>("form");
	const [sources, setSources] = useState<BrowserImportSource[]>([]);
	const [sourceId, setSourceId] = useState("");
	const [selectedProfileIds, setSelectedProfileIds] = useState<string[]>([]);
	const [includeCookies, setIncludeCookies] = useState(true);
	const [includeHistory, setIncludeHistory] = useState(true);
	const [destinationMode, setDestinationMode] = useState<"separate" | "merge">("separate");
	const [destinationNames, setDestinationNames] = useState<Record<string, string>>({});
	const [mergeName, setMergeName] = useState("");
	const [takenNames, setTakenNames] = useState<string[]>([]);
	const [replacedDefault, setReplacedDefault] = useState<ReplacedDefault | null>(null);
	const [loading, setLoading] = useState(false);
	const [loadingSourceId, setLoadingSourceId] = useState("");
	const [error, setError] = useState<ImportFailure | null>(null);
	const [safariAccessDenied, setSafariAccessDenied] = useState(false);
	const [progress, setProgress] = useState<BrowserImportProgress | null>(null);
	const [result, setResult] = useState<BrowserImportResult | null>(null);
	const errorRef = useRef<HTMLParagraphElement>(null);
	const selectedSourceIdRef = useRef("");
	const sourcesRef = useRef<BrowserImportSource[]>([]);
	const takenNamesRef = useRef<string[]>([]);

	const source = sources.find((candidate) => candidate.id === sourceId);
	const selectedProfiles = source?.profiles.filter((profile) => selectedProfileIds.includes(profile.id)) ?? [];
	const canClose = view !== "running";
	const requestId = progress?.requestId;
	const sourceLoading = source ? loadingSourceId === source.id : false;
	const showSafariAccessDenied = source?.family === "safari" && safariAccessDenied;
	const resultEmpty = result?.entries.every((entry) => entry.importedCookies + entry.importedHistoryEntries === 0) ?? false;
	const resultTitle = resultEmpty
		? "settings.browserImport.empty"
		: result?.entries.every(signInsBlocked)
			? "settings.browserImport.historyOnly"
			: "settings.browserImport.complete";

	async function loadSourceProfiles(id: string): Promise<BrowserImportSource | null> {
		if (!bridge) return null;
		setLoadingSourceId(id);
		try {
			const discovery = await bridge.discoverImportSources({ sourceId: id });
			const accessDenied = discovery.warnings?.includes("safari-access-denied") ?? false;
			setSafariAccessDenied(accessDenied);
			const hydrated = discovery.sources.find((candidate) => candidate.id === id) ?? null;
			if (hydrated) {
				const nextSources = sourcesRef.current.map((candidate) => candidate.id === id ? hydrated : candidate);
				sourcesRef.current = nextSources;
				setSources(nextSources);
			} else if (!accessDenied) {
				const nextSources = sourcesRef.current.filter((candidate) => candidate.id !== id);
				sourcesRef.current = nextSources;
				setSources(nextSources);
				if (selectedSourceIdRef.current === id) {
					const fallback = nextSources.find((candidate) => !candidate.profilesDeferred) ?? nextSources[0];
					if (fallback) {
						selectedSourceIdRef.current = fallback.id;
						applySourceDefaults(fallback, takenNamesRef.current, setSourceId, setSelectedProfileIds, setDestinationNames, setMergeName, setDestinationMode);
					} else {
						selectedSourceIdRef.current = "";
						setSourceId("");
						setSelectedProfileIds([]);
						setDestinationNames({});
						setMergeName("");
					}
				}
			}
			return hydrated;
		} catch (reason) {
			setError({ message: discoveryFailureMessage(reason), recoverable: false });
			return null;
		} finally {
			setLoadingSourceId((current) => current === id ? "" : current);
		}
	}

	useEffect(() => {
		if (!open) return;
		setView("form");
		setSources([]);
		sourcesRef.current = [];
		setSafariAccessDenied(false);
		setLoadingSourceId("");
		setSourceId("");
		selectedSourceIdRef.current = "";
		setSelectedProfileIds([]);
		setIncludeCookies(true);
		setIncludeHistory(true);
		setDestinationMode("separate");
		setDestinationNames({});
		setMergeName("");
		setError(null);
		setProgress(null);
		setResult(null);
		if (!bridge) {
			setError({ message: t("settings.browserImport.unavailable"), recoverable: false });
			return;
		}
		setLoading(true);
		const existingNames = bridge.list().then(({ profiles }) => profiles.map((profile) => profile.name), () => []);
		void Promise.all([bridge.discoverImportSources(), existingNames]).then(
			([discovery, names]) => {
				takenNamesRef.current = names;
				setTakenNames(names);
				sourcesRef.current = discovery.sources;
				setSources(discovery.sources);
				setSafariAccessDenied(discovery.warnings?.includes("safari-access-denied") ?? false);
				const first = discovery.sources.find((candidate) => candidate.id === initialSourceId)
					?? discovery.sources.find((candidate) => !candidate.profilesDeferred)
					?? discovery.sources[0];
				if (first) {
					selectedSourceIdRef.current = first.id;
					applySourceDefaults(first, takenNamesRef.current, setSourceId, setSelectedProfileIds, setDestinationNames, setMergeName, setDestinationMode);
					if (first.profilesDeferred) {
						void loadSourceProfiles(first.id).then((hydrated) => {
							if (hydrated && selectedSourceIdRef.current === first.id) {
								applySourceDefaults(hydrated, takenNamesRef.current, setSourceId, setSelectedProfileIds, setDestinationNames, setMergeName, setDestinationMode);
							}
						});
					}
				}
			},
			(reason) => setError({ message: discoveryFailureMessage(reason), recoverable: false }),
		).finally(() => setLoading(false));
		// Translation changes must not reset an active import or its outcome.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [bridge, open]);

	useEffect(() => {
		if (error) errorRef.current?.focus();
	}, [error]);

	useEffect(() => {
		if (!bridge || !open) return;
		return bridge.onImportProgress((next) => {
			if (requestId && next.requestId !== requestId) return;
			setProgress(next);
		});
	}, [bridge, open, requestId]);

	const progressPercent = useMemo(() => {
		if (!progress || progress.total < 1) return 8;
		return Math.max(8, Math.min(100, Math.round((progress.completed / progress.total) * 100)));
	}, [progress]);

	const selectSource = (id: string) => {
		const next = sources.find((candidate) => candidate.id === id);
		if (!next) return;
		selectedSourceIdRef.current = id;
		applySourceDefaults(next, takenNamesRef.current, setSourceId, setSelectedProfileIds, setDestinationNames, setMergeName, setDestinationMode);
		setError(null);
		if (next.profilesDeferred) {
			void loadSourceProfiles(id).then((hydrated) => {
				if (hydrated && selectedSourceIdRef.current === id) {
					applySourceDefaults(hydrated, takenNamesRef.current, setSourceId, setSelectedProfileIds, setDestinationNames, setMergeName, setDestinationMode);
				}
			});
		}
	};

	const selectProfiles = (ids: string[]) => {
		if (!source) return;
		setSelectedProfileIds(ids);
		setDestinationNames((current) => suggestedNames(
			source.name,
			source.profiles.filter((profile) => ids.includes(profile.id)),
			takenNames,
			current,
		));
		if (ids.length <= 1) setDestinationMode("merge");
		else if (selectedProfileIds.length <= 1) setDestinationMode("separate");
		setError(null);
	};

	const startImport = async () => {
		if (!bridge || !source || selectedProfiles.length === 0 || (!includeCookies && !includeHistory)) return;
		const id = crypto.randomUUID();
		setProgress({ requestId: id, phase: "preparing", completed: 0, total: selectedProfiles.length });
		setView("running");
		setError(null);
		let imported: BrowserImportResult | undefined;
		try {
			const before = await bridge.list().catch(() => null);
			imported = await bridge.import({
				requestId: id,
				sourceId: source.id,
				profileIds: selectedProfiles.map((profile) => profile.id),
				includeCookies,
				includeHistory,
				destination:
					destinationMode === "merge"
						? { mode: "merge", name: mergeName.trim() }
						: {
								mode: "separate",
								names: Object.fromEntries(
									selectedProfiles.map((profile) => [profile.id, destinationNames[profile.id]?.trim() ?? ""]),
								),
							},
			});
			setReplacedDefault(before && await findReplacedDefault(bridge, before, imported).catch(() => null));
			setResult(imported);
			setView("result");
		} catch (reason) {
			setError(importFailureMessage(reason, source.name));
			setView("form");
		} finally {
			onImported(imported);
		}
	};

	const chosenNames = destinationMode === "merge" ? [mergeName] : selectedProfiles.map((profile) => destinationNames[profile.id] ?? "");
	const namesValid = chosenNames.every((name, index) => name.trim().length > 0 && !isNameTaken(name, [...takenNames, ...chosenNames.slice(0, index)]));

	return (
		<Dialog open={open} onOpenChange={(next) => canClose && onOpenChange(next)}>
			<DialogContent className={view === "result" ? `${settingsDialogContentClass} w-[min(30rem,calc(100vw-var(--space-8)))]` : settingsDialogContentClass} showCloseButton={false}>
				{/* Cancel closes every other step; while the import runs the footer has none. */}
				{view === "running" ? (
					<DialogClose asChild>
						<CloseButton aria-label={t("common.close")} disabled={!canClose} floating />
					</DialogClose>
				) : null}
				<div className={settingsDialogHeaderClass}>
					<DialogTitle className="settings-dialog-title">{t(view === "result" ? resultTitle : "settings.browserImport.title")}</DialogTitle>
					<DialogDescription className={view === "result" ? "sr-only" : undefined}>{t("settings.browserImport.description")}</DialogDescription>
				</div>

				<div className={settingsDialogBodyClass}>
					{view === "form" && error ? (
						<p ref={errorRef} tabIndex={-1} className={error.recoverable ? "text-xs text-muted-foreground" : "rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive"} role="alert">{error.recoverable ? t("settings.browserImport.tip", { message: error.message }) : error.message}</p>
					) : null}
					{view === "form" && showSafariAccessDenied ? (
						<p className="text-xs text-muted-foreground" role="status">{t("settings.browserImport.safariAccessUnavailable")}</p>
					) : null}
					{view === "form" ? (
						<ImportForm
							destinationMode={destinationMode}
							destinationNames={destinationNames}
							error={error?.message ?? ""}
							includeCookies={includeCookies}
							includeHistory={includeHistory}
							loading={loading}
							sourceLoading={sourceLoading}
							mergeName={mergeName}
							onSelectProfiles={selectProfiles}
							onSelectSource={selectSource}
							profiles={selectedProfiles}
							selectedProfileIds={selectedProfileIds}
							setDestinationMode={setDestinationMode}
							setDestinationNames={setDestinationNames}
							setIncludeCookies={(value) => { setIncludeCookies(value); setError(null); }}
							setIncludeHistory={(value) => { setIncludeHistory(value); setError(null); }}
							setMergeName={setMergeName}
							source={source}
							sourceId={sourceId}
							sources={sources}
							takenNames={takenNames}
						/>
					) : null}
					{view === "running" ? (
						<div className="flex flex-1 flex-col items-center justify-center gap-5 py-12 text-center">
							<LoaderCircle aria-hidden="true" className="size-icon-display animate-spin text-accent" />
							<div>
								<p className="font-semibold">{t(`settings.browserImport.progress.${progress?.phase ?? "preparing"}`)}</p>
								<p className="mt-1 text-xs text-muted-foreground">{t("settings.browserImport.progress.keepOpen")}</p>
							</div>
							<div className="h-1.5 w-full max-w-sm overflow-hidden rounded-full bg-muted">
								<div className="h-full rounded-full bg-accent transition-[width]" style={{ width: `${progressPercent}%` }} />
							</div>
						</div>
					) : null}
					{view === "result" && result ? <ResultStep empty={resultEmpty} includeCookies={includeCookies} includeHistory={includeHistory} replacedDefault={replacedDefault} result={result} /> : null}
				</div>

				<div className={settingsDialogFooterClass}>
					<div className="flex-1" />
					{view !== "running" ? (
						<DialogClose asChild>
							<Button type="button" variant="secondary">
								{view === "result" ? t("settings.browserImport.done") : t("confirm.cancel")}
							</Button>
						</DialogClose>
					) : null}
					{view === "form" ? (
						<Button
							disabled={loading || sourceLoading || !source || selectedProfiles.length === 0 || (!includeCookies && !includeHistory) || !namesValid}
							onClick={() => void startImport()}
							type="button"
							variant="primary"
						>
							{t(error?.recoverable && source ? "settings.browserImport.retry" : "settings.browserImport.start")}
						</Button>
					) : null}
				</div>
			</DialogContent>
		</Dialog>
	);
}

function discoveryFailureMessage(reason: unknown): string {
	const fallback = appI18n.t("settings.browserImport.discoveryFailed");
	const message = ipcErrorMessage(reason, fallback);
	return /[\\/]/.test(message) ? fallback : message;
}

function importFailureMessage(reason: unknown, browser: string): ImportFailure {
	const fallback = appI18n.t("settings.browserImport.failed");
	const raw = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : fallback;
	const message = raw
		.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, "")
		.replace(/^Error:\s*/i, "")
		.trim();
	if (browser === "Safari" && /unable to open database file|SQLITE_CANTOPEN|\b(?:EACCES|EPERM)\b/i.test(message)) {
		return { message: appI18n.t("settings.browserImport.safariAccessUnavailable"), recoverable: false };
	}
	if (/couldn't create a temporary copy|unable to open database file|database is locked|SQLITE_(?:BUSY|CANTOPEN|LOCKED)/i.test(message)) {
		return { message: appI18n.t("settings.browserImport.sourceDatabaseUnavailable", { browser }), recoverable: true };
	}
	return { message: message || fallback, recoverable: false };
}

function ImportForm({
	sources,
	source,
	sourceId,
	profiles,
	selectedProfileIds,
	loading,
	sourceLoading,
	error,
	includeCookies,
	includeHistory,
	destinationMode,
	destinationNames,
	mergeName,
	onSelectSource,
	onSelectProfiles,
	setIncludeCookies,
	setIncludeHistory,
	setDestinationMode,
	setDestinationNames,
	setMergeName,
	takenNames,
}: {
	sources: BrowserImportSource[];
	source?: BrowserImportSource;
	sourceId: string;
	profiles: BrowserImportSource["profiles"];
	selectedProfileIds: string[];
	loading: boolean;
	sourceLoading: boolean;
	error: string;
	includeCookies: boolean;
	includeHistory: boolean;
	destinationMode: "separate" | "merge";
	destinationNames: Record<string, string>;
	mergeName: string;
	onSelectSource: (id: string) => void;
	onSelectProfiles: (ids: string[]) => void;
	setIncludeCookies: (value: boolean) => void;
	setIncludeHistory: (value: boolean) => void;
	setDestinationMode: (value: "separate" | "merge") => void;
	setDestinationNames: React.Dispatch<React.SetStateAction<Record<string, string>>>;
	setMergeName: (value: string) => void;
	takenNames: string[];
}) {
	const { t } = useTranslation();
	if (loading) return (
		<div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
			<LoaderCircle aria-hidden="true" className="size-icon-md animate-spin" />
			{t("settings.browserImport.detecting")}
		</div>
	);
	if (sources.length === 0) {
		return error
			? null
			: <p className="text-sm text-muted-foreground">{t("settings.browserImport.noneFound")}</p>;
	}
	return (
		<div className="space-y-5">
			<section className="space-y-2">
				<h3 className="text-sm font-semibold" id="browser-import-source-label">{t("settings.browserImport.from")}</h3>
				<Select onValueChange={onSelectSource} value={sourceId}>
					<SelectTrigger
						aria-disabled={sources.length === 1}
						aria-labelledby="browser-import-source-label"
						className={`w-full border-border bg-background ${sources.length === 1 ? "pointer-events-none [&>svg]:hidden" : ""}`}
						tabIndex={sources.length === 1 ? -1 : undefined}
					>
						<SelectValue>{source?.name}</SelectValue>
					</SelectTrigger>
					<SelectContent align="start" className="w-[var(--radix-select-trigger-width)]">
						{sources.map((candidate) => {
							const selected = candidate.id === sourceId;
							return (
								<SelectItem className={selected ? "bg-settings-menu-selected text-foreground" : ""} key={candidate.id} value={candidate.id}>
									<span className="flex w-full min-w-0 items-center gap-2">
										<span className="min-w-0 flex-1 truncate">{candidate.name}</span>
										{candidate.profilesDeferred ? null : <span className="text-xs text-muted-foreground">{t("settings.browserImport.profileCount", { count: candidate.profiles.length })}</span>}
										{selected ? <CheckCircle2 aria-hidden="true" className="size-icon-md shrink-0 text-accent" /> : null}
									</span>
								</SelectItem>
							);
						})}
					</SelectContent>
				</Select>
			</section>

			{source ? (
				<>
					{sourceLoading ? (
						<div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
							<LoaderCircle aria-hidden="true" className="size-icon-md animate-spin" />
							{t("settings.browserImport.detecting")}
						</div>
					) : <ProfilesStep onChange={onSelectProfiles} selected={selectedProfileIds} source={source} />}
					<OptionsStep
						destinationMode={destinationMode}
						destinationNames={destinationNames}
						includeCookies={includeCookies}
						includeHistory={includeHistory}
						mergeName={mergeName}
						profiles={profiles}
						setDestinationMode={setDestinationMode}
						setDestinationNames={setDestinationNames}
						setIncludeCookies={setIncludeCookies}
						setIncludeHistory={setIncludeHistory}
						setMergeName={setMergeName}
						source={source}
						takenNames={takenNames}
					/>
				</>
			) : null}
		</div>
	);
}

function ProfilesStep({ source, selected, onChange }: { source: BrowserImportSource; selected: string[]; onChange: (ids: string[]) => void }) {
	const { t } = useTranslation();
	return (
		<section className="space-y-2">
			<p className="text-sm text-muted-foreground">{t("settings.browserImport.selectProfiles", { browser: source.name })}</p>
			<div className="grid gap-2">
				{source.profiles.map((profile) => {
					const checked = selected.includes(profile.id);
					return (
					<label className={`flex items-center gap-3 rounded-lg border p-3 text-foreground transition-[background-color,border-color,box-shadow] ${checked ? "border-accent bg-settings-menu-selected shadow-sm ring-1 ring-accent/40" : "border-border hover:bg-interactive-hover"}`} key={profile.id}>
						<input
							checked={checked}
							className="size-4 accent-accent"
							onChange={(event) => onChange(event.target.checked ? [...selected, profile.id] : selected.filter((id) => id !== profile.id))}
							type="checkbox"
						/>
						<span className="text-sm font-medium">{profile.name.toLowerCase() === "default" ? t("settings.browserImport.defaultProfile") : profile.name}</span>
					</label>
					);
				})}
			</div>
		</section>
	);
}

function OptionsStep({
	source,
	profiles,
	includeCookies,
	includeHistory,
	destinationMode,
	destinationNames,
	mergeName,
	setIncludeCookies,
	setIncludeHistory,
	setDestinationMode,
	setDestinationNames,
	setMergeName,
	takenNames,
}: {
	source: BrowserImportSource;
	profiles: BrowserImportSource["profiles"];
	includeCookies: boolean;
	includeHistory: boolean;
	destinationMode: "separate" | "merge";
	destinationNames: Record<string, string>;
	mergeName: string;
	setIncludeCookies: (value: boolean) => void;
	setIncludeHistory: (value: boolean) => void;
	setDestinationMode: (value: "separate" | "merge") => void;
	setDestinationNames: React.Dispatch<React.SetStateAction<Record<string, string>>>;
	setMergeName: (value: string) => void;
	takenNames: string[];
}) {
	const { t } = useTranslation();
	return (
		<div className="space-y-5 border-t border-border pt-5">
			<section className="space-y-2">
				<h3 className="text-sm font-semibold">{t("settings.browserImport.dataTitle")}</h3>
				<label className={`flex items-start gap-3 rounded-lg border p-3 transition-colors ${includeCookies ? "border-accent/70 bg-settings-menu-selected" : "border-border hover:bg-interactive-hover"}`}>
					<Cookie aria-hidden="true" className="size-icon-lg shrink-0 text-muted-foreground" />
					<span className="min-w-0 flex-1">
						<span className="block text-sm font-medium">{t("settings.browserImport.cookies")}</span>
						<span className="block text-xs text-muted-foreground">{t("settings.browserImport.cookiesDescription")}</span>
					</span>
					<input checked={includeCookies} className="mt-0.5 size-4 shrink-0 accent-accent" onChange={(event) => setIncludeCookies(event.target.checked)} type="checkbox" />
				</label>
				{source.cookieSupport !== "supported" ? (
					<p className="text-xs text-muted-foreground">
						{t(capabilityKey(source.cookieSupportReason))}
					</p>
				) : null}
				<label className={`flex items-start gap-3 rounded-lg border p-3 transition-colors ${includeHistory ? "border-accent/70 bg-settings-menu-selected" : "border-border hover:bg-interactive-hover"}`}>
					<HistoryIcon aria-hidden="true" className="size-icon-lg shrink-0 text-muted-foreground" />
					<span className="min-w-0 flex-1">
						<span className="block text-sm font-medium">{t("settings.browserImport.history")}</span>
						<span className="block text-xs text-muted-foreground">{t("settings.browserImport.historyDescription")}</span>
					</span>
					<input checked={includeHistory} className="mt-0.5 size-4 shrink-0 accent-accent" onChange={(event) => setIncludeHistory(event.target.checked)} type="checkbox" />
				</label>
			</section>

			<section className="space-y-2">
				<h3 className="text-sm font-semibold">{t("settings.browserImport.destinationTitle")}</h3>
				{profiles.length > 1 ? (
					<div className="flex flex-wrap gap-4 text-sm">
						<label className="flex items-center gap-2"><input checked={destinationMode === "separate"} onChange={() => setDestinationMode("separate")} type="radio" />{t("settings.browserImport.keepSeparate")}</label>
						<label className="flex items-center gap-2"><input checked={destinationMode === "merge"} onChange={() => setDestinationMode("merge")} type="radio" />{t("settings.browserImport.merge")}</label>
					</div>
				) : null}
				{destinationMode === "merge" ? (
					<div className="space-y-1.5">
						<label className="grid gap-1.5 text-xs text-muted-foreground">
							{t("settings.browserImport.destinationName")}
							<Input {...takenNameProps("browser-import-merge", isNameTaken(mergeName, takenNames))} maxLength={64} onChange={(event) => setMergeName(event.target.value)} value={mergeName} />
						</label>
						<TakenNameError id="browser-import-merge" taken={isNameTaken(mergeName, takenNames)} />
					</div>
				) : (
					<div className="grid gap-2">
						{profiles.map((profile, index) => {
							const taken = isNameTaken(destinationNames[profile.id] ?? "", [...takenNames, ...profiles.slice(0, index).map((other) => destinationNames[other.id] ?? "")]);
							return (
								<div className="space-y-1.5" key={profile.id}>
									<label className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)] items-center gap-3 text-xs">
										<span className="truncate text-muted-foreground">{profile.name.toLowerCase() === "default" ? t("settings.browserImport.defaultProfile") : profile.name}</span>
										<Input {...takenNameProps(profile.id, taken)} maxLength={64} onChange={(event) => setDestinationNames((current) => ({ ...current, [profile.id]: event.target.value }))} value={destinationNames[profile.id] ?? ""} />
									</label>
									<TakenNameError id={profile.id} taken={taken} />
								</div>
							);
						})}
					</div>
				)}
			</section>
		</div>
	);
}

function takenNameProps(id: string, taken: boolean) {
	return taken ? { "aria-describedby": `${id}-name-error`, "aria-invalid": true } : {};
}

function TakenNameError({ id, taken }: { id: string; taken: boolean }) {
	const { t } = useTranslation();
	const messageRef = useRef<HTMLParagraphElement>(null);
	useEffect(() => {
		if (taken) messageRef.current?.scrollIntoView?.({ block: "nearest" });
	}, [taken]);
	return taken ? <p className="text-xs text-destructive" id={`${id}-name-error`} ref={messageRef} role="alert">{t("settings.browserImport.nameTaken")}</p> : null;
}

function ResultStep({ empty, includeCookies, includeHistory, replacedDefault, result }: { empty: boolean; includeCookies: boolean; includeHistory: boolean; replacedDefault: ReplacedDefault | null; result: BrowserImportResult }) {
	const { t } = useTranslation();
	return (
		<div className="space-y-3">
			{replacedDefault ? (
				<p className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-foreground" role="alert">{t("settings.browserImport.defaultReplaced", replacedDefault)}</p>
			) : null}
			{includeCookies && result.entries.some(signInsBlocked) ? (
				<p className="text-sm text-foreground" role="status">{t("settings.browserImport.signInsNotCopied", { browser: result.sourceName })}</p>
			) : null}
			{result.entries.map((entry) => (
				<div className="rounded-lg border border-border px-3" key={entry.destinationProfile.id}>
					<p className="pt-3 text-sm font-medium">{entry.destinationProfile.name}</p>
					<p className="pb-2 text-xs text-muted-foreground" role="status">
						{includeCookies && includeHistory
							? t("settings.browserImport.resultCounts", { cookies: entry.importedCookies, history: entry.importedHistoryEntries })
							: includeCookies
								? t("settings.browserImport.resultCookies", { count: entry.importedCookies })
								: t("settings.browserImport.resultHistory", { count: entry.importedHistoryEntries })}
					</p>
					{[
						{ selected: includeCookies, Icon: Cookie, label: "settings.browserImport.cookies" as const, count: entry.importedCookies },
						{ selected: includeHistory, Icon: HistoryIcon, label: "settings.browserImport.history" as const, count: entry.importedHistoryEntries },
					].filter((item) => item.selected).map(({ Icon, label, count }) => (
						<div className="flex items-center gap-3 border-t border-border py-3 text-sm" key={label}>
							<Icon aria-hidden="true" className="size-icon-md shrink-0 text-muted-foreground" />
							<span className="flex-1">{t(label)}</span>
							<span className="sr-only">{t(count > 0 ? "settings.browserImport.finished" : "settings.browserImport.empty")}</span>
							{count > 0
								? <CheckCircle2 aria-hidden="true" className="size-icon-md shrink-0 text-success" />
								: <CircleMinus aria-hidden="true" className="size-icon-md shrink-0 text-muted-foreground" />}
						</div>
					))}
					{entry.skippedCookies > 0 || entry.warnings.length > 0 ? (
						<details className="border-t border-border py-3 text-xs text-muted-foreground">
							<summary>{t("settings.browserImport.importDetails")}{entry.skippedCookies > 0 ? ` · ${t("settings.browserImport.skippedCookies", { count: entry.skippedCookies })}` : ""}</summary>
							{entry.warnings.map((warning) => <p className="mt-2" key={warning.code}>{warningText(warning)}</p>)}
							{includeCookies && entry.skippedCookies > 0 ? <p className="mt-2">{t("settings.browserImport.signInAgain")}</p> : null}
						</details>
					) : null}
				</div>
			))}
			{!empty ? <p className="text-xs text-muted-foreground">{t("settings.browserImport.useProfile")}</p> : null}
		</div>
	);
}

export function warningText(warning: BrowserImportWarning): string {
	return appI18n.t(warningKey(warning.code), { count: warning.count ?? 0 });
}

type ReplacedDefault = { previous: string; current: string };

async function findReplacedDefault(
	bridge: AoBridge["browserProfiles"],
	before: Awaited<ReturnType<AoBridge["browserProfiles"]["list"]>>,
	imported: BrowserImportResult,
): Promise<ReplacedDefault | null> {
	const { defaultProfileId } = await bridge.list();
	const current = imported.entries.find((entry) => entry.destinationProfile.id === defaultProfileId);
	const previous = before.profiles.find((profile) => profile.id === before.defaultProfileId);
	if (!current || current.importedCookies > 0 || !previous || !(await bridge.hasSiteData(previous.id))) return null;
	return { previous: previous.name, current: current.destinationProfile.name };
}

function signInsBlocked(entry: BrowserImportResult["entries"][number]): boolean {
	return entry.importedCookies === 0
		&& entry.warnings.some(({ code }) => code === "cookie-database-missing" || code === "cookie-database-unreadable" || code === "encrypted-cookies-skipped");
}

function isNameTaken(name: string, others: string[]): boolean {
	const wanted = name.trim().toLowerCase();
	return wanted.length > 0 && others.some((other) => other.trim().toLowerCase() === wanted);
}

function freeName(name: string, taken: string[]): string {
	let candidate = name.slice(0, 64);
	for (let number = 2; isNameTaken(candidate, taken); number += 1) {
		const suffix = ` ${number}`;
		candidate = `${name.slice(0, 64 - suffix.length)}${suffix}`;
	}
	return candidate;
}

function suggestedNames(
	browser: string,
	profiles: BrowserImportSource["profiles"],
	taken: string[],
	current: Record<string, string> = {},
): Record<string, string> {
	const names: Record<string, string> = {};
	for (const profile of profiles) {
		const name = profile.name.toLowerCase() === "default" ? browser : `${browser} — ${profile.name}`;
		names[profile.id] = current[profile.id] ?? freeName(name, [...taken, ...Object.values(current), ...Object.values(names)]);
	}
	return names;
}

function applySourceDefaults(
	source: BrowserImportSource,
	taken: string[],
	setSourceId: (value: string) => void,
	setSelectedProfileIds: (value: string[]) => void,
	setDestinationNames: (value: Record<string, string>) => void,
	setMergeName: (value: string) => void,
	setDestinationMode: (value: "separate" | "merge") => void,
) {
	const defaults = source.profiles.filter((profile) => profile.default);
	const selected = defaults.length > 0 ? defaults : source.profiles[0] ? [source.profiles[0]] : [];
	setSourceId(source.id);
	setSelectedProfileIds(selected.map((profile) => profile.id));
	setDestinationNames(suggestedNames(source.name, selected, taken));
	setMergeName(freeName(source.name, taken));
	setDestinationMode(selected.length > 1 ? "separate" : "merge");
}

function capabilityKey(reason: BrowserImportSource["cookieSupportReason"]): MessageKey {
	if (reason === "chromium-encryption-partial") return "settings.browserImport.capability.chromium-encryption-partial";
	if (reason === "chromium-encryption-unsupported") return "settings.browserImport.capability.chromium-encryption-unsupported";
	return "settings.browserImport.cookiesDescription";
}

function warningKey(code: BrowserImportWarning["code"]): MessageKey {
	switch (code) {
		case "cookie-database-missing": return "settings.browserImport.warning.cookie-database-missing";
		case "cookie-database-unreadable": return "settings.browserImport.warning.cookie-database-unreadable";
		case "history-database-missing": return "settings.browserImport.warning.history-database-missing";
		case "isolated-cookies-skipped": return "settings.browserImport.warning.isolated-cookies-skipped";
		case "cookie-limit-truncated": return "settings.browserImport.warning.cookie-limit-truncated";
		case "history-limit-truncated": return "settings.browserImport.warning.history-limit-truncated";
		case "encrypted-cookies-skipped": return "settings.browserImport.warning.encrypted-cookies-skipped";
		case "expired-cookies-skipped": return "settings.browserImport.warning.expired-cookies-skipped";
		case "invalid-cookies-skipped": return "settings.browserImport.warning.invalid-cookies-skipped";
		case "cookie-attributes-defaulted": return "settings.browserImport.warning.cookie-attributes-defaulted";
		case "cookie-write-failed": return "settings.browserImport.warning.cookie-write-failed";
	}
}
