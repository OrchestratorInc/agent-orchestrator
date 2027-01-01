import { Button, Form, HStack, Label, ProgressView, Section, Spacer, Text } from "@expo/ui/swift-ui";
import { accessibilityIdentifier, foregroundStyle, listRowBackground, scrollContentBackground, tint } from "@expo/ui/swift-ui/modifiers";
import { StyleSheet, View } from "react-native";
import { controlsRowTypeSize } from "./model-controls.ios";
import { ScreenHost } from "./native-host";
import { NO_REVIEWERS, type ReviewerChoiceSheetProps } from "./reviewer-choice-sheet.types";
import { ReviewerPicker } from "./reviewer-picker.ios";
import { appFont } from "./swiftUIFont";
import { secondaryForeground as secondary } from "./swiftUIStyles";
import { symbols } from "./symbols";
import { useTheme, useThemeState } from "./ThemeProvider";
import { useAnnounceAlerts } from "./useAnnounceAlerts";

export function ReviewerChoiceSheet({ alert, reviewer, loading, useDefault }: ReviewerChoiceSheetProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	useAnnounceAlerts(alert ? [alert] : []);
	const row = listRowBackground(t.bgElevated);
	return (
		<View style={styles.fill}>
			<ScreenHost style={styles.fill} colorScheme={scheme}>
				<Form modifiers={[scrollContentBackground("hidden"), controlsRowTypeSize()]}>
					{alert ? <Section><Label title={alert} systemImage={symbols.warning.ios} modifiers={[appFont("subheadline"), foregroundStyle(t.red), row]} /></Section> : null}
					{reviewer ? <Section><ReviewerPicker {...reviewer} /></Section>
						: loading ? <Section><HStack modifiers={[row]}><Text modifiers={[appFont("body")]}>Reviewer</Text><Spacer /><ProgressView /></HStack></Section>
							: alert ? null : <Section><Text modifiers={[appFont("subheadline"), secondary, row]}>{NO_REVIEWERS}</Text></Section>}
					{useDefault ? (
						<Section>
							<Button onPress={useDefault.onPress} modifiers={[tint(t.textPrimary), accessibilityIdentifier("review-default"), row]}>
								<HStack>
									<Text modifiers={[appFont("body")]}>Use default reviewer</Text>
									<Spacer />
									<Text modifiers={[appFont("body"), secondary]}>{useDefault.label}</Text>
								</HStack>
							</Button>
						</Section>
					) : null}
				</Form>
			</ScreenHost>
		</View>
	);
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
