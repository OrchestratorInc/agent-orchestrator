import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./ChatTimeline.tsx", import.meta.url), "utf8");
const fieldSource = readFileSync(new URL("./ElicitationInputField.tsx", import.meta.url), "utf8");
const turnSummarySource = source.slice(
	source.indexOf("function TurnStatusRow"),
	source.indexOf("function ChangedFiles"),
);

describe("chat turn results", () => {
	// A failed or interrupted turn shows no tiles, so the changed-files card has
	// to keep its artifact files: it takes turnResults' files and nothing else.
	it("lists the changed files turnResults keeps, never a separately filtered diff", () => {
		expect(turnSummarySource).toContain("const results = useMemo(() => turnResults(turn, source), [source, turn]);");
		expect(turnSummarySource).toContain("<ChangedFiles turn={turn} changed={results.files} />");
		expect(turnSummarySource).toContain("<TurnArtifacts artifacts={results.artifacts} source={source} />");
		expect(turnSummarySource).not.toContain("splitTurnArtifacts");
	});
});

describe("chat turn summary styling", () => {
	it("shows the duration without a trailing divider line", () => {
		expect(turnSummarySource).toContain("Worked for ${duration}");
		expect(turnSummarySource).not.toContain("<View style={styles.ruleHalf} />");
	});

	// A turn replayed from the provider's history comes back "recovered", which
	// the row once had no words for: it drew a blank band a touch target tall.
	it("names every settled state, and draws no row with nothing to say", () => {
		expect(turnSummarySource).toContain('turn.state === "recovered"');
		expect(turnSummarySource).toContain('? foldable ? "Work recovered" : ""');
		expect(turnSummarySource).toContain('"Turn cancelled"');
		expect(turnSummarySource).toContain("if (!running && !label) return null;");
	});

	it("folds a settled turn's work behind the Worked for row and keeps its state above the list", () => {
		expect(source).toContain("partitionTurnItems(items, group.turn, group.replyStart)");
		expect(source).toContain("const rowState = useMemo(() => ({ openWorked, edits, editDraft, firstNewId, roomKey, room, roomItem, sentAt }), [editDraft, edits, firstNewId, openWorked, room, roomItem, roomKey, sentAt]);");
		expect(source).toContain("extraData={rowState}");
		expect(turnSummarySource).toContain("accessibilityState={foldable ? { expanded: open } : undefined}");
	});

	it("draws the desktop's lattice as the working indicator", () => {
		expect(turnSummarySource).toContain("<LatticeLoader color={t.textTertiary} />");
		expect(turnSummarySource).not.toContain('<Feather name="loader"');
		expect(turnSummarySource).not.toContain("<ActivityIndicator");
		// Chat's lattice laps on the UI thread, so it keeps moving while the JS
		// thread streams the reply; the board's stepped comet is its own loader.
		const loader = readFileSync(new URL("./LatticeLoader.tsx", import.meta.url), "utf8");
		expect(loader).toContain("withRepeat(withTiming(1, { duration: LATTICE_LAP_MS");
		expect(loader).not.toContain("setInterval");
	});

	it("shows only the ticking timer while running, like the desktop, and still says Working to screen readers", () => {
		expect(turnSummarySource).toContain(': workingDuration ?? "";');
		expect(turnSummarySource).not.toContain("`Working · ${workingDuration}`");
		expect(turnSummarySource).toContain("`Working for ${workingDuration}`");
	});
});

describe("chat under the clear header", () => {
	it("pads Android's list below the header, which iOS insets for itself", () => {
		expect(source).toContain('const headerPad = Platform.OS === "ios" ? 0 : underHeader;');
		expect(source).toContain("paddingTop: space.md + headerPad + topInset");
		expect(source).toContain('contentInsetAdjustmentBehavior={underHeader ? "automatic" : undefined}');
	});
});

describe("streaming response layout", () => {
	it("draws a streaming reply as its text alone, with no cursor or extra block", () => {
		expect(source).not.toContain("▍");
		expect(source).not.toContain("showCursor");
		expect(source).not.toContain("styles.streamingDot");
	});

	// Snapshots land in bursts; the reply's text is paced (replyPacer) and stays
	// a streaming, unselectable render until the paced text has caught up. Text
	// newer than the conversation's (liveReplies) reaches the reply alone.
	it("paces a live reply and treats it as streaming until it has caught up", () => {
		const reply = source.slice(source.indexOf("function AssistantReply"), source.indexOf("const TimelineItem"));
		expect(reply).toContain("const live = useLiveReplyText(message);");
		// Newer live text is as the agent wrote it, so an orchestrator's tag or leading ellipsis comes off here; a settled row's text is left to its era.
		expect(reply).toContain("const written = useOrchestratorChat().v2 && live !== message.text ? withoutWakeTag(live) : live;");
		expect(reply).toContain("const text = usePacedReply(message.id, written, message.streaming);");
		expect(reply).toContain("const revealing = text.length < written.length;");
		expect(reply).toContain("streaming={message.streaming || revealing}");
		expect(reply).toContain("const quotable = completed && !message.streaming && !revealing;");
		// The quote source is memoized, so the selection handler and the memoized
		// text and code blocks below it hold while the reply holds still.
		expect(reply).toContain("const selectionSource = useMemo(() => quotable ?");
		expect(source).toContain("<AssistantReply message={item} conversationId={conversationId} completed={completed} above={above} below={below} />");
	});

	// A session switch reuses the timeline: the new conversation's pacing starts clean.
	it("keeps reply pacing per conversation", () => {
		expect(source).toContain("<ReplyPacingContext.Provider value={pacing}>");
		expect(source).toContain("}, [conversationId, pacing]);");
		expect(source).toContain("pacing.progress.clear();");
	});
});

