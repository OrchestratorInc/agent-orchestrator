import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { space, touchTarget } from "../tokens";

function source(relativePath: string): string {
	return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
}

const composer = source("./ChatComposer.tsx");
// The dock and pill rules ChatComposer shares with ReviewerComposer.
const composerStyles = source("./composerStyles.ts");

/** The body of one entry in the composer's stylesheet, shared or its own. */
function styleRule(name: string): string {
	const rule = new RegExp(`\\n\\t${name}: \\{([^}]*)\\}`);
	const match = composerStyles.match(rule) ?? composer.match(rule);
	expect(match, `${name} rule`).not.toBeNull();
	return match?.[1] ?? "";
}

describe("chat composer pill", () => {
	// Picked photos and files ride inside the pill over the field, as part of
	// the message, rather than as a strip of chips stacked on top of it.
	it("draws attachments inside the pill, over the field", () => {
		const pill = composer.slice(composer.indexOf("{requestCard ?? <View style={[styles.composer"));
		const tray = pill.indexOf("<ComposerAttachmentTray items={trayItems}");
		expect(tray).toBeGreaterThan(0);
		expect(tray).toBeLessThan(pill.indexOf("<ComposerField"));
		expect(composer.indexOf("<ComposerAttachmentTray")).toBe(composer.indexOf("<ComposerAttachmentTray items={trayItems}"));
		expect(composer).toContain("useMemo(() => composerTrayItems(attachments), [attachments])");
	});

	// The row is one capsule: attach, field, dictation and the one filled control
	// that commits. A border plus a fill made it read as a box with buttons in it.
	it("draws a single borderless capsule", () => {
		const pill = styleRule("composer");
		expect(pill).toContain("borderRadius: COMPOSER_RADIUS");
		expect(composer).toContain("...composerStyleRules(t),");
		expect(pill).not.toContain("borderWidth");
		expect(pill).not.toContain("borderColor");
		// No fill under the glass: an opaque pill under a material is the one
		// arrangement that turns it grey. Android, which has no material, keeps the
		// elevated fill.
		expect(pill).toContain('backgroundColor: composerGlassSupported ? "transparent" : t.bgElevated');
	});

	it("lays the glass behind the row, sized by the pill itself", () => {
		// The material is handed a radius and nothing else: the pill owns its height,
		// the host fills the pill and the material fills the host. Three attempts at
		// sizing it from something read at runtime — a layout measurement, the space
		// SwiftUI was proposed mid-animation, a content-height count — each ended with
		// the material a different size from the pill behind it, and all three are read
		// while the keyboard is still moving. Filling reads nothing.
		expect(composer).toContain("<ComposerGlass radius={COMPOSER_RADIUS} />");
		expect(composer).not.toContain("<ComposerGlass height=");
		// The field grows by itself while glass fills the pill: no measured height
		// on either. One set from the content-size event lagged a line behind, so
		// each new line first scrolled the field and cut off its top line.
		expect(composer).not.toContain("onContentSizeChange");
		expect(composer).not.toContain("fieldHeight");
		expect(styleRule("composer")).toContain("minHeight: COMPOSER_HEIGHT");
		expect(styleRule("composerRow")).toContain("maxHeight: COMPOSER_MAX_HEIGHT");
		expect(styleRule("composerRow")).toContain('alignItems: "flex-end"');
		expect(styleRule("input")).toContain("minHeight: COMPOSER_FIELD_HEIGHT");
		expect(styleRule("input")).toContain("maxHeight: COMPOSER_FIELD_MAX_HEIGHT");
		// `false`: the material must not take the touch. The field is inside this
		// pill, and an interactive material only passes taps that land on its own
		// content — typing would stop working.
		expect(source("./composer-glass.ios.tsx")).toContain("glassPanel(radius, undefined, false)");
		expect(source("./composer-glass.ios.tsx")).toContain("frame({ maxWidth: 2000, maxHeight: 2000 })");
	});

	it("does not clear a newer draft when an earlier send completes", () => {
		expect(composer).toContain('const unchanged = (clearedAtSend ? current === "" : current === text) && currentQuotes === quotes;');
		expect(composer).toContain('if (!unchanged) return AsyncStorage.setItem(draftKey, encodeResponseDraft(current, currentQuotes, pickedReferences.current));');
		expect(composer).toContain('if (!clearedAtSend && latestText.current === text && latestQuotes.current === quotes) {');
	});

	// The conversation shows a plain message the moment it is sent, so the field
	// empties then too; a failed send puts the text back unless more was typed.
	it("empties the field at send for a plain message and restores it if the send fails", () => {
		expect(composer).toContain("const clearedAtSend = attachments.length === 0 && quotes.length === 0 && (route === \"steer\" || !sendWaits);");
		// A send that waits in the queue has no early copy, so its text stays until it lands.
		expect(composer).toContain("const sendWaits = sendWaitsInQueue(snapshot);");
		// The emptied field is not saved as the draft while the send is in flight.
		expect(composer).toContain("if (sendsInFlight.has(draftKey) && !text && quotes.length === 0 && !heldSinceSend.current) return;");
		// A draft typed after the send and then cleared is saved as cleared.
		expect(composer).toContain("heldSinceSend.current = false;");
	});

	// A composer opened while a send is in flight (the person left and came back)
	// must not load its text as a draft, and a send that fails restores into it;
	// success removes only the sent copy, not a draft saved since.
	it("keeps a send in flight out of composers opened meanwhile", () => {
		expect(composer).toContain('const sending = draft.text === sendsInFlight.get(draftKey);\n\t\t\t\tconst text = sending ? "" : draft.text;');
		expect(composer).toContain([
			"if (await AsyncStorage.getItem(draftKey) !== sentDraft) return;",
			"if (!unchanged) return AsyncStorage.setItem(draftKey, encodeResponseDraft(current, currentQuotes, pickedReferences.current));",
			"await AsyncStorage.removeItem(draftKey);",
		].join("\n\t\t\t\t\t"));
		expect(composer).toContain("listeners.add(restore);");
		expect(composer).toContain("if (sendsInFlight.get(draftKey) === text) sendsInFlight.delete(draftKey);\n\t\t\t\tsendFailed(draftKey, text, references);");
	});

	// The banner's Retry resends it under the same key; the field offering it too
	// meant a send after Discard could arrive twice. Discard gives the text back.
	it("leaves a send the daemon may have to its banner", () => {
		expect(composer).toContain("if (clearedAtSend && deliveryUncertain(cause)) {");
		expect(composer).toContain("if (await AsyncStorage.getItem(draftKey) === sentDraft) await AsyncStorage.removeItem(draftKey);");
		expect(composer).toContain("latestText.current = discardedSend.text;\n\t\tsetText(discardedSend.text);");
	});

	it("tells the screen whether a send closes the keyboard", () => {
		expect(composer).toContain("else Keyboard.dismiss();\n\t\tonSendStart?.(from !== \"keyboard\");");
	});

	it("uses the latest native text when a pasted draft grows before React renders", () => {
		expect(composer).toContain("onChangeText={takeField}");
		expect(composer).toContain("latestText.current = next;\n\t\tsetText(next);");
		expect(composer).toContain('latestText.current = "";\n\t\t\tsetText("");');
	});

	// A running turn shows only its stop button: no mic beside it.
	it("drops the mic while the stop button shows, and keeps the send a filled circle", () => {
		expect(composer).not.toContain("MicKey");
		expect(styleRule("send")).toContain("backgroundColor: t.accent");
	});

	// The press used to tap and the landing to buzz success: two haptics for one
	// send. The one that stays is the outcome.
	it("fires one haptic per send, when it lands", () => {
		expect(composer).toContain('onPress={() => send("send")}');
		expect(composer).toContain('onPress={() => send("steer")}');
		expect(composer).not.toMatch(/haptics\.tap\(\);\s*void submit/);
		expect(composer).not.toMatch(/haptics\.tap\(\);\s*set(Promoting|Cancelling)QueuedTurnId/);
	});

	it("gives every small control in and around the pill a full touch target", () => {
		for (const rule of ["removeQuote", "queueSteer", "queueDelete", "steerAction", "roundTarget"]) {
			expect(styleRule(rule), rule).toContain("width: touchTarget, height: touchTarget");
		}
		expect(composer).toContain("hitSlop={{ top: CHIP_SLOP, bottom: CHIP_SLOP }}");
		expect(composer).not.toContain("hitSlop={7}");
	});

	// The button alone would announce a bare "Answer", with no word of which
	// request it brings back.
	it("names the request a screen reader would bring back", () => {
		expect(composer).toContain("accessibilityLabel={`${request.title}. Answer it`}");
		expect(composer).toContain('accessibilityActions={[{ name: "activate", label: "Answer" }]}');
		expect(composer).toContain("onAccessibilityTap={onRestoreRequest}");
		expect(composer).toContain('<View importantForAccessibility="no-hide-descendants">\n\t\t\t\t\t<Button title="Answer"');
	});

	// The level is otherwise only a bar's width and colour.
	it("gives the context meter a value a screen reader can read", () => {
		expect(composer).toContain('<View accessible accessibilityRole="progressbar" accessibilityLabel="Context window" accessibilityValue={contextMeter.accessibilityValue}');
	});

	it("opens the row with a plus rather than a paperclip", () => {
		expect(source("./ChatAttachmentMenu.tsx")).toContain('<AppSymbol name="add"');
	});

	// The dock used to swap its inset for the keyboard gap on a visibility flag,
	// and that flag turns over when the keyboard has finished hiding — so the
	// composer, and the model label above it, spent the whole closing animation one
	// inset too low and then jumped into place at the end.
	// The ride lives in one place (composerDock), and every docked composer
	// takes it: New task kept an older copy and glitched as the keys came up.
	it("rides the keyboard's own progress instead of switching inset on a flag", () => {
		const dock = source("./composerDock.ts");
		expect(dock).toContain("useReanimatedKeyboardAnimation()");
		expect(dock).toContain("const inset = restingInset - KEYBOARD_DOCK_GAP;");
		expect(dock).toContain("if (override !== undefined) return { transform: [{ translateY: inset * override }] };");
		expect(dock).toContain("return { transform: [{ translateY: inset * keyboard.progress.value }] };");
		for (const docked of [composer, source("./ReviewerComposer.tsx"), source("../../app/spawn.tsx")]) {
			expect(docked).toContain("useComposerDockRise(restingInset, dockRiseOverride)");
			expect(docked).not.toContain("KEYBOARD_DOCK_GAP) *");
		}
	});
	// On Android the keyboard's last stretch passes behind the navigation bar;
	// riding it there left the dock drifting down after the keys had gone.
	it("rests on Android as soon as the keyboard passes behind the navigation bar", () => {
		expect(source("./composerDock.ts")).toContain('if (Platform.OS === "android") return { transform: [{ translateY: Math.min(-keyboard.height.value, inset) }] };');
		expect(composer).toContain("{ paddingBottom: restingInset }");
		expect(composer).not.toContain("dockInset(");
	});
});

