import { createContext, Fragment, useCallback, useContext, useEffect, useId, useState, type ReactNode } from "react";
import { View } from "react-native";

type Entry = { id: string; overlay: ReactNode };
type SetOverlay = (id: string, overlay: ReactNode | null) => void;

const SetWindowOverlay = createContext<SetOverlay | null>(null);

/**
 * A layer over every page of the app, for a view that has to cover the page
 * it belongs to, header and all, without opening a page of its own.
 *
 * Opening a page moves the keyboard: iOS takes it from the field below while
 * it presents one, and Android hides it when a page that held it goes. A view
 * in this layer is in the same window as the page under it, so a field there
 * takes the keyboard straight from the page's field and gives it back the
 * same way.
 *
 * Several views can be in the layer at once, the latest on top: the attach
 * menu hands over to the camera it opens, and for that one frame both show.
 * Each one leaves without taking the others with it.
 *
 * While it shows, screen readers keep to it: the pages are hidden from them.
 * The view that holds the pages is never flattened away: hiding them would
 * otherwise give it a native view of its own, moving every page into it, and
 * a field that moves drops the keyboard, on both platforms.
 */
export function WindowOverlayHost({ children }: { children: ReactNode }) {
	const [entries, setEntries] = useState<readonly Entry[]>([]);
	const setOverlay = useCallback<SetOverlay>((id, overlay) => {
		setEntries((current) => {
			const at = current.findIndex((entry) => entry.id === id);
			if (overlay == null) return at < 0 ? current : current.filter((entry) => entry.id !== id);
			if (at < 0) return [...current, { id, overlay }];
			const next = current.slice();
			next[at] = { id, overlay };
			return next;
		});
	}, []);
	const shown = entries.length > 0;
	return (
		<SetWindowOverlay.Provider value={setOverlay}>
			<View style={FILL} collapsable={false} accessibilityElementsHidden={shown} importantForAccessibility={shown ? "no-hide-descendants" : "auto"}>
				{children}
			</View>
			{shown ? (
				<View style={COVER} accessibilityViewIsModal testID="window-overlay">
					{entries.map((entry) => <Fragment key={entry.id}>{entry.overlay}</Fragment>)}
				</View>
			) : null}
		</SetWindowOverlay.Provider>
	);
}

/** Draws its children in the app's window overlay while it is mounted. */
export function WindowOverlay({ children }: { children: ReactNode }) {
	const setOverlay = useContext(SetWindowOverlay);
	const id = useId();
	useEffect(() => {
		setOverlay?.(id, children);
	}, [setOverlay, id, children]);
	useEffect(() => () => setOverlay?.(id, null), [setOverlay, id]);
	return null;
}

const FILL = { flex: 1 } as const;
const COVER = { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } as const;
