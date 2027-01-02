import * as Clipboard from "expo-clipboard";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { Alert, Linking, ScrollView, StyleSheet, Text, View } from "react-native";
import {
	COMPUTER_SIGN_IN_POLL_MS, computerRequestDetails, signInLinkSite, signInPending, type ComputerRequest, type ComputerSignInLink,
} from "../../../shared/cloud/computer-requests";
import { visibleText } from "../../../shared/cloud/visible-text";
import { backOr } from "../backNavigation";
import { LoadingState } from "../LoadingState";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { font, space, type } from "../tokens";
import { Button, SHEET_SCROLL_CONTENT, SheetHeader } from "../ui";
import { useForeground } from "../useForeground";
import { useCloud } from "./CloudProvider";
import { useComputerRequestReads } from "./computerRequestStream";
import { cloudErrorMessage, isCloudError } from "./errors";

const SIGN_IN_PROBLEMS: Partial<Record<NonNullable<ComputerRequest["signIn"]>, string>> = {
	wrong_account: "It was signed in with a different account, so nothing was changed. Get a new link and use this account.",
	expired: "The sign-in link ran out. Get a new one.",
	failed: "Couldn't sign this machine in. Get a new link and try again.",
};

/**
 * One exact task, as the machine will run it, with the person's answer. The
 * sign-in link and its code live only in this sheet: nothing saves or logs them.
 */
