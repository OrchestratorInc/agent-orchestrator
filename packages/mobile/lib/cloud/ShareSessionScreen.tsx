import { useIsFocused } from "expo-router/react-navigation";
import { Stack, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Platform, Pressable, ScrollView, Share, Text, View } from "react-native";
import {
	actualLinkCap,
	DEFAULT_EXPIRY,
	isPersonalWorkspace,
	isTrustedLink,
	widensToWrite,
	workspaceDisplayName,
	type ShareExpiry,
	type ShareModeCap,
	type ShareRole,
} from "../../../shared/share/share-access";
import { AppSymbol } from "../AppSymbol";
import { haptics } from "../haptics";
import { retryDetail } from "../retryDetail";
import { LoadingState } from "../LoadingState";
import { Spinner } from "../Spinner";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { space } from "../tokens";
import { Button } from "../ui";
import { useForeground } from "../useForeground";
import { useGlassBarInset } from "../useHeaderOverlap";
import { useCloud } from "./CloudProvider";
import { cloudErrorMessage } from "./errors";
import {
	accessText,
	anyoneSentence,
	capLabel,
	changeLinksText,
	EXPIRY_OPTIONS,
	expiryText,
	joinedText,
	moreLinksText,
	offLinksText,
	peopleCount,
	projectRoleLabel,
	removeJoinedLabel,
	restrictedSentence,
	roleLabel,
	SHARE_COPY,
	subjectName,
	turnedOffText,
	linkErrorMessage,
} from "./shareCopy";
import { ShareMenu } from "./ShareMenu";
import { accessChoice, accessMenuGroups } from "./shareMenuModel";
import { offerNewTeam } from "./newTeamHandoff";
import { newTeamDraft, recipientKey, recipientName, shareOptions, takenKeys, withNewTeam, type ShareOption, type ShareRecipient } from "./sharePeople";
import type { CloudShareEntry, CloudShareLink } from "./types";
import { useShareCandidates } from "./useShareCandidates";
import { Card, makeShareStyles as makeStyles, NewTeamRow, OptionRow, PeopleSearchField, PersonAvatar, Row, Section, TeamTile } from "./shareParts";
import { entryCap, isPendingEntry, useSessionSharing } from "./useSessionSharing";

const LINK_CAPS: readonly ShareModeCap[] = ["read-only", "standard"];
const ALL_CAPS: readonly ShareModeCap[] = ["read-only", "standard", "trusted"];

/** Opens the system share sheet with a link: iOS shares a URL as a link, Android's sheet takes it as text. */
function openShareSheet(url: string, title: string) {
	void Share.share(Platform.OS === "ios" ? { url } : { message: url, title }).catch((cause: unknown) => {
		haptics.error();
		Alert.alert("Couldn't open the share sheet", cloudErrorMessage(cause));
	});
}

const keepJoinedText = (count: number) => (count > 1 ? SHARE_COPY.confirm.keepJoinedSeveral : SHARE_COPY.confirm.keepJoined);

type Confirm = { title: string; message: string; action: string; destructive?: boolean; removeJoined?: number; several?: boolean };

/**
 * Asks before a change it can't undo, as the desktop's link confirmation does.
 * Resolves to undefined when cancelled, or whether to also remove the people
 * who joined by the links it ends (offered only when some did and Cloud can).
 */
function confirm({ title, message, action, destructive = false, removeJoined, several = false }: Confirm): Promise<{ removeJoined: boolean } | undefined> {
	return new Promise((resolve) => {
		haptics.warning();
		Alert.alert(title, message, [
			{ text: SHARE_COPY.cancel, style: "cancel", onPress: () => resolve(undefined) },
			{ text: action, style: destructive ? "destructive" : "default", onPress: () => resolve({ removeJoined: false }) },
			...(removeJoined ? [{ text: removeJoinedLabel(removeJoined, several), style: "destructive" as const, onPress: () => resolve({ removeJoined: true }) }] : []),
		], { cancelable: true, onDismiss: () => resolve(undefined) });
	});
}

type ShareSessionProps = { orgId: string; projectId: string; sessionId: string; sessionTitle?: string };

