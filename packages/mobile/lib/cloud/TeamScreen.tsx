import { Stack, useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Platform, ScrollView, Text, TextInput, View } from "react-native";
import { TEAM_NAME_MAX, teamLeave, teamMemberActions, teamMemberEmails, teamRenameValue, teamRoleChoices, withTeamRole, type TeamRole } from "../../../shared/teams/team-rules";
import { AppSymbol } from "../AppSymbol";
import { backOr } from "../backNavigation";
import { haptics } from "../haptics";
import { Spinner } from "../Spinner";
import { ToastHost } from "../Toast";
import { useToast } from "../useToast";
import { textSelectionColors } from "../textSelection";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { iconSize, space } from "../tokens";
import { Button, EmptyState } from "../ui";
import { useGlassBarInset } from "../useHeaderOverlap";
import { useCloud } from "./CloudProvider";
import { defaultCap } from "../../../shared/share/share-access";
import { accessText, peopleCount, roleLabel } from "./shareCopy";
import { accessChoice, accessMenuGroups } from "./shareMenuModel";
import { ShareMenu } from "./ShareMenu";
import { Card, makeShareStyles, OptionRow, PeopleSearchField, PersonAvatar, Row, Section, TeamTile } from "./shareParts";
import { shareOptions } from "./sharePeople";
import {
	confirmBody, confirmHead, memberActionsLabel, memberName, memberSubtitle, peopleTitle, roleBlockText, roleForLabel, roleText, sharedWithTitle,
	sameShare, shareRowText, stoppedSharing, stopSharingWith, teamErrorText, TEAMS_COPY, workspaceOf, type TeamConfirm,
} from "./teamsModel";
import type { CloudShareEntry, CloudShareModeCap, CloudShareRole, CloudTeamDetail, CloudTeamImpact, CloudTeamMember } from "./types";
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
 * name, renamed in place; its people, added by name or email, each with a
 * role menu (Owner or Member) and Remove in their row's menu; Leave team for
 * someone in it; what's shared with it, each share's access changed or
 * stopped from its menu; and Delete team. Removing someone, leaving and
 * deleting first ask Cloud what people would lose, and say it. Someone who
 * can't manage the team sees it without the controls, and can still leave.
 *
 * `externalOrgId` opens a team from another workspace the caller is in (the
 * desktop's "Teams you're in"): read through the caller's own teams, with its
 * workspace named, and changed in that workspace.
 */
export function TeamScreen({ teamId, externalOrgId }: { teamId: string; externalOrgId?: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeShareStyles);
	const router = useRouter();
	const glassInset = useGlassBarInset();
	const cloud = useCloud();
	const external = Boolean(externalOrgId);
	const orgId = externalOrgId ?? (cloud.status === "ready" ? cloud.org?.id : undefined);
	const { state, reload, retry, apply } = useTeam(cloud.client, orgId, teamId, external);
	// Your standalone agents' hidden projects, so their shares read "Standalone".
	const standaloneProjects = useMemo(() => new Set((cloud.projects ?? []).filter((project) => project.standaloneAgent).map((project) => project.id)), [cloud.projects]);
	const toast = useToast();
	const detail = state.kind === "ready" ? state.detail : undefined;

	const [name, setName] = useState<string>();
	const [renaming, setRenaming] = useState(false);
	const [query, setQuery] = useState("");
	const [adding, setAdding] = useState<string>();
	const [busy, setBusy] = useState<{ kind: "remove"; memberId: string } | { kind: "leave" } | { kind: "delete" }>();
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
			setError(teamErrorText(failure, TEAMS_COPY.saveFailed));
		});
	};

	/** Shows the new role at once; a refusal puts the old one back and says why. */
	const changeRole = (member: CloudTeamMember, role: TeamRole) => {
		if (role === member.role) return;
		haptics.select();
		setError(undefined);
		apply((current) => ({ ...current, members: withTeamRole(current.members ?? [], member.id, role) }));
		cloud.client.updateTeamMember(orgId, team.id, member.id, role).then((answer) => {
			apply((current) => withTeamAnswer(current, answer));
		}, (failure: unknown) => {
			haptics.error();
			apply((current) => ({ ...current, members: withTeamRole(current.members ?? [], member.id, member.role) }));
			setError(teamErrorText(failure, TEAMS_COPY.saveFailed));
		});
	};

	const withShares = (update: (shares: CloudShareEntry[]) => CloudShareEntry[]) =>
		apply((current: CloudTeamDetail) => ({ ...current, shares: update(current.shares ?? []) }));

	/** Shows the new access at once; a refusal puts the old one back and says why. */
	const changeShare = (entry: CloudShareEntry, role: CloudShareRole, modeCap: CloudShareModeCap) => {
		haptics.select();
		setError(undefined);
		withShares((shares) => shares.map((other) => (other.grantId === entry.grantId ? { ...other, role, modeCap } : other)));
		cloud.client.updateShareEntry(orgId, entry.projectId, entry.grantId, { role, modeCap }).then((answer) => {
			if (answer?.entry) withShares((shares) => shares.map((other) => (other.grantId === entry.grantId ? { ...other, ...answer.entry } : other)));
		}, (failure: unknown) => {
			haptics.error();
			withShares((shares) => shares.map((other) => (other.grantId === entry.grantId ? entry : other)));
			setError(teamErrorText(failure, TEAMS_COPY.saveFailed));
		});
	};

	/** Stops a share with the team; it comes back where it was if Cloud refuses. */
	const stopShare = (entry: CloudShareEntry) => {
		haptics.select();
		setError(undefined);
		const index = (state.detail.shares ?? []).findIndex((other) => other.grantId === entry.grantId);
		withShares((shares) => shares.filter((other) => other.grantId !== entry.grantId));
		cloud.client.revokeShareGrant(orgId, entry.projectId, entry.grantId).then(() => {
			haptics.success();
			toast.show(stoppedSharing(entry, team.name), { tone: "success", action: { label: TEAMS_COPY.undo, run: () => restoreShare(entry, index) } });
		}, (failure: unknown) => {
			haptics.error();
			withShares((shares) => {
				if (shares.some((other) => other.grantId === entry.grantId)) return shares;
				const next = [...shares];
				next.splice(Math.min(Math.max(index, 0), next.length), 0, entry);
				return next;
			});
			setError(teamErrorText(failure, TEAMS_COPY.saveFailed));
		});
	};

	/**
	 * Undo for a stopped share: shares it with the team again with the same
	 * access. Back in the list at once; the new grant takes its place when Cloud
	 * makes it, and it leaves again if Cloud refuses.
	 */
	const restoreShare = (entry: CloudShareEntry, index: number) => {
		haptics.select();
		setError(undefined);
		withShares((shares) => {
			if (shares.some((other) => sameShare(other, entry))) return shares;
			const next = [...shares];
			next.splice(Math.min(Math.max(index, 0), next.length), 0, entry);
			return next;
		});
		cloud.client.createShareGrants(orgId, entry.projectId, {
			...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
			subjects: [{ teamId: team.id }],
			role: entry.role,
			modeCap: entry.modeCap ?? defaultCap(entry.role),
			...(entry.deniedCommands?.length ? { deniedCommands: entry.deniedCommands } : {}),
		}).then((answer) => {
			const made = answer?.entries?.find((other) => sameShare(other, entry));
			if (made) withShares((shares) => shares.map((other) => (other.grantId === entry.grantId ? { ...entry, ...made } : other)));
		}, () => {
			haptics.error();
			withShares((shares) => shares.filter((other) => other.grantId !== entry.grantId));
			setError(TEAMS_COPY.undoFailed);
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
			setError(teamErrorText(failure, TEAMS_COPY.addFailed));
		}).finally(() => setAdding(undefined));
	};

	/** Checks what the change takes away, says it, and makes the change once agreed. */
	const confirmChange = async (change: TeamConfirm) => {
		if (busy) return;
		setBusy(change.kind === "remove" ? { kind: "remove", memberId: change.member.id } : { kind: change.kind });
		setError(undefined);
		try {
			// As on the desktop, a failed check still lets the change be made, without saying what it takes.
			let impact: CloudTeamImpact | undefined;
			try {
				impact = change.kind === "remove" ? await cloud.client.teamMemberImpact(orgId, team.id, change.member.id)
					: change.kind === "leave" ? await cloud.client.leaveTeamImpact(team.id)
						: await cloud.client.teamImpact(orgId, team.id);
			} catch {
				impact = undefined;
			}
			const head = confirmHead(change, team.name);
			if (!(await ask(head.title, confirmBody(change, team.name, impact), head.action))) return;
			try {
				if (change.kind === "remove") {
					await cloud.client.removeTeamMember(orgId, team.id, change.member.id);
					haptics.success();
					apply((current) => withoutMember(current, change.member.id));
				} else {
					await (change.kind === "leave" ? cloud.client.leaveTeam(team.id) : cloud.client.deleteTeam(orgId, team.id));
					haptics.success();
					backOr(router, "/settings/cloud/teams");
				}
			} catch (failure) {
				haptics.error();
				setError(teamErrorText(failure, TEAMS_COPY.saveFailed));
			}
		} finally {
			setBusy(undefined);
		}
	};

	const leave = teamLeave(team.yourRole, members);
	const shares = state.detail.shares ?? [];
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
							<Row
								first
								leading={<TeamTile />}
								title={team.name}
								subtitle={external && team.orgName ? `${workspaceOf(team.orgName)} · ${peopleCount(team.memberCount)}` : peopleCount(team.memberCount)}
								testID="team-name"
							/>
						</Card>
					)}
					{manage && external && team.orgName ? <Text style={[styles.footnote, styles.inset]} testID="team-workspace">{workspaceOf(team.orgName)}</Text> : null}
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
								manage={manage}
								roles={teamRoleChoices(member, members)}
								actions={teamMemberActions(member, members, manage)}
								removing={busy?.kind === "remove" && busy.memberId === member.id}
								onRole={(role) => changeRole(member, role)}
								onRemove={() => void confirmChange({ kind: "remove", member })}
							/>
						))}
					</Card>
					{hidden > 0 ? <Button title={`Show ${hidden} more`} variant="ghost" onPress={() => setShowAll(true)} /> : null}
				</Section>

				<Section title={sharedWithTitle(team.name)}>
					<Card>
						{shares.length === 0 ? (
							<Text style={[styles.footnote, { paddingHorizontal: space.md, paddingVertical: space.md }]} testID="team-shares-empty">
								{manage ? TEAMS_COPY.nothingSharedManage : TEAMS_COPY.nothingShared}
							</Text>
						) : shares.map((entry, index) => (
							<ShareRow
								key={`${entry.projectId}:${entry.scope}:${entry.sessionId ?? ""}`}
								entry={entry}
								first={index === 0}
								manage={manage}
								team={team.name}
								standalone={standaloneProjects.has(entry.projectId)}
								onChange={(role, modeCap) => changeShare(entry, role, modeCap)}
								onStop={() => stopShare(entry)}
							/>
						))}
					</Card>
				</Section>

				{error ? <Text accessibilityRole="alert" style={[styles.error, styles.inset]} testID="team-error">{error}</Text> : null}

				{leave !== "none" || manage ? (
					<View style={{ marginTop: space.lg, gap: space.sm }}>
						{leave !== "none" ? (
							<View testID="team-leave">
								<Button
									title={TEAMS_COPY.leave}
									variant="secondary"
									icon="signOut"
									loading={busy?.kind === "leave"}
									disabled={Boolean(busy) || leave === "lastOwner"}
									onPress={() => void confirmChange({ kind: "leave" })}
								/>
							</View>
						) : null}
						{/* The only owner can't leave (a team needs one), so it says why. */}
						{leave === "lastOwner" ? <Text style={[styles.footnote, styles.inset]} testID="team-leave-reason">{TEAMS_COPY.leaveLastOwner}</Text> : null}
						{manage ? (
							<View testID="team-delete">
								<Button
									title={TEAMS_COPY.deleteTeam}
									variant="danger"
									icon="delete"
									loading={busy?.kind === "delete"}
									disabled={Boolean(busy)}
									onPress={() => void confirmChange({ kind: "delete" })}
								/>
							</View>
						) : null}
					</View>
				) : null}
			</ScrollView>
			<ToastHost toast={toast} />
		</>
	);
}

