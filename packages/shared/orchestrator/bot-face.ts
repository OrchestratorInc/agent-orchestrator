import { aimSprings, createSprings, FIGURES, figureFrame, figureParts, figureTargets, PLAIN_FIGURE, rest, type Figure, type FigureFrame, type Pose } from "./bot-figure";
import type { BotCharacter } from "./bot-look";

/**
 * A face held still: the figure's springs put straight at a pose, for surfaces
 * that draw a bot without moving it (a list row, a notification, a picker).
 */
export function stillFigureFrame(character: BotCharacter, options: { instrument?: boolean; pose?: Pose } = {}): { figure: Figure; frame: FigureFrame; parts: ReturnType<typeof figureParts> } {
	const figure = options.instrument === false ? PLAIN_FIGURE : FIGURES[character];
	const springs = createSprings();
	aimSprings(springs, figureTargets(figure, options.pose ?? rest, () => {}, { value: 0 }, 0), true);
	return { figure, frame: figureFrame(figure, springs, 0, 0), parts: figureParts(figure) };
}
