import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const spawn = readFileSync(fileURLToPath(new URL("../app/spawn.tsx", import.meta.url)), "utf8");
const tray = readFileSync(fileURLToPath(new URL("./chat/ComposerAttachmentTray.tsx", import.meta.url)), "utf8");

/** Both are in `text`, `first` before `then`. */
function expectBefore(text: string, first: string, then: string) {
	expect(text).toContain(first);
	expect(text).toContain(then);
	expect(text.indexOf(first)).toBeLessThan(text.indexOf(then));
}
const composer = readFileSync(fileURLToPath(new URL("./spawn-composer.tsx", import.meta.url)), "utf8");
const platformControls = ["ios", "android"].map((platform) => readFileSync(fileURLToPath(new URL(`./spawn-composer-controls.${platform}.tsx`, import.meta.url)), "utf8"));
const voiceInput = readFileSync(fileURLToPath(new URL("./voice/useVoiceInput.ts", import.meta.url)), "utf8");
const store = readFileSync(fileURLToPath(new URL("./store.tsx", import.meta.url)), "utf8");
const chatScreen = readFileSync(fileURLToPath(new URL("./chat/ChatSessionScreen.tsx", import.meta.url)), "utf8");
const chatComposer = readFileSync(fileURLToPath(new URL("./chat/ChatComposer.tsx", import.meta.url)), "utf8");
const cloudScreen = readFileSync(fileURLToPath(new URL("./cloud/CloudSessionScreen.tsx", import.meta.url)), "utf8");

/** The text from `start` up to `end`; both must be there, or the slice would be the wrong text. */
function between(text: string, start: string, end: string): string {
	const from = text.indexOf(start);
	expect(from, start).toBeGreaterThanOrEqual(0);
	const to = text.indexOf(end, from);
	expect(to, end).toBeGreaterThan(from);
	return text.slice(from, to);
}

describe("spawn page", () => {
	// A started spawn can't be called back. The page holds until the request
	// settles, then becomes the session's conversation in place.
	it("holds the page while a spawn runs and replaces it only while it is on top", () => {
		expect(spawn).toContain("const letGo = usePreventRemove(busy && !leaving, ({ data }) => {\n\t\tif (holding.current) return;\n\t\tsetLeaving(true);\n\t\tleaveThroughHold(letGo, () => navigation.dispatch(data.action));\n\t});");
		expect(spawn).toContain("if (!busy) return;\n\t\tnavigation.setOptions({ gestureEnabled: false });\n\t\treturn () => navigation.setOptions({ gestureEnabled: true });\n\t}, [busy, navigation]);");
		const success = spawn.slice(spawn.indexOf("const session = await spawn("), spawn.indexOf("} catch (e) {", spawn.indexOf("const session = await spawn(")));
		// Covered mid-request, the page still lets go once the request settles:
		// otherwise coming back finds it locked, with Start stuck on Starting.
		const leftEarly = "if (!navigation.isFocused()) {\n\t\t\t\tsetBusy(false);\n\t\t\t\treturn;\n\t\t\t}";
		expect(success.indexOf("holding.current = false;")).toBeLessThan(success.indexOf(leftEarly));
		expect(success.indexOf(leftEarly)).toBeLessThan(success.indexOf("router.replace({"));
		expect(success).toContain('pathname: "/session/[id]"');
		expect(spawn).not.toContain("backOr(router)");
	});
});