describe("a sent message", () => {
	// Its turn holds the rest of the screen open below it, in the same layout,
	// so what fills it in (Thinking, Working, tools, the reply, its fold) moves
	// nothing; only a reply that outgrows the room scrolls the list.
	it("holds room below its turn while it is the newest row", () => {
		expect(source).toContain("const roomKey = sent && sent.index === newestLiveGroupIndex(groups, nextTurnId) ? groups[sent.index].key : undefined;");
		expect(source).toContain("room={group.key === roomKey ? room : undefined}");
		expect(source).toContain("return room ? { minHeight: roomOffset + room } : undefined;");
		// Three quarters of the way up, not all the way.
		expect(source).toContain("share: SENT_ROOM_SHARE");
		expect(source.match(/<View style=\{roomStyle\}(?: onLayout=\{onFoldLayout\})?>/g)).toHaveLength(5);
		expect(source.match(/\{roomEnd\(roomStyle\)\}/g)).toHaveLength(5);
	});

	it("is brought to the top once, never out from under the person's finger", () => {
		expect(source).toContain("if (sentAt === undefined || broughtUp.current === sentAt) return;");
		expect(source).toContain("if (dragging.current || (!followsTail.current && Date.now() - sentAt > SEND_INTENT_MS)) return;");
	});

	// Sending closes the keyboard, which moves the list itself, and iOS drops
	// some of its scroll events: a glide could start from a stale place and
	// jump, and the old follow once the keyboard stopped snapped. The move is
	// one native animated scroll from where the list really is, made once the
	// keyboard has closed, and follows wait for it to end.
	// Shown the moment it is sent, drawn from the send, until the conversation
	// has it; a steer joins the running turn and its room starts at the steer.
	it("shows at once, and a steer gets room below it inside the running turn", () => {
		expect(source).toContain("const optimistic = optimisticSentItem(anchor, newestSequence(snapshot.items));");
		expect(source).toContain("if (!anchor?.text || snapshot.items.some((item) => matchesSend(item, anchor))) return readable;");
		expect(source).toContain("? <View key={row.key} onLayout={placeRoom}>{renderItem(row.items[0])}</View>");
		expect(source).toContain("if (room && roomSend !== undefined && placedSend === roomSend) onRoomPlaced?.();");
		// Kept per send: the real steer replacing its early copy keeps the measured place.
		expect(source).toContain("setPlaced((current) => current?.send === roomSend && current.y === y ? current : { send: roomSend, y });");
	});

	// The send button closes the keyboard: the room is laid out for none.
	// A steer folded behind "Worked for" (or drawn inside the fold) gives no
	// offset: the room it measured earlier would leave a gap below the turn.
	it("starts the room at the message only while its row is drawn in the turn", () => {
		expect(source).toContain("const roomOffset = drawn && placed ? placed.y : 0;");
		expect(source).toContain("const roomStyle = roomStyleFor(drawsRoomItem([partition.prompt, partition.settled ? [] : partition.work, partition.notices, partition.final]));");
		expect(source).toContain("{renderRows(partition.work, false)}</FoldBody>");
	});

	// The last turn's room goes and this one's comes in the same painted frame,
	// so the content never shrinks under the list in between.
	it("lays the room out before paint", () => {
		expect(source).toContain("useLayoutEffect(() => {\n\t\tif (sentAt === undefined || roomKeyboard?.at === sentAt) return;");
	});

	// A button send came before the keyboard reported moving, and the open
	// keyboard taken out of the room rested the message halfway down.
	it("lays the room out for the keyboard left after the send", () => {
		expect(source).toContain("const closing = sentClosesKeyboard || (keyboardMoving.value && !keyboardOpening.value);");
		expect(source).toContain("keyboard: closing ? 0 : keyboardRoom()");
	});

	// Started before the keyboard reported closing, the move stopped short of an end the keyboard then moved.
	it("moves a send that closes the keyboard once it has closed", () => {
		expect(source).toContain("sendScroll.current.closesKeyboard = closesKeyboardRef.current;\n\t\tsendScroll.current.keyboardWaited = false;");
		expect(source).toContain("if (send.closesKeyboard && !send.keyboardWaited && keyboardOffset !== undefined && keyboardRoom() > 0) {\n\t\t\t\tsend.keyboardWaited = true;\n\t\t\t\tfollowAfterKeyboard.current = true;");
		expect(source).toContain("setTimeout(() => { if (send.pending === at) latestFollow.current(); }, KEYBOARD_CLOSE_CAP_MS);");
	});

	// Its own key tells it from a message another device or agent sends meanwhile.
	it("is found by the send's own key first", () => {
		expect(source).toContain("if (anchor.clientMessageId && sentItemId(item) === anchor.clientMessageId) return { index, item };");
	});

	// A cap left by an earlier send must not end a newer send's scroll.
	it("ends only its own send scroll when the cap runs out", () => {
		expect(source).toContain("setTimeout(() => { if (send.scroll === scroll && endSendScroll()) latestFollowTail.current(); }, SEND_SCROLL_MS);");
	});

	// iOS reports each glide step as a finished scroll; settling them restarted the follow.
	it("does not settle a glide's own steps", () => {
		expect(source).toContain("if (glide.active()) return;");
	});

	it("moves to it in one native animated scroll after the keyboard closes", () => {
		expect(source).toContain("sendScroll.current.awaiting = sentAt;");
		// A failed send must not leave the follow waiting for a move that never comes.
		expect(source).toContain("if (held) send.awaiting = undefined;\n\t\t\tif (send.pending === sentAt) send.pending = undefined;\n\t\t\tif (held) requestAnimationFrame(() => latestFollowTail.current());");
		expect(source).toContain("send.pending = send.awaiting;\n\t\tsend.awaiting = undefined;");
		expect(source).toContain("scrollToLatest(true, true);");
		expect(source).toContain("if (viewportHeight.current && !native) glide.place(contentHeight.current, viewportHeight.current - scrollInset.current, restingTop);");
		expect(source).toContain("if (sendScroll.current.awaiting !== undefined) return;\n\t\t// A send that waited for the keyboard to close makes its move now.\n\t\tif (sendScroll.current.pending !== undefined) followToLatest();\n\t\telse scrollToLatest(false);");
		expect(source).toContain("if (Date.now() < send.until) {\n\t\t\tsend.owed = true;");
	});
});

describe("following a growing reply", () => {
	// One glide on the UI thread, retargeted as the end moves, rather than a
	// jump per update; the opening list and reduced motion snap instead.
	it("glides to the end while following, and snaps while opening or with reduced motion", () => {
		expect(source).toContain("const glides = () => keyboardOffset !== undefined && follow.settled && !reduceMotion && viewportHeight.current > 0;");
		expect(source).toContain("follow.glides = keyboardOffset !== undefined && !reduceMotion;");
		expect(source).toContain("if (glides()) glide.glideTo(contentHeight.current, viewportHeight.current - scrollInset.current, restingTop, viewportHeight.current);");
		expect(source).toContain("const animated = requestedAnimated && !reduceMotion;");
	});

	it("leaves where a drag came to rest to the UI thread, which may know of a later move", () => {
		expect(source).not.toContain("glide.place(offset)");
		expect(source).toContain("glide.stop();\n\t\tconst resting = ");
	});
});

