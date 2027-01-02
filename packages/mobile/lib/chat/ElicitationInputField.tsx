import { Switch } from "@expo/ui";
import { useContext, useRef } from "react";
import { StyleSheet, Text, TextInput, View, type ViewInstance } from "react-native";
import { rowDividerWidth } from "../divider";
import { textSelectionColors } from "../textSelection";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles, useThemeState } from "../ThemeProvider";
import { radius, space, touchTarget, type } from "../tokens";
import { ElicitationChoiceList, ElicitationTextField, switchModifiers } from "./elicitation-native-controls";
import { humanizeInputName, inputOptions, toggleInputValue } from "./elicitationModel";
import { RevealFocusedField } from "./fieldReveal";
import type { InputProperty } from "./types";
import { InlineHost } from "../native-host";

/**
 * One field of an agent's request for input, in the control its schema calls
 * for: a switch for a yes/no, a choice list for options, a text field otherwise.
 */
export function ElicitationInputField({ name, property, required, value, onChange }: { name: string; property: InputProperty; required: boolean; value: unknown; onChange(value: unknown): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const { scheme } = useThemeState();
	const reveal = useContext(RevealFocusedField);
	const textField = useRef<ViewInstance>(null);
	const textInput = useRef<ViewInstance>(null);
	const label = `${property.title || humanizeInputName(name)}${required ? " *" : ""}`;
	if (property.type === "boolean") {
		const checked = Boolean(value);
		// The label and the switch are one control to a screen reader, as a native
		// toggle row is. The hosted switch has no label of its own on Android, so
		// it is hidden and the row answers to activate instead.
		return <View
			accessible
			accessibilityRole="switch"
			accessibilityLabel={label}
			accessibilityState={{ checked }}
			accessibilityActions={[{ name: "activate" }]}
			onAccessibilityAction={(event) => { if (event.nativeEvent.actionName === "activate") onChange(!checked); }}
			style={styles.switchRow}
		>
			<Text style={[styles.inputLabel, styles.switchLabel]}>{label}</Text>
			<View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
				{/* No tint: the switch keeps the system's colours, as Settings' does. */}
				<InlineHost matchContents colorScheme={scheme}>
					<Switch value={checked} onValueChange={onChange} modifiers={switchModifiers} />
				</InlineHost>
			</View>
		</View>;
	}
	const options = inputOptions(property);
	if (options.length) {
		const multi = property.type === "array";
		return <View style={styles.field}>
			<Text style={styles.inputEyebrow}>{label}</Text>
			{property.description ? <Text style={styles.inputQuestion}>{property.description}</Text> : null}
			<ElicitationChoiceList choices={options} multi={multi} selected={(choice) => multi ? Array.isArray(value) && value.includes(choice) : value === choice} onChange={(choice) => onChange(multi ? toggleInputValue(Array.isArray(value) ? value : [], choice) : choice)} />
		</View>;
	}
	// The label and hint come into view with the field they describe, when they
	// fit; a hint too long for the space above the keyboard gives way to the input.
	return <View ref={textField} collapsable={false} style={styles.field}>
		<Text style={styles.inputLabel}>{label}</Text>
		{property.description ? <Text style={styles.inputHint}>{property.description}</Text> : null}
		<View ref={textInput} collapsable={false}>
			{property.writeOnly ? <TextInput
				accessibilityLabel={label}
				value={typeof value === "string" ? value : ""}
				onChangeText={onChange}
				onFocus={reveal ? () => reveal(textField.current, textInput.current) : undefined}
				placeholder="Paste the secret"
				placeholderTextColor={t.textTertiary}
				{...textSelectionColors(t)}
				secureTextEntry
				autoCapitalize="none"
				autoCorrect={false}
				textContentType="none"
				autoComplete="off"
				maxLength={property.maxLength}
				style={styles.secretInput}
			/> : <ElicitationTextField label={label} value={value} numeric={property.type === "number" || property.type === "integer"} maxLength={property.maxLength} onChange={onChange} onFocus={reveal ? () => reveal(textField.current, textInput.current) : undefined} />}
		</View>
	</View>;
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		field: { gap: space.xs },
		inputEyebrow: { fontFamily: "DMSans_600SemiBold", color: t.textTertiary, fontSize: type.footnote.fontSize, fontWeight: "600" },
		inputQuestion: { fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight, fontWeight: "500" },
		inputLabel: { fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.footnote.fontSize, fontWeight: "600" },
		inputHint: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		secretInput: { fontFamily: "DMSans_400Regular", minHeight: touchTarget, paddingHorizontal: space.md, borderRadius: radius.md, borderCurve: "continuous", borderWidth: rowDividerWidth, borderColor: t.borderDefault, color: t.textPrimary, fontSize: type.subheadline.fontSize },
		switchRow: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md },
		switchLabel: { flex: 1 },
	});