describe("spawn composer", () => {
	// A machine with no projects used to leave the picker on "Choose project"
	// with Start disabled and nothing saying why.
	it("starts a standalone agent where there are no projects to pick", () => {
		expect(spawn).toContain("const noProjects = projectsKnown && projects.length === 0;");
		expect(spawn).toContain("resolved ?? (noProjects && (!cloudSelected || cloudStandaloneOffered) ? STANDALONE_PROJECT : null)");
	});

	it("puts Standalone agent after projects with a section break", () => {
		expect(spawn).toContain('...projects.map((item) => ({ id: item.id, label: nameOf({ ...item, hostId: selectedHostId ?? undefined }), icon: "folder" as const })), { id: STANDALONE_PROJECT, label: "Standalone agent", icon: "message-square-plus" as const, sectionBreakBefore: true }');
		expect(spawn).not.toContain('label: "Standalone worker"');
	});

	// The same tray as a conversation's composer, inside the pill over the
	// field rather than a row of chips stacked above it.
	it("draws attachments inside the composer pill, over the field", () => {
		expect(spawn).toContain("<ComposerAttachmentTray");
		const pill = composer.slice(composer.indexOf("<View style={styles.composer}"));
		expect(pill.indexOf("{attachments}")).toBeGreaterThan(0);
		expect(pill.indexOf("{attachments}")).toBeLessThan(pill.indexOf("<TextInput"));
		for (const controls of platformControls) {
			expect(controls).toContain("attachments={attachments}");
			expect(controls).not.toContain("\t{attachments}\n");
		}
		expect(tray).toContain("<View collapsable={false} style={styles.tray}>");
		expect(tray).toContain("tray: { flexGrow: 0, flexShrink: 0 }");
	});

	it("shows a prompt-specific error for the daemon's 100 KiB rejection", () => {
		expect(spawn).toContain('e instanceof ApiError && e.code === "PROMPT_TOO_LONG"');
		expect(spawn).toContain('Task prompt is too long. Keep it to 100 KiB or fewer');
	});

	// Live dictation is drawn in the composer's field (see SpawnComposer); the
	// banner above it flashed "Keep holding…" on every tap.
	it("shows live dictation in the composer and hands the mic the one-step latch", () => {
		expect(spawn).not.toContain("voiceFeedback");
		expect(spawn).toContain("partial: voice.partial, subscribeLevel: voice.subscribeLevel");
		expect(spawn).toContain("onToggleLatched: voice.toggleLatched }}");
	});

	it("keeps Start task disabled while a stopped dictation waits for its final result", () => {
		// stop() is asynchronous: the hook stays in recording until onFinal runs.
		const finish = voiceInput.slice(voiceInput.indexOf("const finish = useCallback"), voiceInput.indexOf("const pressIn = useCallback"));
		expect(finish).toContain('if (current !== "recording") return;');
		expect(finish).toContain("device.stop();");
		expect(finish.slice(finish.indexOf('if (current !== "recording") return;'))).not.toContain('setPhase("idle")');
		expect(spawn).toContain('disabled={pendingFiles.loading || !selectedHostId || (!config && !cloudSelected) || !projectId || !harness || busy || modelLoading || projectDetailsPending || loading || listening || voice.state === "transcribing" || Boolean(planBlock) || Boolean(cloudFileNotice)}');
	});

	// The machine's catalog loads before a project is chosen, so a project is
	// not part of the guard.
	it("clears model loading when changing to a machine without a ready model request", () => {
		expect(spawn).toContain('if (!requestedHostId || !harness) { loadedFor.current.models = undefined; setModelCatalog(undefined); setModelLoading(false); return; }');
		// A machine whose connection is away (or not up yet) stops loading too, and keeps what it showed.
		expect(spawn).toContain('if (!config) { setModelLoading(false); return; }');
	});

	it("keeps the pickers through an app switch, loading once per machine rather than per connection", () => {
		expect(spawn).toContain("if (loadedFor.current.catalog === wanted) return;");
		expect(spawn).toContain("if (!config || loadedFor.current.project === wanted) return;");
		expect(spawn).toContain("}, [cloudSelected, connected, epoch, reloadKey, selectedHostId]);");
	});

	// Cleared is not loaded: A, B, then A again loads A rather than skipping it
	// and leaving the menu empty with Start disabled.
	it("forgets a load once what it loaded is cleared", () => {
		expect(spawn).toContain("const resetModelSource = () => { clearModelOverride(); loadedFor.current.models = undefined; setModelCatalog(undefined); setModelError(undefined); };");
		expect(spawn).toContain("if (!requestedHostId || !projectId || projectId === STANDALONE_PROJECT) { loadedFor.current.project = undefined; setProjectDetail(undefined); setProjectDetailLoadedFor(null); return; }");
		// Every project move, the page's own or a pick by hand, goes through moveToProject.
		const moveToProject = between(spawn, "const moveToProject = ", "const changeProject = ");
		expect(moveToProject.indexOf("loadedFor.current.project = undefined;")).toBeGreaterThan(0);
		expect(moveToProject.indexOf("setProjectDetail(undefined);")).toBeGreaterThan(0);
		expect(moveToProject.indexOf("loadedFor.current.project = undefined;")).toBeLessThan(moveToProject.indexOf("setProjectDetail(undefined);"));
		expect(between(spawn, "const changeProject = ", "const pickProject = ")).toContain("moveToProject(nextProjectId);");
		expect(between(spawn, "const pickProject = ", "const selectAgent = ")).toContain("moveToProject(nextProjectId);");
		// Leaving a machine, by hand or by the page's own choice, clears its loads.
		const resetHostChoice = between(spawn, "const resetHostChoice = ", "const chooseHost = ");
		expect(resetHostChoice).toContain("loadedFor.current.catalog = undefined;");
		expect(resetHostChoice).toContain("loadedFor.current.project = undefined;");
		expect(between(spawn, "const chooseHost = ", "const changeProject = ")).toContain("resetHostChoice();");
	});

	// The same connection back after an app switch loads nothing; another
	// endpoint or credential (an upgrade race) loads every picker through it.
	it("loads the pickers again only when the connection really changed", () => {
		expect(spawn).toContain("connectionEpoch.current = nextConnectionEpoch(connectionEpoch.current, config);");
		for (const key of ["`${catalogGeneration.current}|${epoch}|${requestedHostId}|${reloadKey}`", "`${catalogGeneration.current}|${epoch}|${requestedHostId}|${projectId}|${reloadKey}`", "`${catalogGeneration.current}|${epoch}|${requestedHostId}|${harness}|${projectId ?? \"\"}|${reloadKey}`", "`${catalogGeneration.current}|${epoch}|${requestedHostId}`"]) {
			expect(spawn).toContain(key);
		}
		expect(spawn).toContain("}, [cloudSelected, connected, epoch, projectId, reloadKey, selectedHostId]);");
		expect(spawn).toContain("}, [agentIds, cloudSelected, connected, epoch, reloadKey, selectedHostId]);");
		expect(spawn).toContain("}, [cloudSelected, connected, epoch, harness, projectId, reloadKey, selectedHostId]);");
	});

	// A failed agent's list is asked again on the next load; the ones that loaded are not.
	it("asks again only for the agent model lists that failed", () => {
		const effect = between(spawn, "const cache = agentModelCache.current;", "}, [agentIds, cloudSelected, connected, epoch, reloadKey, selectedHostId]);");
		expect(effect).toContain("void Promise.all(missing.map(async (id) => {");
		expect(effect).toContain("return [id, undefined] as const;");
		expect(effect).toContain("for (const [id, models] of entries) if (models) cache.record(scope, id, models);");
		expect(effect).not.toContain("loadedFor");
	});
});