describe("empty conversation", () => {
	it("uses the AO mascot instead of a generic chat icon", () => {
		const emptyConversation = source.slice(source.indexOf("function EmptyConversation"), source.indexOf("function LabelValue"));
		expect(emptyConversation).toContain("<MascotLamp size={48} />");
		expect(emptyConversation).not.toContain('name="message-circle"');
	});
});

describe("elicitation typography", () => {
	it("matches the question to regular assistant copy", () => {
		// The family is required next to every weight now, so this pins the parts
		// that carry the intent: the question reads at assistant-copy size and weight.
		expect(fieldSource).toContain('fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight, fontWeight: "500" }');
		expect(source).toContain("inputRequest: { marginVertical: space.md, paddingHorizontal: space.hair, paddingTop: space.xs, paddingBottom: space.xl, gap: space.md }");
		expect(source).toContain('inputActions: { minHeight: 36, flexDirection: "row"');
	});
});

describe("sent human message actions", () => {
	const human = source.slice(source.indexOf('if (item.role === "user" && item.origin === "human") {'), source.indexOf('if (item.role === "user") {'));

	it("offers Edit and Copy from a long-press menu instead of an always-visible pen", () => {
		expect(human).toContain("<MessageContextMenu");
		expect(human).toContain("canEdit={Boolean(onEdit)}");
		// Copy takes what the user typed, without the worker reports folded into the message.
		expect(human).toMatch(/Clipboard\.setStringAsync\(\s*editableMessageText\(\s*humanVisibleText\(\s*item\.text\s*\)\s*\)\.body\.trim\(\)\s*\)/);
		expect(human).not.toContain('name="edit-2"');
	});

	it("keeps the bubble text unselectable so the long-press opens the menu", () => {
		expect(human).toContain("<SentText style={[styles.userText, tintedText]} tinted={Boolean(tint)} text={body} />");
		expect(human).not.toContain("<Text selectable");
		expect(human).not.toContain("<SentText selectable");
	});
});

// A comfortable gap over a floating composer, of which the keyboard takes back
// a little in step with its own animation (the list's keyboard offset).
describe("the conversation's end over the composer", () => {
	it("ends a comfortable gap above the composer's height", () => {
		expect(source).toContain("const endPad = bottomInset ? bottomInset + CONVERSATION_END_GAP : space.xxxl;");
		expect(source).toContain("paddingTop: space.md + headerPad + topInset, paddingBottom: endPad }");
	});
	it("gives up only part of that gap while the keyboard is up", async () => {
		const inset = await import("../session/keyboardInset");
		expect(inset.KEYBOARD_END_GAP_TUCK).toBeGreaterThan(0);
		expect(inset.KEYBOARD_END_GAP_TUCK).toBeLessThan(inset.CONVERSATION_END_GAP);
	});
});

// One row closes a turn, under its reply, as on the desktop: copy, roll back,
// and the time. It must never move the conversation: the copy row that came
// and went under every reply was a band the composer and keyboard jumped over.
describe("a turn's action row", () => {
	const actions = source.slice(source.indexOf("function TurnActions"), source.indexOf("function SystemSignal"));
	it("copies the reply, rolls the turn back, and says when it was written", () => {
		expect(actions).toContain('accessibilityLabel="Copy response"');
		expect(actions).toContain("<TurnRollbackButton turnId={turn.id} onRollback={onRollback} compact />");
		expect(actions).toContain("formatReplyTime(reply?.createdAt ?? turn.completedAt)");
	});
	it("holds its height from the turn's start and takes its touch out by slop", () => {
		expect(source).toContain("turnActions: { height: TURN_ACTION_SIZE + 2 * TURN_ACTION_SLOP, marginVertical: -TURN_ACTION_SLOP,");
		expect(actions).toContain("<View style={styles.turnActions}>");
		expect(actions).toContain("hitSlop={TURN_ACTION_SLOP}");
	});
	// The row's height is fixed, so the time cannot grow past it: uncapped, the
	// largest text sizes drew its line taller than the row and cut it off. At
	// the chrome cap (1.3) the footnote's 17pt line is 22pt, inside the 28pt
	// control the row is built around.
	it("caps the time's text size where its line still fits the row", () => {
		expect(actions).toContain("maxFontSizeMultiplier={fontScaleCap.chrome}");
	});
	it("is drawn once per turn, under the final reply, and the summary no longer rolls back", () => {
		expect(source).toContain("{renderRows(partition.final)}{endsTurn && partition.settled ? <TurnOutcomeLine turn={group.turn} /> : null}{actions}{summary}");
		expect(source).not.toContain("styles.responseActions");
		const summary = source.slice(source.indexOf("function TurnSummary"), source.indexOf("function ChangedFiles"));
		expect(summary).not.toContain("TurnRollbackButton");
	});
});