function ShareRow({ entry, first, manage, team, standalone, onChange, onStop }: {
	entry: CloudShareEntry;
	first: boolean;
	manage: boolean;
	team: string;
	standalone: boolean;
	onChange: (role: CloudShareRole, modeCap: CloudShareModeCap) => void;
	onStop: () => void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeShareStyles);
	const text = shareRowText(entry, standalone);
	const modeCap = entry.modeCap ?? defaultCap(entry.role);
	return (
		<Row
			first={first}
			leading={(
				<View style={styles.teamTile}>
					<AppSymbol name={entry.scope === "session" ? "chat" : "folder"} size={iconSize.sm} color={t.textSecondary} />
				</View>
			)}
			title={text.title}
			subtitle={text.subtitle}
			trailing={manage ? (
				<ShareMenu
					label={accessText(entry.role, modeCap, entry.scope)}
					groups={accessMenuGroups({ role: entry.role, modeCap, scope: entry.scope, removable: true, stopLabel: stopSharingWith(team) })}
					onSelect={(id) => {
						const choice = accessChoice(id, { role: entry.role, modeCap });
						if (choice === "stop") onStop();
						else if (choice) onChange(choice.role, choice.modeCap);
					}}
					accessibilityLabel={`Access for ${text.title}: ${accessText(entry.role, modeCap, entry.scope)}`}
					testID={`team-share-${entry.grantId}`}
				/>
			) : (
				<Text style={styles.value}>{roleLabel(entry.role, entry.scope)}</Text>
			)}
			testID={`team-share-row-${entry.grantId}`}
		/>
	);
}

