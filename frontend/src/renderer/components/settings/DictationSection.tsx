import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { Input } from "../ui/input";
import { useTranslation } from "react-i18next";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../../lib/api-client";
import { dictationClient, nativeDictationAvailable } from "../../lib/dictation-client";
import { cancelDictationInstall, publishDictationStatus, useDictationInstall } from "../../lib/dictation-install";
import { checkDictationInput, probeMicrophone } from "../../lib/dictation-preflight";
import {
	dictationLanguagePreference,
	dictationMicrophoneId,
	dictationMode,
	dictationStopAfterSilenceMs,
	dictationStreamingEnabled,
	migrateDictationLanguage,
	setDictationLanguage,
	setDictationMicrophone,
	setDictationMode,
	setDictationStopAfterSilence,
	setDictationStreaming,
	type DictationMode,
} from "../../lib/dictation-preferences";
import { Button } from "../ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsRow";
import { useDictationSounds } from "../../lib/dictation-sound";
import { useUiStore } from "../../stores/ui-store";
import { SettingsSection } from "./SettingsSection";
import { useDictation } from "../chat/useDictation";
import { DictationMeter } from "../chat/DictationMeter";
import { DictationProgress } from "../chat/DictationProgress";

const stopAfterSilenceChoices = [0, 1000, 2000, 3000];

function languageName(code: string, uiLanguage: string): string {
	try {
		return new Intl.DisplayNames([uiLanguage], { type: "language" }).of(code) ?? code;
	} catch {
		return code;
	}
}

