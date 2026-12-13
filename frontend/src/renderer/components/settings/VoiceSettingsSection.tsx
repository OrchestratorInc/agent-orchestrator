import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatBytes, findVoiceModel, VOICE_MODELS } from "../../../shared/voice-models";
import { isValidRepoId, resolveVoiceRepo, type VoiceModelChoice } from "../../../shared/voice-settings";
import { levelForRms, rms } from "../../../shared/voice-audio";
import { openMicrophone, type MicCapture } from "../../voice/mic-capture";
import { deleteModel, downloadedRepos } from "../../voice/model-cache";
import { useMicrophones } from "../../voice/useMicrophones";
import { setVoiceSettings, useVoiceSettings } from "../../voice/voice-settings-client";
import { loadWhisperModel, unloadWhisperModel, type DownloadProgress } from "../../voice/whisper-client";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

/** Radix Select takes no empty value; these stand for "nothing chosen". */
const NONE = "none";
const SYSTEM = "system";

/** Languages offered by name; Whisper understands many more, and "Same as system" covers the rest. */
const LANGUAGES = ["en", "hi", "bn", "es", "fr", "de", "pt", "it", "ru", "tr", "ja", "ko", "zh", "ar"];

function languageName(code: string, locale: string): string {
	try {
		return new Intl.DisplayNames([locale], { type: "language" }).of(code) ?? code;
	} catch {
		return code;
	}
}

type DownloadState = { status: "idle" } | { status: "downloading"; progress: DownloadProgress | null } | { status: "error"; message: string };

/**
 * Settings › Voice: the speech-to-text model dictation runs on this computer
 * (downloaded once, then offline), the microphone it listens to, and the
 * spoken language. Device-local: none of it follows the account.
 */