describe("spawn offline notice", () => {
	// The store closes the connection on purpose whenever the app goes to the
	// background; that is not the machine being offline (see spawnHostState).
	it("calls the machine offline or rejected by the rule the other screens use, not by a closed connection", () => {
		expect(spawn).toContain("const machine = spawnHostState(selectedHost, phoneNetwork, Date.now());");
		expect(spawn).not.toContain('connection === "closed");');
		const notices = between(spawn, "const notices = [...hostNotices, ...cloudNotices, ...(setupBlocked ? [] : spawnNotices({", "}))];");
		expect(notices).toContain("machine,");
		// The refusal's status, for the board's copy of it.
		expect(notices).toContain("errorStatus: selectedHost?.errorStatus,");
	});
});

describe("spawn effort", () => {
	// The model's own default applies unless a level was picked here, and a
	// level belongs to the model it was picked for.
	it("sends only an effort the user picked, and forgets it when the model changes", () => {
		expect(spawn).toContain("effort: chosenEffort,");
		expect(spawn).toContain("if (nextModel !== model) setEffort(undefined);");
	});

	// Claude Code's catalog names no default, so the default model would hide
	// effort; a stand-in offers its levels, and picking one pins it.
	it("offers effort on the default model and pins the stand-in when a level is picked", () => {
		expect(spawn).toContain("const effortModel = variantModel ?? aliasModel ?? runningModel ?? (displayedModel ? undefined : defaultEffortModel(harness, currentModels));");
		expect(spawn).toContain("if (!runningModel && effortModel) {");
	});

	// With no model sent, the stand-in's fallback level is not sent either: the
	// daemon has no model to check it against (#7979).
	it("sends no stand-in fallback effort with the default model", () => {
		expect(spawn).toContain("const usingStandIn = !runningModel && effortModel !== undefined;");
		expect(spawn).toContain("const chosenEffort = variantModel ? undefined : spawnEffortToSend(effortChoices, effort, effortModel, usingStandIn, cloudSelected && !cloudStartsDefault);");
	});
});

describe("spawn Fast mode", () => {
	// Where desktop's New chat offers it: a machine's own task whose starting
	// model has a faster tier. Sent only then, and only when on.
	it("offers Fast mode only for a machine's task on a model that has it, and sends it only when on", () => {
		expect(spawn).toContain("const fastOffered = !cloudSelected && (Boolean(runningModel?.supportsFast) || fastLearned);");
		// Only a model with a faster tier starts in it; the daemon refuses it for Claude.
		expect(spawn).toContain("const fastToSend = fastOffered && fast && Boolean(runningModel?.supportsFast);");
		expectBefore(between(spawn, "const request = {", "const { attachments: _, ...requestFields } = request;"), "effort: chosenEffort,", "...(fastToSend ? { fastMode: true } : {}),");
		expect(spawn).toContain("fast={fastToggle}");
		for (const controls of platformControls) expect(controls).toContain("fast={fast} ultracode={ultracode} overKeyboard />");
	});

	// A new agent or project starts with Fast mode off, as with its effort; a
	// new model keeps it only where it has it too, as desktop's New chat does.
	it("turns Fast mode off for a new agent or project, and for a model without it", () => {
		expect(spawn).toContain("const clearModelOverride = () => { setModel(\"\"); setEffort(undefined); setFast(false); };");
		expect(between(spawn, "const resetModelSource = () => {", "};")).toContain("clearModelOverride();");
		const select = between(spawn, "const selectModel = (nextModel: string, models = currentModels) => {", "const selectEffort =");
		expect(select).toContain("if (!spawnKeepsFast(currentModels, nextModel, resolvedModel, fastLearnedFor)) setFast(false);");
		expect(select).not.toContain("clearModelOverride()");
		expect(spawn).toContain("if (picked.fastMode) setFast(true);");
	});
});