describe("composer controls row", () => {
	const control = source("./ChatTurnSettingsControl.tsx");

	// "GPT-5.6-Sol · Medium · Ask when unsure" is the longest thing in the row, and
	// the delivery note or steer can join it. The settings control is the one
	// that yields, clipped so a label that fails to truncate cannot paint over its
	// neighbours.
	it("lets the settings label yield", () => {
		expect(styleRule("settingsSlot")).toContain("flex: 1, minWidth: 0");
		expect(styleRule("settingsSlot")).toContain("overflow: \"hidden\"");
		expect(control).toContain('<Text maxLines={1} overflow="ellipsis"');
	});
});

describe("collapsed and expanded composer", () => {
	// Collapsed, a slim pill under the session's chips; writing grows it into a
	// card with the turn settings between attach and the round button. The mic
	// takes it back to the slim pill.
	it("opens on focus and stays open while anything waits to be sent, until the mic opens", () => {
		expect(composer).toContain("const dictating = listening || transcribing;");
		// `keyboardSend.holding` covers a hardware-Return send, whose read-only field
		// is away for a moment after the draft clears (see useKeyboardSendRefocus).
		expect(composer).toContain("const expanded = !slimDictation && (inlineDictation || focused || keyboardSend.holding || hasDraft || attachments.length > 0);");
		expect(composer).toContain('<Animated.View pointerEvents={expanded ? "box-none" : "none"}');
	});

	// Moving the field between two parents would remount it and drop the keyboard.
	it("keeps the field in one row in both shapes", () => {
		expect(composer.match(/<ComposerField\n/g)).toHaveLength(1);
		expect(composer.match(/\{attachMenu\}/g)).toHaveLength(1);
		expect(composer.match(/\{roundButton\}/g)).toHaveLength(1);
	});

	// Reduce Motion turns the opening spring into a cut.
	it("opens without motion under Reduce Motion", () => {
		expect(composer).toContain("openness.value = reduceMotion ? withTiming(expanded ? 1 : 0, { duration: 0 }) : withSpring(expanded ? 1 : 0, COMPOSER_SPRING);");
	});

	// The round button: stop the mic, stop the turn, send, or dictate, by what
	// the prompt holds. Dictating from the empty mic drops the keyboard; the card's
	// own mic beside send dictates into the draft in place.
	it("follows the prompt with one round button", () => {
		expect(composer).toContain('const primary = listening ? "stopDictation" : transcribing ? "transcribing" : primaryAction === "stop" ? "stopTurn" : nothingToSend && canDictate ? "dictate" : "send";');
		expect(composer).toContain('onPress={() => { if (inlineDictation) { finishInline(); return; } if (primary === "dictate") Keyboard.dismiss(); voice.toggleLatched(); }}');
	});
});

