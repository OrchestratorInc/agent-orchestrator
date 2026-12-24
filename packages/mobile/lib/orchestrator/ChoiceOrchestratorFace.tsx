import { useEffect, useMemo, useState } from "react";
import { FIGURES, figureFrame, type FigureFrame } from "../../../shared/orchestrator/bot-figure";
import { hop, play } from "../../../shared/orchestrator/bot-idle";
import { parseBotLook } from "../../../shared/orchestrator/bot-look";
import { useReducedMotion } from "../useReducedMotion";
import { createLiveFigure, stillSprings } from "./liveFigure";
import { FigureDrawing, OrchestratorFace } from "./OrchestratorFace";

const chosen = [...hop, ...play];

/** A face to choose from: still, until it is picked; then it hops and plays a phrase, as the desktop's does. */
export function ChoiceOrchestratorFace({ look, size, picked }: { look: string; size: number; /** Goes up each time it is picked. */ picked: number }) {
	const reduced = useReducedMotion();
	return picked && !reduced ? <PlayingFace key={picked} look={look} size={size} /> : <OrchestratorFace look={look} size={size} />;
}

function PlayingFace({ look, size }: { look: string; size: number }) {
	const figure = FIGURES[parseBotLook(look).character];
	const still = useMemo(() => figureFrame(figure, stillSprings(figure), 0, 0), [figure]);
	const [frame, setFrame] = useState<FigureFrame>();
	useEffect(() => {
		const live = createLiveFigure(figure, setFrame);
		live.play(chosen);
		return () => live.stop();
	}, [figure]);
	return <FigureDrawing look={look} figure={figure} frame={frame ?? still} size={size} bleed />;
}