describe("jump to latest", () => {
	// FlatList's scrollToEnd leaves out the content's bottom padding (the composer).
	it("scrolls the ScrollView to its real end", () => {
		expect(source).toContain("listRef.current?.getNativeScrollRef()");
		expect(source).toContain("if (scroll?.scrollToEnd) scroll.scrollToEnd({ animated });");
	});
	// iOS ends the list's own scrolls with onMomentumScrollEnd; that must not stop the follow.
	it("lets only a drag stop following the newest message", () => {
		expect(source).toContain("if (followsTail.current && (owed || !atTail(event.nativeEvent, scrollInset.current))) requestAnimationFrame(followTail);");
	});
	// A follow is queued a frame ahead. Output that arrived just before a drag
	// queued one that then ran mid-fling, carried the list back to its end, and
	// that end restarted the follow: the reader could never scroll away.
	it("never follows new output while the person scrolls", () => {
		expect(source).toContain("if (!followsTail.current || dragging.current) return;");
		expect(source).toContain("if (followsTail.current && !dragging.current) requestAnimationFrame(followTail);");
	});
	// A flick let go near the end still counts as following while it coasts away.
	// With nothing anchored then, an older page landing above threw the reader
	// that page's height up the conversation.
	it("anchors what is on screen from the moment the chat has opened, following or not", () => {
		expect(source).toContain("maintainVisibleContentPosition={visibleContentAnchor(Platform.OS, opened)}");
		expect(source).not.toContain("maintainVisibleContentPosition={{");
		expect(source).toContain("removeClippedSubviews={false}");
		expect(source.match(/followsTail\.current = /g)).toHaveLength(1);
	});
	// Closing a tool call shortened the spacer above the screen a frame later, and
	// the scroll was clamped to the shorter content before moving by as much again.
	it("holds the content's height while a closed row's spacer settles", () => {
		expect(source).toContain("const { floor, holding, settling, onContentHeight } = useContentFloor(following);");
		expect(source).toContain("return floor === undefined ? padded : [padded, { minHeight: floor }];");
		expect(source).toContain("contentHeight.current = height;\n\t\t\t\t\t\t\t\tonContentHeight(height);");
	});
	// An older page that lands for a quote's jump is held like a closed row, and letting go near the end took the list back there.
	it("keeps the follow paused while a jump to a quoted message is under way", () => {
		expect(source).toContain("heldHeightGone: () => {\n\t\t\tif (followsTail.current || dragging.current || Date.now() < leavesEndUntil.current) return;");
		const onScroll = source.slice(source.indexOf("onScroll={(event) => {"));
		expect(onScroll.indexOf("if (resting && Date.now() < leavesEndUntil.current) return notifyRenderViewport();")).toBeGreaterThan(0);
		expect(onScroll.indexOf("Date.now() < leavesEndUntil.current")).toBeLessThan(onScroll.indexOf("const atEnd = "));
	});
	// Following the end past a tall row just opened unmounted it, and it came back folded.
	it("stops following when the reader opens a row, unless the end hardly moved", () => {
		expect(source).toContain("setFollowsTail(false);\n\t\t\topenedEnd.current = end;");
		expect(source).toContain("if (added >= RESUME_SLOP) return setShowJump(true);\n\t\t\tsetFollowsTail(true);");
		expect(source).toContain("useLayoutEffect(() => {\n\t\tif (!following) afterOpening();\n\t}, [afterOpening, following]);");
		expect(source).toContain("<ReaderOpens.Provider value={readerOpens}>");
		expect(source).toContain("if (!openWorked.has(key)) readerOpens();");
		expect(source).not.toContain("setOpen(");
	});
	// iOS reports each instant step of the jump as momentum ending.
	it("lets the jump take the list from a fling still under way", () => {
		expect(source).toContain("const jumpToLatest = () => { endSeek(); releasedAt.current = undefined; setFollowsTail(true); setShowJump(false); scrollToLatest(true); };");
		expect(source).toContain("if (!personSettles(dragging.current, released, releasedAt.current)) {\n\t\t\tdragging.current = false;");
	});
	it("follows again only once the person comes to rest right at the end", () => {
		expect(source).toContain("const resting = atTail(event.nativeEvent, scrollInset.current, RESUME_SLOP);");
	});
	// Android reports momentum after every touch-up, even a still one, so output
	// that lands between letting go at the end and the momentum's end is not
	// followed. It must not count against coming to rest at the end, and a
	// follow that resumes catches up on it.
	it("keeps the release's verdict through Android's still momentum and catches up when the follow resumes", () => {
		expect(source).toContain("onScrollBeginDrag={() => { endSeek(); olderAskedAt.current = undefined; advancedPhase.current = undefined; clearTimeout(heldRelease.current); dragging.current = true; setFollowsTail(false); releasedAt.current = undefined; glide.stop(); sendScroll.current.pending = undefined; sendScroll.current.awaiting = undefined; endSendScroll(); }}");
		expect(source).toContain("onScrollEndDrag={(event) => settle(event, true)}");
		// Only momentum after the person's drag is theirs: Android's for the list's
		// own send scroll stopped the follow and offered the jump unasked.
		expect(source).toContain("onMomentumScrollBegin={() => { if (releasedAt.current) dragging.current = true; }}");
		expect(source).toContain("setFollowsTail(released ? resting : followsAfterRest(releasedAt.current, offset, resting));");
		expect(source).toContain("if (followsTail.current) requestAnimationFrame(followTail);\n\t};");
		expect(source).not.toContain("grewWhileDragging");
	});
	// The jump shows whenever the list is not following, on every path: a drag
	// resting between RESUME_SLOP and TAIL_SLOP neither followed nor offered it,
	// and with different slops per path it showed on settle and hid on the next
	// scroll event.
	it("offers the jump to the newest message whenever the list is not following", () => {
		expect(source).toContain("const resting = atTail(event.nativeEvent, scrollInset.current, RESUME_SLOP);");
		expect(source).toContain("if (atEnd && !dragging.current && !settling()) setFollowsTail(true);");
		expect(source).toContain("setShowJump(!followsTail.current && !atEnd);");
		expect(source).toContain("releasedAt.current = released ? { offset, atEnd: resting } : undefined;\n\t\tsetShowJump(!followsTail.current);");
	});
	// Under a floating composer the list keeps its size and moves its content with the keyboard.
	it("moves its own content with the keyboard under a floating composer", () => {
		expect(source).toContain('keyboardLiftBehavior="always"');
		expect(source).toContain("return { transform: [{ translateY: hold - growth }] };");
	});
	// Lines typed into the composer are scroll room, not a lift of the whole
	// list: lifted, the conversation's start went under the header, out of reach.
	it("gives the composer's typed lines scroll room, so the conversation's start stays reachable", () => {
		expect(source).toContain("extraContentPadding={composerGrowth}");
		expect(source).toContain("const growth = composerGrowth && keyboardOffset === undefined ? composerGrowth.value : 0;");
		expect(source).toContain("keyboardInset.current = Math.max(0, insets.bottom - (composerGrowth ? composerGrowth.value : 0));");
		expect(source).toContain("const overflow = contentHeight.current - (viewportHeight.current - scrollInset.current);");
	});
	// The keyboard shrinks the list while the composer rides up by a transform.
	it("keeps the newest message in view when the list shrinks at its end", () => {
		expect(source).toContain("const shrank = !measured && viewportHeight.current < previous;");
		expect(source).toContain("if ((measured || shrank) && followsTail.current) requestAnimationFrame(() => scrollToLatest(shrank));");
	});
	// Each platform's own floating control (see JumpToLatest), not a bordered pill.
	it("floats the native control over the list", () => {
		expect(source).toContain("const jumpToLatest = () => { endSeek(); releasedAt.current = undefined; setFollowsTail(true); setShowJump(false); scrollToLatest(true); };");
	});
	// Android's native follow (nativeFollow, modules/chat-scroll) moves the list
	// while it follows; every follow JS would make asks it to, so a resume within
	// RESUME_SLOP or a send's scroll that ended short still reaches the end.
	it("hands the follow to native code without dropping it", () => {
		expect(source).toContain("if (follow.native.following()) {\n\t\t\tglide.stop();\n\t\t\tfollow.native.catchUp();\n\t\t\treturn;\n\t\t}");
		// Once native code has the list, a JS glide started meanwhile stops and native finishes the move.
		expect(source).toContain("follow.onTaken = () => {\n\t\tglide.stop();\n\t\tfollow.native.catchUp();\n\t};");
		expect(source).toContain("const sync = () => native.sync(state.opened && state.followsTail.current && !state.dragging.current, state.glides && state.settled);");
		// An empty conversation draws no list, so native code lets go of it.
		expect(source).toContain("if (!listShown) follow.native.release();");
		// Whether to follow is final before the drag lets go of the list.
		expect(source).toContain("setFollowsTail(released ? resting : followsAfterRest(releasedAt.current, offset, resting));\n\t\t// Only once whether to follow is final: the native follow is handed the\n\t\t// list on this write, and an earlier one passed it a stale answer.\n\t\tdragging.current = false;");
		// Floating above what sits over the list's end, so it never moves the
		// composer or the conversation, and fading rather than popping.
		// It steps aside while the composer is open; only the jump re-renders for it.
		expect(source).toContain("{showJump ? <JumpOverlay hidden={jumpHidden} bottom={bottomInset} drop={composerDeficit} rise={keyboardOffset === undefined ? undefined : composerGrowth} onPress={jumpToLatest} /> : null}");
		// `bottomInset` holds the composer open; the jump shows only while it is
		// closed, so it drops by the controls row the closed pill does not draw,
		// rather than floating that far above the pill.
		for (const file of ["./ChatSessionScreen.tsx", "../cloud/CloudSessionScreen.tsx"]) {
			const screen = readFileSync(new URL(file, import.meta.url), "utf8");
			expect(screen).toContain("onExpandedChange={composerOpen.set}");
			expect(screen).toContain("composerDeficit={composerDeficit}\n");
		}
		expect(source).toContain("bottom: Math.max(0, bottom - (drop ? drop.value : 0) + (rise ? rise.value : 0))");
		// Faded as one picture: per-draw fading left the Compose button's shadow
		// and icon layer behind as an empty box while the list scrolled.
		expect(source).toContain("exiting={FadeOut.duration(JUMP_FADE_MS)} needsOffscreenAlphaCompositing");
		expect(source).toContain("<JumpToLatest onPress={onPress} />");
		expect(source).not.toContain("styles.jump");
	});
});