export function ComputerRequestSheet({ id }: { id: string }) {
	const styles = useThemedStyles(makeStyles);
	const { client } = useCloud();
	const router = useRouter();
	const foreground = useForeground();
	const [request, setRequest] = useState<ComputerRequest>();
	const [link, setLink] = useState<ComputerSignInLink>();
	const [busy, setBusy] = useState<"allow" | "deny" | "link">();
	const [error, setError] = useState<string>();
	const [gone, setGone] = useState(false);

	const read = useCallback(async (signal?: AbortSignal): Promise<ComputerRequest | undefined> => {
		try {
			const latest = await client.getComputerRequest(id, signal);
			if (!signal?.aborted) setRequest(latest);
			return latest;
		} catch (cause) {
			if (signal?.aborted) return;
			if (isCloudError(cause) && cause.status === 404) setGone(true);
			else setError(cloudErrorMessage(cause));
		}
	}, [client, id]);
	const watching = foreground && !gone;
	useComputerRequestReads(watching, useCallback(async (signal) => (await read(signal) ? "read" : "failed"), [read]));

	useEffect(() => {
		if (!watching || !link) return;
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout>;
		const poll = async () => {
			const latest = await read(controller.signal);
			if (!controller.signal.aborted && signInPending(latest)) timer = setTimeout(() => void poll(), COMPUTER_SIGN_IN_POLL_MS);
		};
		void poll();
		return () => {
			controller.abort();
			clearTimeout(timer);
		};
	}, [link, read, watching]);

	const run = async (kind: "allow" | "deny" | "link", work: () => Promise<void>) => {
		setBusy(kind);
		setError(undefined);
		try {
			await work();
		} catch (cause) {
			setError(cloudErrorMessage(cause));
			await read();
		} finally {
			setBusy(undefined);
		}
	};
	const answer = (allow: boolean) => run(allow ? "allow" : "deny", async () => {
		if (!request) return;
		const { told } = await client.answerComputerRequest(request.id, request.digest, allow);
		if (!told) Alert.alert("Couldn't tell the Cloud session", "Your answer is saved. Message the session yourself so it continues.");
		backOr(router);
	});
	const getLink = () => run("link", async () => {
		setLink(await client.computerSignInLink(id));
	});

	if (gone || (request && request.state === "denied")) {
		return <View style={SHEET_SCROLL_CONTENT}><SheetHeader title="Nothing to answer" subtitle="This task was already answered, or it ran out." /></View>;
	}
	if (!request) {
		return <View style={SHEET_SCROLL_CONTENT}><SheetHeader title="Task on your machine" />{error ? <Text style={styles.error}>{error}</Text> : <LoadingState label="Loading the task" />}</View>;
	}
	const allowed = request.state === "allowed";
	const details = visibleText(computerRequestDetails(request));
	const [computer, sessionName, target, task] = [request.computer, request.sessionName, request.target, request.text].map(visibleText);
	const hiddenText = [request.text, request.target, request.sessionName, request.computer, computerRequestDetails(request)].some((given) => visibleText(given) !== given);
	const site = link && signInLinkSite(link);
	const problem = (request.signIn && SIGN_IN_PROBLEMS[request.signIn]) ?? (link && !site ? SIGN_IN_PROBLEMS.failed : undefined);
	const signingIn = link && site && request.signedOut && !problem;
	return (
		<View style={styles.sheet}>
			<ScrollView style={styles.sheet} contentContainerStyle={[SHEET_SCROLL_CONTENT, styles.content]}>
				<SheetHeader title={`${sessionName} wants to do a task on ${computer}`} subtitle={visibleText(request.projectName)} />
				<Text style={styles.note}>
					{request.action === "start" ? `It wants to start a session in ${target} there:` : `It wants to send this message to its session ${target} there:`}
				</Text>
				{details ? <Text style={styles.note}>{details}</Text> : null}
				<Text style={styles.task} selectable>{task}</Text>
				{hiddenText ? <Text style={styles.warning} accessibilityRole="alert">{`This task has characters that can't be seen. They are written out in ⟦ ⟧; the agent on ${computer} receives them too.`}</Text> : null}
				<Text style={styles.note} selectable>{`Machine ${request.hostId}`}</Text>
				{request.outsideFeedback ? <Text style={styles.warning}>Someone else has commented on its pull request. Check that this request is what you want.</Text> : null}
				{signingIn ? (
					<View style={styles.code}>
						<Text style={styles.note}>{`On ${site}, check that it shows this code, then confirm:`}</Text>
						<Text style={styles.codeText} selectable>{link.code}</Text>
						<Text style={styles.note}>You can open the link on any device where you're signed in.</Text>
					</View>
				) : (
					<Text style={styles.note}>
						{allowed ? request.offline ? `Allowed, but ${computer} is offline. Nothing runs by itself when it comes back: the session has to try again within 15 minutes. You can still take it back.`
							: `Allowed. It runs on ${computer} once, within 15 minutes. You can still take it back.`
							: request.signedOut ? `${computer} is signed out of Orchestrator. Sign it in first, then allow the task. Only you can do this; the session never sees the link or the code.`
								: request.offline ? `${computer} is offline. Nothing runs by itself when it comes back: once you allow the task, the session has to try again within 15 minutes.`
									: `If you allow it, only this exact task runs on ${computer}, once, within 15 minutes. It works there like your own sessions.`}
					</Text>
				)}
				{problem ? <Text style={styles.error} accessibilityRole="alert">{problem}</Text> : null}
				{error ? <Text style={styles.error} accessibilityRole="alert">{error}</Text> : null}
				<View style={styles.actions}>
					{signingIn ? (
						<>
							<Button title="Open sign-in page" onPress={() => { void Linking.openURL(link.url).catch(() => setError("Couldn't open the browser. Copy the link instead.")); }} />
							<Button title="Copy link" variant="secondary" onPress={() => { void Clipboard.setStringAsync(link.url); }} />
						</>
					) : request.signedOut ? (
						<Button title="Get sign-in link" loading={busy === "link"} disabled={busy !== undefined} onPress={() => void getLink()} />
					) : allowed ? null : (
						<Button title="Allow once" loading={busy === "allow"} disabled={busy !== undefined} onPress={() => void answer(true)} />
					)}
					<Button title={allowed ? "Take it back" : "Don't allow"} variant="secondary" loading={busy === "deny"} disabled={busy !== undefined} onPress={() => void answer(false)} />
				</View>
			</ScrollView>
		</View>
	);
}

const makeStyles = (t: Theme) => {
	const text = { fontFamily: font.regular, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight };
	return StyleSheet.create({
		sheet: { flex: 1 },
		content: { gap: space.md },
		note: { ...text, color: t.textSecondary },
		task: { ...text, color: t.textPrimary, borderLeftWidth: 2, borderLeftColor: t.borderSubtle, paddingLeft: space.md },
		warning: { ...text, color: t.amber },
		error: { ...text, color: t.red },
		code: { gap: space.xs },
		codeText: { fontFamily: font.mono, fontSize: type.title2.fontSize, lineHeight: type.title2.lineHeight, color: t.textPrimary },
		actions: { gap: space.sm, marginTop: space.sm },
	});
};