describe("spawn Ultracode", () => {
	// Where desktop's New chat offers it: a machine's own Claude Code task, at
	// any level, on any model.
	it("offers Ultracode only for a machine's Claude Code task", () => {
		expect(spawn).toContain("const ultracodeOffered = offersUltracode(harness, !cloudSelected);");
		expect(spawn).toContain("const ultracodeToSend = ultracodeOffered && ultracode;");
		expect(spawn).toContain("ultracode={ultracodeToggle}");
		// The slider opens for it, or Fast mode, on a model with no levels.
		for (const controls of platformControls) expect(controls).toContain("effortChoices.length || fast || ultracode ?");
	});

	// The prefix is part of the request a retry is matched by, so a retried
	// draft sends the same text and the same request id.
	it("asks for Ultracode in the opening message, inside the request a retry matches", () => {
		const request = between(spawn, "const request = {", "const { attachments: _, ...requestFields } = request;");
		expect(request).toContain("prompt: prompt.trim() ? (ultracodeToSend ? withUltracode(prompt.trim()) : prompt.trim()) : undefined,");
		expect(spawn).toContain("...(ultracode ? { ultracode: true } : {}),");
		expect(spawn).toContain("if (picked.ultracode) setUltracode(true);");
	});

	// The chat the task becomes keeps Ultracode on: its key, under the machine
	// as the store names it for that host, is written before the chat opens.
	// Claude's Fast is its own setting, which the daemon cannot start in: New
	// task offers it for a model seen offering it in a chat, and leaves the chat
	// it opens a note to turn it on (learnedFast).
	it("offers Claude's Fast for a model seen with it, and hands it to the chat", () => {
		expect(spawn).toContain("const learnedFast = useLearnedFastModels(chatMachine, harness);");
		expect(spawn).toContain("const fastAfterLaunch = fastOffered && fast && !runningModel?.supportsFast;");
		const started = between(spawn, "const session = await spawn(", "router.replace({");
		expect(started).toContain("if (fastAfterLaunch) await AsyncStorage.setItem(fastPendingKey(chatMachine, session.id), \"1\").catch(() => {});");
		expectBefore(started, "if (fastAfterLaunch)", "if (!navigation.isFocused()) {");
	});

	it("keeps Ultracode on for the chat the task opens", () => {
		const started = between(spawn, "const session = await spawn(", "router.replace({");
		expect(spawn).toContain("const chatMachine = viewMachine({ config, selectedHostId, configResolved: true }).machine;");
		expect(started).toContain("if (ultracodeToSend) await AsyncStorage.setItem(ultracodeKey(chatMachine, session.id), \"1\").catch(() => {});");
		expectBefore(started, "if (ultracodeToSend)", "if (!navigation.isFocused()) {");
	});

	// The chat reads it under the store's `machine`, which viewMachine names
	// for the selected machine and for every other one (HostScope) alike, so
	// the key spawn writes is the one the chat's composer reads (see
	// viewMachine.test.ts for the keys themselves).
	it("reads the key in the chat under the machine spawn wrote it for", () => {
		expect(store).toContain("const { configured, machine: activeMachine, paired } = viewMachine({ config, selectedHostId, configResolved });");
		expect(between(store, "export function HostScope(", "return <AppContext.Provider")).toContain("machine: viewMachine({ config, selectedHostId: host?.hostId ?? null, configResolved: app.configResolved }).machine,");
		expect(chatScreen).toContain("machine={machine}");
		expect(chatComposer).toContain("ultracodeKey: machine ? ultracodeKey(machine, sessionId) : null");
	});

	// Orchestrator Cloud's chats have no Ultracode, as on desktop: the one
	// thing keeping a flag kept on the phone off them is this prop.
	it("tells a Cloud chat's composer it is one", () => {
		const composerProps = between(cloudScreen, "<ChatComposer", "/>");
		expect(composerProps).toMatch(/\n\t+cloud\n/);
		expect(chatComposer).toContain("const effort = useChatEffort({ ...settingsProps, ultracodeKey: machine ? ultracodeKey(machine, sessionId) : null, cloud });");
	});
});

describe("spawn approval mode", () => {
	// An untouched picker shows the project's mode, which the daemon applies on
	// its own; only a mode picked on the sheet is sent as an override.
	it("sends only an approval mode the user picked", () => {
		expect(spawn).toContain("approvalMode: approvalChoice === approvalMode ? approvalChoice : undefined,");
		expect(spawn).toContain("const approvalMode = resolveApprovalMode({ harness, chosen: approvalChoice, projectMode: projectApproval });");
	});
});

