import { useEffect, useRef, useState } from "react";
import { Alert, Platform, StyleSheet, Text, TextInput, View } from "react-native";
import { botLookToken, parseBotLook, type BotCharacter, type BotColor } from "../../../shared/orchestrator/bot-look";
import { userFacingError } from "../connectionError";
import { haptics } from "../haptics";
import { textSelectionColors } from "../textSelection";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { radius, space, touchTarget, type } from "../tokens";
import { SheetScreen } from "../ui";
import { LiveOrchestratorFace } from "./LiveOrchestratorFace";
import { LookPicker } from "./LookPicker";

type Identity = { name: string; color: string };

/** An orchestrator's face, name, character and color. Each change saves at once. */
export function OrchestratorLookSheet({ name: initialName, look: initialLook, character, save }: {
	name: string;
	look: string;
	character: BotCharacter;
	/** Rejects when it did not save. */
	save(change: Partial<Identity>): Promise<void>;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const [look, setLook] = useState(() => botLookToken(parseBotLook(initialLook).color as BotColor, character));
	const [name, setName] = useState(initialName);
	const [error, setError] = useState<string>();
	const stored = useRef<Identity>({ name: initialName, color: look });
	const wanted = useRef<Partial<Identity>>(undefined);
	const running = useRef(false);
	const open = useRef(true);

	const push = async (change: Partial<Identity>) => {
		wanted.current = { ...wanted.current, ...change };
		if (running.current) return;
		running.current = true;
		setError(undefined);
		while (wanted.current) {
			const next: Partial<Identity> = wanted.current;
			wanted.current = undefined;
			try {
				await save(next);
				stored.current = { ...stored.current, ...next };
			} catch (cause) {
				haptics.error();
				const problem = userFacingError(cause);
				if (!open.current) Alert.alert("Couldn't save", problem);
				if (wanted.current) continue;
				setError(problem);
				if (next.color) setLook(stored.current.color);
				if (next.name) setName(stored.current.name);
			}
		}
		running.current = false;
	};
	const commitName = () => {
		const trimmed = name.trim();
		if (!trimmed) setName(stored.current.name);
		else if (trimmed !== stored.current.name) void push({ name: trimmed });
	};
	const commitRef = useRef(commitName);
	commitRef.current = commitName;
	useEffect(() => {
		open.current = true;
		return () => {
			open.current = false;
			commitRef.current();
		};
	}, []);

	const parsed = parseBotLook(look);
	return (
		<SheetScreen>
			<View style={styles.face}><LiveOrchestratorFace look={look} size={88} /></View>
			<TextInput
				testID="look-name"
				accessibilityLabel="Name"
				value={name}
				onChangeText={setName}
				onBlur={commitName}
				returnKeyType="done"
				autoCapitalize="words"
				autoCorrect={false}
				spellCheck={false}
				maxLength={64}
				{...textSelectionColors(t)}
				style={styles.name}
			/>
			{error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
			<View style={styles.picker}>
				<LookPicker
					color={parsed.color as BotColor}
					character={parsed.character}
					onChange={(next) => {
						const token = botLookToken(next.color, next.character);
						setLook(token);
						void push({ color: token });
					}}
				/>
			</View>
		</SheetScreen>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	face: { alignItems: "center", paddingTop: space.sm },
	name: { minHeight: touchTarget, marginVertical: space.md, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md, backgroundColor: t.bgElevated, textAlign: "center", fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.headline.fontSize },
	picker: { paddingBottom: Platform.OS === "android" ? space.lg : 0 },
	error: { marginBottom: space.sm, textAlign: "center", fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
});
