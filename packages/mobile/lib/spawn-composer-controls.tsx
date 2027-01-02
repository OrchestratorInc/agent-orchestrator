import { Button, Picker } from "@expo/ui";
import { StyleSheet, TextInput, View } from "react-native";
import { AppSymbol } from "./AppSymbol";
import { useTheme, useThemeState } from "./ThemeProvider";
import { textSelectionColors } from "./textSelection";
import { PROJECT_WORDS } from "./orchestrator/words";
import type { SpawnComposerControlsProps } from "./spawn-composer-controls.types";
import { radius, space, touchTarget } from "./tokens";
import { InlineHost } from "./native-host";

export function SpawnComposerControls({
	hosts,
	hostId,
	onSelectHost,
	projects,
	words = PROJECT_WORDS,
	projectId,
	onSelectProject,
	agents,
	harness,
	onSelectHarness,
	models,
	modelSelection,
	modelLabel,
	onSelectModel,
	approvalModes,
	approvalMode,
	onSelectApprovalMode,
	onChoosePhoto,
	onChooseFile,
	attachDisabled,
	prompt,
	onChangePrompt,
	placeholder,
	attachments,
	onSpawn,
	busy,
	disabled,
}: SpawnComposerControlsProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	return (
		<View style={styles.stack}>
			<View style={styles.destinationRow}>
				<InlineHost style={styles.destinationHost} colorScheme={scheme}>
					<Picker selectedValue={hostId ?? ""} onValueChange={onSelectHost} appearance="menu">
						{hosts.map((host) => <Picker.Item key={host.id} label={`Run on ${host.label}`} value={host.id} />)}
					</Picker>
				</InlineHost>
				<InlineHost style={styles.destinationHost} colorScheme={scheme}>
					<Picker selectedValue={projectId ?? ""} onValueChange={onSelectProject} appearance="menu">
						<Picker.Item label={`Choose ${words.one}`} value="" />
						{projects.map((project) => <Picker.Item key={project.id} label={project.label} value={project.id} />)}
					</Picker>
				</InlineHost>
				<InlineHost style={styles.destinationHost} colorScheme={scheme}>
					<Picker selectedValue={approvalMode} onValueChange={onSelectApprovalMode} appearance="menu">
						{approvalModes.map((mode) => <Picker.Item key={mode.id} label={mode.label} value={mode.id} />)}
					</Picker>
				</InlineHost>
			</View>
			{attachments}
			<TextInput accessibilityLabel="Task prompt" value={prompt} onChangeText={onChangePrompt} placeholder={placeholder} {...textSelectionColors(t)} multiline style={styles.prompt} />
			<View style={styles.rail}>
				{/* The universal Button takes no accessibility label, so each glyph
				    carries its button's name. */}
				{attachDisabled ? null : <>
					<InlineHost style={styles.iconHost} colorScheme={scheme}>
						<Button variant="text" onPress={onChoosePhoto} style={styles.iconButton}>
							<AppSymbol name="photo" accessibilityLabel="Choose photo" />
						</Button>
					</InlineHost>
					<InlineHost style={styles.iconHost} colorScheme={scheme}>
						<Button variant="text" onPress={onChooseFile} style={styles.iconButton}>
							<AppSymbol name="attach" accessibilityLabel="Choose file" />
						</Button>
					</InlineHost>
				</>}
				<InlineHost style={styles.menuHost} colorScheme={scheme}>
					<Picker selectedValue={harness} onValueChange={onSelectHarness} appearance="menu">
						{agents.map((agent) => <Picker.Item key={agent.id} label={agent.label} value={agent.id} />)}
					</Picker>
				</InlineHost>
				<InlineHost style={styles.menuHost} colorScheme={scheme}>
					<Picker selectedValue={modelSelection} onValueChange={onSelectModel} appearance="menu">
						<Picker.Item label={modelLabel} value="__auto__" />
						{models.map((model) => <Picker.Item key={model.id} label={model.label} value={model.id} />)}
					</Picker>
				</InlineHost>
			</View>
			<InlineHost style={styles.spawnHost} colorScheme={scheme}>
				<Button label={busy ? "Starting…" : "Start task"} variant="filled" onPress={() => onSpawn(prompt)} disabled={disabled} style={styles.spawnButton} />
			</InlineHost>
		</View>
	);
}

// Every control is a full touch target tall; the rows take their height from it.
const styles = StyleSheet.create({
	stack: { gap: space.xs },
	prompt: { minHeight: touchTarget * 2 },
	destinationRow: { flexDirection: "row", alignItems: "center", gap: space.xs },
	destinationHost: { flex: 1, minWidth: 0, height: touchTarget },
	rail: { flexDirection: "row", alignItems: "center", gap: space.xs },
	iconHost: { width: touchTarget, height: touchTarget },
	iconButton: { width: touchTarget, height: touchTarget, borderRadius: radius.xl },
	menuHost: { flex: 1, minWidth: 0, height: touchTarget },
	spawnHost: { width: "100%", height: touchTarget },
	spawnButton: { width: "100%" as const, height: touchTarget, borderRadius: radius.lg },
});
