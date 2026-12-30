import { memo, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FIGURES, figureFrame, type FigureFrame } from "../../../shared/orchestrator/bot-figure";
import { parseBotLook, type BotCharacter } from "../../../shared/orchestrator/bot-look";
import { LatticeActiveContext } from "../chat/latticeActivity";
import { useReducedMotion } from "../useReducedMotion";
import { createLiveFigure, stillSprings, type LiveFigure } from "./liveFigure";
import { FigureDrawing, OrchestratorFace } from "./OrchestratorFace";

type Props = {
	look: string;
	character?: BotCharacter;
	size: number;
	/** Its orchestrator is at work. */
	working: boolean;
	paused?: boolean;
};

/**
 * An orchestrator's face that shows whether it is at work. One that never was
 * costs what a still face does; one that stops settles facing front.
 */
export function WorkingOrchestratorFace({ working, paused, ...face }: Props) {
	const [moved, setMoved] = useState(working);
	if (working && !moved) setMoved(true);
	return moved || working ? <ThinkingFace {...face} working={working} paused={paused} /> : <OrchestratorFace {...face} />;
}

const ThinkingDrawing = memo(FigureDrawing);

function ThinkingFace({ look, character, size, working, paused = false }: Props) {
	const visible = useContext(LatticeActiveContext);
	const stillOnly = useReducedMotion() || paused;
	const figure = FIGURES[character ?? parseBotLook(look).character];
	const still = useMemo(() => figureFrame(figure, stillSprings(figure), 0, 0), [figure]);
	const [drawn, setDrawn] = useState<{ figure: typeof figure; frame: FigureFrame }>();
	const live = useRef<LiveFigure | undefined>(undefined);
	// Before paint, so a face that comes already at work is never seen at rest first.
	useLayoutEffect(() => {
		if (stillOnly || !visible) return;
		setDrawn(undefined);
		const next = createLiveFigure(figure, (frame) => setDrawn({ figure, frame }));
		live.current = next;
		return () => {
			next.stop();
			live.current = undefined;
		};
	}, [figure, stillOnly, visible]);
	useLayoutEffect(() => {
		live.current?.setThinking(working);
	}, [figure, stillOnly, visible, working]);
	const frame = !stillOnly && drawn?.figure === figure ? drawn.frame : still;
	return <ThinkingDrawing look={look} figure={figure} frame={frame} size={size} bleed />;
}
