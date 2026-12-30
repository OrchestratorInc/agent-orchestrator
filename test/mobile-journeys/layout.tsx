import { GeistMono_400Regular } from "@expo-google-fonts/geist-mono/400Regular";
import { useFonts } from "expo-font";
import { DarkTheme, Stack, ThemeProvider as NavigationTheme, usePathname } from "expo-router";
import { useEffect, useState } from "react";
import { AppState, Platform, Text } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { appFonts } from "../lib/appFonts";
import { CloudProvider } from "../lib/cloud/CloudProvider";
import { CloudRenderAccessRoot } from "../lib/cloud/renderAccess";
import { restoreConnection } from "../lib/journey";
import { navigatorHostOptions, stackScreenOptions } from "../lib/stackScreenOptions";
import { AppProvider } from "../lib/store";
import { symbolFonts } from "../lib/symbolFonts";
import { ThemeProvider, useTheme } from "../lib/ThemeProvider";
import { DEFAULT_THEME_STYLE } from "../lib/themePreference";
import { WindowOverlayHost } from "../lib/WindowOverlay";

function JourneyMark() {
	const path = usePathname();
	const [resumes, set] = useState(0);
	useEffect(() => {
		if (path === "/session/W0001") return restoreConnection;
	}, [path]);
	useEffect(() => {
		let away = false;
		const sub = AppState.addEventListener("change", state => {
			if (state === "background") away = true;
			if (away && state === "active") {
				away = false;
				set(n => n + 1);
			}
		});
		return () => sub.remove();
	}, []);
	return <Text testID="journey-qa" pointerEvents="none" style={{ position: "absolute", top: Platform.OS === "ios" ? 60 : 1, left: 4, fontSize: 9, backgroundColor: "black", color: "white" }}>QA{resumes}</Text>;
}

function Routes() {
	const theme = useTheme();
	return <NavigationTheme value={DarkTheme}>
		<Stack screenOptions={stackScreenOptions(theme)}>
			<Stack.Screen name="(tabs)" options={{ headerShown: false, ...navigatorHostOptions() }} />
			<Stack.Screen name="session/[id]" options={{ title: "Session" }} />
		</Stack>
		<JourneyMark />
	</NavigationTheme>;
}

export default function RootLayout() {
	const [ready, error] = useFonts({ ...appFonts, GeistMono_400Regular, ...symbolFonts });
	if (error) throw error;
	if (!ready) return null;
	return <GestureHandlerRootView style={{ flex: 1 }}>
		<KeyboardProvider preload={false}>
			<SafeAreaProvider>
				<ThemeProvider initial={{ preference: "dark", style: DEFAULT_THEME_STYLE }}>
					<CloudProvider><CloudRenderAccessRoot><AppProvider>
						<WindowOverlayHost><Routes /></WindowOverlayHost>
					</AppProvider></CloudRenderAccessRoot></CloudProvider>
				</ThemeProvider>
			</SafeAreaProvider>
		</KeyboardProvider>
	</GestureHandlerRootView>;
}
