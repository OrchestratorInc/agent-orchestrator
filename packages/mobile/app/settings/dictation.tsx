import { useFocusEffect } from "expo-router";
import { useCallback, useMemo, useRef, useState } from "react";
import { Alert, StyleSheet, View } from "react-native";
import { haptics } from "../../lib/haptics";
import {
	SettingsChoiceSection,
	SettingsForm,
	SettingsSection,
	SettingsValueRow,
	type SettingsOption,
} from "../../lib/SettingsForm";
import { useApp } from "../../lib/store";
import { useTheme } from "../../lib/ThemeProvider";
import {
	getResolvedLocaleInfo,
	getSharedDictationLanguage,
	loadSupportedRecognitionLocales,
	resolveRecognitionLocale,
} from "../../lib/voice/deviceProvider";
import {
	saveDictationLanguage,
	syncSharedDictationLanguage,
	type RemoteDictationStatus,
} from "../../lib/voice/dictationSettings";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

function formatLanguageLabel(code: string): string {
	try {
		return new Intl.DisplayNames(undefined, { type: "language" }).of(code) ?? code;
	} catch {
		return code;
	}
}

function deviceLocale(): string {
	try {
		return Intl.DateTimeFormat().resolvedOptions().locale || "en-US";
	} catch {
		return "en-US";
	}
}

export default function DictationSettingsScreen() {
	const t = useTheme();
	const { config, paired, currentHostId } = useApp();
	const [supportedLocales, setSupportedLocales] = useState<string[]>([]);
	const [sharedLanguage, setSharedLanguage] = useState<string>(() => getSharedDictationLanguage() ?? "system");
	const [remote, setRemote] = useState<RemoteDictationStatus | null>(null);
	const [saving, setSaving] = useState(false);
	const savingRef = useRef(false);

	useFocusEffect(
		useCallback(() => {
			let active = true;
			void Promise.all([loadSupportedRecognitionLocales(), syncSharedDictationLanguage(config, currentHostId)]).then(
				([locales, synced]) => {
					if (!active) return;
					setSupportedLocales(locales);
					setSharedLanguage(synced.language ?? "system");
					setRemote(synced.status);
				},
			);
			return () => {
				active = false;
			};
		}, [config, currentHostId]),
	);

	const preferred = sharedLanguage === "system" ? null : sharedLanguage;
	const resolved = useMemo(() => {
		if (supportedLocales.length > 0) return resolveRecognitionLocale(preferred, supportedLocales, deviceLocale());
		return getResolvedLocaleInfo() ?? { locale: "en-US", source: "fallback" as const };
	}, [preferred, supportedLocales]);

	const selectedDesktopModel = remote?.models.find((m) => m.id === remote.selected);
	const options = useMemo<SettingsOption<string>[]>(() => {
		const codes = new Set<string>(supportedLocales);
		for (const lang of selectedDesktopModel?.languages ?? []) codes.add(lang);
		if (preferred) codes.add(preferred);
		const sorted = [...codes].sort((a, b) => formatLanguageLabel(a).localeCompare(formatLanguageLabel(b)));
		return [
			{ value: "system", label: "Same as device" },
			...sorted.map((code) => ({ value: code, label: `${formatLanguageLabel(code)} (${code})` })),
		];
	}, [preferred, selectedDesktopModel?.languages, supportedLocales]);

	const resolutionNote =
		resolved.source === "shared"
			? `Using shared language (${resolved.locale}).`
			: resolved.source === "shared-region"
				? `Phone uses closest match (${resolved.locale}) for ${sharedLanguage}.`
				: preferred
					? `This phone does not support ${sharedLanguage}; falling back to ${resolved.locale}.`
					: `Following device locale (${resolved.locale}).`;

	const desktopSummary = paired === false && !config?.host
		? "Not paired"
		: !remote
			? "Unreachable — using last saved preference"
			: selectedDesktopModel
				? selectedDesktopModel.name
				: remote.selected || "None selected";

	const desktopLanguageNote = !remote || !selectedDesktopModel
		? undefined
		: selectedDesktopModel.languageControl === false
			? "Detects language automatically on desktop."
			: selectedDesktopModel.languages && selectedDesktopModel.languages.length > 0
				? `${selectedDesktopModel.languages.length} supported languages on desktop.`
				: "Supports on-device languages on desktop.";

	async function chooseLanguage(next: string) {
		if (savingRef.current || next === sharedLanguage) return;
		savingRef.current = true;
		setSaving(true);
		try {
			haptics.select();
			setSharedLanguage(next);
			const value = next === "system" ? null : next;
			const updated = await saveDictationLanguage(config, value, currentHostId);
			if (updated) setRemote(updated);
		} catch (error) {
			Alert.alert("Could not sync language", error instanceof Error ? error.message : "Saved on this phone only.");
		} finally {
			savingRef.current = false;
			setSaving(false);
		}
	}

	return (
		<View style={[styles.screen, { backgroundColor: t.bgBase }]}>
			<SettingsForm testID="settings-dictation-form">
				<SettingsSection
					title="Active engines"
					footer="Mobile uses the phone's system speech recognizer with the shared language setting. Streaming microphone audio to the desktop engine requires a native audio-capture build."
				>
					<SettingsValueRow icon="device" label="This phone" value="Phone recognizer" testID="dictation-mobile-engine" />
					<SettingsValueRow icon="notPublished" label="Phone language" value={resolved.locale} wraps testID="dictation-resolved-locale" />
					<SettingsValueRow icon="desktop" label="Paired desktop" value={desktopSummary} wraps testID="dictation-desktop-engine" />
					{desktopLanguageNote ? (
						<SettingsValueRow icon="status" label="Desktop languages" value={desktopLanguageNote} wraps testID="dictation-desktop-languages" />
					) : null}
				</SettingsSection>
				<SettingsChoiceSection
					title="Shared language"
					label="Language"
					footer={resolutionNote}
					options={options}
					selectedValue={sharedLanguage}
					onValueChange={(next) => {
						void chooseLanguage(next);
					}}
					testID="settings-dictation-language"
				/>
			</SettingsForm>
		</View>
	);
}

const styles = StyleSheet.create({
	screen: { flex: 1 },
});
