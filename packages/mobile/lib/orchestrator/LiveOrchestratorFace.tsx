import { useIsFocused } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { FIGURES, figureFrame, type FigureFrame } from "../../../shared/orchestrator/bot-figure";
import { previewFrames } from "../../../shared/orchestrator/bot-idle";
import { parseBotLook } from "../../../shared/orchestrator/bot-look";
import { useReducedMotion } from "../useReducedMotion";
import { createLiveFigure, stillSprings, type LiveFigure } from "./liveFigure";
import { FigureDrawing } from "./OrchestratorFace";

/**
 * An orchestrator's face as the desktop moves it: a solid that blinks, glances,
 * plays and turns by itself. The desktop's looks toward the pointer; here a
 * finger dragged across it turns it. A new look swings it, to show its side.
 * For the one large face on a screen; `OrchestratorFace` draws the rest still.
 * `preview`, for one being made, shows every move in turn from the start.
 */
export function LiveOrchestratorFace({ look, size, label, preview = false }: { look: string; size: number; label?: string; preview?: boolean }) {
	const reduced = useReducedMotion();
	const focused = useIsFocused();
	const { character } = parseBotLook(look);
	const figure = FIGURES[character];
	const still = useMemo(() => figureFrame(figure, stillSprings(figure), 0, 0), [figure]);
	const [drawn, setDrawn] = useState<{ figure: typeof figure; frame: FigureFrame }>();
	const live = useRef<LiveFigure | undefined>(undefined);
	const moves = focused && !reduced;

	useEffect(() => {
		if (!moves) return;
		const next = createLiveFigure(figure, (frame) => setDrawn({ figure, frame }), preview ? { frames: previewFrames, startedAt: Date.now() } : undefined);
		live.current = next;
		next.setIdle(true);
		return () => {
			next.stop();
			live.current = undefined;
			setDrawn(undefined);
		};
	}, [figure, moves, preview]);

	const shown = useRef(look);
	useEffect(() => {
		if (shown.current === look) return;
		shown.current = look;
		live.current?.nudge();
	}, [look]);

	const drag = useMemo(() => Gesture.Pan()
		.runOnJS(true)
		.enabled(moves)
		// Sideways turns it; an up or down drag is the page's scroll.
		.activeOffsetX([-6, 6])
		.failOffsetY([-12, 12])
		.onUpdate((event) => live.current?.drag(event.translationX, event.translationY, size))
		.onFinalize((event) => live.current?.release(event.velocityX, size)), [moves, size]);

	// A frame of the last character is not drawn with this one's parts.
	const frame = moves && drawn?.figure === figure ? drawn.frame : still;
	return (
		<GestureDetector gesture={drag}>
			<View collapsable={false} style={{ width: size, height: size }}>
				<FigureDrawing look={look} figure={figure} frame={frame} size={size} label={label} bleed />
			</View>
		</GestureDetector>
	);
}
