import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const screenSource = readFileSync(new URL("./ChatSessionScreen.tsx", import.meta.url), "utf8");
const composerSource = readFileSync(new URL("./ChatComposer.tsx", import.meta.url), "utf8");
const apiSource = readFileSync(new URL("./api.ts", import.meta.url), "utf8");
const cloudScreenSource = readFileSync(new URL("../cloud/CloudSessionScreen.tsx", import.meta.url), "utf8");
const archivedScreenSource = readFileSync(new URL("./ArchivedChatScreen.tsx", import.meta.url), "utf8");
const timelineSource = readFileSync(new URL("./ChatTimeline.tsx", import.meta.url), "utf8");

describe("active turn controls", () => {
	it("remounts the composer when a same-ID session changes host", () => {
		// Keyed by the machine, not the connection: an app switch drops `config`
		// and must not remount the composer (the resume flicker).
		expect(screenSource).toContain('const composerKey = JSON.stringify([machine, session.id]);');
		expect(screenSource).toContain('key={composerKey}');
		expect(screenSource).toContain('quoteRequest?.composerKey === composerKey ? quoteRequest : undefined');
		expect(composerSource).toContain('`ao.chat.draft.${machine}.${sessionId}`');
		expect(composerSource).toContain('if (!draftKey || !draftLoaded) return;');
	});

	it("keeps working state in the conversation instead of a redundant status strip", () => {
		expect(screenSource).not.toContain("LiveTurnBar");
		expect(screenSource).not.toContain("Agent is working");
		expect(screenSource).not.toContain("stopTurn:");
	});

	it("uses one composer control for queued/running sends and interruption", () => {
		expect(composerSource).toContain("Boolean(activeTurn(snapshot))");
		// Stop needs a turn the host can stop; a machine's daemon stops queued turns too.
		expect(composerSource).toContain("composerPrimaryAction({ stoppable: active && !direct && Boolean(onInterrupt), hasDraft, hasAttachments:");
		expect(screenSource).toContain("onInterrupt={() => void conversation.interrupt().catch(() => {})}");
		expect(composerSource).toContain("interrupting ? <ActivityIndicator");
	});

	it("docks queued messages above the composer with a per-message delete action", () => {
		expect(screenSource).toContain("onCancelQueuedTurn={conversation.cancelQueuedTurn}");
		expect(composerSource).toContain('accessibilityLabel={`Delete queued message: ${entry.message.text}`}');
	});

	it("promotes the exact queued turn when the user steers its dock row", () => {
		expect(apiSource).toContain('`/turns/${encodeURIComponent(turnId)}/steer`');
		expect(screenSource).toContain("onPromoteQueuedTurn={conversation.promoteQueuedTurn}");
		expect(composerSource).toContain('accessibilityLabel={`Steer queued message: ${entry.message.text}`}');
	});

	it("offers a queued message's actions only where the host takes them", () => {
		expect(composerSource).toContain("{canSteer && onPromoteQueuedTurn ? <Pressable");
		expect(composerSource).toContain("{onCancelQueuedTurn ? <Pressable");
		expect(cloudScreenSource).toContain("onPromoteQueuedTurn={queuedActions.steer ? promoteQueuedTurn : undefined}");
		expect(cloudScreenSource).toContain("onCancelQueuedTurn={queuedActions.delete ? cancelQueuedTurn : undefined}");
	});

	it("keeps the queued row compact without a second labeled steer pill", () => {
		expect(composerSource).not.toContain("queueSteerText");
	});

	it("keeps the turn settings in the pill's controls row", () => {
		expect(composerSource).toContain("style={[styles.controlsRow, { paddingLeft: CORNER_CONTROL, paddingRight: CORNER_CONTROL }, controlsOpening]}>");
	});
	// One name per session, as on desktop: useWorkspaceQuery derives
	// `displayName ?? issueId ?? id`, ChatWorkspace prefers that over the
	// conversation's own title, and renaming anywhere is the same displayName
	// PATCH. With the precedence inverted, renaming on the board changed the row
	// and left this header showing the agent's auto-generated title.
	it("prefers the session's name over the conversation title", () => {
		expect(screenSource).toContain("const title = orchestratorFace?.name || sessionName || conversation.snapshot?.title");
	});

	// The actions sheet holds only Shell, Preview, Artifacts, Pin, PR Review, Compact and Archive.
	it("offers no history map from the actions sheet", () => {
		expect(screenSource).not.toContain('kind: "conversation-map"');
		expect(screenSource).toContain("contextPercent: menuContextPercent,");
	});

	it("shows a failed start's reason instead of only a stopped-agent banner", () => {
		expect(screenSource).toContain('session.provisionState !== "failed"');
		expect(screenSource).toContain('title="Session failed to start" message={failedStart}');
		// The setup checklist reports a failed start in place, with Retry; the banner covers the rest.
		expect(screenSource).toContain('startFailure={startupShown ? undefined : failedStart}');
		// A terminated session the daemon cannot restore keeps the failure, without a Retry or Shell that cannot work.
		expect(screenSource).toContain("const recoverable = !terminated || restorable;");
		expect(screenSource).toContain('action={recoverable ? <Button title="Retry"');
		expect(screenSource).toContain("onRetry: recoverable ? retryStart : undefined");
		expect(screenSource).toContain('action={!recoverable ? undefined : resuming ? "Retrying…" : "Retry"}');
		// A starting session shows its checklist while the conversation loads, not a bare spinner.
		expect(screenSource).toContain("const awaitingConversation = (conversation.loading && !conversation.snapshot) || holdArrivingSnapshot;");
		expect(screenSource).toContain("if (awaitingConversation && startupView && !startupView.failed) {");
		expect(screenSource).toContain("<SessionStartupStatus startup={startupView} />");
		// While the checklist reports setup, the yellow "Starting the agent…" banner stands down.
		expect(screenSource).toContain('!startFailure && !starting && (snapshot.controller.state === "recovering"');
		// The agent coming up emits no conversation event; keep re-reading until it reports connected.
		expect(screenSource).toContain('if (before === "provisioning" && provisionState === "ready") setAwaitingAgent(true);');
		// Serially, so a read slower than the poll interval is never superseded (see serialPoll.test.ts).
		expect(screenSource).toContain("return startSerialPoll(refreshConversation, STARTUP_POLL_MS);");
		expect(screenSource).not.toContain("setInterval(() => void refreshConversation()");
		expect(screenSource).toContain('disabled={(!accountMoveQueues && (switchingToTerminal || accountSwitching)) || Boolean(failedStart)}');
	});

	it("offers every PR the worker raised over the chat composer, leaving it in place", () => {
		expect(screenSource).toContain("usePRSummaries(config && hasPullRequests ? [{ config, sessionId: session.id }] : [])");
		expect(screenSource).toContain("useSessionPullRequests(workerSession, (number) => summaryConfig ? reviewSummaries.summaryFor(summaryConfig, session.id, number) : undefined, currentHostId)");
		expect(screenSource).toContain("pullRequests={pullRequests}");
		expect(screenSource).toContain("onOpenPullRequest={(pr) => openPage(reviewRouteForPR(session.id, pr, currentHostId))}");
		expect(screenSource).toContain("pullRequestListRequest={pullRequestListRequest}");
		expect(screenSource).toContain("<StableChatComposer");
	});

});

