import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import type { BotCharacter } from "../../../shared/orchestrator/bot-look";
import { SettingUpComposer } from "../chat/SettingUpComposer";
import { SettingUpOrchestrator } from "./SettingUpOrchestrator";

/** A new orchestrator's chat before there is a conversation to read: laid out as the chat will be, so nothing moves when it is. */
export function SettingUpPage({ name, look, character, status, headerOverlap = 0, children }: { name: string; look: string; character?: BotCharacter; status?: string; headerOverlap?: number; children?: ReactNode }) {
	return (
		<View style={[styles.page, { paddingTop: headerOverlap }]}>
			{children}
			<SettingUpOrchestrator name={name} look={look} character={character} status={status} />
			<SettingUpComposer placeholder={`Message ${name}…`} />
		</View>
	);
}

const styles = StyleSheet.create({ page: { flex: 1 } });
