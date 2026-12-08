import { Stack, useRouter } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { AppSymbol } from "../AppSymbol";
import { backOr } from "../backNavigation";
import { haptics } from "../haptics";
import { Spinner } from "../Spinner";
import { textSelectionColors } from "../textSelection";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { toolbarIcon } from "../toolbarIcon";
import { space } from "../tokens";
import { useGlassBarInset } from "../useHeaderOverlap";
import { useCloud } from "./CloudProvider";
import { cloudErrorMessage } from "./errors";
import { dropNewTeam, newTeamRequest } from "./newTeamHandoff";
import { peopleCount, TEAM_COPY, teamPendingText } from "./shareCopy";
import { Card, makeShareStyles, OptionRow, PeopleSearchField, PersonAvatar, Row, Section } from "./shareParts";
import { newTeamMembers, recipientKey, recipientName, shareOptions, type PersonRecipient } from "./sharePeople";
import { useShareCandidates } from "./useShareCandidates";

const MAX_NAME = 80;

/**
 * A new team, from "New team…" under the Share page's people field or on
 * Orchestrator Cloud › Teams: a name and the people in it, as the desktop's
 * New team dialog asks. Whoever makes it owns it. Made, it goes back to the
 * page that asked: the Share page puts it in place of the people picked
 * there, and Teams opens its page, where it is renamed and its people changed.
 */
export function NewTeamScreen({ orgId, requestId }: { orgId: string; requestId?: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeShareStyles);
	const router = useRouter();
	const glassInset = useGlassBarInset();
	const cloud = useCloud();
	const me = cloud.me?.user;
	// Read once: the draft is where the form starts, and the answer goes back
	// through the request held here, whatever becomes of the map's entry.
	const [request] = useState(() => newTeamRequest(requestId));
	const [name, setName] = useState(request?.draft.name ?? "");
	const [people, setPeople] = useState<PersonRecipient[]>(request?.draft.people ?? []);
	const [query, setQuery] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const settled = useRef(false);
	// Whether the page is still open: a team made after it closed goes back to
	// the Share page, but must not pop whatever is showing now.
	const open = useRef(true);
	useEffect(() => {
		open.current = true;
		return () => {
			open.current = false;
			if (!settled.current) dropNewTeam(requestId);
		};
	}, [requestId]);

	const candidates = useShareCandidates(cloud.client, orgId, query, cloud.status === "ready");
	const taken = useMemo(() => new Set(people.map(recipientKey)), [people]);
	const options = useMemo(
		() => (query.trim() ? shareOptions({ query, candidates: candidates.candidates, taken, myEmail: me?.email, peopleLabel: peopleCount, forTeam: true }) : []),
		[candidates.candidates, me?.email, query, taken],
	);
	const pending = people.filter((person) => !person.name).map((person) => person.email);
	const trimmed = name.trim();
	const canCreate = Boolean(trimmed) && !busy && cloud.status === "ready";

	const create = () => {
		if (!canCreate) return;
		setBusy(true);
		setError(undefined);
		cloud.client.createTeam(orgId, { name: trimmed, members: newTeamMembers(people, query).map((email) => ({ email })) }).then((detail) => {
			haptics.success();
			settled.current = true;
			dropNewTeam(requestId);
			request?.onCreated(detail.team);
			if (open.current) backOr(router);
		}, (failure: unknown) => {
			haptics.error();
			setBusy(false);
			setError(`${TEAM_COPY.createFailed}: ${cloudErrorMessage(failure)}`);
		});
	};

	return (
		<>
			<Stack.Screen options={{ title: TEAM_COPY.title }} />
			<Stack.Toolbar placement="right">
				{busy ? (
					<Stack.Toolbar.View hidesSharedBackground>
						<Spinner accessibilityLabel={TEAM_COPY.creating} />
					</Stack.Toolbar.View>
				) : Platform.OS === "android" ? (
					// Android draws a disabled button as an enabled one unless it is tinted down.
					<Stack.Toolbar.Button icon={toolbarIcon("checkmark")} tintColor={canCreate ? undefined : t.textTertiary} accessibilityLabel={TEAM_COPY.createLabel} disabled={!canCreate} onPress={create} />
				) : (
					<Stack.Toolbar.Button accessibilityLabel={TEAM_COPY.createLabel} disabled={!canCreate} style={{ fontWeight: "600" }} onPress={create}>{TEAM_COPY.create}</Stack.Toolbar.Button>
				)}
			</Stack.Toolbar>
			<ScrollView
				style={styles.screen}
				contentInsetAdjustmentBehavior="automatic"
				keyboardShouldPersistTaps="handled"
				contentContainerStyle={[styles.content, Platform.OS === "android" ? { paddingTop: glassInset + space.lg } : null]}
				testID="new-team"
			>
				<Section title={TEAM_COPY.name}>
					<View style={styles.field}>
						<TextInput
							value={name}
							onChangeText={(text) => {
								setName(text);
								setError(undefined);
							}}
							accessibilityLabel={TEAM_COPY.name}
							{...textSelectionColors(t)}
							autoFocus={!name}
							maxLength={MAX_NAME}
							autoCapitalize="words"
							returnKeyType="next"
							editable={!busy}
							style={styles.input}
							testID="new-team-name"
						/>
					</View>
				</Section>

				<Section title={TEAM_COPY.people}>
					<PeopleSearchField value={query} onChange={setQuery} placeholder={TEAM_COPY.addPeople} loading={candidates.loading} editable={!busy} testID="new-team-people-field" />
					{options.length ? (
						<Card>
							{options.map((option, index) => (
								<OptionRow
									key={option.key}
									option={option}
									first={index === 0}
									onPress={() => {
										// What's on its way to Cloud is already fixed: a pick now would be dropped.
										if (busy || option.blocked || option.recipient.kind !== "person") return;
										haptics.select();
										const person = option.recipient;
										setPeople((current) => (current.some((other) => recipientKey(other) === option.key) ? current : [...current, person]));
										setQuery("");
									}}
								/>
							))}
						</Card>
					) : null}
					{people.length ? (
						<Card>
							{people.map((person, index) => (
								<Row
									key={recipientKey(person)}
									first={index === 0}
									leading={<PersonAvatar account={{ name: person.name, email: person.email }} />}
									title={recipientName(person)}
									subtitle={person.name ? person.email : undefined}
									trailing={(
										<Pressable
											accessibilityRole="button"
											accessibilityLabel={`Remove ${recipientName(person)}`}
											hitSlop={8}
											disabled={busy}
											onPress={() => setPeople((current) => current.filter((other) => recipientKey(other) !== recipientKey(person)))}
											style={styles.remove}
										>
											<AppSymbol name="close" size={14} color={t.textTertiary} />
										</Pressable>
									)}
									testID="new-team-person"
								/>
							))}
						</Card>
					) : null}
					{pending.length ? <Text style={[styles.footnote, styles.inset]}>{teamPendingText(pending)}</Text> : null}
				</Section>

				{error ? <Text accessibilityRole="alert" style={[styles.error, styles.inset]}>{error}</Text> : null}
			</ScrollView>
		</>
	);
}