describe("whole-screen states", () => {
	it("shows loading, and failures as an alert with Retry", () => {
		expect(screenSource).toContain('<EmptyState busy title="Loading conversation…" />');
		expect(screenSource).toContain('onPress={() => void resume()} /> : undefined}');
		expect(screenSource).toContain('<View accessibilityRole="alert" style={[styles.center, { paddingTop: headerOverlap }]}>{children}</View>');
	});
});

describe("stopped agents", () => {
	it("resumes an exited agent once when its session is opened", () => {
		expect(screenSource).toContain("const autoResumeTried = useRef<string | undefined>(undefined);");
		expect(screenSource).toContain("shouldAutoResume(session, terminated, Boolean(config))");
		expect(screenSource).toContain("controllerStoppedBanner(terminated, resumeError ?? snapshot.controller.error, restorable)");
		expect(screenSource).toContain("void resume(true);");
	});
});

describe("ao://sessions links in the conversation", () => {
	const source = screenSource;
	it("opens a session link as that session's chat on this conversation's machine, and names it", () => {
		const openLink = source.slice(source.indexOf("const openLink = useCallback"), source.indexOf("const nameOfSession"));
		expect(openLink).toMatch(/const target = sessionLink\(url\);\s*if \(target\) \{\s*router\.push\(\{ pathname: "\/session\/\[id\]", params: \{ id: target\.sessionId, projectId: target\.projectId, hostId: currentHostId \} \}\);\s*return;/);
		expect(source).toContain("<ChatLinkProvider onLinkOpen={openLink} sessionName={nameOfSession}");
	});

	// Handed to Linking.openURL instead, an ao:// link opens nothing on the phone.
	it.each([
		["ChatSessionScreen", screenSource, "currentHostId"],
		["ArchivedChatScreen", archivedScreenSource, "currentHostId"],
		["CloudSessionScreen", cloudScreenSource, "CLOUD_HOST_ID"],
	])("%s opens an artifact link in the artifact viewer on this conversation's machine", (_name, source, host) => {
		const openLink = source.slice(source.indexOf("const openLink = useCallback"));
		const body = openLink.slice(0, openLink.indexOf("}, ["));
		expect(body).toContain("const artifact = artifactLink(url);");
		expect(body).toContain(`router.push({ pathname: "/artifact/[sessionId]", params: { sessionId: artifact.sessionId, path: artifact.path, hostId: ${host} } });`);
		expect(body.indexOf("artifactLink(url)")).toBeLessThan(body.indexOf("openGitHub("));
	});

	// Away from the active organization (a shared chat, or a member chat of another
	// organization), the target is this chat's organization's only once Cloud has it there.
	it("records a Cloud artifact link's organization only after Cloud confirms the target is there", () => {
		const openLink = cloudScreenSource.slice(cloudScreenSource.indexOf("const openLink = useCallback"));
		const body = openLink.slice(openLink.indexOf("const artifact = artifactLink(url);"), openLink.indexOf("}, ["));
		expect(body).toContain("if (!orgId || orgId === org?.id || artifact.sessionId === sessionId) {");
		expect(body).toContain("void client.getSession(orgId, artifact.sessionId).then(");
		expect(body).toMatch(/\(\) => \{\s*if \(!current\(\)\) return;\s*rememberSessionOrg\(artifact\.sessionId, orgId\);\s*openArtifact\(\);/);
		expect(body).not.toContain("isShared");
	});

	it("drops a Cloud artifact lookup that finishes after the reader left or tapped another link, and opens nothing on a failed read", () => {
		const openLink = cloudScreenSource.slice(cloudScreenSource.indexOf("const openLink = useCallback"));
		const body = openLink.slice(0, openLink.indexOf("}, ["));
		// useFocusedRequest.test.ts covers the dropping itself, including a blur and a return.
		expect(body).toContain("const current = beginLinkOpen();");
		expect(body).toMatch(/\(cause\) => \{\s*if \(!current\(\)\) return;\s*if \(cause instanceof CloudError && \(cause\.status === 404 \|\| cause\.status === 403\)\) openArtifact\(\);\s*else Alert\.alert\("Couldn't open this artifact", cloudErrorMessage\(cause\)\);/);
		expect(cloudScreenSource).toContain("const beginLinkOpen = useFocusedRequest(sessionId, navigation);");
	});
});

describe("the composer and the keyboard", () => {
	// In a long chat, or one still loading as it opened, focusing the field kept
	// the JS thread busy for most of a second, and the keyboard came up over a
	// composer still at the bottom: the padded root held it back.
	// One layout for every screen with a floating composer, so New task (which
	// sat in a keyboard-avoiding view and lagged the keys) gets the chat's ride.
	it("rides the keyboard outside the conversation's root, by a transform, on every composer screen", () => {
		const layout = readFileSync(new URL("./FloatingComposerLayout.tsx", import.meta.url), "utf8");
		const root = layout.indexOf("const root = <View style={[styles.screen, keyboard.floatingRootStyle]}>{content}</View>;");
		// The conversation's root is a real view inside the keyboard drag's
		// gesture area, and the composer is outside it: below Android 11 that area
		// renders its children alone, and a drag on a long draft must scroll it.
		const area = layout.indexOf("<KeyboardGestureArea style={styles.screen} {...gestureArea}>{root}</KeyboardGestureArea>");
		const follower = layout.indexOf("<KeyboardFollower lift={keyboard.composerLift} style={styles.floating} onLayout={onComposerLayout}>{composer}</KeyboardFollower>");
		expect(root).toBeGreaterThan(-1);
		expect(area).toBeGreaterThan(root);
		expect(follower).toBeGreaterThan(area);
		// The chat drives the keyboard from the composer's top edge.
		expect(screenSource).toContain("offset: dragOffset,");
		expect(layout).toContain("<KeyboardMotionScope>");
		const spawnSource = readFileSync(new URL("../../app/spawn.tsx", import.meta.url), "utf8");
		for (const source of [screenSource, cloudScreenSource, spawnSource]) {
			expect(source).toContain("<FloatingComposerLayout");
			expect(source).toContain("keyboard={chatKeyboard}");
			expect(source).not.toContain("KeyboardAvoidingView");
		}
		expect(spawnSource).toContain("useChatKeyboard({ underHeader: SYSTEM_GLASS_HEADER, floating: true })");
		expect(screenSource.indexOf("composer={<>")).toBeLessThan(screenSource.indexOf("<StableChatComposer"));
	});
	// The root padded for the keyboard shrank the list, which then chased its end
	// from JS a frame or more behind the keys: the text lagged, then jumped up.
	it("lets the conversation make its own room for the keyboard, local and Cloud alike", () => {
		for (const source of [screenSource, cloudScreenSource]) {
			expect(source).not.toContain("KeyboardAvoidingView");
			expect(source).toContain("keyboardOffset={chatKeyboard.listKeyboardOffset}");
		}
	});
	// Padding that followed the pill opening (a measured height, then React)
	// left it over the last line until the list jumped up after the keyboard.
	it("pads the conversation for the composer fully open, local and Cloud alike", () => {
		for (const source of [screenSource, cloudScreenSource]) {
			expect(source).toContain("useComposerPadding(composerDeficit, composerFieldGrowth, composerMeasured, COMPOSER_SETTLE_MS,");
			// A composer that opened before takes its settled padding at once (composerOpening).
			expect(source).toContain("if (!measured) return;\n\t\tsetComposerPadded(true);\n\t\tcomposerOpens.settledAt(padding);");
			expect(source).toContain("openDeficit={composerDeficit}");
			// Only a padding settled once the composer worked out its pill is remembered (useComposerPadding).
			expect(source).toContain("openDeficitMeasured={composerMeasured}");
			// Lines typed lift the conversation on the UI thread instead of through its padding.
			expect(source).toContain("fieldGrowth={composerFieldGrowth}");
			// The conversation opens already padded for it (ChatTimeline's `insetsPending`). A padding
			// settled before the composer worked out its pill is short, so it does not end the wait:
			// taken for the padding, the measured one could land with the reveal, and the conversation
			// drew a frame short of its end (3 of 24 launches into a chat on an iPhone 17 Pro Max).
			expect(source).toContain("insetsPending={!composerPadded}");
			expect(source).not.toContain("insetsPending={composerHeight === 0}");
			// Drawn alike before, its padding is known at its first layout, so the opening does not wait out the settle hidden.
			expect(source).toContain("const known = composerOpens.laidOut(height, composerIsCard.current);\n\t\tif (known !== undefined) {\n\t\t\tsetComposerHeight(known);\n\t\t\tsetComposerPadded(true);\n\t\t}");
			expect(source).toContain("composerOpens.settledAt(padding);");
		}
		expect(cloudScreenSource).toContain("composerGrowth={composerFieldGrowth}");
		// A review card's picker adds its room to the same growth (useTimelineRaise).
		expect(screenSource).toContain("useTimelineRaise(composerFieldGrowth,");
		expect(screenSource).toContain("composerGrowth={timelineRaise.growth}");
		// Measured once the field row has laid out (or a request card stands in), after the deficit is written.
		expect(composerSource).toContain("if (openDeficitMeasured && !openDeficitMeasured.value && (!pillShown || pillBase.value > 0)) openDeficitMeasured.value = true;");
	});
	// Focus reaches JS late, so a pill opened by its own state opened after the keyboard had landed.
	it("opens the pill with the keyboard, reading the shared values in each worklet", () => {
		expect(composerSource).toContain("const ride = dockRiseOverride ?? keyboardProgress;");
		expect(composerSource).toContain("return closingWithKeyboard ? ride : Math.max(open, ride);");
		expect(composerSource.match(/shownOpenness\(openness\.value, keyboard\.progress\.value, closedByBlur\.value && focusedInput\.value === null && !heldOpen\.value\)/g)?.length).toBe(3);
	});

	// The spring waited for the blur to reach JS and closed after the keys had gone.
	it("closes the pill with the keyboard when the field let go of it", () => {
		const motion = readFileSync(new URL("./keyboardMotion.tsx", import.meta.url), "utf8");
		expect(motion).toContain("closedByBlur.value = event.height === 0 && input.value === null;");
		expect(composerSource).not.toContain("useKeyboardHandler(");
	});
});

// iOS 26's glass blurred only the status bar over the conversation and left
// the title over sharp text; iOS 27's covers the whole bar.
describe("the bar over the conversation", () => {
	it("is the clear glass bar on iOS 27 and later only, and the stack's own bar on every other iOS", () => {
		expect(screenSource).toContain('const CLEAR_HEADER = (SYSTEM_GLASS_HEADER && parseInt(String(Platform.Version), 10) >= 27) || Platform.OS === "android";');
		expect(screenSource).toContain("if (!CLEAR_HEADER) return;");
		expect(screenSource).not.toContain("headerBlurEffect");
	});
});

describe("dragging the keyboard down", () => {
	it("closes the keyboard only for a drag that reaches the composer", () => {
		// iOS: the list's own interactive dismissal, which follows the finger only
		// once it reaches the keyboard; "on-drag" would close it on any scroll.
		expect(timelineSource).toContain('keyboardDismissMode={dragDismissesKeyboard && Platform.OS === "ios" ? "interactive" : "none"}');
		expect(timelineSource).toContain("dragDismissesKeyboard = false,");
		expect(screenSource).toContain("					dragDismissesKeyboard\n");
		// Android: the same rule, driven by keyboard-controller ("ios" interpolator),
		// never opening the keyboard on a swipe up.
		// The shared layout's gesture area (FloatingComposerLayout).
		expect(screenSource).toContain("gestureArea={{");
		expect(screenSource).toContain('interpolator: "ios",');
		expect(screenSource).toContain("showOnSwipeUp: false,");
		// Android takes hold at the composer's top edge, as drawn with every line typed.
		expect(screenSource).toContain("offset: dragOffset,");
		expect(screenSource).toContain("const dragOffset = keyboardDragOffset(composerDrawnHeight, chatKeyboard.restingInset);");
		// Not on iOS: keyboard-controller's iOS offset reported the keyboard back
		// at the offset's height after a drag let go, throwing the composer up.
		expect(screenSource).not.toContain("textInputNativeID=");
		// Android's drag takes over the keyboard's insets, which React Native reads
		// as a close; the screen's touches hold that report back (useChatKeyboard).
		expect(screenSource).toContain('...(Platform.OS === "android" ? chatKeyboard.touchHandlers : undefined),');
	});

	it("leaves a drag that starts on the composer to the composer", () => {
		// The gesture area holds the conversation and closes before the composer,
		// so a drag on a long draft or a card in the composer scrolls them and
		// never takes the keyboard.
		const layout = readFileSync(new URL("./FloatingComposerLayout.tsx", import.meta.url), "utf8");
		const areaEnd = layout.indexOf("</KeyboardGestureArea>");
		expect(areaEnd).toBeGreaterThan(layout.indexOf("<KeyboardGestureArea"));
		expect(areaEnd).toBeLessThan(layout.indexOf("<KeyboardFollower lift={keyboard.composerLift} style={styles.floating}"));
	});

	it("drags the keyboard only on the session chat, the screen that does it on both platforms", () => {
		const reviewerSource = readFileSync(new URL("../../app/reviewer/[reviewId].tsx", import.meta.url), "utf8");
		const cloudReviewerSource = readFileSync(new URL("../cloud/CloudReviewerScreen.tsx", import.meta.url), "utf8");
		for (const source of [cloudScreenSource, reviewerSource, cloudReviewerSource]) {
			expect(source).not.toContain("dragDismissesKeyboard");
			expect(source).not.toContain("KeyboardGestureArea");
		}
	});
});