// TurnRollbackButton.test and ElicitationInputField.test render these controls.
describe("turn rollback", () => {
	const actions = source.slice(source.indexOf("function TurnActions"), source.indexOf("function SystemSignal"));

	// Forgetting a turn cannot be undone, so the control asks through the
	// system's destructive alert rather than a card drawn into the timeline.
	it("offers the confirming control on a settled turn the provider knows", () => {
		expect(actions).toContain("const canRollBack = settled && Boolean(onRollback) && Boolean(turn.providerTurnId) && !turn.rolledBack;");
		expect(actions).toContain("{canRollBack && onRollback ? <TurnRollbackButton turnId={turn.id} onRollback={onRollback} compact /> : null}");
		// Fork shares the row: it shows on a turn a fork can copy, beside Roll back.
		expect(actions).toContain("const canFork = Boolean(onFork) && forkableTurn(turn);");
		expect(actions).toContain("{canFork && onFork ? <TurnForkButton turnId={turn.id} onFork={onFork} compact /> : null}");
		expect(actions).not.toContain("rollbackConfirm");
		expect(actions).not.toContain("setConfirming");
	});
});

describe("elicitation boolean input", () => {
	// React Native's Android switch is the older SwitchCompat, beside M3 controls
	// everywhere else in the flow.
	it("hosts the universal native switch", () => {
		expect(source).toContain("<ElicitationInputField key={name}");
		expect(fieldSource).toContain('import { Switch } from "@expo/ui";');
		expect(fieldSource).toContain('import { InlineHost } from "../native-host";');
		for (const file of [source, fieldSource]) expect(file).not.toMatch(/import \{[^}]*\bSwitch\b[^}]*\} from "react-native"/);
	});
});

describe("request cards in the timeline", () => {
	const approval = source.slice(source.indexOf("function ApprovalCard"), source.indexOf("function UserInputCard"));
	const input = source.slice(source.indexOf("function UserInputCard"), source.indexOf("function CompactionMarker"));

	// As in the composer's RequestCard: the press tapped and nothing said whether
	// the answer landed. Now the outcome is the one haptic.
	it("buzz once, when an answer lands or fails", () => {
		expect(approval).toMatch(/onDecide\(activity\.requestId \?\? "", decision\.id\)\s*\.then\(\(\) => haptics\.success\(\)\)/);
		expect(approval).toMatch(/setSubmitError\(userFacingError\(cause\)\);\s*haptics\.error\(\);/);
		expect(approval).toContain("primary: decision.id === primaryId,");
		expect(input).toMatch(/await onResolve\(activity\.requestId, action, content\);\s*haptics\.success\(\);/);
		expect(input).toMatch(/setSubmitError\(userFacingError\(cause\)\);\s*haptics\.error\(\);/);
		for (const label of ['label="Cancel" reportsOutcome', '"Decline" : "Skip"} reportsOutcome', '"Open link"} primary reportsOutcome', "step.primaryLabel} primary reportsOutcome"]) {
			expect(input).toContain(label);
		}
	});

	// Advancing to the next question is silent, so going back must be too.
	it("step between questions without a haptic either way", () => {
		expect(input).toContain('label="Back" reportsOutcome');
		expect(input).toMatch(/if \(hasNextQuestion\) \{\s*setActiveQuestion\(\(current\) => current \+ 1\);\s*return;\s*\}/);
	});

	// As on desktop, Allow Once is the prominent action and Deny a secondary one.
	// The first decision used to be prominent, and Claude lists Deny first.
	it("make the approval's primary action the one desktop does", () => {
		expect(approval).toContain("const primaryId = primaryDecisionId(activity.decisions);");
		expect(approval).not.toContain("index === 0");
	});

	// Deny, Allow Once and Always Allow stay on one line, whatever their labels
	// or the text size: one native row lays them out, instead of a wrapping view.
	it("keep the approval's decisions on one line", () => {
		expect(approval).toContain("<ElicitationActionRow reportsOutcome actions={activity.decisions.map((decision) => ({");
		expect(approval).not.toContain("<ElicitationAction ");
		expect(source).not.toMatch(/approvalActions: \{[^}]*flexWrap/);
	});

	// The button sizes itself to its label; a width guessed from the label's
	// length only cut long decisions short.
	it("let each decision size itself", () => {
		expect(approval).not.toContain("width=");
		expect(source).not.toContain("actionControlWidth");
	});
});

