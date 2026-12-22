/**
 * The effort control both composers share: the new task's and the chat's. It
 * is drawn as a speedometer whose needle sits at the chosen level, and opens
 * onto the model's levels. Pure, so the needle and the choices are testable.
 */

export type EffortChoice = { value: string; label: string; selected: boolean };

/**
 * The levels mobile knows by name, worded as desktop's effort menu words them
 * (formatEffortLabel), so a level reads the same on both: "xhigh" is "Extra
 * high", never "Xhigh".
 */
const EFFORT_LEVEL_LABELS: Readonly<Record<string, string>> = {
	none: "None",
	minimal: "Minimal",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra high",
	max: "Max",
};

/**
 * The top level some agents have past Max, such as Codex's and Hermes'
 * "ultra": drawn in the Ultracode gradient, as desktop draws it
 * (AgentSwitchPicker's isUltraEffort).
 */
export function isUltraEffort(value: string | undefined): boolean {
	return Boolean(value?.toLowerCase().startsWith("ultra"));
}

/** A level by name: "high" reads "High", "xhigh" "Extra high"; one never seen is capitalized, as desktop shows it. */
export function effortLabel(level: string): string {
	const key = level.trim().toLowerCase();
	if (Object.prototype.hasOwnProperty.call(EFFORT_LEVEL_LABELS, key)) return EFFORT_LEVEL_LABELS[key];
	return level ? level[0].toUpperCase() + level.slice(1) : level;
}

/**
 * A new task's effort choices: the levels the picked model takes, with the one
 * chosen, else the model's own default, else the fallback level, checked. None when the model takes no
 * effort, so the composer draws no speedometer at all.
 */
export function spawnEffortChoices(model: { efforts?: readonly string[]; defaultEffort?: string } | undefined, chosen: string | undefined): EffortChoice[] {
	const levels = model?.efforts ?? [];
	const selected = chosen && levels.includes(chosen) ? chosen : model?.defaultEffort;
	return withFallbackEffort(levels.map((value) => ({ value, label: effortLabel(value), selected: value === selected })));
}

/**
 * The effort a new task sends: a level picked here, or the fallback the
 * speedometer shows for a model that names no default, so the task runs at the
 * level shown. Never the model's own default, which is left to the model.
 *
 * Nor a fallback drawn from a stand-in, the model whose levels are shown when
 * nothing is picked and the catalog names no default: no model is sent then,
 * and an effort with no model has nothing to resolve against (#7979). Picking
 * a level pins the stand-in, so a pick is still sent.
 *
 * On Cloud the level shown is always sent, as the desktop's New task does:
 * Cloud's catalog names as a model's default the level the worker that
 * reported it last ran at, not the level a new worker starts at.
 */
export function spawnEffortToSend(choices: readonly EffortChoice[], picked: string | undefined, model: { efforts?: readonly string[]; defaultEffort?: string } | undefined, standIn: boolean, cloud = false): string | undefined {
	const shown = choices.find((choice) => choice.selected)?.value;
	if (!shown) return undefined;
	if (shown === picked) return shown;
	return !standIn && (cloud || shown !== model?.defaultEffort) ? shown : undefined;
}

/**
 * A new task's effort: the levels it offers and the one it sends. The level is
 * the one picked, else the project's, else the one Cloud starts the model at
 * (`cloudStart`), else the model's own. With the model left to Cloud
 * (`leftToCloud`) only a picked or project level is sent; Cloud adds its own.
 */
export function spawnTaskEffort(input: {
	model: { efforts?: readonly string[]; defaultEffort?: string } | undefined;
	picked?: string;
	projectEffort?: string;
	cloudStart?: { effort?: string };
	leftToCloud: boolean;
	standIn: boolean;
	cloud: boolean;
}): { choices: EffortChoice[]; send: string | undefined } {
	const named = [input.picked, input.projectEffort].find((level) => level !== undefined && input.model?.efforts?.includes(level));
	const choices = spawnEffortChoices(input.model, named ?? input.cloudStart?.effort);
	const send = input.leftToCloud && !named ? undefined : spawnEffortToSend(choices, input.picked, input.model, input.standIn, input.cloud);
	return { choices, send };
}

/**
 * The level to show when nothing names one, neither a pick nor the model's
 * default: Medium where the model has it, else the middle level, the lower of
 * the two middles for an even count.
 */
export function fallbackEffortIndex(levels: readonly string[]): number {
	const medium = levels.findIndex((level) => level.toLowerCase() === "medium");
	return medium >= 0 ? medium : Math.floor((levels.length - 1) / 2);
}

/** The choices with the fallback level checked when none is. */
export function withFallbackEffort(choices: readonly EffortChoice[]): EffortChoice[] {
	if (!choices.length || choices.some((choice) => choice.selected)) return [...choices];
	const index = fallbackEffortIndex(choices.map((choice) => choice.value));
	return choices.map((choice, i) => ({ ...choice, selected: i === index }));
}

/**
 * The custom speedometer's segments, one per level across its half circle:
 * each one's sweep and the gap between them, in degrees.
 */
export function effortGaugeSegments(count: number): { count: number; span: number; gap: number } {
	const n = Math.max(count, 1);
	const gap = n > 1 ? 14 : 0;
	return { count: n, span: (180 - gap * (n - 1)) / n, gap };
}

/**
 * Where the speedometer's needle points, in degrees from the right (0) over
 * the top to the left (180): the middle of the chosen level's segment, or
 * straight up with no level chosen.
 */
export function effortGaugeNeedle(choices: readonly EffortChoice[]): number {
	const index = choices.findIndex((choice) => choice.selected);
	if (index < 0) return 90;
	const { span, gap } = effortGaugeSegments(choices.length);
	return 180 - index * (span + gap) - span / 2;
}

/**
 * The effort slider's stop nearest a point `x` along its track, the stops
 * `step` apart from `start`.
 */
export function nearestStop(x: number, start: number, step: number, count: number): number {
	"worklet";
	if (count <= 1 || step <= 0) return 0;
	return Math.min(count - 1, Math.max(0, Math.round((x - start) / step)));
}

/**
 * How far the slider's blob sits from its nearest stop when the finger is
 * `offset` from it: pulled in, hardest near the stop, so the blob clings to a
 * level and snaps over to the next past halfway. It meets the finger exactly
 * at the halfway point, so the blob never jumps.
 */
export function magneticOffset(offset: number, step: number): number {
	"worklet";
	const half = step / 2;
	if (half <= 0) return 0;
	const reach = Math.min(Math.abs(offset) / half, 1);
	return Math.sign(offset) * half * reach * reach;
}
