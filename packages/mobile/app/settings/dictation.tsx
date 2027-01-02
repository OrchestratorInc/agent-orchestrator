import { useFocusEffect } from "expo-router";
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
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
import { languageName } from "../../lib/voice/languageNames";
import {
	desktopEngineReady,
	getDesktopDictationStatus,
	saveDictationLanguage,
	subscribeDesktopDictation,
	syncSharedDictationLanguage,
} from "../../lib/voice/dictationSettings";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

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
	const remote = useSyncExternalStore(subscribeDesktopDictation, getDesktopDictationStatus);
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

	const usesDesktop = desktopEngineReady(remote, preferred ?? deviceLocale());
	const selectedDesktopModel = remote?.models.find((m) => m.id === remote.selected);
	const options = useMemo<SettingsOption<string>[]>(() => {
		const codes = new Set<string>(supportedLocales);
		for (const lang of selectedDesktopModel?.languages ?? []) codes.add(lang);
		if (preferred) codes.add(preferred);
		const sorted = [...codes].sort((a, b) => languageName(a).localeCompare(languageName(b)));
		return [
			{ value: "system", label: "Same as device" },
			...sorted.map((code) => ({ value: code, label: languageName(code) })),
		];
	}, [preferred, selectedDesktopModel?.languages, supportedLocales]);

	// Said only when the phone listens in something else than the language picked; one picked without a region takes any.
	const sameLanguage = resolved.source === "shared-region";
	const resolutionNote = !preferred || resolved.source === "shared" || (sameLanguage && !/[-_]/.test(preferred))
		? undefined
		: sameLanguage
			? `This phone uses ${languageName(resolved.locale)}, its closest match for ${languageName(preferred)}.`
			: `This phone can't listen in ${languageName(preferred)}, so it uses ${languageName(resolved.locale)}.`;

	const desktopSummary = paired === false && !config?.host
		? "Not paired"
		: !remote
			? "Can't be reached"
			: selectedDesktopModel
				? selectedDesktopModel.name
				: remote.selected || "None selected";

	async function chooseLanguage(next: string) {
		if (savingRef.current || next === sharedLanguage) return;
		savingRef.current = true;
		setSaving(true);
		try {
			haptics.select();
			setSharedLanguage(next);
			const value = next === "system" ? null : next;
			await saveDictationLanguage(config, value, currentHostId);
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
					footer={usesDesktop
						? "Your voice is sent to your computer and transcribed there. If it can't be reached, this phone's recognizer is used."
						: "This phone's recognizer is used until your computer can be reached and has a downloaded model for your language."}
				>
					<SettingsValueRow icon="device" label="This phone" value={languageName(resolved.locale)} wraps testID="dictation-resolved-locale" />
					<SettingsValueRow icon="desktop" label="Your computer" value={desktopSummary} wraps testID="dictation-desktop-engine" />
				</SettingsSection>
				<SettingsChoiceSection
					title="Language"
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
