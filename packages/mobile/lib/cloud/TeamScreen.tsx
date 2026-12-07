import { Stack, useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Platform, ScrollView, Text, TextInput, View } from "react-native";
import { canRemoveTeamMember, TEAM_NAME_MAX, teamMemberEmails, teamRenameValue } from "../../../shared/teams/team-rules";
import { AppSymbol } from "../AppSymbol";
import { backOr } from "../backNavigation";
import { haptics } from "../haptics";
import { Spinner } from "../Spinner";
import { textSelectionColors } from "../textSelection";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { iconSize, space } from "../tokens";
import { Button, EmptyState } from "../ui";
import { useGlassBarInset } from "../useHeaderOverlap";
import { useCloud } from "./CloudProvider";
import { cloudErrorMessage } from "./errors";
import { peopleCount } from "./shareCopy";
import { ShareMenu } from "./ShareMenu";
import { Card, makeShareStyles, OptionRow, PeopleSearchField, PersonAvatar, Row, Section, TeamTile } from "./shareParts";
import { shareOptions } from "./sharePeople";
import { confirmBody, confirmHead, memberActionsLabel, memberName, memberSubtitle, peopleTitle, roleText, TEAMS_COPY, type TeamConfirm } from "./teamsModel";
import type { CloudTeamMember } from "./types";
import { useShareCandidates } from "./useShareCandidates";
import { useTeam, withoutMember, withTeamAnswer } from "./useTeams";

/** A long team shows this many people until asked for the rest, as the desktop's page does. */
const MEMBERS_SHOWN = 50;

/** Asks before a change, with what Cloud says people lose. Resolves true to go ahead. */
function ask(title: string, message: string, action: string): Promise<boolean> {
	return new Promise((resolve) => {
		haptics.warning();
		Alert.alert(title, message, [
			{ text: TEAMS_COPY.cancel, style: "cancel", onPress: () => resolve(false) },
			{ text: action, style: "destructive", onPress: () => resolve(true) },
		], { cancelable: true, onDismiss: () => resolve(false) });
	});
}

/**
 * A team's page, as the desktop's Settings › Teams page for one team: its
 * name, renamed in place; its people, added by name or email and removed
 * from each row's menu; and Delete team. Removing someone and deleting the
 * team first ask Cloud what people would lose, and say it. Someone who can't
 * manage the team sees it without the controls.
 */
