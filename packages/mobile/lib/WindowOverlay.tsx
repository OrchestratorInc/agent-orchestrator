import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { View } from "react-native";

const SetWindowOverlay = createContext<((overlay: ReactNode) => void) | null>(null);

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
 * While it shows, screen readers keep to it: the pages are hidden from them.
 * The view that holds the pages is never flattened away: hiding them would
 * otherwise give it a native view of its own, moving every page into it, and
 * a field that moves drops the keyboard, on both platforms.
 */
export function WindowOverlayHost({ children }: { children: ReactNode }) {
	const [overlay, setOverlay] = useState<ReactNode>(null);
	const shown = overlay != null;
	return (
		<SetWindowOverlay.Provider value={setOverlay}>
			<View style={FILL} collapsable={false} accessibilityElementsHidden={shown} importantForAccessibility={shown ? "no-hide-descendants" : "auto"}>
				{children}
			</View>
			{shown ? <View style={COVER} accessibilityViewIsModal>{overlay}</View> : null}
		</SetWindowOverlay.Provider>
	);
}

/** Draws its children in the app's window overlay while it is mounted. */
export function WindowOverlay({ children }: { children: ReactNode }) {
	const setOverlay = useContext(SetWindowOverlay);
	useEffect(() => {
		setOverlay?.(children);
	}, [setOverlay, children]);
	useEffect(() => () => setOverlay?.(null), [setOverlay]);
	return null;
}

const FILL = { flex: 1 } as const;
const COVER = { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } as const;