describe("composer chips", () => {
	// The session's PR, what it changed, its device, the context meter and the account's
	// quota sit over the composer, open or not.
	it("shows the session's state as chips that say where they lead", () => {
		expect(composer).toContain("const chips = presence || prChip || changes || device || contextMeter || quotaChip ?");
		expect(composer).toContain('accessibilityHint="Lists who has this session open" onPress={presence.onPress}');
		expect(composer).toContain(`accessibilityHint={prChip.rows.length > 1 ? "Lists this worker's pull requests" : "Opens the pull request review"} onPress={openPullRequests}`);
		expect(composer).toContain('accessibilityHint="Opens the changed files" onPress={changes.onOpen}');
		expect(composer).toContain('accessibilityHint="Opens the device screen" onPress={device.onOpen}');
		expect(composer).toContain('accessibilityHint="Opens context and usage" onPress={onOpenUsage}');
	});

	// The row scrolls sideways with no indicator, and the quota chip is the only
	// quota warning: last, behind a PR and a changes chip, it starts off screen.
	it("puts the quota chip right after the people chip, ahead of the PR, changes and context chips", () => {
		const at = (marker: string) => {
			const index = composer.indexOf(marker);
			expect(index, marker).toBeGreaterThan(-1);
			return index;
		};
		const quota = at("{quotaChip ? <ComposerChip");
		// Only the people chip, a pair of circles, comes before it.
		expect(at("{presence ? <ComposerChip")).toBeLessThan(quota);
		expect(quota).toBeLessThan(at("{prChip ? <ComposerChip"));
		expect(quota).toBeLessThan(at("{changes ? <ComposerChip"));
		expect(quota).toBeLessThan(at("{contextMeter ? <View"));
	});

	// Android sends a touch only inside the parent's bounds: a chip wrapped for its
	// shadow keeps its slop's taps only if the wrapper is a full touch target tall.
	it("keeps an Android chip's full touch target under a capsule-sized shadow", () => {
		expect(composer).toContain('return Platform.OS === "android" ? <View style={styles.chipTouch}><View style={styles.chipShadow} />{chip}</View> : chip;');
		expect(composer).toContain("chipTouch: { marginVertical: -CHIP_SLOP, paddingVertical: CHIP_SLOP },");
		expect(composer).toContain('chipShadow: { position: "absolute", top: CHIP_SLOP, left: 0, right: 0, height: CHIP_HEIGHT,');
		// The wrapper is the capsule plus a slop above and below, and it must reach
		// 44 points, the platforms' minimum, whatever the tokens become.
		expect(styleRule("chip")).toContain("height: CHIP_HEIGHT,");
		expect(composer).toContain("const CHIP_HEIGHT = space.xxxl;");
		expect(composer).toContain("const CHIP_SLOP = (touchTarget - CHIP_HEIGHT) / 2;");
		const chipSlop = (touchTarget - space.xxxl) / 2;
		expect(chipSlop).toBeGreaterThan(0);
		expect(space.xxxl + 2 * chipSlop).toBeGreaterThanOrEqual(44);
	});

	// While a turn runs the field's placeholder says a message waits for it; the
	// controls row repeats nothing.
	it("keeps no delivery note in the card", () => {
		expect(composer).not.toContain("Sent after this");
		expect(composer).not.toContain("deliveryNote");
	});
});
