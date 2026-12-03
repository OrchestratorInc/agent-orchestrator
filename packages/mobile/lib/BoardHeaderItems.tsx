import { Stack, useRouter } from "expo-router";
import { useMemo, type ReactElement } from "react";
import { Platform } from "react-native";
import { useTheme } from "./ThemeProvider";
import { toolbarIcon } from "./toolbarIcon";
// Material Symbols has no pull request, so Android draws lucide's, the glyph the
// PR cards use, from a bundled bitmap.
import PULL_REQUEST_GLYPH from "../assets/icons/pull-request.png";

/** What the badge prints; past this it stops growing. */
const MAX_BADGE = 99;

// iOS draws the board's own pair as the Settings app's gear and the bell, as
// bare glyphs without iOS 26's shared glass capsule. Android keeps its
// Material settings and notifications glyphs.
const SETTINGS_ICON = toolbarIcon({ ios: "gear", android: "settings" });
const NOTIFICATIONS_ICON = toolbarIcon({ ios: "bell", android: "notifications" });
// The app's own pull-request glyph on both platforms, tinted as a template like
// the bar's other items: SF Symbols' arrow.triangle.pull is a merge arrow, not
// a pull request.
const PULL_REQUESTS_ICON = PULL_REQUEST_GLYPH;
const MENU_ICON = toolbarIcon({ ios: "line.3.horizontal", android: "menu" });

export type BoardHeaderItemsProps = {
	unread: number;
	notifications?: boolean;
	/**
	 * The tab's filter: a `Stack.Toolbar.Menu` element, memoised by the page. iOS
	 * leads the bar with it, across from the actions. Android's top app bar has
	 * no leading actions (an item there takes the title's place), so it heads the
	 * trailing ones instead.
	 */
	filter?: ReactElement | null;
	/**
	 * The tab's create action, ending the bar as a "+". A page that draws it
	 * elsewhere (iOS Projects puts it at the end of its own title line) leaves
	 * it out there.
	 */
	onAdd?: () => void;
	/** What the "+" does, for VoiceOver. */
	addLabel?: string;
	/**
	 * Opens the board's sidebar (BoardSidebar), which holds Pull Requests,
	 * Notifications and Settings: a menu button leads the bar, and those three
	 * leave it.
	 */
	onMenu?: () => void;
	/** Unread notifications, dotted on the menu button while Notifications is behind it. */
	menuBadge?: number;
	/** Opens the page's search: a search button ends the bar. */
	onSearch?: () => void;
};

/**
 * The board tabs' header items: Settings, Pull Requests, and Notifications
 * with its unread count, plus a tab's own filter and create action. Native
 * bar-button items on iOS, Compose icon buttons on Android.
 *
 * Pull requests and notifications come from a paired machine, so a board with
 * none shows Settings alone; pairing starts from there.
 *
 * Each opens the same way: navigated to, so a second tap during the push
 * doesn't stack a second copy, as a page pushed over the board.
 *
 * Memoised on what it shows: the tabs re-render on every poll, and each new
 * toolbar element would register the header's options again.
 */
export function BoardHeaderItems({ unread, notifications = true, filter = null, onAdd, addLabel = "Add", onMenu, menuBadge = 0, onSearch }: BoardHeaderItemsProps) {
	const router = useRouter();
	const t = useTheme();
	const ios = Platform.OS === "ios";
	// iOS draws a bare glyph (no shared glass) in the system's label colour, not
	// the bar's tint, so the three are inked like the filter across from them.
	// Android's top app bar already tints them with the filter.
	const ink = ios ? t.textPrimary : undefined;
	const leading = useMemo(() => (
		onMenu ? (
			<Stack.Toolbar placement="left">
				<Stack.Toolbar.Button icon={MENU_ICON} tintColor={ink} hidesSharedBackground accessibilityLabel={menuBadge > 0 ? `Menu, ${menuBadge} unread notifications` : "Menu"} onPress={onMenu}>
					{menuBadge > 0 ? <Stack.Toolbar.Badge>{menuBadge > MAX_BADGE ? `${MAX_BADGE}+` : String(menuBadge)}</Stack.Toolbar.Badge> : null}
				</Stack.Toolbar.Button>
				{ios && filter ? filter : null}
			</Stack.Toolbar>
		) : ios && filter ? <Stack.Toolbar placement="left">{filter}</Stack.Toolbar> : null
	), [filter, ink, ios, menuBadge, onMenu]);
	const trailing = useMemo(() => (
		<Stack.Toolbar placement="right">
			{!ios ? filter : null}
			{onMenu ? null : <Stack.Toolbar.Button icon={SETTINGS_ICON} tintColor={ink} hidesSharedBackground accessibilityLabel="Settings" onPress={() => router.navigate("/settings")} />}
			{notifications && !onMenu ? (
				<Stack.Toolbar.Button icon={PULL_REQUESTS_ICON} iconRenderingMode="template" tintColor={ink} hidesSharedBackground accessibilityLabel="Pull Requests" onPress={() => router.navigate("/prs")} />
			) : null}
			{notifications && !onMenu ? (
				<Stack.Toolbar.Button
					icon={NOTIFICATIONS_ICON}
					tintColor={ink}
					hidesSharedBackground
					// iOS draws bar-item badges only from iOS 26, so the count is in the label too.
					// Android's toolbar reads the badge after the label itself, so
					// there the label only says what the number counts.
					accessibilityLabel={unread > 0 ? (ios ? `Notifications, ${unread} unread` : "Unread notifications") : "Notifications"}
					onPress={() => router.navigate("/notifications")}
				>
					{unread > 0 ? <Stack.Toolbar.Badge>{unread > MAX_BADGE ? `${MAX_BADGE}+` : String(unread)}</Stack.Toolbar.Badge> : null}
				</Stack.Toolbar.Button>
			) : null}
			{onSearch ? <Stack.Toolbar.Button icon={toolbarIcon("search")} tintColor={ink} hidesSharedBackground accessibilityLabel="Search" onPress={onSearch} /> : null}
			{onAdd ? <Stack.Toolbar.Button icon={toolbarIcon("add")} accessibilityLabel={addLabel} onPress={onAdd} /> : null}
		</Stack.Toolbar>
	), [addLabel, filter, ink, ios, notifications, onAdd, onMenu, onSearch, router, unread]);
	return (
		<>
			{leading}
			{trailing}
		</>
	);
}