export function TeamScreen({ teamId }: { teamId: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeShareStyles);
	const router = useRouter();
	const glassInset = useGlassBarInset();
	const cloud = useCloud();
	const orgId = cloud.status === "ready" ? cloud.org?.id : undefined;
	const { state, reload, retry, apply } = useTeam(cloud.client, orgId, teamId);
	const detail = state.kind === "ready" ? state.detail : undefined;

	const [name, setName] = useState<string>();
	const [renaming, setRenaming] = useState(false);
	const [query, setQuery] = useState("");
	const [adding, setAdding] = useState<string>();
	const [busy, setBusy] = useState<{ kind: "remove"; memberId: string } | { kind: "delete" }>();
	const [error, setError] = useState<string>();
	const [showAll, setShowAll] = useState(false);

	useFocusEffect(useCallback(() => { void reload(); }, [reload]));
	// The field follows the team's name until it's edited.
	const teamName = detail?.team.name;
	useEffect(() => {
		if (!renaming) setName(teamName);
	}, [renaming, teamName]);

	const manage = Boolean(detail?.team.canManage);
	const members = useMemo(() => detail?.members ?? [], [detail?.members]);
	const candidates = useShareCandidates(cloud.client, orgId ?? "", query, Boolean(orgId) && manage);
	const inTeam = useMemo(() => new Set([...teamMemberEmails(members)].map((email) => `email:${email}`)), [members]);
	const options = useMemo(
		() => (query.trim() ? shareOptions({ query, candidates: candidates.candidates, taken: inTeam, myEmail: cloud.me?.user.email, peopleLabel: peopleCount, forTeam: true }) : []),
		[candidates.candidates, cloud.me?.user.email, inTeam, query],
	);

	if (!orgId || state.kind === "loading") {
		return (
			<View style={styles.center}>
				<Spinner size="large" accessibilityLabel="Loading the team" />
			</View>
		);
	}
	if (state.kind === "gone" || state.kind === "failed") {
		return (
			<View style={[styles.center, { paddingTop: glassInset }]} testID="team-notice">
				<EmptyState
					icon={state.kind === "gone" ? "shared" : "error"}
					title={state.kind === "gone" ? TEAMS_COPY.teamGone : TEAMS_COPY.loadFailed}
					message={state.kind === "failed" ? state.message : undefined}
					action={state.kind === "failed" ? <Button title={TEAMS_COPY.retry} icon="refresh" onPress={retry} /> : undefined}
				/>
			</View>
		);
	}
	const team = state.detail.team;

	const rename = () => {
		const next = teamRenameValue(name ?? "", team.name);
		if (!next) {
			setRenaming(false);
			setName(team.name);
			return;
		}
		setError(undefined);
		// The new name shows at once; a failure puts the old one back and says so.
		apply((current) => ({ ...current, team: { ...current.team, name: next } }));
		setRenaming(false);
		cloud.client.renameTeam(orgId, team.id, next).then((answer) => {
			apply((current) => withTeamAnswer(current, answer));
		}, (failure: unknown) => {
			haptics.error();
			apply((current) => ({ ...current, team: { ...current.team, name: team.name } }));
			setRenaming(true);
			setName(next);
			setError(`${TEAMS_COPY.saveFailed}: ${cloudErrorMessage(failure)}`);
		});
	};

	const add = (email: string) => {
		if (adding) return;
		haptics.select();
		setAdding(email);
		setError(undefined);
		cloud.client.addTeamMembers(orgId, team.id, [{ email }]).then((answer) => {
			apply((current) => withTeamAnswer(current, answer));
			setQuery("");
		}, (failure: unknown) => {
			haptics.error();
			setError(`${TEAMS_COPY.addFailed}: ${cloudErrorMessage(failure)}`);
		}).finally(() => setAdding(undefined));
	};

	/** Checks what the change takes away, says it, and makes the change once agreed. */
	const confirmChange = async (change: TeamConfirm) => {
		if (busy) return;
		setBusy(change.kind === "remove" ? { kind: "remove", memberId: change.member.id } : { kind: "delete" });
		setError(undefined);
		try {
			let impact;
			try {
				impact = change.kind === "remove"
					? await cloud.client.teamMemberImpact(orgId, team.id, change.member.id)
					: await cloud.client.teamImpact(orgId, team.id);
			} catch (failure) {
				haptics.error();
				setError(`${TEAMS_COPY.impactFailed}: ${cloudErrorMessage(failure)}`);
				return;
			}
			const head = confirmHead(change, team.name);
			if (!(await ask(head.title, confirmBody(change, team.name, impact), head.action))) return;
			try {
				if (change.kind === "remove") {
					await cloud.client.removeTeamMember(orgId, team.id, change.member.id);
					haptics.success();
					apply((current) => withoutMember(current, change.member.id));
				} else {
					await cloud.client.deleteTeam(orgId, team.id);
					haptics.success();
					backOr(router, "/settings/cloud/teams");
				}
			} catch (failure) {
				haptics.error();
				setError(`${change.kind === "remove" ? TEAMS_COPY.removeFailed : TEAMS_COPY.deleteFailed}: ${cloudErrorMessage(failure)}`);
			}
		} finally {
			setBusy(undefined);
		}
	};

	const shown = showAll ? members : members.slice(0, MEMBERS_SHOWN);
	const hidden = members.length - shown.length;

	return (
		<>
			<Stack.Screen options={{ title: team.name }} />
			<ScrollView
				style={styles.screen}
				contentInsetAdjustmentBehavior="automatic"
				keyboardShouldPersistTaps="handled"
				contentContainerStyle={[styles.content, Platform.OS === "android" ? { paddingTop: glassInset + space.lg } : null]}
				testID="team-page"
			>
				<Section title={TEAMS_COPY.name}>
					{manage ? (
						<View style={styles.field}>
							<TeamTile />
							<TextInput
								value={name ?? ""}
								onFocus={() => setRenaming(true)}
								onChangeText={(text) => {
									setRenaming(true);
									setName(text);
									setError(undefined);
								}}
								onEndEditing={rename}
								accessibilityLabel={TEAMS_COPY.name}
								{...textSelectionColors(t)}
								maxLength={TEAM_NAME_MAX}
								autoCapitalize="words"
								returnKeyType="done"
								style={styles.input}
								testID="team-name"
							/>
						</View>
					) : (
						<Card>
							<Row first leading={<TeamTile />} title={team.name} subtitle={peopleCount(team.memberCount)} testID="team-name" />
						</Card>
					)}
				</Section>

				<Section title={peopleTitle(members.length)}>
					{manage ? (
						<PeopleSearchField value={query} onChange={setQuery} placeholder={TEAMS_COPY.addByNameOrEmail} loading={candidates.loading || Boolean(adding)} testID="team-people-field" />
					) : null}
					{options.length ? (
						<Card>
							{options.map((option, index) => (
								<OptionRow
									key={option.key}
									option={option}
									first={index === 0}
									listedLabel={TEAMS_COPY.alreadyIn}
									onPress={() => {
										if (option.blocked || option.recipient.kind !== "person") return;
										add(option.recipient.email);
									}}
								/>
							))}
						</Card>
					) : null}
					<Card>
						{shown.map((member, index) => (
							<MemberRow
								key={member.id}
								member={member}
								first={index === 0}
								removable={canRemoveTeamMember(member, members, manage)}
								removing={busy?.kind === "remove" && busy.memberId === member.id}
								onRemove={() => void confirmChange({ kind: "remove", member })}
							/>
						))}
					</Card>
					{hidden > 0 ? <Button title={`Show ${hidden} more`} variant="ghost" onPress={() => setShowAll(true)} /> : null}
				</Section>

				{error ? <Text accessibilityRole="alert" style={[styles.error, styles.inset]} testID="team-error">{error}</Text> : null}

				{manage ? (
					<View style={{ marginTop: space.lg }} testID="team-delete">
						<Button
							title={busy?.kind === "delete" ? TEAMS_COPY.checkingImpact : TEAMS_COPY.deleteTeam}
							variant="danger"
							icon="delete"
							loading={busy?.kind === "delete"}
							disabled={Boolean(busy)}
							onPress={() => void confirmChange({ kind: "delete" })}
						/>
					</View>
				) : null}
			</ScrollView>
		</>
	);
}