/**
 * Share a Cloud session of one's own, as the desktop's Share session dialog:
 * people and teams on top (search, pick, choose what they can do), then who
 * has access, each with a menu to change or remove it, then General access,
 * the session's link: who it lets in, Share link, and its links. Opened from
 * the session's ⋯ menu; only a session of the person's own organization,
 * where Cloud offers sharing, gets here.
 */
export function ShareSessionScreen(props: ShareSessionProps) {
	const cloud = useCloud();
	const focused = useIsFocused();
	const foreground = useForeground();
	const active = focused && foreground;
	const owner = JSON.stringify([cloud.client.baseUrl, cloud.account?.id, cloud.me?.user.id, props.orgId, props.projectId, props.sessionId]);
	const [denied, setDenied] = useState<string>();
	const onDenied = useCallback(() => setDenied(owner), [owner]);
	useEffect(() => { if (!active || denied !== owner) setDenied(undefined); }, [active, denied, owner]);
	const styles = useThemedStyles(makeStyles);
	if (cloud.status === "loading" || cloud.status === "connecting") return <View style={styles.center}><LoadingState label="Loading sharing settings" /></View>;
	if (cloud.status !== "ready" || !cloud.me || !cloud.account || cloud.org?.id !== props.orgId) {
		return <View style={styles.center}><Text accessibilityRole="alert" style={styles.error}>{cloud.error || SHARE_COPY.errors.load}</Text></View>;
	}
	if (denied === owner) {
		return <View style={styles.center}><LoadFailed text={SHARE_COPY.errors.load} onRetry={() => setDenied(undefined)} retrying={false} testID="share-access-failed" /></View>;
	}
	return <ShareSessionForm key={owner} {...props} active={active} onDenied={onDenied} />;
}