describe("spawn draft", () => {
	// Saving waits for the saved draft to be read; state, so what was typed
	// meanwhile is saved once it is, and the old draft never replaces it.
	it("saves text typed before the saved draft was read, and does not restore over it", () => {
		expect(spawn).toContain("const [draftRestored, setDraftRestored] = useState(false);");
		expect(spawn).toContain("}).finally(() => { if (generation === restoreGeneration.current) setDraftRestored(true); });");
		expect(spawn).toContain("}, [accountKnown, attachments, draftOwner, draftRestored, draftSaver, draftSelections, prompt, selectedHostId]);");
		expect(spawn).toContain("if (promptRef.current || attachmentsRef.current.length) return;");
		expect(spawn).not.toContain("draftRestored.current");
	});

	// A failed read may have left the draft on the phone: an empty composer
	// saved then would delete it.
	it("does not save an empty composer over a draft it could not read", () => {
		expect(spawn).toContain("if (generation === restoreGeneration.current) draftUnread.current = true;");
		expect(spawn).toContain("if ((draftUnread.current || draftElsewhere.current) && !prompt.trim() && attachments.length === 0) return;");
	});

	// Opened for machine B while machine A owns the saved draft: restored, A's
	// words were saved back as B's draft, and an empty page deleted A's.
	it("keeps another machine's draft off a page routed to this one, and does not save over it", () => {
		const restore = spawn.slice(spawn.indexOf("const restoreDraft = () => {"), spawn.indexOf("setPrompt(draft.prompt);"));
		expect(restore).toContain("if (routeHostId && draftHostId !== null && draftHostId !== routeHostId) {\n\t\t\t\tdraftElsewhere.current = true;\n\t\t\t\trestoredHostId.current = null;\n\t\t\t\treturn;");
		expect(restore.indexOf("draftElsewhere.current = false;")).toBeLessThan(restore.indexOf("if (!draft) return;"));
		const save = spawn.slice(spawn.indexOf("if (!draftRestored || !accountKnown) return;"), spawn.indexOf("draftSaver.schedule({ prompt, attachments, owner"));
		expect(save).toContain("if ((draftUnread.current || draftElsewhere.current) && !prompt.trim() && attachments.length === 0) return;\n\t\t// Written here, this page's draft replaces the other machine's.\n\t\tdraftElsewhere.current = false;");
	});

	// A Cloud draft picked before Cloud loaded landed on a machine (or none) for good.
	it("waits for Cloud before picking the machine for a Cloud draft", () => {
		expect(spawn).toContain("const cloudResolved = Boolean(cloud) || (cloudState.status !== \"loading\" && cloudState.status !== \"connecting\");");
		// autoSpawnHostId holds a Cloud draft or route until Cloud has resolved.
		const choose = between(spawn, "const auto = autoSpawnHostId({", "if (!auto.settled) return;");
		expect(choose).toContain("cloudResolved,");
		expect(spawn).toContain("}, [cloud, cloudResolved, configResolved, currentHostId, draftRestored, hostStates, machineHosts, phoneNetwork, routeHostId, selectedHostId]);");
	});

	// A Start sent with a picked account and restored without it sent another
	// request under a new id, starting the task twice.
	it("saves and restores a picked agent account for the draft's machine and agent", () => {
		expect(spawn).toContain("...(accountPick ? { accountId: accountPick, accountHarness: harness } : restoredAccount ? { accountId: restoredAccount.accountId, accountHarness: restoredAccount.harness } : {}),");
		expect(spawn).toContain("if (picked.accountId && picked.accountHarness) setRestoredAccount({ hostId: restoredHostId.current, harness: picked.accountHarness, accountId: picked.accountId });");
		const reset = spawn.slice(spawn.indexOf("const accountScope = useRef<string | null>(null);"), spawn.indexOf("}, [restoredAccount, selectedHostId, harness]);"));
		expectBefore(reset, "if (restoredAccount && selectedHostId === restoredAccount.hostId && harness === restoredAccount.harness) {\n\t\t\tsetAccountPick(restoredAccount.accountId);", "if (moved) setAccountPick(undefined);");
		const change = spawn.slice(spawn.indexOf("const draftAccountSeen = useRef"), spawn.indexOf("}, [accountKnown, draftAccountId]);"));
		expect(change).toContain("setRestoredAccount(null);");
	});

	// Picked under one account and read after another signed in, the file landed in the next account's task.
	it("drops attachments picked under the account that signed out while they loaded", () => {
		const add = spawn.slice(spawn.indexOf("const addAttachments = async"), spawn.indexOf("const pickFiles = "));
		expect(add).toContain("const pickedFor = draftAccountRef.current;");
		expectBefore(add, "const picked = await pick(batch.preview, batch.keep);\n\t\t\tif (draftAccountRef.current !== pickedFor || !batch.current()) return 0;", "const next = await readSpawnAttachments(before, files, destination.current.fileLimit, batch.keep);\n\t\t\tif (draftAccountRef.current !== pickedFor || !batch.current()) return 0;");
		expectBefore(add, "if (draftAccountRef.current !== pickedFor || !batch.current()) return 0;\n\t\t\tif (!anywhere && !destination.current.takesFiles)", "attachmentsRef.current = merged.attachments;");
	});

	// A save the account change or a forgotten machine dropped is not saved: the
	// Start stops rather than send a task whose draft has no id on the phone.
	it("stops a Start whose draft save was dropped, and clears only its own draft once started", () => {
		const send = spawn.slice(spawn.indexOf("const saved = await saveBeforeStart("), spawn.indexOf("if (projectId === STANDALONE_PROJECT)"));
		expectBefore(send, "if (saved === \"dropped\") {\n\t\t\t\tholding.current = false;\n\t\t\t\thaptics.error();\n\t\t\t\tsetError(START_DROPPED_NOTICE);\n\t\t\t\tsetBusy(false);\n\t\t\t\treturn;\n\t\t\t}", "await spawn({ ...request, model: sent.model, effort: sent.effort, fastMode: sent.fastMode, clientRequestId: sent.id, onUploadProgress: setUploadProgress });");
		expect(send).toContain("void draftSaver.flush().then(() => clearStartedSpawnDraft(sent.id, draft)).catch(() => {});");
		expect(spawn).not.toContain("then(clearSpawnDraft)");
	});

	// A dropped Start used to stop silently: Start seemed to do nothing. It
	// says why, sends no task, and the line goes once the form is edited.
	describe("a Start whose draft save was dropped", () => {
		const onSpawn = between(spawn, "const onSpawn = async (prompt: string) => {", "// While a request runs, the back swipe is off too");
		const dropped = between(onSpawn, "if (saved === \"dropped\") {", "}");

		it("shows the notice in the page's Start error line and sends no task", () => {
			expect(dropped).toContain("setError(START_DROPPED_NOTICE);");
			expect(dropped).toContain("return;");
			expect(dropped).not.toContain("spawn(");
			// The only request a Start sends comes after the dropped check.
			expect(onSpawn.match(/await spawn\(/g)).toHaveLength(1);
			expectBefore(onSpawn, "if (saved === \"dropped\") {", "await spawn({ ...request, model: sent.model, effort: sent.effort, fastMode: sent.fastMode, clientRequestId: sent.id, onUploadProgress: setUploadProgress });");
			expect(spawn).toContain("{error ? <InlineBanner inComposer tone=\"danger\" icon=\"error\" accessibilityRole=\"alert\" title={error} /> : null}");
		});

		it("clears the notice when Start is pressed again, before the next save", () => {
			expectBefore(onSpawn, "setError(null);", "const saved = await saveBeforeStart(");
		});

		it("clears the notice on every edit the user makes to the form", () => {
			expect(spawn).toContain("const edited = <A extends unknown[]>(change: (...args: A) => void) => (...args: A) => {\n\t\tsetError(errorAfterEdit);");
			expect(between(spawn, "const edited = <A extends unknown[]>", "const clearModelOverride = ")).toContain("change(...args);\n\t};");
			const controls = between(spawn, "<SpawnComposerControls", "onSpawn={(text) => { void onSpawn(text); }}");
			for (const prop of [
				"onSelectHost={edited(chooseHost)}",
				"onSelectProject={edited(pickProject)}",
				"onSelectHarness={edited(selectAgent)}",
				"onSelectModel={edited(selectModel)}",
				"onSelectAgentModel={edited(selectAgentModel)}",
				"onSelectApprovalMode={edited((next: string) => setApprovalChoice(next as ApprovalMode))}",
				"onSelectEffort={edited(selectEffort)}",
				"onChoosePhoto={edited(() => { void pickPhotos(); })}",
				"onChooseFile={edited(() => { void pickFiles(); })}",
				"onPasteImages={busy || !takesFiles ? null : edited(pasteImages)}",
				"onChangePrompt={edited(setPrompt)}",
				"onRemove={edited((key: string) => {",
			]) expect(controls).toContain(prop);
			// Every handler the controls take goes through it, so a new one can't skip it.
			const handlers = [...controls.matchAll(/\n\t+(on[A-Z]\w*)=\{(.*)/g)];
			expect(handlers.length).toBeGreaterThan(10);
			for (const [, name, value] of handlers) {
				// Opens the model sheet; the pick it answers with is wrapped below.
				if (name === "onBrowseModels") continue;
				// Reads the "/" list; a skill picked from it lands through onChangePrompt.
				if (name === "onLoadSkills") continue;
				expect(value, name).toMatch(/^(busy( \|\| !takesFiles)? \? null : )?edited\(/);
			}
			expect(spawn).toContain("onSelect: edited((id: string) => selectAgentModel(agentId, id || \"__auto__\")),");
			// The account sheet, opened from the bar's avatar.
			expect(spawn).toContain("onSelect: edited(setAccountPick),");
			// Dictation types into the prompt too.
			expectBefore(between(spawn, "const voice = useVoiceInput({", "const listening ="), "setError(errorAfterEdit);", "setPrompt((old) =>");
		});

		it("leaves a Start that saved its draft to send the task as before", () => {
			const sent = onSpawn.slice(onSpawn.indexOf("if (saved === \"dropped\") {"));
			expectBefore(sent, "return;\n\t\t\t}\n\t\t\tconst session = await spawn({ ...request, model: sent.model, effort: sent.effort, fastMode: sent.fastMode, clientRequestId: sent.id, onUploadProgress: setUploadProgress });", "router.replace({");
			expect(sent.slice(sent.indexOf("const session = await spawn(")).includes("START_DROPPED_NOTICE")).toBe(false);
		});
	});

	// Saved before the machine is picked, a restored draft keeps its machine.
	it("keeps the restored draft's machine while the machine is still being picked", () => {
		expect(spawn).toContain("const owner = selectedHostId === null && !hostSelectionInitialized.current\n\t\t\t? { ...draftOwner, hostId: restoredHostId.current }\n\t\t\t: draftOwner;");
		expect(spawn).toContain("draftSaver.schedule({ prompt, attachments, owner, selections: draftSelections");
	});

	// Made once: a saver per render would each stay registered for forgetting.
	it("makes one draft saver for the page and lets it go when the page closes", () => {
		expect(spawn).toContain("const [draftSaver] = useState(() => createSpawnDraftSaver());");
		expect(spawn).not.toContain("useRef(createSpawnDraftSaver())");
		expect(spawn).toContain("void draftSaver.flush();\n\t\t\tdraftSaver.release();");
	});

	// On a page kept open after its task started, a new draft saves again.
	it("stops saving only the draft a Start began a task with", () => {
		expect(spawn).not.toContain("startedRef");
		expect(spawn).toContain("if (started && started.prompt === prompt && started.attachments === attachments) return;");
		expect(spawn).toContain("startedDraft.current = { prompt, attachments: attachmentsRef.current };");
	});

	// Closed after the daemon took the task but before the draft was cleared,
	// the restored draft's Start reuses the id and the daemon answers with that task.
	it("keeps the request id with the draft before the request leaves, and reuses it once restored", () => {
		const send = spawn.slice(spawn.indexOf("const payload = JSON.stringify({ ...requestFields, model: modelOverride(displayedModel, modelTouched), effort: pickedEffort, fastMode: fast || undefined });"), spawn.indexOf("startedDraft.current = { prompt"));
		expect(send).toContain("requestMatches(requestRef.current, payload, attachmentsRef.current)");
		expect(send).toContain("attachments: attachmentsKey(attachmentsRef.current)");
		expect(send.indexOf("const draft = { prompt, attachments: attachmentsRef.current, owner: draftOwner, selections: draftSelections, request: sent };\n\t\t\tconst saved = await saveBeforeStart(draftSaver, draft);")).toBeGreaterThan(0);
		expect(send.indexOf("await saveBeforeStart(")).toBeLessThan(send.indexOf("await spawn({ ...request, model: sent.model, effort: sent.effort, fastMode: sent.fastMode, clientRequestId: sent.id, onUploadProgress: setUploadProgress });"));
		expect(spawn).toContain("if (draft.request) requestRef.current = draft.request;");
		// Compared by content: never by the attachments array object.
		expect(spawn).not.toContain("requestRef.current?.attachments !== attachmentsRef.current");
	});

	// On Cloud the level shown can be the catalog's default, which a re-read can
	// change between a Start whose answer was lost and its retry. Like the
	// default row's model, it stays out of the matched payload and goes with
	// the request id, so the retry sends the same body and reuses the id.
	it("keeps the effort a Start sent with its request id", () => {
		expect(spawn).toContain("const pickedEffort = effort !== undefined && effort === chosenEffort ? effort : undefined;");
		expect(spawn).toContain("...(request.model ? { model: request.model } : {}), ...(request.effort ? { effort: request.effort } : {}), ...(request.fastMode ? { fastMode: true } : {}) };");
		expect(spawn).toContain("await spawn({ ...request, model: sent.model, effort: sent.effort, fastMode: sent.fastMode, clientRequestId: sent.id, onUploadProgress: setUploadProgress });");
	});

	// After a Start that did not land, changed attachments must not be saved
	// under its id: restored, the next Start would send them with it.
	it("saves the last Start's id only while the draft has the attachments it sent", () => {
		expect(spawn).toContain("const current = request && request.attachments === attachmentsKey(attachments) ? request : undefined;");
		expect(spawn).toContain("...(current ? { request: current } : {})");
	});

	// A model picked for the Start comes back with the draft, so the next Start
	// sends the same request and reuses its id instead of starting another task.
	it("saves and restores what was picked, a model override included", () => {
		expect(spawn).toContain("...(model ? { model } : {}),");
		expect(spawn).toContain("...(agentTouched && harness ? { harness } : {}),");
		expect(spawn).toContain("if (picked.model) setModel(picked.model);");
		expect(spawn).toContain("if (picked.harness) { setHarness(picked.harness); setAgentTouched(true); }");
		expect(spawn).toContain("if (picked.projectId) setProjectId(picked.projectId);");
		expect(spawn).toContain("if (isApprovalMode(picked.approvalMode)) setApprovalChoice(picked.approvalMode);");
		expect(spawn).toContain("if (picked.effort) setEffort(picked.effort);");
		// The machine waits for the draft, and goes back to the draft's own.
		const choose = between(spawn, "if (hostSettled.current) return;", "const auto = autoSpawnHostId({");
		expect(choose).toContain("if (!draftRestored) return;");
		expect(spawn).toContain("draftHostId: restoredHostId.current ?? undefined,");
	});

	// Back from the background every machine is reconnecting. The page used to
	// pick once, then: no machine, another machine or Cloud, and kept it after
	// the default came back. It now keeps choosing (autoSpawnHostId) until a
	// machine is picked by hand or the one chosen can be used.
	it("keeps choosing its machine until one is picked or can be used", () => {
		const choose = between(spawn, "if (hostSettled.current) return;", "}, [cloud, cloudResolved");
		expect(choose).toContain("const auto = autoSpawnHostId({");
		expect(choose).toContain("if (!auto.settled) return;");
		// Moving off a machine clears what was chosen for it, as a pick by hand does.
		expect(choose).toContain("if (selectedHostId !== null) resetHostChoice();");
		expect(choose).toContain("if (isCloudHost(auto.hostId) || machineHosts.some((host) => host.id === auto.hostId)) hostSettled.current = true;");
		expect(between(spawn, "const chooseHost = (nextHostId: string) => {", "void selectSpawnHost(")).toContain("hostSettled.current = true;");
	});

	// An automatic move clears project, agent and model, so after a by-hand
	// edit (every control and the prompt go through `edited`) it would send
	// Start to a machine the person never picked, with choices they never made.
	it("stops choosing its machine once the form is edited by hand", () => {
		const edited = between(spawn, "const edited = <A extends unknown[]>", "const clearModelOverride = ");
		expectBefore(edited, "formEdited.current = true;", "change(...args);");
		for (const control of ["onSelectProject={edited(pickProject)}", "onSelectHarness={edited(selectAgent)}", "onSelectModel={edited(selectModel)}", "onChangePrompt={edited(setPrompt)}"]) {
			expect(spawn).toContain(control);
		}
		// Dictation writes the prompt without `edited`, and its callback never
		// sees a later selection, so it only marks the edit too.
		expectBefore(between(spawn, "const voice = useVoiceInput({", "const listening ="), "formEdited.current = true;", "setPrompt((old) =>");
		// The choosing effect reads the selection it is about to change, so an
		// edit made before any machine was chosen never leaves it on none.
		const choose = between(spawn, "if (hostSettled.current) return;", "const auto = autoSpawnHostId({");
		expect(choose).toContain("if (formEdited.current && selectedHostId !== null) {\n\t\t\thostSettled.current = true;\n\t\t\treturn;\n\t\t}");
	});

	// A restored draft holds what the person chose for its machine (project,
	// agent, model, the last Start's id). Restoring skips `edited`, so without
	// this an automatic move cleared those choices and the saver wrote the empty
	// ones over the draft, under the new machine.
	it("keeps the machine a restored draft was written for", () => {
		const restore = between(spawn, "const restoreDraft = () => {", "}).finally(");
		expectBefore(restore, "if (promptRef.current || attachmentsRef.current.length) return;", "formEdited.current = true;");
		expectBefore(restore, "formEdited.current = true;", "restoreSelections(draft);");
	});

	// The choosing effect runs before the project seed in the same commit. After
	// a move, the seed still sees the old machine and its last project, and its
	// write would replace the reset's: the new machine would start with the old
	// machine's project id.
	it("does not seed the old machine's project in the commit that moves the machine", () => {
		expect(spawn).toContain("const selectHost = (hostId: string | null) => {\n\t\tselectionTarget.current = hostId;\n\t\tsetSelectedHostId(hostId);\n\t};");
		const choose = between(spawn, "const auto = autoSpawnHostId({", "}, [cloud, cloudResolved");
		expect(choose).toContain("selectHost(auto.hostId);");
		expect(choose).not.toContain("setSelectedHostId(");
		expect(spawn).toContain("void selectSpawnHost(nextHostId, { select: selectHost, persistDefault:");
		const seed = between(spawn, "const lastProject = useLastProject(selectedHostId);", "const resolved = resolveSpawnProject(");
		expect(seed).toContain("if (selectionTarget.current !== selectedHostId) return;");
	});

	// Chosen while it reconnects, a machine's credential is not proven yet.
	it("sends its requests only through a connection the machine has answered on", () => {
		expect(spawn).toContain("const config = provenSpawnConfig(provenConfig.current, liveConfig, selectedHost?.connection ?? \"closed\");");
		expect(spawn).not.toContain("const config = selectedHostId && !cloudSelected ? configForHost(selectedHostId) : null;");
	});

	it("asks a machine that failed to connect again as soon as the page is open on it", () => {
		const retry = between(spawn, "const retriedHost = useRef<string | null>(null);", "}, [cloudSelected, liveConfig");
		expect(retry).toContain("spawnHostNeedsRetry(");
		expect(retry).toContain("retriedHost.current = selectedHostId;");
		expect(retry).toContain("void refreshHost(selectedHostId)");
	});

	it("saves the draft for the machine picked and the account signed in", () => {
		expect(spawn).toContain("const draftOwner = useMemo(() => ({ hostId: selectedHostId, accountId: draftAccountId }), [draftAccountId, selectedHostId]);");
		// Not before Cloud read who is signed in: saved as no account's, any account would find it.
		expect(spawn).toContain("if (!draftRestored || !accountKnown) return;");
	});

	// The page stays mounted through an account change: the last account's
	// words must not carry over to, or be saved for, the next one.
	it("empties the composer when the account changes, and loads only the new account's draft", () => {
		const change = spawn.slice(spawn.indexOf("const draftAccountSeen = useRef"), spawn.indexOf("}, [accountKnown, draftAccountId]);"));
		expect(change).toContain("if (previous === undefined || previous === draftAccountId) return;");
		for (const reset of ["void draftSaver.cancel();", "setPrompt(\"\");", "attachmentsRef.current = [];", "setAttachments([]);", "startedDraft.current = null;", "requestRef.current = undefined;"]) {
			expect(change.indexOf(reset)).toBeGreaterThan(0);
			expect(change.indexOf(reset)).toBeLessThan(change.indexOf("restoreDraft();"));
		}
	});
});

// A paired machine's model catalog is the machine's: its default never reflects
// the project's pinned model. While the project's details load (getProject and
// the catalog load at once), or after that load failed, the pin is unknown, and
// sending the catalog default then ran a project pinned to opus on sonnet.
describe("spawn model default and the project's pin", () => {
	it("sends the default row's model only once the project's details are this project's", () => {
		expect(spawn).toContain("const projectPinKnown = !projectId || projectId === STANDALONE_PROJECT || (projectDetailLoadedFor === projectId && projectDetail?.id === projectId);");
		expect(spawn).toContain("defaultRowModelToSend({ catalog: defaultRowCatalog, projectPin: resolvedModel || resolvedMode, pinKnown: projectPinKnown })");
	});

	it("keeps Start off on a paired machine while the project's details load", () => {
		expect(spawn).toContain("const projectDetailsPending = !cloudSelected && Boolean(projectId) && projectId !== STANDALONE_PROJECT && projectDetailLoadedFor !== projectId;");
		expect(between(spawn, "<SpawnComposerControls", "/>\n\t\t\t</Animated.View>")).toMatch(/disabled=\{[^}]*\bprojectDetailsPending\b/);
	});

	it("drops the request a server refused, so the next Start is a new one", () => {
		expectBefore(between(spawn, "} catch (e) {", "setBusy(false);"), "if (startRefused(e)) requestRef.current = undefined;", "setError(spawnErrorCopy(e));");
	});
});
