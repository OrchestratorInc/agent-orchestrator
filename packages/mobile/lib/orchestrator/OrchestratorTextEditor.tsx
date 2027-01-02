import { Stack, useNavigation, useRouter } from "expo-router";
import { usePreventRemove } from "expo-router/react-navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Platform, StyleSheet, Text, TextInput, View } from "react-native";
import { KeyboardAwareScrollView, useFocusedInputHandler, type KeyboardAwareScrollViewRef } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { backOr } from "../backNavigation";
import { userFacingError } from "../connectionError";
import { haptics } from "../haptics";
import { HeaderPillButton, PillHeaderRight } from "../headerPill";
import { leaveThroughHold } from "../navigationHold";
import { Spinner } from "../Spinner";
import { textSelectionColors } from "../textSelection";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { gutter, space, type } from "../tokens";
import { Button } from "../ui";
import { useGlassBarInset } from "../useHeaderOverlap";
import { instructionsTooLong, objectiveTooLong } from "./objectives";
import type { OrchestratorTextField } from "./textHandoff";

export const ORCHESTRATOR_TEXT: Record<OrchestratorTextField, { title: string; placeholder: string; tooLong: string }> = {
	objective: { title: "Objective", placeholder: "What should it work toward?", tooLong: "This objective is too long. Shorten it to save." },
	instructions: { title: "Your instructions", placeholder: "Add anything it should always do or avoid.", tooLong: "These instructions are too long. Shorten them to save." },
};

/** One of an orchestrator's long texts on a page of its own, to read and edit above the keyboard. */
export function OrchestratorTextEditor({ field, initial, readOnly, save }: {
	field: OrchestratorTextField;
	initial: string;
	readOnly: boolean;
	save(text: string): Promise<void>;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const router = useRouter();
	const navigation = useNavigation();
	const insets = useSafeAreaInsets();
	const barInset = useGlassBarInset();
	const copy = ORCHESTRATOR_TEXT[field];
	const [text, setText] = useState(initial);
	const [saving, setSaving] = useState(false);
	const [saved, setSaved] = useState(false);
	const dirty = text.trim() !== initial.trim();

	const store = async (next: string) => {
		setSaving(true);
		try {
			await save(next);
			haptics.success();
			setSaved(true);
		} catch (cause) {
			haptics.error();
			Alert.alert("Couldn't save", userFacingError(cause));
		} finally {
			setSaving(false);
		}
	};
	const clearObjective = () => Alert.alert("Clear the objective?", "The orchestrator stops working toward it. Its rules, its pull request watches and the routines that came with it are removed.", [
		{ text: "Cancel", style: "cancel" },
		{ text: "Clear objective", style: "destructive", onPress: () => void store("") },
	]);
	const submit = () => {
		if (saving || !dirty) return;
		const next = text.trim();
		if (field === "objective" ? objectiveTooLong(next) : instructionsTooLong(next)) {
			haptics.error();
			Alert.alert("Too long", copy.tooLong);
			return;
		}
		if (field === "objective" && !next) clearObjective();
		else void store(next);
	};
	const submitRef = useRef(submit);
	submitRef.current = submit;

	const holding = dirty || saving;
	useEffect(() => {
		if (!holding) return;
		navigation.setOptions({ gestureEnabled: false });
		return () => navigation.setOptions({ gestureEnabled: true });
	}, [holding, navigation]);
	const [leaving, setLeaving] = useState(false);
	const letGo = usePreventRemove(holding && !leaving, ({ data }) => {
		const leave = () => {
			setLeaving(true);
			leaveThroughHold(letGo, () => navigation.dispatch(data.action));
		};
		if (saved) { leave(); return; }
		if (saving) return;
		Alert.alert("Discard changes?", undefined, [
			{ text: "Keep editing", style: "cancel" },
			{ text: "Discard", style: "destructive", onPress: leave },
		]);
	});
	useEffect(() => { if (saved) backOr(router); }, [router, saved]);

	const scroller = useRef<KeyboardAwareScrollViewRef>(null);
	const scrolled = useRef(0);
	const keepBelowBar = useCallback((cursor: number) => {
		if (Number.isFinite(cursor) && cursor < scrolled.current) scroller.current?.scrollTo({ y: Math.max(cursor, 0), animated: true });
	}, []);
	useFocusedInputHandler({
		onSelectionChange: ({ selection }) => {
			"worklet";
			if (selection.start.position === selection.end.position) scheduleOnRN(keepBelowBar, selection.start.y);
		},
	}, [keepBelowBar]);

	const canSave = dirty && !saving;
	const headerItems = useMemo(() => {
		if (Platform.OS === "android") {
			return (
				<PillHeaderRight>
					{readOnly ? null : (
						<HeaderPillButton label="Save" icon="checkmark" disabled={!canSave} onPress={() => submitRef.current()}>
							{saving ? <Spinner accessibilityLabel="Saving" /> : undefined}
						</HeaderPillButton>
					)}
				</PillHeaderRight>
			);
		}
		return (
			<>
				<Stack.Toolbar placement="left">
					<Stack.Toolbar.Button onPress={() => backOr(router)}>{readOnly ? "Close" : "Cancel"}</Stack.Toolbar.Button>
				</Stack.Toolbar>
				{readOnly ? null : (
					<Stack.Toolbar placement="right">
						{saving ? (
							<Stack.Toolbar.View hidesSharedBackground>
								<Spinner accessibilityLabel="Saving" />
							</Stack.Toolbar.View>
						) : (
							<Stack.Toolbar.Button disabled={!canSave} style={{ fontWeight: "600" }} onPress={() => submitRef.current()}>Save</Stack.Toolbar.Button>
						)}
					</Stack.Toolbar>
				)}
			</>
		);
	}, [canSave, readOnly, router, saving]);

	return (
		<>
			{headerItems}
			<KeyboardAwareScrollView
				ref={scroller}
				testID="orchestrator-text"
				onScroll={(event) => { scrolled.current = event.nativeEvent.contentOffset.y; }}
				scrollEventThrottle={16}
				bottomOffset={space.xxl}
				keyboardShouldPersistTaps="handled"
				keyboardDismissMode="interactive"
				contentInsetAdjustmentBehavior="never"
				scrollIndicatorInsets={{ top: barInset }}
				contentContainerStyle={[styles.page, { paddingTop: barInset + space.md, paddingBottom: insets.bottom + space.lg }]}
			>
				{readOnly ? <Text selectable style={styles.text}>{text}</Text> : (
					<TextInput
						testID="orchestrator-text-input"
						accessibilityLabel={copy.title}
						value={text}
						onChangeText={setText}
						multiline
						scrollEnabled={false}
						autoFocus={!initial}
						editable={!saving}
						placeholder={copy.placeholder}
						placeholderTextColor={t.textFaint}
						{...textSelectionColors(t)}
						style={[styles.text, styles.input]}
					/>
				)}
				{field === "objective" && initial && !readOnly ? (
					<View style={styles.clear}>
						<Button title="Clear objective" variant="danger" disabled={saving} onPress={clearObjective} />
					</View>
				) : null}
			</KeyboardAwareScrollView>
		</>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	page: { flexGrow: 1, paddingHorizontal: gutter },
	text: { fontFamily: "DMSans_400Regular", color: t.textPrimary, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight },
	input: { flexGrow: 1, padding: 0, textAlignVertical: "top" },
	clear: { paddingTop: space.xxl },
});
