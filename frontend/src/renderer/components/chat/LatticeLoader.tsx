/**
 * The live turn's working mark: a 4×4 lattice of small dots with a short bright
 * trail running clockwise round the outer twelve while the inner four rest.
 *
 * Each outer dot plays the same brighten-and-fade beat, offset by a twelfth of a
 * lap from the one before it, so four or so are lit at once and the light reads
 * as one trail travelling round the edge. Each dot's offset is baked into its own
 * keyframes (`chat-lattice-trail-<step>` in styles.css), so all twelve start
 * together, the trail is already moving on the first frame, and Chromium runs
 * them as one beat on the compositor.
 * It is pure CSS (see `.chat-lattice` in styles.css): the dots take the element's
 * own `color`, so they follow the theme, and under reduced motion the lattice
 * holds still.
 */

const SIDE = 4;
/** The outer dots in the order the trail visits them: clockwise from the top left. */
const TRAIL = [0, 1, 2, 3, 7, 11, 15, 14, 13, 12, 8, 4];

export function LatticeLoader() {
	return (
		<span aria-hidden="true" className="chat-lattice" data-testid="lattice-loader">
			{Array.from({ length: SIDE * SIDE }, (_, cell) => {
				const step = TRAIL.indexOf(cell);
				if (step < 0) return <span key={cell} className="chat-lattice-dot" />;
				return (
					<span
						key={cell}
						className="chat-lattice-dot"
						data-trail-step={step}
					/>
				);
			})}
		</span>
	);
}
