import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { partitionConfigOptions } from "../../../shared/chat/config-options";
import type { ChatConfigOption, ConversationSnapshot, TurnSettings } from "./types";

/** How long a pick is shown ahead of the conversation's own before it is trusted again. */
export const SETTINGS_CONFIRM_MS = 8_000;

type Field = keyof TurnSettings;
type Held = { value: TurnSettings[Field]; write: number; settled: boolean; expired?: boolean };
type Picks = Partial<Record<Field, Held>>;
type HeldOption = { value: string; write: number; settled: boolean };
type HeldOptions = Record<string, HeldOption>;

const NO_PICKS: Picks = {};
const NO_HELD_OPTIONS: HeldOptions = {};
const same = (a: unknown, b: unknown) => a === b || (!a && !b);

function pickedValues(picks: Picks, shownOnly = false): TurnSettings {
	return Object.fromEntries(Object.entries(picks).filter(([, pick]) => !shownOnly || !pick.expired).map(([field, pick]) => [field, pick.value]));
}

// Picks shown at once and carried into later saves until reported; saves run one at a time.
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
	const [heldOptions, setHeldOptions] = useState<HeldOptions>(NO_HELD_OPTIONS);
	const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
	useEffect(() => () => {
		for (const timer of timers.current) clearTimeout(timer);
	}, []);
	const after = useCallback((ms: number, run: () => void) => {
		const timer = setTimeout(() => {
			timers.current.delete(timer);
			run();
		}, ms);
		timers.current.add(timer);
	}, []);
	const writes = useRef(0);
	const queue = useRef<Promise<unknown>>(Promise.resolve());
	const saving = useRef(0);
	const generation = useRef(0);
	const ownModels = useRef(new Map<number, string | undefined>());

	const shownSnapshot = useMemo(() => {
		const shown = pickedValues(picks, true);
		return Object.keys(shown).length ? { ...snapshot, settings: { ...snapshot.settings, ...shown } } : snapshot;
	}, [picks, snapshot]);
	const modelOptionIds = useMemo(() => new Set(partitionConfigOptions(options).model.map((option) => option.id)), [options]);
	const latest = useRef({ snapshot, shown: shownSnapshot, options, modelOptionIds, onSettings, onOption });
	latest.current = { snapshot, shown: shownSnapshot, options, modelOptionIds, onSettings, onOption };

	const enqueue = useCallback(<T,>(run: () => Promise<T>): Promise<T> => {
		const made = generation.current;
		const send = () => (generation.current === made ? run() : Promise.reject(new Error("The chat's agent or model changed before this setting was saved.")));
		const sent = saving.current ? queue.current.then(send) : send();
		saving.current++;
		queue.current = sent.catch(() => {}).finally(() => {
			if (--saving.current === 0) dropWhere((_field, pick) => Boolean(pick.expired && pick.settled));
		});
		return sent;
	}, [dropWhere]);

	// Picks belong to the agent and model they were made for: another, set elsewhere, starts on its own.
	const harness = snapshot.harness;
	const model = snapshot.settings.model;
	const scope = useRef({ harness, model });
	useEffect(() => {
		const previous = scope.current;
		scope.current = { harness, model };
		if (previous.harness === harness && same(previous.model, model)) return;
		const owned = [...ownModels.current].filter(([, value]) => same(model, value)).map(([write]) => write);
		if (previous.harness === harness && owned.length) {
			const last = Math.max(...owned);
			for (const write of [...ownModels.current.keys()]) if (write <= last) ownModels.current.delete(write);
			return;
		}
		generation.current++;
		ownModels.current.clear();
		change(() => NO_PICKS);
		setHeldOptions(NO_HELD_OPTIONS);
	}, [harness, model, change]);
	// Reported after its save: the conversation's own value stands again.
	useEffect(() => {
		dropWhere((field, pick) => pick.settled && same(snapshot.settings[field], pick.value));
	}, [snapshot.settings, dropWhere]);

	const settleModel = useCallback((write: number) => {
		if (!ownModels.current.has(write)) return;
		const reported = latest.current.snapshot.settings.model;
		for (const [mark, value] of [...ownModels.current]) if (mark < write || (mark === write && same(reported, value))) ownModels.current.delete(mark);
	}, []);
	const heldOnSettings = useCallback((settings: TurnSettings) => {
		const shown = latest.current.shown.settings;
		const write = ++writes.current;
		const fields = [...new Set([...Object.keys(settings), ...Object.keys(shown)])] as Field[];
		const changed = fields.filter((field) => !same(settings[field], shown[field]));
		if (changed.includes("model")) ownModels.current.set(write, settings.model);
		change((current) => changed.length
			? { ...current, ...Object.fromEntries(changed.map((field) => [field, { value: settings[field], write, settled: false }])) }
			: current);
		// Shown no longer, but still carried into saves queued behind it.
		after(SETTINGS_CONFIRM_MS, () => change((current) => {
			const mine = Object.entries(current).filter(([, pick]) => pick.write === write);
			if (!mine.length) return current;
			const done = mine.every(([, pick]) => pick.settled) && saving.current === 0;
			return done
				? Object.fromEntries(Object.entries(current).filter(([, pick]) => pick.write !== write))
				: Object.fromEntries(Object.entries(current).map(([field, pick]) => [field, pick.write === write ? { ...pick, expired: true } : pick]));
		}));
		const own = Object.fromEntries(changed.map((field) => [field, settings[field]]));
		return enqueue(() => latest.current.onSettings({ ...latest.current.snapshot.settings, ...own, ...pickedValues(picksNow.current) })).then(() => {
			settleModel(write);
			const reported = latest.current.snapshot.settings;
			dropWhere((field, pick) => pick.write === write && same(reported[field as Field], pick.value));
			change((current) => Object.values(current).some((pick) => pick.write === write)
				? Object.fromEntries(Object.entries(current).map(([field, pick]) => [field, pick.write === write ? { ...pick, settled: true } : pick]))
				: current);
		}, (cause: unknown) => {
			ownModels.current.delete(write);
			dropWhere((_field, pick) => pick.write === write);
			throw cause;
		});
	}, [after, change, dropWhere, enqueue, settleModel]);
	const heldOnOption = useCallback((id: string, value: { value: string } | { enabled: boolean }) => {
		const write = ++writes.current;
		const held = "value" in value ? { value: value.value, write, settled: false } : undefined;
		const release = (settle: boolean) => setHeldOptions((current) => {
			if (current[id]?.write !== write) return current;
			if (settle) return { ...current, [id]: { ...current[id], settled: true } };
			const { [id]: _released, ...rest } = current;
			return rest;
		});
		if (held) {
			if (latest.current.modelOptionIds.has(id)) ownModels.current.set(write, held.value);
			setHeldOptions((current) => ({ ...current, [id]: held }));
			after(SETTINGS_CONFIRM_MS, () => release(false));
		}
		return enqueue(() => latest.current.onOption(id, value)).then((reported) => {
			settleModel(write);
			if (held) release(latest.current.options.find((option) => option.id === id)?.currentValue !== held.value);
			return reported;
		}, (cause: unknown) => {
			ownModels.current.delete(write);
			if (held) release(false);
			throw cause;
		});
	}, [after, enqueue, settleModel]);

	useEffect(() => {
		setHeldOptions((current) => {
			const kept = Object.entries(current).filter(([id, held]) => !(held.settled && options.find((option) => option.id === id)?.currentValue === held.value));
			return kept.length === Object.keys(current).length ? current : Object.fromEntries(kept);
		});
	}, [options]);
	const shownOptions = useMemo(
		() => (Object.keys(heldOptions).length ? options.map((option) => (heldOptions[option.id] ? { ...option, currentValue: heldOptions[option.id].value } : option)) : options),
		[heldOptions, options],
	);
	return { snapshot: shownSnapshot, options: shownOptions, onSettings: heldOnSettings, onOption: heldOnOption };
}