function MemberRow({ member, first, manage, roles, actions, removing, onRole, onRemove }: {
	member: CloudTeamMember;
	first: boolean;
	manage: boolean;
	roles: ReturnType<typeof teamRoleChoices>;
	actions: ReturnType<typeof teamMemberActions>;
	removing: boolean;
	onRole: (role: TeamRole) => void;
	onRemove: () => void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeShareStyles);
	const name = memberName(member);
	// At most one role is blocked at a time; its reason heads the menu, as the desktop puts it under the choice.
	const blocked = roles.find((choice) => choice.reason)?.reason;
	return (
		<Row
			first={first}
			leading={<PersonAvatar account={{ name: member.name, email: member.email ?? "" }} />}
			title={member.you ? `${name} ${TEAMS_COPY.you}` : name}
			subtitle={memberSubtitle(member)}
			trailing={(
				<View style={{ flexDirection: "row", alignItems: "center" }}>
					{manage ? (
						<ShareMenu
							label={roleText(member.role) ?? ""}
							groups={[{
								...(blocked ? { title: roleBlockText(blocked) } : {}),
								items: roles.map((choice) => ({ id: `role:${choice.role}`, title: roleText(choice.role) ?? "", checked: choice.role === member.role, disabled: choice.disabled })),
							}]}
							onSelect={(id) => {
								const role = roles.find((choice) => `role:${choice.role}` === id);
								if (role && !role.disabled) onRole(role.role);
							}}
							accessibilityLabel={`${roleForLabel(name)}: ${roleText(member.role)}`}
							testID={`team-member-role-${member.id}`}
						/>
					) : (
						<Text style={styles.value}>{roleText(member.role)}</Text>
					)}
					{removing ? (
						<View style={styles.more}><Spinner size="small" accessibilityLabel={TEAMS_COPY.checkingImpact} /></View>
					) : actions.menu ? (
						<ShareMenu
							label={TEAMS_COPY.removeFromTeam}
							groups={[{ items: [{ id: "remove", title: TEAMS_COPY.removeFromTeam, destructive: true, disabled: !actions.canRemove }] }]}
							onSelect={(id) => { if (id === "remove" && actions.canRemove) onRemove(); }}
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