function MemberRow({ member, first, removable, removing, onRemove }: {
	member: CloudTeamMember;
	first: boolean;
	removable: boolean;
	removing: boolean;
	onRemove: () => void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeShareStyles);
	const name = memberName(member);
	return (
		<Row
			first={first}
			leading={<PersonAvatar account={{ name: member.name, email: member.email ?? "" }} />}
			title={member.you ? `${name} ${TEAMS_COPY.you}` : name}
			subtitle={memberSubtitle(member)}
			trailing={(
				<View style={{ flexDirection: "row", alignItems: "center" }}>
					<Text style={styles.value}>{roleText(member.role)}</Text>
					{removing ? (
						<View style={styles.more}><Spinner size="small" accessibilityLabel={TEAMS_COPY.checkingImpact} /></View>
					) : removable ? (
						<ShareMenu
							label={TEAMS_COPY.removeFromTeam}
							groups={[{ items: [{ id: "remove", title: TEAMS_COPY.removeFromTeam, destructive: true }] }]}
							onSelect={(id) => { if (id === "remove") onRemove(); }}
							accessibilityLabel={memberActionsLabel(name)}
							testID={`team-member-actions-${member.id}`}
						>
							<View style={styles.more}>
								<AppSymbol name="moreHorizontal" size={iconSize.md} color={t.textSecondary} />
							</View>
						</ShareMenu>
					) : null}
				</View>
			)}
			testID={`team-member-${member.id}`}
		/>
	);
}