export function VoiceSettingsSection({ titleHidden }: { titleHidden: boolean }) {
	const { t, i18n } = useTranslation();
	const settings = useVoiceSettings();
	const { microphones, permission, requestAccess } = useMicrophones();
	const [downloaded, setDownloaded] = useState<Set<string>>(new Set());
	const [downloads, setDownloads] = useState<Record<string, DownloadState>>({});
	const operations = useRef(new Map<string, symbol>());
	const [customDraft, setCustomDraft] = useState("");
	const [testLevel, setTestLevel] = useState<number | null>(null);
	const [testError, setTestError] = useState<string | null>(null);
	const testCapture = useRef<{ capture?: MicCapture } | null>(null);

	const systemLanguage = typeof navigator === "undefined" ? null : navigator.language || null;
	const repo = settings ? resolveVoiceRepo(settings, settings.language ?? systemLanguage) : null;
	const model = findVoiceModel(settings?.modelId ?? null);

	const [cacheRevision, setCacheRevision] = useState(0);
	useEffect(() => {
		let current = true;
		const repos = VOICE_MODELS.flatMap((entry) => [entry.repo, ...(entry.englishRepo ? [entry.englishRepo] : [])]);
		if (settings?.customRepo) repos.push(settings.customRepo);
		void downloadedRepos(repos).catch(() => new Set<string>()).then((result) => {
			if (current) setDownloaded(result);
		});
		return () => {
			current = false;
		};
	}, [settings?.customRepo, cacheRevision]);

	useEffect(() => {
		if (settings?.customRepo) setCustomDraft(settings.customRepo);
	}, [settings?.customRepo]);

	const stopTest = useCallback(() => {
		testCapture.current?.capture?.close();
		testCapture.current = null;
		setTestLevel(null);
	}, []);
	useEffect(() => stopTest, [stopTest, settings?.microphoneId]);

	if (!settings) return null;

	const startDownload = async () => {
		if (!repo) return;
		const operation = Symbol();
		operations.current.set(repo, operation);
		const update = (state: DownloadState) => {
			if (operations.current.get(repo) === operation) setDownloads((all) => ({ ...all, [repo]: state }));
		};
		update({ status: "downloading", progress: null });
		try {
			await loadWhisperModel(repo, (progress) => update({ status: "downloading", progress }));
			if (operations.current.get(repo) !== operation) return;
			setCacheRevision((revision) => revision + 1);
			update({ status: "idle" });
		} catch (error) {
			update({ status: "error", message: error instanceof Error ? error.message : String(error) });
		} finally {
			if (operations.current.get(repo) === operation) operations.current.delete(repo);
		}
	};

	const removeDownload = async () => {
		if (!repo) return;
		await unloadWhisperModel(repo).catch(() => undefined);
		await deleteModel(repo);
		setCacheRevision((revision) => revision + 1);
	};

	const toggleTest = async () => {
		if (testCapture.current) return stopTest();
		const test: { capture?: MicCapture } = {};
		testCapture.current = test;
		setTestLevel(0);
		setTestError(null);
		try {
			const capture = await openMicrophone(settings.microphoneId, (samples) => {
				if (testCapture.current === test) setTestLevel(levelForRms(rms(samples)));
			});
			if (testCapture.current !== test) return capture.close();
			test.capture = capture;
			if (permission !== "granted") void requestAccess();
		} catch (error) {
			if (testCapture.current !== test) return;
			stopTest();
			setTestError(error instanceof Error ? error.message : String(error));
		}
	};

	const chooseModel = (value: string) => {
		void setVoiceSettings({ modelId: value === NONE ? null : (value as VoiceModelChoice) });
	};

	const saveCustomRepo = () => {
		const value = customDraft.trim();
		if (isValidRepoId(value) && value !== settings.customRepo) void setVoiceSettings({ customRepo: value });
	};

	const download = (repo && downloads[repo]) || { status: "idle" as const };
	const isDownloaded = repo && downloaded.has(repo) && download.status === "idle";
	const progress = download.status === "downloading" ? download.progress : null;
	const percent = progress && progress.total > 0 ? Math.min(100, Math.round((progress.loaded / progress.total) * 100)) : null;
	const customInvalid = settings.modelId === "custom" && customDraft.trim() !== "" && !isValidRepoId(customDraft.trim());
	const microphoneValue = settings.microphoneId && microphones.some((entry) => entry.deviceId === settings.microphoneId) ? settings.microphoneId : SYSTEM;
	const unlabelled = microphones.length > 0 && permission !== "granted" && microphones.every((entry) => /^Microphone \d+$/.test(entry.label));

	return (
		<>
			<SettingsSection title={t("settings.voice.model")} titleHidden={titleHidden} sectionId="voice" grouped>
				<SettingsRow label={t("settings.voice.model")} description={model?.description ?? (settings.modelId === "custom" ? t("settings.voice.customDescription") : t("settings.voice.noModelDescription"))}>
					<Select value={settings.modelId ?? NONE} onValueChange={chooseModel}>
						<SelectTrigger size="sm" className="w-48 text-control" aria-label={t("settings.voice.model")}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent position="popper" side="bottom" align="end" sideOffset={4}>
							<SelectItem value={NONE}>{t("settings.voice.noModel")}</SelectItem>
							{VOICE_MODELS.map((entry) => (
								<SelectItem key={entry.id} value={entry.id}>
									{entry.label} · {formatBytes(entry.sizeBytes)}
								</SelectItem>
							))}
							<SelectItem value="custom">{t("settings.voice.custom")}</SelectItem>
						</SelectContent>
					</Select>
				</SettingsRow>
				{settings.modelId === "custom" ? (
					<SettingsRow label={t("settings.voice.customRepo")} description={customInvalid ? <span className="text-error">{t("settings.voice.customRepoInvalid")}</span> : t("settings.voice.customRepoHint")}>
						<Input
							className="w-48 text-control"
							value={customDraft}
							placeholder="onnx-community/whisper-base"
							aria-label={t("settings.voice.customRepo")}
							onChange={(event) => setCustomDraft(event.target.value)}
							onBlur={saveCustomRepo}
							onKeyDown={(event) => {
								if (event.key === "Enter") saveCustomRepo();
							}}
						/>
					</SettingsRow>
				) : null}
				{repo ? (
					<SettingsRow
						label={isDownloaded ? t("settings.voice.downloaded") : t("settings.voice.notDownloaded")}
						description={
							download.status === "error" ? (
								<span className="text-error" role="alert">{t("settings.voice.downloadFailed", { message: download.message })}</span>
							) : download.status === "downloading" ? (
								percent === null ? t("settings.voice.downloadStarting") : t("settings.voice.downloadProgress", { percent, loaded: formatBytes(progress?.loaded ?? 0), total: formatBytes(progress?.total ?? 0) })
							) : (
								repo
							)
						}
					>
						{isDownloaded ? (
							<Button type="button" size="sm" variant="ghost" onClick={() => void removeDownload()}>{t("settings.voice.delete")}</Button>
						) : (
							<Button type="button" size="sm" variant="secondary" disabled={download.status === "downloading"} onClick={() => void startDownload()}>
								{download.status === "downloading" ? t("settings.voice.downloading") : t("settings.voice.download")}
							</Button>
						)}
					</SettingsRow>
				) : null}
				<SettingsRow label={t("settings.voice.language")} description={t("settings.voice.languageHint")}>
					<Select value={settings.language ?? SYSTEM} onValueChange={(value) => void setVoiceSettings({ language: value === SYSTEM ? null : value })}>
						<SelectTrigger size="sm" className="w-48 text-control" aria-label={t("settings.voice.language")}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent position="popper" side="bottom" align="end" sideOffset={4}>
							<SelectItem value={SYSTEM}>{t("settings.voice.systemLanguage")}</SelectItem>
							{LANGUAGES.map((code) => (
								<SelectItem key={code} value={code}>{languageName(code, i18n.language)}</SelectItem>
							))}
						</SelectContent>
					</Select>
				</SettingsRow>
			</SettingsSection>
			<SettingsSection title={t("settings.voice.microphone")} sectionId="voice-microphone" grouped>
				<SettingsRow label={t("settings.voice.microphone")} description={unlabelled ? t("settings.voice.allowHint") : undefined}>
					<div className="flex items-center gap-2">
						{unlabelled ? (
							<Button type="button" size="sm" variant="ghost" onClick={() => void requestAccess()}>{t("settings.voice.allow")}</Button>
						) : null}
						<Select
							value={microphoneValue}
							onValueChange={(value) => {
								stopTest();
								void setVoiceSettings({ microphoneId: value === SYSTEM ? null : value });
							}}
						>
							<SelectTrigger size="sm" className="w-48 text-control" aria-label={t("settings.voice.microphone")}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent position="popper" side="bottom" align="end" sideOffset={4}>
								<SelectItem value={SYSTEM}>{t("settings.voice.systemMicrophone")}</SelectItem>
								{microphones
									.filter((entry) => entry.deviceId !== "default" && entry.deviceId !== "communications")
									.map((entry) => (
										<SelectItem key={entry.deviceId} value={entry.deviceId}>{entry.label}</SelectItem>
									))}
							</SelectContent>
						</Select>
					</div>
				</SettingsRow>
				<SettingsRow
					label={t("settings.voice.test")}
					description={testError ? <span className="text-error" role="alert">{testError}</span> : t("settings.voice.testHint")}
				>
					<div className="flex items-center gap-2">
						{testLevel !== null ? (
							<span aria-hidden="true" className="h-1.5 w-24 overflow-hidden rounded-full bg-muted">
								<span className="block h-full rounded-full bg-primary transition-[width] duration-75" style={{ width: `${Math.round(testLevel * 100)}%` }} />
							</span>
						) : null}
						<Button type="button" size="sm" variant="secondary" onClick={() => void toggleTest()}>
							{testLevel !== null ? t("settings.voice.stopTest") : t("settings.voice.startTest")}
						</Button>
					</div>
				</SettingsRow>
			</SettingsSection>
		</>
	);
}
