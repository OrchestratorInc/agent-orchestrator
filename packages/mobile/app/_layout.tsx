// Per weight, not from the package root: the barrels pull every face the family
// ships, and this app draws four of the thirty-six.
import { GeistMono_400Regular } from "@expo-google-fonts/geist-mono/400Regular";
import { DarkTheme, DefaultTheme, Stack, ThemeProvider as NavigationThemeProvider } from "expo-router";
import { getFocusedRouteNameFromRoute } from "expo-router/react-navigation";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import { useFonts } from "expo-font";
import { useEffect, useMemo, useState, type ReactElement } from "react";
import { Platform, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { KeyboardPreloader } from "../lib/KeyboardPreloader";
import { KeyboardResumeResync } from "../lib/KeyboardResumeResync";
import { OnboardingGate } from "../lib/OnboardingGate";
import { RouteRestorer } from "../lib/RouteRestorer";
import { startReviewPersistence } from "../lib/files/reviewPersistence";
import { sweepSharedFiles } from "../lib/incomingShare";
import { TelemetryManager } from "../lib/TelemetryManager";
import { rootTouchStart } from "../lib/touchOutside";
import { PushManager } from "../lib/PushManager";
import { UpdatesManager } from "../lib/UpdatesManager";
import { UpdateScreen } from "../lib/UpdateScreen";
import { UpdateRouteKeeper } from "../lib/UpdateRouteKeeper";
import { updateRestart } from "../lib/updateRestartMark";
import { StoreUpdateManager } from "../lib/StoreUpdateManager";
import { boardTitle } from "../lib/board-tabs";
import { pillHeaderOptions } from "../lib/headerPill";
import { GLASS_HEADER_OPTIONS, navigatorHostOptions, stackScreenOptions } from "../lib/stackScreenOptions";
import { AppProvider, startLaunchConnect } from "../lib/store";
import { warmMainQueueModules } from "../lib/warmMainQueueModules";
import { CloudProvider } from "../lib/cloud/CloudProvider";
import { CloudRenderAccessRoot } from "../lib/cloud/renderAccess";
import { appFonts } from "../lib/appFonts";
import { symbolFonts } from "../lib/symbolFonts";
import { ThemeProvider, useTheme, useThemeState } from "../lib/ThemeProvider";
import { loadThemeSettings, readThemeSettingsSync, type ThemeSettings } from "../lib/themeStore";
import { hydrateBoardSectionsSync, loadBoardSections } from "../lib/boardSectionsStore";
import { sheetCornerRadius } from "../lib/tokens";
import { WindowOverlayHost } from "../lib/WindowOverlay";
import { duoScreenLayout, LayoutMetricsProvider } from "../lib/LayoutMetricsProvider";

// These hold stacks that inset their own pages; the board's tab bar stays at the window's edge.
const NESTED_STACKS = new Set(["(tabs)", "settings", "notifications", "prs"]);

function rootScreenLayout({ route, children }: { route: { name: string }; children: ReactElement }): ReactElement {
	return NESTED_STACKS.has(route.name) ? children : duoScreenLayout({ children });
}

// Sheet routes, and how tall each is allowed to be.
//
// A sheet that scrolls needs a real height to scroll within, so it takes
// explicit detents — `fitToContents` cannot measure a scroll view. The usage
// sheet renders a plain view, so it wraps its content exactly.
//
// Input sheets are registered separately below so their heights can respond to
// the keyboard.
//
// `androidDetents` pins an action sheet to one height on Android. With two
// detents Material's BottomSheetBehavior treats the lower one as "collapsed",
// and from there it only hides once the sheet has been dragged past half of
// that height or flung hard; a normal swipe snaps back. With one detent it
// skips the collapsed state and closes on any decisive swipe down, which is
// what an action sheet needs. iOS keeps both detents: UIKit's sheet dismisses
// from the lower one with an ordinary swipe.
const SHEET_ROUTES: readonly { name: string; detents: readonly number[] | "fitToContents"; androidDetents?: readonly [number] }[] = [
	{ name: "sheets/conversation-usage", detents: "fitToContents" },
	{ name: "sheets/cloud-plan", detents: "fitToContents" },
	{ name: "sheets/orchestrator-intro", detents: "fitToContents" },
	{ name: "sheets/artifact-history", detents: [0.6, 0.95] },
	{ name: "sheets/review-actions", detents: [0.6, 0.95], androidDetents: [0.6] },
	{ name: "files/[sessionId]/review", detents: [0.5, 1] },
];

// Picker sheets that iOS titles in a native bar, as it does a form sheet's;
// Android keeps the title in the sheet's body. A page may retitle its bar, as
// the agent picker does for Chat.
const PICKER_SHEETS = [
	{ name: "sheets/agent", title: "Agent" },
	{ name: "sheets/model", title: "Model" },
	{ name: "sheets/files-branch", title: "Branch" },
	{ name: "sheets/files-changes", title: "Changes" },
	{ name: "sheets/account", title: "Account" },
] as const;

// iOS's machine-name sheet, the one sheet with a text input: a native bar
// with an inline title, Cancel and the confirm action, as a form sheet's are.
// Shown from the start rather than by the page, because a modal whose header
// appears after it mounts is rebuilt. Its body is a SwiftUI Form, which scrolls
// and fills the sheet rather than measuring to fit, so the route sets a fixed
// height. (Manual connect, which once shared these, is a pushed page.)
const NAME_SHEET_OPTIONS = {
	presentation: "formSheet",
	sheetAllowedDetents: [1] as number[],
	sheetShouldOverflowTopInset: true,
	sheetGrabberVisible: true,
	sheetCornerRadius,
	headerShown: Platform.OS === "ios",
} as const;

// The board sits under every route the app is opened on. A deep link or a
// notification tap that cold-starts the app on a session, a review or a file
// otherwise arrives with nothing behind it, and the system back button only
// appears when there is somewhere to go back to. Opening the app on "/" itself
// is unchanged: the board is then the only route.
export const unstable_settings = { anchor: "(tabs)" };

// Held until the faces are in, so the wait is spent on the splash instead of on
// an empty root. The tree draws nothing without the family, and the splash is the
// only thing that can cover that gap.
void SplashScreen.preventAutoHideAsync().catch(() => {});
// The machine is asked for while the fonts load and the app first renders.
startLaunchConnect();
// Set up before the first frame keeps the main thread busy (see warmMainQueueModules).
warmMainQueueModules();

export default function RootLayout() {
	// The app's family (DM Sans), loaded before anything else
	// draws: rendering the tree first would paint one frame of SF Pro and then
	// swap every label under it.
	//
	// `error` matters as much as `loaded`. A face that fails to load never flips
	// `loaded`, so waiting on that flag alone left the app on a blank root forever,
	// with no way out and nothing on screen to say why. A missing family is worth
	// losing to a system fallback; it is not worth losing the app to.
	// Android embeds DM Sans and GeistMono natively via the expo-font plugin
	// (matching their exact filenames), so only Material Symbols load at runtime.
	// iOS keeps useFonts for the DMSans_* family-name aliases RN Text resolves.
	const [fontsReady, fontError] = useFonts(
		Platform.OS === "android" ? symbolFonts : { ...appFonts, GeistMono_400Regular, ...symbolFonts },
	);
	const fontsSettled = fontsReady || fontError != null;
	// The stored theme and folded board sections are read synchronously via
	// expo-sqlite/kv-store when available, avoiding an async splash hold on
	// warm/repeat launches; first launch after upgrade falls back to AsyncStorage
	// and backfills sync storage.
	const [themeSettings, setThemeSettings] = useState<ThemeSettings | null>(() => readThemeSettingsSync());
	const [sectionsReady, setSectionsReady] = useState<boolean>(() => hydrateBoardSectionsSync());
	useEffect(() => {
		if (themeSettings !== null && sectionsReady) return;
		let active = true;
		void Promise.all([
			themeSettings !== null ? Promise.resolve(themeSettings) : loadThemeSettings(),
			sectionsReady ? Promise.resolve() : loadBoardSections(),
		]).then(([settings]) => {
			if (!active) return;
			setThemeSettings(settings);
			setSectionsReady(true);
		});
		return () => {
			active = false;
		};
	}, [themeSettings, sectionsReady]);
	const ready = fontsSettled && themeSettings !== null && sectionsReady;
	useEffect(() => {
		if (ready) void SplashScreen.hideAsync().catch(() => {});
	}, [ready]);
	if (!ready) {
		// No splash covers a restart into an update: hold the background it left on.
		const background = updateRestart()?.background;
		return background ? <View style={{ flex: 1, backgroundColor: background }} /> : null;
	}

	// ThemeProvider sits outside everything that reads a colour, including the
	// Stack's own screenOptions below — hence the inner component: a hook cannot
	// consume a provider its own component renders.
	return (
		// Every touch ends at the root, so a floating control hears taps outside it.
		<GestureHandlerRootView style={{ flex: 1 }} onTouchStart={rootTouchStart}>
			{/* Sits above everything that positions itself against the keyboard. It
			    reports the IME frame-by-frame, which the platform listeners cannot:
			    Android only fires `keyboardDidShow` once the keyboard has finished
			    animating, so every dock and composer arrived a beat late. */}
			{/* The provider would load the system keyboard as it mounts, on the main
			    thread in the middle of the launch; KeyboardPreloader does it after. */}
			<KeyboardProvider preload={false}>
				<KeyboardPreloader />
				<KeyboardResumeResync />
				<SafeAreaProvider>
					<ThemeProvider initial={themeSettings}>
						{/* Orchestrator Cloud outside the machines' store: the store lists cloud rows beside each machine's. */}
						<CloudProvider>
						<CloudRenderAccessRoot>
						<AppProvider>
							<LayoutMetricsProvider>
								<Shell />
							</LayoutMetricsProvider>
						</AppProvider>
						</CloudRenderAccessRoot>
						</CloudProvider>
					</ThemeProvider>
				</SafeAreaProvider>
			</KeyboardProvider>
		</GestureHandlerRootView>
	);
}

function Shell() {
	// Unsent review comments survive the phone closing the app (see reviewPersistence).
	useEffect(() => { void startReviewPersistence(); }, []);
	useEffect(() => {
		const timer = setTimeout(sweepSharedFiles, 3000);
		return () => clearTimeout(timer);
	}, []);
	const t = useTheme();
	const { scheme } = useThemeState();
	const navigationTheme = useMemo(
		() => ({
			...(scheme === "dark" ? DarkTheme : DefaultTheme),
			colors: {
				...DarkTheme.colors,
				primary: t.accent,
				background: t.bgBase,
				card: t.bgSurface,
				text: t.textPrimary,
				border: t.borderSubtle,
				notification: t.red,
			},
		}),
		[t, scheme],
	);
	const statusBarStyle = scheme === "dark" ? "light" : "dark";
	return (
		// Themed backdrop behind the navigator. Every view above this one is
		// transparent, so without it the transition between two screens revealed the
		// platform's default view colour — a white flash around the page as it moved.
		<View style={{ flex: 1, backgroundColor: t.bgBase }}>
			{/* Light content on a dark app, dark content on a light one. iOS takes it
			    from each native screen instead (`statusBarStyle` on the stack). */}
			<StatusBar style={statusBarStyle} />
			<TelemetryManager />
			<PushManager />
			<UpdatesManager />
			<UpdateScreen />
			<UpdateRouteKeeper />
			<StoreUpdateManager />
			<OnboardingGate />
			{/* Reopens the last screen after the phone closed the app in the background. */}
			<RouteRestorer />
			{/* The navigator paints surfaces of its own, and it reads them from *its*
			    theme, not from the palette above. Two of those surfaces are visible
			    only while a page moves: the stack's own container, which shows
			    through the seam between the outgoing and incoming screens, and the
			    content view underneath a screen's own background. Left on the
			    navigator's defaults they are white — the edge that appeared around
			    the page mid-transition — so the theme carries our palette into the
			    native layer instead. */}
			{/* Over every page: the composer's full-screen draft opens here, covering
			    the conversation and its header without a page of its own. */}
			<WindowOverlayHost>
			<NavigationThemeProvider value={navigationTheme}>
			<Stack screenOptions={{ ...stackScreenOptions(t), ...(Platform.OS === "ios" ? { statusBarStyle } : null) }} screenLayout={rootScreenLayout}>
				{/* A hidden header still needs a title: iOS lists the pages under the
				    current one by title in the back button's long-press menu, and an
				    untitled route shows up there as its file name. The board goes by
				    the tab it is showing. */}
				<Stack.Screen
					name="(tabs)"
					options={({ route }) => ({ headerShown: false, title: boardTitle(getFocusedRouteNameFromRoute(route)), ...navigatorHostOptions() })}
				/>
				{/* Settings, Notifications and Pull Requests each hold a stack of
				    their own, whose pages draw the native headers. On both platforms
				    they are pages pushed over the board with the stack's own
				    transition, and go back the way every other page does: the back
				    button, the edge swipe on iOS, the system back on Android. As
				    sheets on iOS they slid up and swiped down, unlike every page
				    opened from them. A machine's edit page holds back while it has
				    unsaved changes, and a save or forget in flight holds it too. */}
				<Stack.Screen name="settings" options={{ headerShown: false, title: "Settings", contentStyle: { backgroundColor: t.bgBase }, ...navigatorHostOptions() }} />
				<Stack.Screen name="session/[id]" options={({ route }) => ({ title: "Session", ...((route.params as { made?: string } | undefined)?.made ? { animation: "none" } : {}) })} />
				{/* The pages pushed over the board lay out under the clear glass bar on
				    iOS 26 and later, each insetting its own content (see `useGlassBarInset`). */}
				<Stack.Screen name="review/[sessionId]" options={{ title: "Pull request", ...GLASS_HEADER_OPTIONS }} />
				<Stack.Screen name="reviewer/[reviewId]" options={{ title: "Reviewer", ...GLASS_HEADER_OPTIONS }} />
				<Stack.Screen name="shell/[handleId]" options={{ title: "Worktree shell", ...GLASS_HEADER_OPTIONS }} />
				{/* An Orchestrator Cloud session's sandbox shell, the cloud's worktree shell. */}
				<Stack.Screen name="cloud/terminal" options={{ title: "Shell", ...GLASS_HEADER_OPTIONS }} />
				<Stack.Screen name="cloud/browser" options={{ title: "Browser", ...GLASS_HEADER_OPTIONS }} />
				{/* Sharing a Cloud session of one's own: people, teams and link access. */}
				<Stack.Screen name="cloud/share-session" options={{ title: "Share", ...GLASS_HEADER_OPTIONS }} />
				<Stack.Screen name="cloud/new-team" options={{ title: "New team", ...GLASS_HEADER_OPTIONS }} />
				{/* A share link opened from outside the app redeems over whatever is on
				    screen, with nothing of its own to show, so the session it opens is
				    the first thing that moves. The paste page is an ordinary page. */}
				<Stack.Screen
					name="cloud/share"
					options={({ route }) => (route.params as { link?: string } | undefined)?.link
						? { presentation: "transparentModal", animation: "none", headerShown: false, contentStyle: { backgroundColor: "transparent" } }
						: { title: "Open a shared session", ...GLASS_HEADER_OPTIONS }}
				/>
				<Stack.Screen name="preview/[id]" options={{ title: "Preview", ...GLASS_HEADER_OPTIONS }} />
				<Stack.Screen name="device/[id]" options={{ title: "Device", ...GLASS_HEADER_OPTIONS }} />
				<Stack.Screen name="artifacts/[sessionId]" options={{ title: "Artifacts", ...GLASS_HEADER_OPTIONS }} />
				<Stack.Screen name="artifact/[sessionId]" options={{ title: "Artifact", ...GLASS_HEADER_OPTIONS }} />
				<Stack.Screen name="artifact-share/[sessionId]" options={{ title: "Share", ...GLASS_HEADER_OPTIONS }} />
				<Stack.Screen name="shared-artifact" options={{ title: "Shared artifact", ...GLASS_HEADER_OPTIONS }} />
				<Stack.Screen name="artifact-version/[sessionId]" options={{ title: "Version", ...GLASS_HEADER_OPTIONS }} />
				{/* The conversation's "⋯", a bottom sheet over the chat. iOS opens it
				    at full height, where every action fits: at three quarters
				    Archive sat on the sheet's edge, its hint cut off, and pinned
				    there the list could not be scrolled to it. Android
				    pins one detent so any decisive swipe down closes it (see
				    SHEET_ROUTES), tall enough that the actions fit without
				    scrolling inside the sheet. No title bar on either platform: the
				    actions start under the grabber. */}
				<Stack.Screen
					name="conversation-actions"
					options={{
						presentation: "formSheet",
						sheetAllowedDetents: Platform.OS === "android" ? [0.9] : [1],
						sheetInitialDetentIndex: 0,
						sheetGrabberVisible: true,
						sheetCornerRadius,
						headerShown: false,
						title: "Actions",
						// iOS's Form fills the sheet in the page colour; the sheet takes it
						// too, so the strip beside a side bar matches the rows' backdrop.
						contentStyle: { backgroundColor: Platform.OS === "ios" ? t.bgBase : t.bgSurface },
					}}
				/>
				{/* An agent's page, expanded from the conversation. Modal, so iOS
				    swipes it away; the page titles the bar with its own name. */}
				<Stack.Screen name="render" options={{ presentation: "modal", title: "Page", ...GLASS_HEADER_OPTIONS }} />
				<Stack.Screen name="media" options={{ presentation: "modal", title: "Video", ...GLASS_HEADER_OPTIONS }} />
				<Stack.Screen name="files/[sessionId]/index" options={{ title: "Files", ...GLASS_HEADER_OPTIONS }} />
				<Stack.Screen name="files/[sessionId]/folder" options={{ title: "Folder", ...GLASS_HEADER_OPTIONS }} />
				<Stack.Screen name="files/[sessionId]/file" options={{ title: "File", ...GLASS_HEADER_OPTIONS }} />
				{/* A page pushed over the tabs, laid out as a conversation that has
				    not begun: its settings sit above the composer at the bottom, and
				    starting the task replaces it with that conversation. */}
				{/* Android: the chat's pill bar over its frost, as Settings has. */}
				<Stack.Screen name="spawn" options={{ title: "New task", ...GLASS_HEADER_OPTIONS, ...pillHeaderOptions() }} />
				{/* Share to: its own sheet over what was open, so it can grow into a composer. */}
				<Stack.Screen name="share" options={{ presentation: "transparentModal", animation: "none", headerShown: false, gestureEnabled: false, contentStyle: { backgroundColor: "transparent" } }} />
				{/* A page pushed over the board, like Settings. */}
				<Stack.Screen name="notifications" options={{ headerShown: false, title: "Notifications", contentStyle: { backgroundColor: t.bgBase }, ...navigatorHostOptions() }} />
				{/* The page renames itself to the project once it loads. */}
				<Stack.Screen name="project/[id]" options={{ title: "Project", ...GLASS_HEADER_OPTIONS }} />
				{/* Pull Requests opens from the board's header on iOS (a tab on
				    Android), a page pushed over the board like Settings. */}
				<Stack.Screen name="prs" options={{ headerShown: false, title: "Pull Requests", contentStyle: { backgroundColor: t.bgBase }, ...navigatorHostOptions() }} />
				{/* Titled though its header is hidden: the pair page pushed over it
				    takes this as its back button's name, which was the route's
				    "onboarding" without one. */}
				<Stack.Screen name="onboarding" options={{ headerShown: false, gestureEnabled: false, title: "Welcome" }} />
				<Stack.Screen name="allow-notifications" options={{ headerShown: false, gestureEnabled: false, title: "Notifications" }} />
				{/* Pairing is two pages pushed over whatever opened it, each with the
				    stack's back: the scanner, then the manual form over it. */}
				<Stack.Screen name="pair" options={{ title: "Pair a machine" }} />
				<Stack.Screen name="connect" options={{ title: "Connect manually" }} />
				{/* A link to a route the app does not have, and expo-router's sitemap,
				    which would crash on native (see NotFoundScreen). */}
				<Stack.Screen name="+not-found" options={{ title: "Not found" }} />
				<Stack.Screen name="_sitemap" options={{ title: "Not found" }} />

				{/* Sheets. `formSheet` is a real UIKit sheet, so the drag-to-dismiss,
				    the grabber and the rubber-banding come from the OS rather than
				    being re-implemented on top of RN's `Modal` (which has no gesture
				    support at all — that's why the hand-rolled version never felt
				    right). Heights come from SHEET_ROUTES. */}
				{SHEET_ROUTES.map(({ name, detents, androidDetents }) => (
					<Stack.Screen
						key={name}
						name={name}
						options={{
							presentation: "formSheet",
							sheetAllowedDetents: Platform.OS === "android" && androidDetents ? [...androidDetents] : detents === "fitToContents" ? "fitToContents" : [...detents],
							sheetInitialDetentIndex: 0,
							sheetGrabberVisible: true,
							sheetCornerRadius,
							headerShown: false,
							contentStyle: { backgroundColor: t.bgSurface },
						}}
					/>
				))}
				{/* Shown from the start rather than by the page, because a modal whose
				    header appears after it mounts is rebuilt. The bar takes the
				    grouped page colour of the iOS list below it. */}
				{PICKER_SHEETS.map(({ name, title }) => (
					<Stack.Screen
						key={name}
						name={name}
						options={{
							presentation: "formSheet",
							sheetAllowedDetents: [0.5, 0.95],
							sheetInitialDetentIndex: 0,
							sheetGrabberVisible: true,
							sheetCornerRadius,
							headerShown: Platform.OS === "ios",
							title,
							headerStyle: { backgroundColor: t.bgBase },
							// iOS's picker list is drawn on the page colour, as the bar is.
							contentStyle: { backgroundColor: Platform.OS === "ios" ? t.bgBase : t.bgSurface },
						}}
					/>
				))}
				<Stack.Screen
					name="sheets/machines"
					options={{
						...NAME_SHEET_OPTIONS,
						title: "Machines",
						sheetAllowedDetents: Platform.OS === "android" ? [0.6] : [0.6, 0.95],
						sheetInitialDetentIndex: 0,
						headerStyle: { backgroundColor: t.bgSurface },
						contentStyle: { backgroundColor: t.bgSurface },
					}}
				/>
				{/* A new Orchestrator Cloud project: on iOS a form sheet with a native
				    bar, Cancel and Create in it, as the machine-name sheet has. On
				    Android a page under the stack's top app bar, as manual connect
				    is: in a form sheet the first tap on a Compose field went to the
				    sheet, and at full height the sheet ran under the status bar. */}
				<Stack.Screen
					name="cloud/new-project"
					options={Platform.OS === "android" ? {
						title: "New project",
						contentStyle: { backgroundColor: t.bgBase },
					} : {
						...NAME_SHEET_OPTIONS,
						title: "New project",
						headerStyle: { backgroundColor: t.bgBase },
						contentStyle: { backgroundColor: t.bgBase },
					}}
				/>
				<Stack.Screen
					name="sheets/machine-name"
					options={Platform.OS === "android" ? {
						presentation: "transparentModal",
						animation: "none",
						headerShown: false,
						contentStyle: { backgroundColor: "transparent" },
					} : {
						...NAME_SHEET_OPTIONS,
						title: "Name this machine",
						// Two short rows: half height clears the keyboard on every phone.
						sheetAllowedDetents: [0.5],
						headerStyle: { backgroundColor: t.bgBase },
						contentStyle: { backgroundColor: t.bgBase },
					}}
				/>
			</Stack>
			</NavigationThemeProvider>
			</WindowOverlayHost>
		</View>
	);
}