describe("disclosure rows", () => {
	// Opening a fold or a page is not a haptic moment on either platform.
	it("toggle and navigate without a haptic", () => {
		expect(source).not.toContain("haptics.tap()");
		expect(source).not.toContain("haptics.select()");
	});

	it("draw the system's disclosure chevron", () => {
		expect(source).not.toMatch(/<Feather name=\{[^}]*chevron/);
		expect(source.match(/<FoldChevron open=/g)?.length).toBeGreaterThanOrEqual(11);
	});
});

describe("letter case", () => {
	// Neither HIG nor Material sets labels in tracked capitals; they read as shouting.
	it("labels in sentence case", () => {
		for (const label of ["STEERED", "AGENT TYPED", "SUBAGENT", "HISTORY COMPACTED", "STILL CHANGING", "GROWING", "PROGRESS", "FULL"]) expect(source).not.toContain(label);
		for (const label of [">Agent typed<", "Subagent · {count}", ">Growing<", "label=\"Progress\""]) expect(source).toContain(label);
		expect(source).not.toContain("{label.toUpperCase()}");
		expect(source).not.toContain('textTransform: "uppercase"');
		expect(source).not.toContain("letterSpacing");
	});
});

describe("card shape", () => {
	const styles = source.slice(source.indexOf("const makeStyles"));

	// r8 with 1px, r12 with a hairline and r16 had grown up side by side.
	it("gives every card one radius and one edge width", () => {
		expect(styles).toContain('const card = { borderRadius: radius.md, borderCurve: "continuous", borderWidth: rowDividerWidth } as const;');
		for (const name of ["systemSignal", "planCard", "errorCard"]) expect(styles).toMatch(new RegExp(`\\n\\t+${name}: \\{ \\.\\.\\.card,`));
		expect(styles).not.toMatch(/borderRadius: \d/);
		// The origin message's 2pt bar is a quote mark, not an edge.
		expect(styles).not.toMatch(/[bB]order(?!LeftWidth: 2)\w*Width: \d/);
		expect(styles).not.toContain("hairlineWidth");
	});
});

