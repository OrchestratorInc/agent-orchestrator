import { useState } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import { botLookToken, nextBotColor, parseBotLook, type BotColor } from "../../../shared/orchestrator/bot-look";
import { userFacingError } from "../connectionError";
import { haptics } from "../haptics";
import { textSelectionColors } from "../textSelection";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { space, type } from "../tokens";
import { Button, SheetScreen } from "../ui";
import type { OrchestratorIdentity } from "./identity";
import { LiveOrchestratorFace } from "./LiveOrchestratorFace";
import { LookPicker } from "./LookPicker";

export type FirstOpenSetupChoice = { setUp: true; name?: string; color?: string };

/** Offered once, before a project that V2 turned into an orchestrator first opens: its name and look. */
export function FirstOpenSetupSheet({ identity, onSave, onSkip }: {
	identity: Pick<OrchestratorIdentity, "name" | "color">;
	/** Rejects when it did not save. */
	onSave(choice: FirstOpenSetupChoice): Promise<void>;
	onSkip(): void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const [shown] = useState(() => parseBotLook(identity.color || nextBotColor([])));
	const [look, setLook] = useState({ color: shown.color as BotColor, character: shown.character });
	const [name, setName] = useState(identity.name);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string>();
	const trimmed = name.trim();
	const lookChanged = look.color !== shown.color || look.character !== shown.character;
	const save = async () => {
		setError(undefined);
		setSaving(true);
		try {
			await onSave({ setUp: true, ...(trimmed !== identity.name ? { name: trimmed } : {}), ...(lookChanged ? { color: botLookToken(look.color, look.character) } : {}) });
		} catch (cause) {
			haptics.error();
			setError(userFacingError(cause));
			setSaving(false);
		}
	};
	return (
		<SheetScreen>
			<View style={styles.face}>
				<LiveOrchestratorFace preview look={botLookToken(look.color, look.character)} size={88} label={trimmed} />
			</View>
			<TextInput
				testID="setup-name"
				accessibilityLabel="Name"
				value={name}
				onChangeText={setName}
				editable={!saving}
				maxLength={64}
				autoCapitalize="words"
				returnKeyType="done"
				placeholder="Name"
				placeholderTextColor={t.textFaint}
				{...textSelectionColors(t)}
				style={styles.name}
			/>
			{error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
			<LookPicker color={look.color} character={look.character} disabled={saving} onChange={setLook} />
			<View style={styles.actions}>
				<Button title="Skip" variant="secondary" onPress={onSkip} disabled={saving} style={styles.action} />
				<Button title="Continue" onPress={() => void save()} loading={saving} disabled={!trimmed} style={styles.action} />
			</View>
		</SheetScreen>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	face: { alignItems: "center", paddingTop: space.sm },
	name: { marginVertical: space.sm, fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.title2.fontSize, lineHeight: type.title2.lineHeight, textAlign: "center", paddingVertical: space.xs },
	error: { marginBottom: space.sm, textAlign: "center", fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	actions: { flexDirection: "row", gap: space.sm, marginTop: space.lg },
	action: { flex: 1 },
});
