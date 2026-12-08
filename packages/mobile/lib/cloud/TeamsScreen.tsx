import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useRef } from "react";
import { Platform, Pressable, ScrollView, Text, View } from "react-native";
import { AppSymbol } from "../AppSymbol";
import { haptics } from "../haptics";
import { Spinner } from "../Spinner";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { iconSize, space } from "../tokens";
import { Button, EmptyState } from "../ui";
import { useGlassBarInset } from "../useHeaderOverlap";
import { useCloud } from "./CloudProvider";
import { offerNewTeam } from "./newTeamHandoff";
import { Card, makeShareStyles, NewTeamRow, Section, TeamTile } from "./shareParts";
import { elsewhereSubtitle, roleText, teamSubtitle, TEAMS_COPY } from "./teamsModel";
import type { CloudTeam } from "./types";
import { useTeams } from "./useTeams";

/**
 * Orchestrator Cloud › Teams, as the desktop's Settings › Teams lists them:
 * the workspace's teams, each opening its own page, and New team; then the
 * teams the caller is in from other workspaces, with each one's workspace.
 * Read again
 * on every return, so a team renamed, changed or deleted on its page (or on
 * another device) shows at once.
 */
export function TeamsScreen() {
	const styles = useThemedStyles(makeShareStyles);
	const router = useRouter();
	const glassInset = useGlassBarInset();
	const cloud = useCloud();
	const orgId = cloud.status === "ready" ? cloud.org?.id : undefined;
	const { state, reload, retry } = useTeams(cloud.client, orgId);
	// A team made on New team opens once that page has gone back here.
	const openOnReturn = useRef<string | undefined>(undefined);

	const openTeam = useCallback((teamId: string, elsewhere?: { orgId: string }) => {
		router.push({ pathname: "/settings/cloud/teams/[team]", params: elsewhere ? { team: teamId, org: elsewhere.orgId } : { team: teamId } });
	}, [router]);

	useFocusEffect(useCallback(() => {
		void reload();
		const made = openOnReturn.current;
		if (made) {
			openOnReturn.current = undefined;
			openTeam(made);
		}
	}, [openTeam, reload]));

	const newTeam = () => {
		if (!orgId) return;
		haptics.select();
		const request = offerNewTeam({ people: [], name: "" }, (team) => { openOnReturn.current = team.id; });
		router.push({ pathname: "/cloud/new-team", params: { orgId, request } });
	};

	if (!orgId || state.kind === "loading") {
		return (
			<View style={styles.center}>
				<Spinner size="large" accessibilityLabel="Loading teams" />
			</View>
		);
	}
	if (state.kind === "unavailable" || state.kind === "failed") {
		const failed = state.kind === "failed";
		return (
			<View style={[styles.center, { paddingTop: glassInset }]} testID="teams-notice">
				<EmptyState
					icon={failed ? "error" : "shared"}
					title={TEAMS_COPY.title}
					message={failed ? `${TEAMS_COPY.loadFailed}\n${state.message}` : TEAMS_COPY.unavailable}
					action={failed ? <Button title={TEAMS_COPY.retry} icon="refresh" onPress={retry} /> : undefined}
				/>
			</View>
		);
	}
	if (state.teams.length === 0 && state.elsewhere.length === 0) {
		return (
			<View style={[styles.center, { paddingTop: glassInset }]} testID="teams-empty">
				<EmptyState
					icon="shared"
					title={TEAMS_COPY.emptyTitle}
					message={TEAMS_COPY.emptyBody}
					action={<Button title={TEAMS_COPY.newTeam} icon="add" onPress={newTeam} />}
				/>
			</View>
		);
	}
	return (
		<ScrollView
			style={styles.screen}
			contentInsetAdjustmentBehavior="automatic"
			contentContainerStyle={[styles.content, Platform.OS === "android" ? { paddingTop: glassInset + space.lg } : null]}
			testID="teams-list"
		>
			<Section title={TEAMS_COPY.yourTeams}>
				<Card>
					{state.teams.length === 0 ? <Text style={[styles.footnote, { paddingHorizontal: space.md, paddingVertical: space.md }]} testID="teams-none-here">{TEAMS_COPY.noneHere}</Text> : null}
					{state.teams.map((team, index) => (
						<TeamRow key={team.id} team={team} subtitle={teamSubtitle(team)} first={index === 0} onPress={() => openTeam(team.id)} />
					))}
					<NewTeamRow first={state.teams.length === 0} onPress={newTeam} testID="teams-new" />
				</Card>
			</Section>
			{state.elsewhere.length > 0 ? (
				<Section title={TEAMS_COPY.teamsYoureIn}>
					<Card>
						{state.elsewhere.map((team, index) => (
							<TeamRow
								key={team.id}
								team={team}
								subtitle={elsewhereSubtitle(team)}
								// Two lines, so a long workspace name wraps rather than hiding the team's size.
								subtitleLines={2}
								first={index === 0}
								onPress={() => openTeam(team.id, { orgId: team.orgId ?? "" })}
							/>
						))}
					</Card>
				</Section>
			) : null}
		</ScrollView>
	);
}

function TeamRow({ team, subtitle, first, onPress, subtitleLines = 1 }: { team: CloudTeam; subtitle: string; first: boolean; onPress: () => void; subtitleLines?: number }) {
	const t = useTheme();
	const styles = useThemedStyles(makeShareStyles);
	const role = roleText(team.yourRole);
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={[team.name, subtitle, role].filter(Boolean).join(", ")}
			onPress={onPress}
			android_ripple={{ color: t.bgElevated }}
			style={({ pressed }) => [styles.row, !first && styles.divided, pressed && Platform.OS === "ios" && styles.pressed]}
			testID={`teams-row-${team.id}`}
		>
			<TeamTile />
			<View style={styles.rowText}>
				<Text style={styles.rowTitle} numberOfLines={1}>{team.name}</Text>
				<Text style={styles.rowSubtitle} numberOfLines={subtitleLines}>{subtitle}</Text>
			</View>
			{role ? <Text style={styles.value}>{role}</Text> : null}
			<AppSymbol name="chevronForward" size={iconSize.sm} color={t.textTertiary} />
		</Pressable>
	);
}
