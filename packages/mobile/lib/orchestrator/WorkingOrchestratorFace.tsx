import { useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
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
	/** Its orchestrator is at work and the face is on screen: it thinks, as the desktop's does. */
	working: boolean;
};

/**
 * An orchestrator's face that shows whether it is at work. One that never was
 * costs what a still face does; one that stops settles facing front.
 */
export function WorkingOrchestratorFace({ working, ...face }: Props) {
	const [moved, setMoved] = useState(working);
	if (working && !moved) setMoved(true);
	return moved || working ? <ThinkingFace {...face} working={working} /> : <OrchestratorFace {...face} />;
}

function ThinkingFace({ look, character, size, working }: Props) {
	const visible = useContext(LatticeActiveContext);
	const reduced = useReducedMotion();
	const figure = FIGURES[character ?? parseBotLook(look).character];
	const still = useMemo(() => figureFrame(figure, stillSprings(figure), 0, 0), [figure]);
	const [drawn, setDrawn] = useState<{ figure: typeof figure; frame: FigureFrame }>();
	const live = useRef<LiveFigure | undefined>(undefined);
	// Before paint, so a face that comes already at work is never seen at rest first.
	useLayoutEffect(() => {
		if (reduced || !visible) return;
		const next = createLiveFigure(figure, (frame) => setDrawn({ figure, frame }));
		live.current = next;
		return () => {
			next.stop();
			live.current = undefined;
		};
	}, [figure, reduced, visible]);
	useLayoutEffect(() => {
		if (live.current) live.current.setThinking(working);
		else if (!working) setDrawn(undefined);
	}, [figure, reduced, visible, working]);
	const frame = !reduced && drawn?.figure === figure ? drawn.frame : still;
	return <FigureDrawing look={look} figure={figure} frame={frame} size={size} bleed />;
}