function ShareSessionForm({ orgId, projectId, sessionId, sessionTitle, active, onDenied }: ShareSessionProps & { active: boolean; onDenied: () => void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const router = useRouter();
	const glassInset = useGlassBarInset();
	const cloud = useCloud();
	const me = cloud.me?.user;
	const workspace = cloud.me?.organizations.find((item) => item.id === orgId);
	const solo = isPersonalWorkspace(workspace);
	const sharing = useSessionSharing({ client: cloud.client, orgId, projectId, sessionId, userId: me?.id ?? "", accountId: cloud.account?.id, active, onDenied });
	const people = sharing.access !== null;

	const [query, setQuery] = useState("");
	const [staged, setStaged] = useState<ShareRecipient[]>([]);
	const [stagedAccess, setStagedAccess] = useState<{ role: ShareRole; modeCap: ShareModeCap }>({ role: "viewer", modeCap: "read-only" });
	const [peopleError, setPeopleError] = useState<string>();
	const [linkNotice, setLinkNotice] = useState<{ text: string; error?: boolean }>();
	const [expiry, setExpiry] = useState<ShareExpiry>(DEFAULT_EXPIRY);
	const candidates = useShareCandidates(cloud.client, orgId, query, active && people);
	const taken = useMemo(() => takenKeys({ entries: sharing.entries, staged, owner: sharing.access?.owner }), [sharing.access?.owner, sharing.entries, staged]);
	const options = useMemo(
		() => (query.trim() ? shareOptions({ query, candidates: candidates.candidates, taken, myEmail: me?.email, peopleLabel: peopleCount }) : []),
		[candidates.candidates, me?.email, query, taken],
	);

	const pick = (option: ShareOption) => {
		// While picks are on their way to Cloud, a new one would take their access if they came back refused.
		if (option.blocked || sharing.sharing) return;
		haptics.select();
		setStaged((current) => (current.some((other) => recipientKey(other) === option.key) ? current : [...current, option.recipient]));
		setQuery("");
		setPeopleError(undefined);
	};
	/** Makes a team of the people picked, on its own page; the team then stands in for them here. */
	const startNewTeam = () => {
		if (sharing.sharing) return;
		haptics.select();
		const request = offerNewTeam(newTeamDraft(staged, query), (team) => {
			setStaged((current) => withNewTeam(current, team));
			setPeopleError(undefined);
		});
		setQuery("");
		router.push({ pathname: "/cloud/new-team", params: { orgId, request } });
	};
	const cancelStaging = () => {
		setStaged([]);
		setStagedAccess({ role: "viewer", modeCap: "read-only" });
		setPeopleError(undefined);
	};
	const submit = () => {
		if (!sharing.isCurrent()) return;
		const recipients = staged;
		const access = stagedAccess;
		cancelStaging();
		void sharing.share(recipients, access.role, access.modeCap).then(
			() => haptics.success(),
			(error: unknown) => {
				haptics.error();
				// The picks come back with the access they were given, under the error.
				setStaged((current) => [...recipients.filter((recipient) => !current.some((other) => recipientKey(other) === recipientKey(recipient))), ...current]);
				setStagedAccess(access);
				setPeopleError(`${SHARE_COPY.errors.share}: ${cloudErrorMessage(error)}`);
			},
		);
	};
	const changeEntry = (entry: CloudShareEntry, id: string) => {
		if (!sharing.isCurrent()) return;
		const choice = accessChoice(id, { role: entry.role, modeCap: entryCap(entry) });
		if (!choice) return;
		setPeopleError(undefined);
		if (choice === "stop") {
			void sharing.stop(entry).then(() => haptics.success(), (error: unknown) => {
				haptics.error();
				setPeopleError(`${SHARE_COPY.errors.remove}: ${cloudErrorMessage(error)}`);
			});
			return;
		}
		haptics.select();
		void sharing.update(entry, choice.role, choice.modeCap).catch((error: unknown) => {
			haptics.error();
			setPeopleError(`${SHARE_COPY.errors.change}: ${cloudErrorMessage(error)}`);
		});
	};

	// ---- General access -------------------------------------------------------

	const link = sharing.broadest;
	const ask = async (options: Confirm) => {
		if (!sharing.isCurrent()) return;
		const answer = await confirm(options);
		return sharing.isCurrent() ? answer : undefined;
	};
	const shareUrl = (url: string) => {
		if (sharing.isCurrent()) openShareSheet(url, sessionTitle ?? SHARE_COPY.title);
	};
	const linkFailed = (error: unknown) => {
		if (!sharing.isCurrent()) return;
		haptics.error();
		setLinkNotice({ text: linkErrorMessage(error), error: true });
	};
	/** Reads the links again first, so a confirmation counts whoever joined since the page opened. */
	const joinedNow = async (target?: CloudShareLink): Promise<number> => {
		const fresh = await sharing.refreshLinks();
		if (!sharing.canRemoveJoined && !fresh?.some((other) => typeof other.joinedCount === "number")) return 0;
		const live = (fresh ?? sharing.links).filter((other) => other.status === "active" && other.sessionId === sessionId);
		const counted = target ? live.filter((other) => other.id === target.id) : live;
		return counted.reduce((sum, other) => sum + (other.joinedCount ?? 0), 0);
	};
	const turnOn = () => {
		setLinkNotice(undefined);
		void sharing.turnOn(expiry).then(() => haptics.success(), linkFailed);
	};
	const turnOff = async () => {
		const count = sharing.links.length;
		const joined = await joinedNow();
		const answer = await ask({
			title: SHARE_COPY.confirm.offTitle,
			message: [offLinksText(count), joined > 0 ? keepJoinedText(count) : ""].filter(Boolean).join(" "),
			action: SHARE_COPY.confirm.offAction,
			destructive: true,
			removeJoined: joined,
			several: count > 1,
		});
		if (!answer) return;
		setLinkNotice(undefined);
		void sharing.turnOff(answer.removeJoined).then((removed) => {
			haptics.success();
			setLinkNotice({ text: turnedOffText(count, answer.removeJoined ? removed : undefined) });
		}, linkFailed);
	};
	/** A link keeps the access it was made with: a change makes a new one and ends the old, after asking. */
	const changeLink = async (next: { role: ShareRole; modeCap: ShareModeCap }, share = false) => {
		const joined = await joinedNow();
		const widening = widensToWrite(link, next);
		const answer = await ask({
			title: widening ? SHARE_COPY.confirm.writeTitle : SHARE_COPY.confirm.changeTitle,
			message: [widening ? SHARE_COPY.confirm.writeSession : "", changeLinksText(sharing.links.length), joined > 0 ? keepJoinedText(sharing.links.length) : ""].filter(Boolean).join("\n\n"),
			action: widening ? SHARE_COPY.confirm.writeAction : SHARE_COPY.confirm.changeAction,
			removeJoined: joined,
			several: sharing.links.length > 1,
		});
		if (!answer) return;
		setLinkNotice(undefined);
		void sharing.replace(next.role, next.modeCap, answer.removeJoined).then((url) => {
			haptics.success();
			if (share) shareUrl(url);
		}, (error: unknown) => {
			linkFailed(error);
			// The new link exists even when an old one couldn't be turned off; it can still be shared.
			if (share && error instanceof Error && "url" in error && typeof error.url === "string") shareUrl(error.url);
		});
	};
	const shareLink = async () => {
		if (!sharing.isCurrent() || sharing.linkBusy) return;
		setLinkNotice(undefined);
		if (sharing.copyMode === "ready" && sharing.url) {
			shareUrl(sharing.url);
			return;
		}
		if (sharing.copyMode === "replace") {
			const joined = await joinedNow();
			const answer = await ask({ title: SHARE_COPY.confirm.trustedTitle, message: SHARE_COPY.confirm.trustedCopy, action: SHARE_COPY.confirm.changeAction, removeJoined: joined, several: sharing.links.length > 1 });
			if (!answer) return;
			void sharing.replace("editor", "standard", answer.removeJoined).then(shareUrl, linkFailed);
			return;
		}
		if (sharing.copyMode !== "new") return;
		// Another link that can write asks first, as turning writing on does.
		if (link?.role === "editor") {
			const answer = await ask({ title: SHARE_COPY.confirm.writeTitle, message: `${SHARE_COPY.confirm.writeSession}\n\n${SHARE_COPY.newLinkHint}`, action: SHARE_COPY.shareNewLink });
			if (!answer) return;
		}
		void sharing.copyNew().then(shareUrl, linkFailed);
	};
	const revokeLink = async (target: CloudShareLink) => {
		const joined = await joinedNow(target);
		if (!sharing.isCurrent()) return;
		// A link nobody joined by stops at once, as on the desktop; otherwise the owner chooses about them.
		if (joined > 0) {
			const answer = await ask({
				title: SHARE_COPY.confirm.revokeTitle,
				message: `${SHARE_COPY.confirm.revokeLink} ${SHARE_COPY.confirm.keepJoined}`,
				action: SHARE_COPY.revoke,
				destructive: true,
				removeJoined: joined,
			});
			if (!answer) return;
			void sharing.revoke(target, answer.removeJoined).then(() => haptics.success(), linkFailed);
			return;
		}
		void sharing.revoke(target, false).then(() => haptics.success(), linkFailed);
	};

	const loading = sharing.accessLoading && sharing.linksLoading;
	const header = <Stack.Screen options={{ title: SHARE_COPY.title }} />;
	if (loading) return <>{header}<View style={styles.center}><LoadingState label="Loading sharing settings" /></View></>;

	const workspaceName = workspaceDisplayName(workspace?.displayName);
	const others = sharing.links.length - 1;
	const sentence = link ? anyoneSentence(link.role) : restrictedSentence({ workspaceKnown: Boolean(workspace), solo, people });
	const viaProject = !link && sharing.projectLinks.length > 0;
	const linkCaps = isTrustedLink(link) ? ALL_CAPS : LINK_CAPS;
	const busy = sharing.linkBusy;

	return (
		<>
			{header}
			<ScrollView
				style={styles.screen}
				contentInsetAdjustmentBehavior="automatic"
				keyboardShouldPersistTaps="handled"
				contentContainerStyle={[styles.content, Platform.OS === "android" ? { paddingTop: glassInset + space.lg } : null]}
				testID="share-session"
			>
				{sharing.accessError && sharing.access === undefined ? (
					<LoadFailed text={`${SHARE_COPY.errors.load} ${cloudErrorMessage(sharing.accessError)}`} onRetry={sharing.refresh} retrying={sharing.accessLoading} testID="share-access-failed" />
				) : null}

				{people ? (
					<PeopleSearchField value={query} onChange={setQuery} placeholder={SHARE_COPY.addPlaceholder} loading={candidates.loading} editable={!sharing.sharing} testID="share-people-field" />
				) : null}

				{query.trim() ? (
					<Card>
						{options.map((option, index) => (
							<OptionRow key={option.key} option={option} first={index === 0} onPress={() => pick(option)} />
						))}
						<NewTeamRow first={!options.length} onPress={startNewTeam} />
					</Card>
				) : null}
				{query.trim() && !options.length && !candidates.loading && candidates.query === query.trim() ? (
					<Text style={[styles.footnote, styles.inset]}>{SHARE_COPY.noMatches}</Text>
				) : null}

				{staged.length ? (
					<Card>
						{staged.map((recipient, index) => (
							<Row
								key={recipientKey(recipient)}
								first={index === 0}
								leading={recipient.kind === "team" ? <TeamTile /> : <PersonAvatar account={{ name: recipient.name, email: recipient.email }} />}
								title={recipientName(recipient)}
								subtitle={recipient.kind === "team" ? peopleCount(recipient.memberCount) : recipient.name ? recipient.email : undefined}
								trailing={(
									<Pressable
										accessibilityRole="button"
										accessibilityLabel={`Don't add ${recipientName(recipient)}`}
										hitSlop={8}
										onPress={() => setStaged((current) => current.filter((other) => recipientKey(other) !== recipientKey(recipient)))}
										style={styles.remove}
									>
										<AppSymbol name="close" size={14} color={t.textTertiary} />
									</Pressable>
								)}
							/>
						))}
						<View style={styles.stagedFooter}>
							<ShareMenu
								label={accessText(stagedAccess.role, stagedAccess.modeCap)}
								groups={accessMenuGroups(stagedAccess)}
								onSelect={(id) => {
									const choice = accessChoice(id, stagedAccess);
									if (choice && choice !== "stop") setStagedAccess(choice);
								}}
								accessibilityLabel={`Access for the people you're adding: ${accessText(stagedAccess.role, stagedAccess.modeCap)}`}
								testID="share-staged-access"
							/>
							<Text style={styles.footnote}>{SHARE_COPY.inAppNotice}</Text>
							<View style={styles.actions}>
								<Button title={SHARE_COPY.cancel} variant="ghost" onPress={cancelStaging} />
								<Button title={sharing.sharing ? SHARE_COPY.sharing : SHARE_COPY.share} onPress={submit} disabled={sharing.sharing} />
							</View>
						</View>
					</Card>
				) : null}
				{peopleError ? <Text accessibilityRole="alert" style={[styles.error, styles.inset]}>{peopleError}</Text> : null}

				{people && sharing.access !== undefined ? (
					<Section title={SHARE_COPY.peopleWithAccess}>
						<Card>
							{sharing.access?.owner ? (
								<Row
									first
									leading={<PersonAvatar account={{ name: sharing.access.owner.name, email: sharing.access.owner.email ?? "" }} />}
									title={`${sharing.access.owner.name || sharing.access.owner.email || ""}${sharing.access.owner.email && sharing.access.owner.email.toLowerCase() === me?.email.toLowerCase() ? ` ${SHARE_COPY.you}` : ""}`}
									subtitle={sharing.access.owner.name ? sharing.access.owner.email : undefined}
									trailing={<Text style={styles.value}>{SHARE_COPY.owner}</Text>}
								/>
							) : null}
							{solo ? null : (
								<Row
									first={!sharing.access?.owner}
									leading={<TeamTile />}
									title={SHARE_COPY.workspaceEveryone}
									subtitle={workspaceName}
									trailing={<Text style={styles.value}>{SHARE_COPY.fullAccess}</Text>}
								/>
							)}
							{sharing.entries.map((entry, index) => (
								<EntryRow key={`${entry.scope}:${entry.grantId}`} entry={entry} first={index === 0 && solo && !sharing.access?.owner} onSelect={(id) => changeEntry(entry, id)} />
							))}
						</Card>
					</Section>
				) : null}

				<Section title={SHARE_COPY.generalAccess}>
					{/* Until the links are read, whether anyone with a link can open it isn't known: never say Restricted then. */}
					{!sharing.linksKnown && sharing.linksError ? (
						<LoadFailed text={`${SHARE_COPY.errors.loadLinks} ${cloudErrorMessage(sharing.linksError)}`} onRetry={sharing.refresh} retrying={sharing.linksLoading} testID="share-links-failed" />
					) : (<>
						<Card>
							<View style={[styles.general, busy && styles.busy]} accessibilityState={{ busy }}>
								<View style={styles.generalIcon}>
									<AppSymbol name={link ? "globe" : { ios: "lock", android: "lock" }} size={16} color={t.textSecondary} />
								</View>
								<View style={styles.generalBody}>
									<View style={styles.generalTop}>
										<ShareMenu
											label={link ? SHARE_COPY.anyone : SHARE_COPY.restricted}
											emphasized
											disabled={busy}
											groups={[{ items: [
												{ id: "restricted", title: SHARE_COPY.restricted, checked: !link },
												{ id: "anyone", title: SHARE_COPY.anyone, checked: Boolean(link) },
											] }]}
											onSelect={(id) => {
												if (id === "restricted" && link) void turnOff();
												else if (id === "anyone" && !link) turnOn();
											}}
											accessibilityLabel={`General access: ${link ? SHARE_COPY.anyone : SHARE_COPY.restricted}`}
											testID="share-general-access"
										/>
										{link ? (
											<ShareMenu
												label={accessText(link.role, actualLinkCap(link.role, link.modeCap))}
												disabled={busy}
												groups={accessMenuGroups({ role: link.role, modeCap: actualLinkCap(link.role, link.modeCap), caps: linkCaps })}
												onSelect={(id) => {
													const choice = accessChoice(id, { role: link.role, modeCap: actualLinkCap(link.role, link.modeCap) }, linkCaps);
													if (choice && choice !== "stop") void changeLink(choice);
												}}
												accessibilityLabel={`What the link lets people do: ${accessText(link.role, actualLinkCap(link.role, link.modeCap))}`}
												testID="share-link-access"
											/>
										) : null}
									</View>
									<Text style={styles.footnote}>{viaProject ? `${sentence} ${SHARE_COPY.projectLinkToo}` : sentence}</Text>
									{link ? (
										<Text style={styles.meta}>{[expiryText(link.expiresAt), others > 0 ? moreLinksText(others) : ""].filter(Boolean).join(" · ")}</Text>
									) : null}
								</View>
								{busy ? <Spinner size="small" /> : null}
							</View>
						</Card>
						{linkNotice ? <Text accessibilityRole={linkNotice.error ? "alert" : "text"} style={[linkNotice.error ? styles.error : styles.footnote, styles.inset]}>{linkNotice.text}</Text> : null}
						{link ? (
							<Button
								title={sharing.copyMode === "ready" ? SHARE_COPY.shareLink : SHARE_COPY.shareNewLink}
								icon="share"
								onPress={() => void shareLink()}
								disabled={busy}
								style={styles.shareButton}
							/>
						) : null}
						{link && sharing.copyMode === "new" ? <Text style={[styles.footnote, styles.inset]}>{SHARE_COPY.newLinkHint}</Text> : null}
						{link && sharing.copyMode === "replace" ? <Text style={[styles.footnote, styles.inset]}>{SHARE_COPY.replaceTrustedHint}</Text> : null}
					</>)}
				</Section>

				<Section title={SHARE_COPY.links}>
					<Card>
						<Row
							first
							title={SHARE_COPY.newLinksExpire}
							trailing={(
								<ShareMenu
									label={EXPIRY_OPTIONS.find((option) => option.value === expiry)?.label ?? ""}
									groups={[{ items: EXPIRY_OPTIONS.map((option) => ({ id: option.value, title: option.label, checked: option.value === expiry })) }]}
									onSelect={(id) => setExpiry(id as ShareExpiry)}
									accessibilityLabel={`New links expire: ${EXPIRY_OPTIONS.find((option) => option.value === expiry)?.label ?? ""}`}
									testID="share-link-expiry"
								/>
							)}
						/>
						{sharing.links.map((item) => (
							<LinkRow key={item.id} link={item} onThisDevice={Boolean(sharing.urls[item.id])} busy={busy} onSelect={(id) => {
								if (id === "share" && sharing.urls[item.id]) shareUrl(sharing.urls[item.id]!);
								else if (id === "revoke") void revokeLink(item);
							}} />
						))}
					</Card>
				</Section>
			</ScrollView>
		</>
	);
}

/** What couldn't be read, and a way to read it again. */
function LoadFailed({ text, onRetry, retrying, testID }: { text: string; retrying: boolean; onRetry: () => void; testID?: string }) {
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={[styles.inset, { gap: space.sm, alignItems: "flex-start" }]} testID={testID}>
			<Text accessibilityRole="alert" style={styles.error}>{retryDetail("", text, SHARE_COPY.retry) ?? text}</Text>
			<Button loading={retrying} title={SHARE_COPY.retry} variant="ghost" icon="refresh" onPress={onRetry} />
		</View>
	);
}

