import { useMemo } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { Pressable } from "react-native-gesture-handler";
import { AccountUsageAvatar } from "./AccountUsageAvatar";
import { accountUsageAccessibilityLabel, agentAccountLabel, agentAccountOptions, oneRowPerLogin, type AgentAccount } from "./agentAccounts";
import type { AgentLogin, AgentLogins } from "./agentLogins";
import { AppSymbol } from "./AppSymbol";
import { haptics } from "./haptics";
import type { PickerOption } from "./NativePickerList";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { iconSize, radius, space, stateOpacity, type } from "./tokens";

/** The accounts the model picker offers for one agent. */
export type WheelAccounts = {
	/** The agent they run: the picker offers them only while it shows this one. */
	agent: string;
	options: readonly PickerOption[];
	/** The account in force; undefined while the machine has not said. */
	current?: AgentAccount;
	currentLabel?: string;
	onPick: (id: string) => void;
	/** The list came up: a chance to read usage again. */
	onOpen?: () => void;
};

/** Who the agents the picker shows without `WheelAccounts` of their own are signed in as. */
export type WheelLogins = {
	of: (agent: string) => WheelAccounts | undefined;
	/** The picker came up. */
	read: () => void;
};

const ROW_AVATAR = 32;

/** Undefined for an agent with no signed-in account. */
export function wheelAccounts({ agent, accounts, selected, onPick, onOpen }: {
	agent: string;
	accounts: readonly AgentAccount[];
	selected?: string;
	onPick: (id: string) => void;
	onOpen?: () => void;
}): WheelAccounts | undefined {
	const peers = oneRowPerLogin(accounts, selected);
	if (peers.length < 2 && !peers[0]?.signedIn) return undefined;
	const current = peers.find((account) => account.id === selected);
	return {
		agent,
		options: agentAccountOptions(accounts, selected, (account) => <AccountUsageAvatar account={account} size={ROW_AVATAR} />),
		current,
		currentLabel: current ? agentAccountLabel(current, peers) : undefined,
		onPick,
		onOpen,
	};
}

export function agentLoginOption({ account, title, detail }: AgentLogin, avatar: number): PickerOption {
	return { id: account.id, title, detail, mark: <AccountUsageAvatar account={account} size={avatar} /> };
}

const nothingToPick = () => undefined;

/** Several accounts are offered only on the agent in use: picking one there says what it is for. */
export function wheelLogins({ accountsOf, loginOf, read }: AgentLogins): WheelLogins {
	const shared = { onPick: nothingToPick, onOpen: () => read(true) };
	return {
		read: () => read(),
		of: (agent) => {
			const login = loginOf(agent);
			if (login) return { agent, options: [agentLoginOption(login, ROW_AVATAR)], current: login.account, currentLabel: login.title, ...shared };
			const [only, ...others] = oneRowPerLogin(accountsOf(agent));
			return only && !others.length ? wheelAccounts({ agent, accounts: [only], selected: only.id, ...shared }) : undefined;
		},
	};
}

/** The account in force beside the picker's search; a tap swaps the models for the accounts. */
export function WheelAccountButton({ accounts, size, expanded, onPress }: { accounts: WheelAccounts; size: number; expanded: boolean; onPress: () => void }) {
	const styles = useThemedStyles(makeStyles);
	return (
		<Pressable
			onPress={() => { haptics.select(); onPress(); }}
			accessibilityRole="button"
			accessibilityState={{ expanded }}
			accessibilityLabel={accountUsageAccessibilityLabel(accounts.currentLabel, accounts.current)}
			testID="model-wheel-account"
			style={({ pressed }) => [styles.button, { width: size, height: size }, expanded && styles.buttonOn, pressed && styles.pressed]}
		>
			<AccountUsageAvatar account={accounts.current} size={size - BUTTON_INSET * 2} />
		</Pressable>
	);
}

/** The accounts in the model list's place. */
export function WheelAccountList({ accounts, height, onPick }: { accounts: WheelAccounts; height: number; onPick: (id: string) => void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const frame = useMemo(() => ({ height, flexGrow: 0 }), [height]);
	return (
		<ScrollView
			style={frame}
			// The list sits over a focused composer: a tap on it must not drop the keyboard.
			keyboardShouldPersistTaps="always"
			accessibilityRole="radiogroup"
			accessibilityLabel="Account"
			testID="model-wheel-accounts"
		>
			{accounts.options.map((option) => {
				const on = option.id === accounts.current?.id;
				const disabled = Boolean(option.disabled);
				return (
					<Pressable
						key={option.id}
						disabled={disabled}
						onPress={() => { if (disabled) return; haptics.select(); onPick(option.id); }}
						accessibilityRole="radio"
						accessibilityState={{ checked: on, disabled }}
						accessibilityLabel={[option.title, option.detail].filter(Boolean).join(", ")}
						testID={`model-wheel-account-${option.id}`}
						style={({ pressed }) => [styles.row, on ? styles.rowOn : pressed && styles.rowPressed, disabled && styles.rowOff]}
					>
						{option.mark}
						<View style={styles.words}>
							<Text numberOfLines={1} style={styles.title}>{option.title}</Text>
							{option.detail ? <Text numberOfLines={1} style={[styles.detail, option.warn && styles.warn]}>{option.detail}</Text> : null}
						</View>
						{on ? <AppSymbol name={{ ios: "checkmark", android: "check" }} size={iconSize.md} color={t.textPrimary} /> : null}
					</Pressable>
				);
			})}
		</ScrollView>
	);
}

const ACCOUNT_ROW = 62;
const BUTTON_INSET = 3;

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		button: { alignItems: "center", justifyContent: "center", borderRadius: radius.pill },
		buttonOn: { backgroundColor: t.accentPressed },
		pressed: { opacity: stateOpacity.pressed },
		row: {
			minHeight: ACCOUNT_ROW,
			flexDirection: "row",
			alignItems: "center",
			gap: space.md,
			paddingVertical: space.sm,
			paddingHorizontal: space.md,
			borderRadius: radius.lg,
			borderCurve: "continuous",
		},
		rowOn: { backgroundColor: t.bgElevated },
		rowPressed: { backgroundColor: t.bgSubtle },
		rowOff: { opacity: stateOpacity.disabled },
		words: { flex: 1, gap: space.hair },
		title: { ...type.callout, color: t.textPrimary },
		detail: { ...type.footnote, color: t.textSecondary },
		warn: { color: t.amber },
	});
