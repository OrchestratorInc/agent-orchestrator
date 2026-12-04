import { useTranslation } from "react-i18next";
import { isMacPlatform } from "../../lib/platform";
import { previewDocumentThemeStyle, type ThemePreference, type ThemeStyle } from "../../lib/theme";
import { THEMES, getThemeDefinition } from "../../lib/theme-palettes";
import { useUiStore } from "../../stores/ui-store";
import { Switch } from "../ui/switch";
import { SettingsOptionMenu, type SettingsOption } from "./SettingsOptionMenu";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { ThemePaletteSwatch } from "./ThemePaletteSwatch";

const COLOR_THEME_OPTIONS = THEMES.map(({ id, label }) => ({ value: id, label })) satisfies SettingsOption<ThemeStyle>[];

export function AppearanceSettingsSection({
	titleHidden,
}: {
	titleHidden?: boolean;
}) {
	const { t } = useTranslation();
	const themePreference = useUiStore((state) => state.themePreference);
	const setThemePreference = useUiStore((state) => state.setThemePreference);
	const themeStyle = useUiStore((state) => state.themeStyle);
	const setThemeStyle = useUiStore((state) => state.setThemeStyle);
	const resolvedTheme = useUiStore((state) => state.resolvedTheme);
	const projectAvatars = useUiStore((state) => state.projectAvatars);
	const setProjectAvatars = useUiStore((state) => state.setProjectAvatars);
	const renderMath = useUiStore((state) => state.renderMath);
	const setRenderMath = useUiStore((state) => state.setRenderMath);

	const renderColorTheme = (option: SettingsOption<ThemeStyle> | undefined, compact = false) =>
		option ? (
			<>
				<span className="min-w-0 flex-1 truncate">{option.label}</span>
				<ThemePaletteSwatch palette={getThemeDefinition(option.value)[resolvedTheme]} compact={compact} />
			</>
		) : null;

	const themeOptions = [
		{ value: "light", label: t("settings.theme.light") },
		{ value: "dark", label: t("settings.theme.dark") },
		{ value: "system", label: t("settings.theme.system") },
	] satisfies SettingsOption<ThemePreference>[];

	return (
		<SettingsSection title={t("settings.appearance")} titleHidden={titleHidden} sectionId="appearance" grouped>
			<SettingsRow label={t("settings.theme")} description={t("settings.theme.description")}>
				<div className="flex items-center gap-1.5">
					<SettingsOptionMenu
						aria-label={t("settings.colorTheme")}
						value={themeStyle}
						options={COLOR_THEME_OPTIONS}
						onChange={setThemeStyle}
						onHighlight={(previewed) => previewDocumentThemeStyle(previewed, useUiStore.getState().themeStyle)}
						menuClassName="min-w-60"
						renderTrigger={(selected) => renderColorTheme(selected, true)}
						renderMenuItem={(option) => renderColorTheme(option)}
					/>
					<SettingsOptionMenu
						aria-label={t("settings.theme")}
						value={themePreference}
						options={themeOptions}
						onChange={setThemePreference}
					/>
				</div>
			</SettingsRow>
			{isMacPlatform() && <WindowTranslucencyRow />}
			<NewDesktopUiRow />
			<SettingsRow label={t("settings.projectAvatars")} description={t("settings.projectAvatars.description")}>
				<Switch aria-label={t("settings.projectAvatars")} checked={projectAvatars} onCheckedChange={setProjectAvatars} />
			</SettingsRow>
			<SettingsRow label={t("settings.renderMath")} description={t("settings.renderMathHint")}>
				<Switch aria-label={t("settings.renderMath")} checked={renderMath} onCheckedChange={setRenderMath} />
			</SettingsRow>
		</SettingsSection>
	);
}

/** Interface v2 desktop UI, on by default. Off restores the previous UI. */
function NewDesktopUiRow() {
	const { t } = useTranslation();
	const newDesktopUi = useUiStore((state) => state.newDesktopUi);
	const setNewDesktopUi = useUiStore((state) => state.setNewDesktopUi);
	return (
		<SettingsRow label={t("settings.newDesktopUi")} description={t("settings.newDesktopUiHint")}>
			<Switch aria-label={t("settings.newDesktopUi")} checked={newDesktopUi} onCheckedChange={setNewDesktopUi} />
		</SettingsRow>
	);
}

/**
 * macOS Appearance toggle for window translucency: native
 * vibrancy blurs the desktop behind a translucent shell. Renderer state.
 */
function WindowTranslucencyRow() {
	const { t } = useTranslation();
	const windowTranslucency = useUiStore((state) => state.windowTranslucency);
	const setWindowTranslucency = useUiStore((state) => state.setWindowTranslucency);
	return (
		<SettingsRow label={t("settings.windowTranslucency")} description={t("settings.windowTranslucencyHint")}>
			<Switch
				aria-label={t("settings.windowTranslucency")}
				checked={windowTranslucency}
				onCheckedChange={setWindowTranslucency}
			/>
		</SettingsRow>
	);
}