describe("timeline rows", () => {
	const styles = source.slice(source.indexOf("const makeStyles"));

	it("are touch targets that press the platform's way", () => {
		for (const row of ["subagentHeader", "planHeader", "fileRowTap", "originMore"]) expect(styles).toMatch(new RegExp(`\\n\\t+${row}: \\{[^}]*minHeight: touchTarget`));
		// Steps and runs draw at the desktop's compact height and press through the rest of a full target.
		for (const row of ["activityRow", "runSummary", "liveRow"]) expect(styles).toMatch(new RegExp(`\\n\\t+${row}: \\{ minHeight: STEP_ROW_HEIGHT,`));
		expect(source.match(/hitSlop=\{STEP_ROW_SLOP\}/g)?.length).toBeGreaterThanOrEqual(7);
		expect(source.match(/usePressFeedback\("row"\)/g)?.length).toBeGreaterThanOrEqual(10);
		expect(source).not.toContain("press.opacity");
		expect(styles).toMatch(/\n\t+statusRow: \{ minHeight: touchTarget,/);
		expect(source).not.toContain("STATUS_ROW_HEIGHT");
	});

	it("show work in progress with the system spinner", () => {
		expect(source).not.toContain("<ActivityIndicator");
	});

	// Retry is a control, so it takes the system's glyph rather than a timeline one.
	it("retry a failed attachment under the system refresh glyph", () => {
		const attachment = source.slice(source.indexOf("function StagedAttachment"), source.indexOf("function deliveryCopy"));
		expect(attachment).toContain('<AppSymbol name="refresh" size={iconSize.xs} color={t.textTertiary} />');
		expect(attachment).not.toContain("refresh-cw");
	});

	it("set nothing below 13pt", () => {
		expect(styles).not.toContain("type.caption2");
		expect(styles).not.toContain("type.caption1");
		expect(styles).toMatch(/turnState: \{[^}]*type\.footnote\.fontSize, lineHeight: type\.footnote\.lineHeight/);
	});

	// The status row takes the startup checklist header's place, so the two are
	// one size and the handoff does not jump.
	it("match the startup checklist header they hand off to", () => {
		const startup = readFileSync(new URL("./SessionStartup.tsx", import.meta.url), "utf8");
		expect(startup).toMatch(/\n\theader: \{ minHeight: touchTarget,/);
		expect(startup).toMatch(/headerLabel: \{[^}]*type\.footnote\.fontSize, lineHeight: type\.footnote\.lineHeight/);
		expect(styles).toMatch(/\n\t+statusRow: \{ minHeight: touchTarget,[^}]*paddingVertical: space\.xs, borderBottomWidth: rowDividerWidth/);
		expect(startup).toMatch(/\n\theader: \{[^}]*paddingVertical: space\.xs, borderBottomWidth: rowDividerWidth/);
	});

	// The bullet's column is one line of the path at the user's text size, so the
	// bullet stays level with the path's first line as the text grows.
	it("draw a file list's bullets beside the selectable path", () => {
		const fileList = source.slice(source.indexOf("function FileList"), source.indexOf("function printable"));
		expect(fileList).toContain("<FirstLineMarker lineStyle={styles.fileLine} style={styles.fileBulletColumn}><View style={styles.fileBullet} /></FirstLineMarker>");
		expect(fileList).not.toContain("•");
		expect(styles).toContain("filePath: { flex: 1, color: t.textSecondary, ...fileLine },");
		expect(styles).not.toMatch(/fileBullet: \{[^}]*marginTop/);
	});
});

describe("state in words", () => {
	it("names a failed command or tool call instead of only turning it red", () => {
		const command = source.slice(source.indexOf("function GenericActivityRow"), source.indexOf("function TerminalInput"));
		const tool = source.slice(source.indexOf("function McpToolRow"), source.indexOf("function JsonPayload"));
		const state = source.slice(source.indexOf("function StepState"), source.indexOf("function commandHasBody"));
		expect(command).toContain("<StepState activity={activity} failed={failed} />");
		expect(tool).toContain("<StepState activity={activity} failed={failed} />");
		expect(state).toContain('outcome.tone === "exit" ? styles.stepExit : outcome.tone === "failed" ? styles.runFailed : styles.activityStopped');
	});

	it("shows an edit's line counts beside how it ended, not instead of it", () => {
		const edit = source.slice(source.indexOf("function FileChangeActivity"), source.indexOf("function FileChangeRow"));
		const state = source.slice(source.indexOf("function StepState"), source.indexOf("function commandHasBody"));
		expect(edit).toContain("<StepState activity={activity} failed={failed} />");
		expect(edit).toContain("{files.length > 0 && !stepInProgress(activity) ? <DiffStat");
		expect(state).not.toContain("DiffStat");
	});

	it("heads the empty conversation", () => {
		expect(source).toContain('<Text accessibilityRole="header" style={styles.emptyTitle}>');
	});
});

describe("message edit list identity", () => {
	it("keeps the editable sets' identity while their contents are unchanged", () => {
		expect(source).toContain("if (!sameEditableTurns(editsRef.current, nextEdits)) editsRef.current = nextEdits;");
		expect(source).toContain("const rowState = useMemo(() => ({ openWorked, edits, editDraft, firstNewId, roomKey, room, roomItem, sentAt }), [editDraft, edits, firstNewId, openWorked, room, roomItem, roomKey, sentAt]);");
	});
});


describe("following the newest message", () => {
	it("opens on the newest rows instead of drawing the oldest and jumping to an undrawn end", () => {
		expect(source).toContain("openedAt.current ??= openingRow(groups.length, OPENING_ROWS);");
		expect(source).toContain("initialScrollIndex={initialScrollIndex > 0 ? initialScrollIndex : undefined}");
		expect(source).toContain("if (index === initialScrollIndex && followsTail.current) {");
	});

	// Drawn while it scrolled the rest of the way as rows measured, the
	// conversation showed and then slid down to the newest message.
	it("stays hidden until its opening scroll holds still, and no longer than a moment", () => {
		expect(source).toContain("style={[styles.list, !opened && styles.opening]}");
		expect(source).toContain("opening: { opacity: 0 },");
		expect(source.match(/settleOpening\(\);/g)).toHaveLength(2);
		expect(source).toContain("const cap = setTimeout(() => setOpened(true), OPENING_REVEAL_CAP_MS);");
	});

	// The composer's height comes in after a short settle, later than the list
	// held still: the conversation showed padded for no composer, and then slid
	// up by the composer's height on every open.
	it("stays hidden until the composer over its end is measured", () => {
		const settle = source.slice(source.indexOf("const settleOpening = () => {"), source.indexOf("const cap = setTimeout"));
		expect(settle).toMatch(/if \(insetsPending\) return;\n\t\topeningSettle\.current = setTimeout\(reveal, OPENING_SETTLE_MS\);/);
		// The padding's own size change restarts the wait, not the inset's arrival.
		expect(source).not.toMatch(/\[insetsPending\]\);/);
	});

	// JS busy rendering a long conversation ran the wait out in the same frame
	// as the opening's scroll to the end, before that scroll had reported: the
	// conversation showed and then jumped there.
	it("is shown only resting at the end it opens to", () => {
		const reveal = source.slice(source.indexOf("const reveal = () => {"), source.indexOf("const settleOpening = () => {"));
		expect(reveal).toContain("if (followsTail.current && Math.abs(end - scrollOffset.current) > 1 && (scrolledToEnd.current === undefined || Math.abs(end - scrolledToEnd.current) > 1)) {\n\t\t\topeningSettle.current = setTimeout(reveal, OPENING_SETTLE_MS);\n\t\t\treturn;\n\t\t}\n\t\tsetOpened(true);");
		// Android often reports no event for our own scroll there: waiting on one held every opening to the cap.
		expect(source).toContain("\t\tscrolledToEnd.current = endOffset();\n\t};");
	});

	// Rows still measured in the frames after the list appeared (its next
	// batch), and following there with a glide read as the conversation
	// scrolling as it opened. Until it holds still once more, follows snap.
	it("snaps to the end until it has settled after the reveal, and no longer than a moment", () => {
		const settle = source.slice(source.indexOf("const settleOpening = () => {"), source.indexOf("// Held above the virtualized list"));
		expect(settle).toMatch(/if \(opened\) \{\n\t\t\topeningSettle\.current = setTimeout\(settleFollow, OPENING_SETTLE_MS\);\n\t\t\treturn;/);
		expect(settle).toContain("const cap = setTimeout(settleFollow, OPENING_REVEAL_CAP_MS);");
		expect(settle).toContain("}, [opened]);");
		// A render as it settled ran the list's next batch, whose rows moved the end it then glided to.
		expect(source).toContain("const settleFollow = () => {\n\t\tfollow.settled = true;\n\t\tfollow.sync();\n\t};");
		expect(source).not.toContain("setSettled");
	});

	it("stops following on the person's own drag and resumes only at rest at the end", () => {
		expect(source).toContain("onScrollBeginDrag={() => { endSeek(); olderAskedAt.current = undefined; advancedPhase.current = undefined; clearTimeout(heldRelease.current); dragging.current = true; setFollowsTail(false); releasedAt.current = undefined; glide.stop(); sendScroll.current.pending = undefined; sendScroll.current.awaiting = undefined; endSendScroll(); }}");
		expect(source).toContain("onScrollEndDrag={(event) => settle(event, true)}");
		expect(source).toContain("onMomentumScrollEnd={settle}");
		expect(source).toContain("const atEnd = resting && !followsTail.current && committedEnd() - scrollOffset.current < RESUME_SLOP;");
		expect(source).toContain("if (atEnd && !dragging.current && !settling()) setFollowsTail(true);");
		// A scroll event alone never turns the follow off: rows drawn above change
		// the content's size mid-drag without the person having left the end.
		expect(source).not.toMatch(/followsTail\.current = contentSize\.height/);
		expect(source).toContain("if (followsTail.current && !dragging.current) requestAnimationFrame(followTail);");
	});
	// A follow from JS mid-keyboard jumped the list to the keyboard's end and back.
	// A tap on a reply gives its selectable text focus; the list scrolled that
	// text into view just as the keyboard began to close.
	it("does not scroll to text a tap has focused", () => {
		expect(source).toContain("scrollsChildToFocus={false}");
		// Through the list's stable forwarders, so the memoized turn keeps its render.
		expect(source).toContain("onEditFocus={rowHandlers.revealEdit}");
		expect(source).toContain("rowHandlers = useStableFunctionProps({ onDecide, onResolveInput, onRollback, onFork, startEdit, cancelEdit, submitEdit, revealEdit, toggleWorked })");
	});

	// With focus scrolling off, a request form's field reveals itself when it
	// takes focus, after the keyboard opens, and only when it is hidden. Only the
	// newest focus scrolls (createFieldReveals, tested in fieldReveal.test.ts).
	it("reveals a focused request field above the keyboard and the composer", () => {
		expect(source).toContain("<RevealFocusedField.Provider value={revealField}>");
		expect(source).toContain("const [fieldReveals] = useState(() => createFieldReveals(Keyboard, FIELD_REVEAL_WAIT_MS));");
		expect(source).toContain("useEffect(() => fieldReveals.cancel, [fieldReveals]);");
		expect(source).toContain("if (target === undefined || !isCurrent()) return;");
		expect(source).toContain("visibleBottom: Math.min(listBottom, keyboardTop ?? listBottom) - bottomInset - space.md,");
		expect(source).toContain("if (fieldRevealOffset({ ...spans, offset: 0 }) === undefined) return;");
	});

	it("holds a follow to the end while the keyboard moves, and makes it once it stops", () => {
		expect(source).toContain("if (keyboardOffset !== undefined && keyboardMoving.value) {");
		expect(source).toContain("useEffect(() => onKeyboardEnd(() => latestFollow.current()), [onKeyboardEnd]);");
		// One keyboard handler for the screen (see KeyboardMotionScope), not one of its own.
		expect(source).not.toContain("useKeyboardHandler(");
	});
});

describe("plan activity row", () => {
	const planActivity = source.slice(source.indexOf("function PlanActivity"), source.indexOf("function ActivityRun"));

	it("draws the plan as the desktop does, without the summary as a title or a live state", () => {
		// The summary repeats the count and current step ("Plan 3/7: <step>"), and the
		// row's status is "running" while any step is unfinished, not while the turn runs.
		expect(planActivity).toContain("<TurnPlan plan={{ explanation: activity.detail?.explanation, steps }} />");
		expect(planActivity).not.toMatch(/<TurnPlan[^>]*\b(title|live)=/);
	});
});

// Each keyboard frame committed the keyboard's transforms through React's
// shadow tree, and every Compose host re-measured for the keyboard's insets.
describe("keyboard frames on Android", () => {
	const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

	it("applies Reanimated's non-layout props without a shadow tree commit", () => {
		const pkg = JSON.parse(read("../../package.json")) as { reanimated?: { staticFeatureFlags?: Record<string, boolean> } };
		expect(pkg.reanimated?.staticFeatureFlags?.ANDROID_SYNCHRONOUSLY_UPDATE_UI_PROPS).toBe(true);
	});

	it("keeps the keyboard from Compose hosts that ignore it", () => {
		const patch = read("../../patches/@expo+ui+58.1.2.patch");
		expect(patch).toContain("+    if (previous != null && previous != insets && sameButKeyboard(previous, insets)) {");
		expect(patch).toContain("+    return super.dispatchApplyWindowInsets(withoutKeyboard(insets))");
		expect(patch).toContain("+    if (heldInsetsAnimations.remove(animation)) return");
		expect(patch).toContain("restProps.ignoreSafeAreaKeyboardInsets ?? !restProps.useViewportSizeMeasurement");
	});
});

describe("conversation list row motion", () => {
	// Reanimated 4.5 holds a moved view at its old frame and steps it over on the
	// UI thread. A stall longer than the move leaves only the last frame, which
	// 4.5 drops, so the view stays put while the rows around it move: a settled
	// turn's reply was drawn over the next turn. List rows jump instead.
	const rowFiles = ["ChatTimeline.tsx", "TurnFoldMotion.tsx", "SessionStartup.tsx", "TurnPlan.tsx", "ChatMarkdown.tsx", "AutomationMessage.tsx", "RenderFrame.tsx"];
	it.each(rowFiles)("%s gives no list row a layout transition", (file) => {
		const rowSource = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
		expect(rowSource).not.toMatch(/\blayout=\{/);
		expect(rowSource).not.toMatch(/\b(Linear|Curved|Entering|Sequenced|Fading|Jumping)Transition\b/);
	});

	// With the rows below jumping into its place, a fading-out fold body would
	// sit under them until the fade ends.
	it("opens a fold with a fade and closes it at once", () => {
		const motion = readFileSync(new URL("./TurnFoldMotion.tsx", import.meta.url), "utf8");
		expect(motion).toContain("entering={FadeIn.duration(CROSSFADE_MS)}");
		expect(motion).not.toContain("exiting=");
	});
});

describe("row taps", () => {
	// On iOS a press measured against a stale scroll position is dropped at the finger's first tiny move.
	it("keeps a press on every step row and the Worked for row while the finger is down", () => {
		const rows = source.match(/hitSlop=\{STEP_ROW_SLOP\}[^\n]*/g) ?? [];
		expect(rows.length).toBeGreaterThan(0);
		for (const row of rows) expect(row).toContain("pressRetentionOffset={STEP_ROW_HOLD}");
		expect(turnSummarySource).toContain("onPress={onToggle}\n\t\tpressRetentionOffset={STEP_ROW_HOLD}");
	});
});

describe("rendered pages", () => {
	// A cloud session's chat frames its control plane's pages; a machine's chat never does.
	it("reads a cloud render route only inside a cloud session's chat", () => {
		expect(source).toContain("const cloudChat = useCloudChat();");
		expect(source).toContain('readRenderRef(item.detail, cloudChat ? "cloud" : "machine")');
		for (const screen of ["../cloud/CloudSessionScreen.tsx", "../cloud/CloudReviewerScreen.tsx"]) {
			expect(readFileSync(new URL(screen, import.meta.url), "utf8"), screen).toMatch(/<CloudChatScope value>\s*<ChatTimeline/);
		}
	});
});
