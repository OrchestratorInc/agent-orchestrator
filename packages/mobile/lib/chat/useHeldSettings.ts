import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { partitionConfigOptions } from "../../../shared/chat/config-options";
import type { ChatConfigOption, ConversationSnapshot, TurnSettings } from "./types";

/** How long a pick is shown ahead of the conversation's own before it is trusted again. */
export const SETTINGS_CONFIRM_MS = 8_000;

type Field = keyof TurnSettings;
type Held = { value: TurnSettings[Field]; write: number; settled: boolean };
type Picks = Partial<Record<Field, Held>>;
type HeldOption = { optionId: string; value: string };

const NO_PICKS: Picks = {};
const same = (a: unknown, b: unknown) => a === b || (!a && !b);

function pickedValues(picks: Picks): TurnSettings {
	return Object.fromEntries(Object.entries(picks).map(([field, pick]) => [field, pick.value]));
}

/**
 * The settings picked in the composer, shown at once rather than when the
 * agent reports them: the save is a round trip, and the pill, the list and the
 * pickers kept the old value the whole way, which read as lag. A pick is held
 * until the conversation reports it after its save, the save fails, or
 * SETTINGS_CONFIRM_MS passes; the effort slider holds a level the same way.
 *
 * Each save replaces the whole set, so every control builds its write on the
 * snapshot returned here, with every pick still on its way in it, and the
 * saves go one at a time, each sent with the picks made before it: a Fast
 * flip, an effort, a permission or a model picked in a row never undoes
 * another. A model picked from the agent's own option is held the same way.
 */
export function useHeldSettings(
	snapshot: ConversationSnapshot,
	options: ChatConfigOption[],
	onSettings: (settings: TurnSettings) => Promise<void>,
	onOption: (id: string, value: { value: string } | { enabled: boolean }) => Promise<ChatConfigOption[]>,
) {
	const [picks, setPicks] = useState<Picks>(NO_PICKS);
	// Kept in step as it is set, for a save sent before the next render.
	const picksNow = useRef(picks);
	const change = useCallback((next: (current: Picks) => Picks) => {
		const updated = next(picksNow.current);
		if (updated === picksNow.current) return;
		picksNow.current = updated;
		setPicks(updated);
	}, []);
	const dropWhere = useCallback((drop: (field: Field, pick: Held) => boolean) => change((current) => {
		const kept = Object.entries(current).filter(([field, pick]) => !drop(field as Field, pick));
		return kept.length === Object.keys(current).length ? current : Object.fromEntries(kept);
	}), [change]);
	const [heldOption, setHeldOption] = useState<HeldOption | null>(null);
	const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
	const optionTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => {
		for (const timer of timers.current) clearTimeout(timer);
		clearTimeout(optionTimer.current);
	}, []);
	const writes = useRef(0);
	const queue = useRef<Promise<unknown>>(Promise.resolve());
	const saving = useRef(0);

	const shownSnapshot = useMemo(
		() => (Object.keys(picks).length ? { ...snapshot, settings: { ...snapshot.settings, ...pickedValues(picks) } } : snapshot),
		[picks, snapshot],
	);
	const modelOptionIds = useMemo(() => new Set(partitionConfigOptions(options).model.map((option) => option.id)), [options]);
	const latest = useRef({ snapshot, shown: shownSnapshot, modelOptionIds, onSettings, onOption });
	latest.current = { snapshot, shown: shownSnapshot, modelOptionIds, onSettings, onOption };

	// Reported after its save: the conversation's own value stands again.
	useEffect(() => {
		dropWhere((field, pick) => pick.settled && same(snapshot.settings[field], pick.value));
	}, [snapshot.settings, dropWhere]);
	// Picks belong to the agent that took them: another agent starts on its own.
	const harness = snapshot.harness;
	useEffect(() => {
		change(() => NO_PICKS);
		clearTimeout(optionTimer.current);
		setHeldOption(null);
	}, [harness, change]);

	const heldOnSettings = useCallback((settings: TurnSettings) => {
		const shown = latest.current.shown.settings;
		const write = ++writes.current;
		const fields = [...new Set([...Object.keys(settings), ...Object.keys(shown)])] as Field[];
		const changed = fields.filter((field) => !same(settings[field], shown[field]));
		change((current) => changed.length
			? { ...current, ...Object.fromEntries(changed.map((field) => [field, { value: settings[field], write, settled: false }])) }
			: current);
		const timer = setTimeout(() => {
			timers.current.delete(timer);
			dropWhere((_field, pick) => pick.write === write);
		}, SETTINGS_CONFIRM_MS);
		timers.current.add(timer);
		const own = Object.fromEntries(changed.map((field) => [field, settings[field]]));
		const send = () => latest.current.onSettings({ ...latest.current.snapshot.settings, ...own, ...pickedValues(picksNow.current) });
		const sent = saving.current ? queue.current.then(send) : send();
		saving.current++;
		queue.current = sent.catch(() => {}).finally(() => { saving.current--; });
		return sent.then(() => {
			const reported = latest.current.snapshot.settings;
			dropWhere((field, pick) => pick.write === write && same(reported[field as Field], pick.value));
			change((current) => Object.values(current).some((pick) => pick.write === write)
				? Object.fromEntries(Object.entries(current).map(([field, pick]) => [field, pick.write === write ? { ...pick, settled: true } : pick]))
				: current);
		}, (cause: unknown) => {
			dropWhere((_field, pick) => pick.write === write);
			throw cause;
		});
	}, [change, dropWhere]);
	const heldOnOption = useCallback((id: string, value: { value: string } | { enabled: boolean }) => {
		const { modelOptionIds: ids, onOption: save } = latest.current;
		const next = ids.has(id) && "value" in value ? { optionId: id, value: value.value } : null;
		if (next) {
			setHeldOption(next);
			clearTimeout(optionTimer.current);
			optionTimer.current = setTimeout(() => setHeldOption(null), SETTINGS_CONFIRM_MS);
		}
		return save(id, value).catch((cause: unknown) => {
			if (next) setHeldOption((current) => (current === next ? null : current));
			throw cause;
		});
	}, []);

	const reportedOption = heldOption ? options.find((option) => option.id === heldOption.optionId)?.currentValue : undefined;
	useEffect(() => { if (heldOption && reportedOption === heldOption.value) setHeldOption(null); }, [heldOption, reportedOption]);
	const shownOptions = useMemo(
		() => (heldOption ? options.map((option) => (option.id === heldOption.optionId ? { ...option, currentValue: heldOption.value } : option)) : options),
		[heldOption, options],
	);
	return { snapshot: shownSnapshot, options: shownOptions, onSettings: heldOnSettings, onOption: heldOnOption };
}