export function DictationSection({ titleHidden }: { titleHidden?: boolean }) {
	const { t, i18n } = useTranslation();
	const cache = useQueryClient();
	const [search, setSearch] = useState("");
	const [sounds, setSounds] = useDictationSounds();
	const [error, setError] = useState<string>();
	const [pending, setPending] = useState(false);
	const [authorizing, setAuthorizing] = useState(false);
	const [advanced, setAdvanced] = useState(false);
	const [mode, setMode] = useState<DictationMode>(dictationMode);
	const [streaming, setStreaming] = useState(dictationStreamingEnabled);
	const [silence, setSilence] = useState(dictationStopAfterSilenceMs);
	const [microphone, setMicrophone] = useState<string>(dictationMicrophoneId() ?? "default");
	const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([]);
	const install = useDictationInstall();
	const enabled = useUiStore((state) => state.dictation);
	const setEnabled = useUiStore((state) => state.setDictation);
	const [transcript, setTranscript] = useState("");
	const test = useDictation({
		ownerKey: "dictation-settings-test",
		onText: setTranscript,
		onEnd: (keep) => {
			if (!keep) setTranscript("");
		},
	});
	const status = useQuery({
		queryKey: ["dictation"],
		queryFn: async () => {
			const { data, error } = await apiClient.GET("/api/v1/dictation");
			if (error || !data) throw new AoError("DICTATION_STATUS_LOAD_FAILED", t("dictation.loadFailed"));
			const migration = await migrateDictationLanguage(data, async (next) => {
				const saved = await apiClient.POST("/api/v1/dictation", { body: { action: "language", language: next, ifUnset: true } });
				return saved.error ? undefined : saved.data;
			});
			const confirmed = migration.confirmed ?? data;
			// Keeps the composer's mic button in step with a download started here.
			publishDictationStatus(confirmed);
			return confirmed;
		},
		refetchInterval: 1500,
	});
	const changeLanguage = async (code: string) => {
		const next = code === "system" ? "" : code;
		setPending(true);
		setError(undefined);
		try {
			const response = await apiClient.POST("/api/v1/dictation", { body: { action: "language", language: next } });
			if (response.error || !response.data) {
				throw new AoError("DICTATION_UPDATE_FAILED", response.error?.message ?? t("dictation.updateFailed"));
			}
			setDictationLanguage(next || null);
			publishDictationStatus(response.data);
			cache.setQueryData(["dictation"], response.data);
		} catch (error) {
			setError(error instanceof Error ? error.message : t("dictation.updateFailed"));
		} finally {
			setPending(false);
		}
	};
	const change = async (action: "install" | "select" | "delete" | "cancel" | "unload", model: string) => {
		setPending(true);
		setError(undefined);
		try {
			if (action === "select" && model === "native-macos") {
				// The macOS prompts (speech recognition, microphone) are settled once, here, when the user
				// turns macOS dictation on. If access was already granted this returns at once.
				setAuthorizing(true);
				const access = await dictationClient.authorize().finally(() => setAuthorizing(false));
				if (!access.granted) throw new AoError("DICTATION_ACCESS_DENIED", access.message ?? t("dictation.updateFailed"));
			}
			let data;
			if (action === "cancel") {
				data = await cancelDictationInstall();
			} else {
				const response = await apiClient.POST("/api/v1/dictation", { body: { action, model } });
				if (response.error || !response.data) throw new AoError("DICTATION_UPDATE_FAILED", response.error?.message ?? t("dictation.updateFailed"));
				data = response.data;
				publishDictationStatus(data);
			}
			cache.setQueryData(["dictation"], data);
		} catch (error) {
			setError(error instanceof Error ? error.message : t("dictation.updateFailed"));
		} finally {
			setPending(false);
		}
	};
	useEffect(() => {
		let cancelled = false;
		void navigator.mediaDevices
			?.enumerateDevices?.()
			.then((devices) => {
				if (!cancelled) setMicrophones(devices.filter((device) => device.kind === "audioinput"));
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, []);
	const busy = pending || Boolean(status.data?.installing) || Boolean(status.data?.recording) || test.phase !== "idle";
	const selected = status.data?.selected;
	// A test that is still checking the microphone must not start one after Settings closes,
	// and a second request must not race the first.
	const testRequest = useRef(0);
	const checkingMic = useRef(false);
	useEffect(() => () => {
		testRequest.current += 1;
	}, []);
	const installed = (status.data?.models ?? []).filter(
		(model) => model.installed && (model.id !== "native-macos" || nativeDictationAvailable()),
	);
	const savedLanguage =
		typeof status.data?.language === "string" ? status.data.language || "system" : (dictationLanguagePreference() ?? "system");
	const compute = status.data?.compute === "mlx" ? t("dictation.computeMlx") : t("dictation.computeCpu");
	const selectedModel = (status.data?.models ?? []).find((model) => model.id === selected);
	// Phonon recognizes its languages on its own; the daemon refuses forcing one there.
	const canForceLanguage = selectedModel?.languageControl !== false;
	const displayLocale = i18n.language || "en";
	const rawLanguages =
		selectedModel?.languages && selectedModel.languages.length > 0
			? selectedModel.languages
			: (status.data?.models ?? []).flatMap((model) => model.languages ?? []);
	const languages = [...new Set([...rawLanguages, ...(savedLanguage !== "system" ? [savedLanguage] : [])])].sort((a, b) =>
		languageName(a, displayLocale).localeCompare(languageName(b, displayLocale), displayLocale),
	);
	const languageSummary = (codes: string[] | undefined) => {
		if (!codes || codes.length === 0) return "";
		const sorted = [...codes].sort((a, b) => languageName(a, displayLocale).localeCompare(languageName(b, displayLocale), displayLocale));
		const first = languageName(sorted[0], displayLocale);
		return sorted.length > 1 ? t("dictation.languageSummary", { first, count: sorted.length - 1 }) : first;
	};
	const startTest = async () => {
		if (checkingMic.current) return;
		checkingMic.current = true;
		const request = ++testRequest.current;
		setError(undefined);
		try {
			const input = await checkDictationInput({ context: true });
			if (testRequest.current !== request) return;
			if (!input.ok) {
				setError(input.message);
				return;
			}
			// Native dictation records through the system input; the saved device is for downloaded models.
			const mic = await probeMicrophone(selected === "native-macos" || microphone === "default" ? undefined : microphone);
			if (testRequest.current !== request) return;
			if (!mic.ok) {
				setError(mic.message);
				return;
			}
			setTranscript("");
			test.toggle();
		} finally {
			checkingMic.current = false;
		}
	};
	return (
		<SettingsSection title={t("settings.dictation")} titleHidden={titleHidden} sectionId="dictation" grouped>
			<SettingsRow label={t("settings.dictation")} description={t("settings.dictationToggleHint")}>
				<Switch aria-label={t("settings.dictation")} checked={enabled} onCheckedChange={setEnabled} />
			</SettingsRow>
			<SettingsRow label={t("dictation.sounds")} description={t("dictation.soundsDescription")}>
				<Switch aria-label={t("dictation.sounds")} checked={sounds} onCheckedChange={setSounds} />
			</SettingsRow>
{status.data?.platformReason ? (
				<div className="settings-content-row text-sm text-warning" role="alert">
					{status.data.platformReason}
				</div>
			) : null}
						{status.isPending && <div className="settings-content-row">{t("dictation.loading")}</div>}
			<div className="settings-content-row">
				<Input
					value={search}
					onChange={(event) => setSearch(event.target.value)}
					placeholder={t("dictation.searchModels")}
					aria-label={t("dictation.searchModels")}
				/>
			</div>
			{status.data && !status.data.tinyasrRunnerInstalled && status.data.tinyasrRunnerPath && status.data.models.some((model) => model.id.startsWith("tinyasr/")) ? (
				<div className="settings-content-row text-xs text-muted-foreground">
					{t("dictation.tinyasrRunnerHint", { path: status.data.tinyasrRunnerPath })}
				</div>
			) : null}
			{status.data?.models
				.filter((model) =>
					`${model.name} ${model.description ?? ""} ${model.languages?.join(" ") ?? ""}`
						.toLowerCase()
						.includes(search.toLowerCase()),
				)
				.map((model) => (
					<div key={model.id} className="settings-content-row flex items-center justify-between gap-4">
						<div className="min-w-0">
							<div className="text-sm font-medium">
								{model.id.startsWith("handy-computer/") || model.id.startsWith("tinyasr/") ? (
									<a
										href={`https://huggingface.co/${model.id.startsWith("tinyasr/") ? "TelegramMessenger/TinyASR" : model.id}`}
										target="_blank"
										rel="noreferrer"
										className="hover:underline"
										title={model.license}
									>
										{model.name}
									</a>
								) : (
									model.name
								)}
							</div>
							{model.id.startsWith("phonon-") && (
								<a
									href="https://www.fermionresearch.com/models/phonon-2-5/"
									target="_blank"
									rel="noreferrer"
									className="text-xs text-muted-foreground hover:underline"
								>
									{t("dictation.attribution")}
								</a>
							)}
							{model.description && <p className="text-xs text-muted-foreground">{model.description}</p>}
							<div className="text-xs text-muted-foreground">
								{model.id === "native-macos"
									? t("dictation.nativeDetail")
									: !model.available && model.unavailableReason
										? model.unavailableReason
										: t("dictation.modelDetail", {
												size: Math.round(model.downloadBytes / 1_000_000),
												status: model.installed ? t("dictation.installed") : t("dictation.notInstalled"),
											})}
							</div>
						</div>
						<div className="flex shrink-0 gap-2">
							{model.installed ? (
								<>
									<Button
										size="sm"
										variant="outline"
										disabled={
											busy ||
											model.id === status.data?.selected ||
											(model.id === "native-macos" && !nativeDictationAvailable())
										}
										onClick={() => void change("select", model.id)}
									>
										{model.id === status.data?.selected ? t("dictation.selected") : t("dictation.use")}
									</Button>
									{model.id !== "native-macos" && (
										<Button
											size="sm"
											variant="ghost"
											disabled={
												busy ||
												(model.id === status.data?.selected &&
													Boolean(status.data?.models.some((entry) => entry.id !== model.id && entry.installed)))
											}
											onClick={() => void change("delete", model.id)}
										>
											{t("dictation.delete")}
										</Button>
									)}
								</>
							) : (
								<Button
									size="sm"
									variant="outline"
									disabled={busy || !model.available}
									onClick={() => void change("install", model.id)}
								>
									{model.available ? t("dictation.download") : t("dictation.unavailable")}
								</Button>
							)}
						</div>
					</div>
				))}
			{authorizing && (
				<div className="settings-content-row text-sm text-settings-muted" role="status">
					{t("dictation.upgrade.allowAccess")}
			<SettingsRow label={t("dictation.engine")} description={t("dictation.engineDescription")}>
				<Select
					value={selected ?? ""}
					onValueChange={(id) => void change("select", id)}
					disabled={busy || installed.length === 0}
				>
					<SelectTrigger size="sm" className="w-56" aria-label={t("dictation.engine")}>
						<SelectValue placeholder={t("dictation.noEngine")} />
					</SelectTrigger>
					<SelectContent position="popper" side="bottom" align="end" sideOffset={4} className="max-h-64">
						{installed.map((model) => {
							const summary = languageSummary(model.languages);
							return (
								<SelectItem key={model.id} value={model.id}>
									<span>{model.name}</span>
									{summary ? (
										<span className="ml-2 text-xs text-muted-foreground" aria-hidden="true">
											{summary}
										</span>
									) : null}
								</SelectItem>
							);
						})}
					</SelectContent>
				</Select>
			</SettingsRow>
			<SettingsRow
				label={t("dictation.language")}
				description={canForceLanguage ? t("dictation.languageDescription") : t("dictation.languageUnsupported")}
			>
				<Select
					value={canForceLanguage ? savedLanguage : "system"}
					disabled={pending}
					onValueChange={(code) => void changeLanguage(code)}
				>
					<SelectTrigger size="sm" className="w-56" aria-label={t("dictation.language")}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent position="popper" side="bottom" align="end" sideOffset={4} className="max-h-64">
						<SelectItem value="system">{t("dictation.systemLanguage")}</SelectItem>
						{canForceLanguage
							? languages.map((code) => (
									<SelectItem key={code} value={code}>
										{languageName(code, displayLocale)}
									</SelectItem>
								))
							: null}
					</SelectContent>
				</Select>
			</SettingsRow>
			<SettingsRow label={t("dictation.mobileEngine")} description={t("dictation.mobileEngineDescription")}>
				<span className="text-sm text-muted-foreground">{t("dictation.mobileEngineValue")}</span>
			</SettingsRow>
			<SettingsRow label={t("dictation.mode")} description={t("dictation.modeDescription")}>
				<Select
					value={mode}
					onValueChange={(value) => {
						const next = value as DictationMode;
						setMode(next);
						setDictationMode(next);
					}}
				>
					<SelectTrigger size="sm" className="w-56" aria-label={t("dictation.mode")}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent position="popper" side="bottom" align="end" sideOffset={4}>
						<SelectItem value="toggle">{t("dictation.modeToggle")}</SelectItem>
						<SelectItem value="hold">{t("dictation.modeHold")}</SelectItem>
						<SelectItem value="auto" disabled={selected === "native-macos"}>
							{t("dictation.modeAuto")}
						</SelectItem>
					</SelectContent>
				</Select>
			</SettingsRow>
			<SettingsRow
				label={t("dictation.microphone")}
				description={selected === "native-macos" ? t("dictation.microphoneNative") : t("dictation.microphoneDescription")}
			>
				<Select
					value={microphone}
					disabled={busy || selected === "native-macos"}
					onValueChange={(id) => {
						setMicrophone(id);
						setDictationMicrophone(id === "default" ? null : id);
					}}
				>
					<SelectTrigger size="sm" className="w-56" aria-label={t("dictation.microphone")}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent position="popper" side="bottom" align="end" sideOffset={4} className="max-h-64">
						<SelectItem value="default">{t("dictation.systemMicrophone")}</SelectItem>
						{microphones.map((device, index) => (
							<SelectItem key={device.deviceId} value={device.deviceId}>
								{device.label || t("dictation.microphoneN", { number: index + 1 })}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</SettingsRow>
			<SettingsRow
				label={t("dictation.stopAfterSilence")}
				description={selected === "native-macos" ? t("dictation.stopAfterSilenceNative") : t("dictation.stopAfterSilenceDescription")}
			>
				<Select
					value={String(silence)}
					disabled={busy || selected === "native-macos"}
					onValueChange={(value) => {
						const next = Number(value);
						setSilence(next);
						setDictationStopAfterSilence(next);
					}}
				>
					<SelectTrigger size="sm" className="w-56" aria-label={t("dictation.stopAfterSilence")}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent position="popper" side="bottom" align="end" sideOffset={4}>
						{stopAfterSilenceChoices.map((ms) => (
							<SelectItem key={ms} value={String(ms)}>
								{ms === 0 ? t("dictation.off") : t("dictation.seconds", { count: ms / 1000 })}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</SettingsRow>
			<SettingsRow label={t("dictation.streaming")} description={t("dictation.streamingDescription")}>
				<Switch
					aria-label={t("dictation.streaming")}
					checked={streaming}
					onCheckedChange={(value) => {
						setStreaming(value);
						setDictationStreaming(value);
					}}
				/>
			</SettingsRow>
			<SettingsRow label={t("dictation.compute")} description={compute}>
				<Button
					size="sm"
					variant="outline"
					disabled={busy || !status.data?.loaded}
					onClick={() => void change("unload", "")}
				>
					{t("dictation.unload")}
				</Button>
			</SettingsRow>
			{status.isPending && <div className="settings-content-row">{t("dictation.loading")}</div>}
			{status.data?.installing && (
				<div className="settings-content-row flex items-center justify-between gap-6">
					<div className="min-w-0 flex-1">
						<DictationProgress stage={status.data.stage} fraction={install.fraction} />
					</div>
					<Button size="sm" variant="ghost" disabled={pending} onClick={() => void change("cancel", "")}>
						{t("dictation.cancel")}
					</Button>
				</div>
			)}
			{(error || status.data?.error || status.error || test.error) && (
				<div className="settings-content-row text-sm text-destructive" role="alert">
					{error || test.error || status.data?.error || status.error?.message}
				</div>
			)}
			<div className="settings-content-row flex flex-col gap-3">
				<div className="flex items-center gap-3">
					<Button
						variant="outline"
						size="sm"
						disabled={
							test.phase === "finishing" ||
							(test.phase === "idle" &&
								(busy ||
									!status.data?.models.some(
										(model) =>
											model.id === status.data?.selected &&
											model.installed &&
											((model.id !== "native-macos" && !model.id.startsWith("tinyasr/")) || nativeDictationAvailable()),
									)))
						}
						onClick={() => {
							if (test.phase === "idle") void startTest();
							else test.toggle();
						}}
					>
						{test.phase === "idle"
							? t("dictation.test")
							: test.phase === "starting"
								? t("dictation.starting")
								: test.phase === "finishing"
									? t("dictation.finishing")
									: t("dictation.finishTest")}
					</Button>
					{test.phase === "listening" && <DictationMeter listening />}
				</div>
				{(transcript || test.phase !== "idle") && (
					<p className="text-sm text-muted-foreground" aria-live="polite">
						{transcript || t("dictation.testHint")}
					</p>
				)}
			</div>
			<div className="settings-content-row">
				<Button variant="ghost" size="sm" aria-expanded={advanced} onClick={() => setAdvanced((open) => !open)}>
					{advanced ? t("dictation.hideModels") : t("dictation.showModels")}
				</Button>
			</div>
			{advanced && (
				<>
					<div className="settings-content-row">
						<Input
							value={search}
							onChange={(event) => setSearch(event.target.value)}
							placeholder={t("dictation.searchModels")}
							aria-label={t("dictation.searchModels")}
						/>
					</div>
					{status.data?.models
						.filter((model) =>
							`${model.name} ${model.description ?? ""} ${model.languages?.join(" ") ?? ""}`
								.toLowerCase()
								.includes(search.toLowerCase()),
						)
						.map((model) => (
							<div key={model.id} className="settings-content-row flex items-center justify-between gap-4">
								<div className="min-w-0">
									<div className="text-sm font-medium">
										{model.id.startsWith("handy-computer/") ? (
											<a
												href={`https://huggingface.co/${model.id}`}
												target="_blank"
												rel="noreferrer"
												className="hover:underline"
												title={model.license}
											>
												{model.name}
											</a>
										) : (
											model.name
										)}
									</div>
									{model.id.startsWith("phonon-") && (
										<a
											href="https://www.fermionresearch.com/models/phonon-2-5/"
											target="_blank"
											rel="noreferrer"
											className="text-xs text-muted-foreground hover:underline"
										>
											{t("dictation.attribution")}
										</a>
									)}
									{model.description && <p className="text-xs text-muted-foreground">{model.description}</p>}
									<div className="text-xs text-muted-foreground">
										{model.id === "native-macos"
											? t("dictation.nativeDetail")
											: !model.available && model.unavailableReason
												? model.unavailableReason
												: t("dictation.modelDetail", {
														size: Math.round(model.downloadBytes / 1_000_000),
														status: model.installed ? t("dictation.installed") : t("dictation.notInstalled"),
													})}
									</div>
								</div>
								<div className="flex shrink-0 gap-2">
									{model.installed ? (
										<>
											<Button
												size="sm"
												variant="outline"
												disabled={
													busy ||
													model.id === status.data?.selected ||
													(model.id === "native-macos" && !nativeDictationAvailable())
												}
												onClick={() => void change("select", model.id)}
											>
												{model.id === status.data?.selected ? t("dictation.selected") : t("dictation.use")}
											</Button>
											{model.id !== "native-macos" && (
												<Button
													size="sm"
													variant="ghost"
													disabled={
														busy ||
														(model.id === status.data?.selected &&
															Boolean(status.data?.models.some((entry) => entry.id !== model.id && entry.installed)))
													}
													onClick={() => void change("delete", model.id)}
												>
													{t("dictation.delete")}
												</Button>
											)}
										</>
									) : (
										<Button
											size="sm"
											variant="outline"
											disabled={busy || !model.available}
											onClick={() => void change("install", model.id)}
										>
											{model.available ? t("dictation.download") : t("dictation.unavailable")}
										</Button>
									)}
								</div>
							</div>
						))}
				</>
			)}
			{authorizing && (
				<div className="settings-content-row text-sm text-settings-muted" role="status">
					{t("dictation.upgrade.allowAccess")}
				</div>
			)}
		</SettingsSection>
	);
}