function EntryRow({ entry, first, onSelect }: { entry: CloudShareEntry; first: boolean; onSelect: (id: string) => void }) {
	const styles = useThemedStyles(makeStyles);
	const fromProject = entry.scope === "project";
	const team = entry.subject.kind === "team";
	const name = subjectName(entry);
	const sub = team ? peopleCount(entry.subject.memberCount ?? 0) : entry.subject.name ? entry.subject.email : SHARE_COPY.addedByEmail;
	const via = fromProject ? SHARE_COPY.fromProject : entry.source === "link" ? SHARE_COPY.fromLink : undefined;
	const pending = isPendingEntry(entry);
	const cap = entryCap(entry);
	return (
		<Row
			first={first}
			dimmed={pending}
			leading={team ? <TeamTile /> : <PersonAvatar account={{ name: entry.subject.name, email: entry.subject.email ?? "" }} />}
			title={name}
			subtitle={sub}
			detail={via}
			trailing={fromProject ? (
				// The whole project's access changes in the project's sharing, on the desktop.
				<Text style={styles.value} accessibilityHint={SHARE_COPY.changeInProject}>{projectRoleLabel(entry.role)}</Text>
			) : (
				<ShareMenu
					label={accessText(entry.role, cap)}
					disabled={pending}
					groups={accessMenuGroups({ role: entry.role, modeCap: cap, removable: true })}
					onSelect={onSelect}
					accessibilityLabel={`${name}: ${accessText(entry.role, cap)}`}
					testID={`share-entry-${entry.grantId}`}
				/>
			)}
			testID={`share-entry-row-${entry.subject.kind}`}
		/>
	);
}

function LinkRow({ link, onThisDevice, busy, onSelect }: { link: CloudShareLink; onThisDevice: boolean; busy: boolean; onSelect: (id: string) => void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const detail = [
		expiryText(link.expiresAt),
		typeof link.joinedCount === "number" ? joinedText(link.joinedCount) : "",
		onThisDevice ? SHARE_COPY.onThisDevice : "",
	].filter(Boolean).join(" · ");
	return (
		<Row
			title={accessText(link.role, actualLinkCap(link.role, link.modeCap))}
			subtitle={detail}
			trailing={(
				<ShareMenu
					label=""
					disabled={busy}
					groups={[
						...(onThisDevice ? [{ items: [{ id: "share", title: SHARE_COPY.shareLink }] }] : []),
						{ items: [{ id: "revoke", title: SHARE_COPY.revoke, destructive: true }] },
					]}
					onSelect={onSelect}
					accessibilityLabel={`Link actions: ${accessText(link.role, actualLinkCap(link.role, link.modeCap))}`}
					testID={`share-link-${link.id}`}
				>
					<View style={styles.more}><AppSymbol name="moreHorizontal" size={18} color={t.textSecondary} /></View>
				</ShareMenu>
			)}
		/>
	);
}
