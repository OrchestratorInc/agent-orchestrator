import { Button, Form, Section } from "@expo/ui/swift-ui";
import { disabled } from "@expo/ui/swift-ui/modifiers";
import { Stack } from "expo-router";
import { useMemo, useRef } from "react";
import { Linking } from "react-native";
import { LOCAL_NETWORK_HINT } from "./connectionError";
import { FormFocusContext, useFormFocus } from "./formFocus";
import { FormFooter, formModifiers, FormPasswordField, FormSection, FormTextField, FormTextFieldRow, sectionModifiers } from "./formFields";
import { Spinner } from "./Spinner";
import { useTheme, useThemeState } from "./ThemeProvider";
import { useManualConnect, type ManualConnectProps } from "./useManualConnect";
import { ScreenHost } from "./native-host";

// iOS: a SwiftUI Form on a pushed page. app/connect.tsx titles the bar, which
// holds the stack's back; Connect (or Save) is the bar's trailing item.
export function ManualConnectSheet(props: ManualConnectProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const form = useManualConnect(props);
	const { cfg, failure, busy, canConnect, editing } = form;
	// Memoized on what the item shows, so typing does not register the header
	// again on every key; the item calls the latest connect. Semibold rather
	// than the done style, which iOS 26 fills with the tint, near white in the
	// dark theme.
	const connectRef = useRef(form.connect);
	connectRef.current = form.connect;
	// Connect takes focus off the form first (see useFormFocus): a fast connect
	// closes this page while a field is still first responder, and UIKit aborts.
	const focus = useFormFocus();
	const submitRef = useRef(focus.submit);
	submitRef.current = focus.submit;
	const headerItems = useMemo(() => (
		<Stack.Toolbar placement="right">
			{busy ? (
				<Stack.Toolbar.View hidesSharedBackground>
					<Spinner accessibilityLabel={editing ? "Saving changes" : "Connecting"} />
				</Stack.Toolbar.View>
			) : (
				<Stack.Toolbar.Button accessibilityLabel={editing ? "Save changes" : "Connect"} disabled={!canConnect} style={{ fontWeight: "600" }} onPress={() => void submitRef.current(() => connectRef.current())}>
					{editing ? "Save" : "Connect"}
				</Stack.Toolbar.Button>
			)}
		</Stack.Toolbar>
	), [busy, canConnect, editing]);

	// iOS has no per-field error, so the connection section's footer says what
	// is wrong, in the error colour, under the fields it is about. Otherwise it
	// says what the disabled Connect is waiting for.
	const connectionError = failure?.message ?? form.portError;
	return (
		<>
			{headerItems}
			<FormFocusContext value={focus}>
				<ScreenHost style={{ flex: 1 }} colorScheme={scheme}>
					<Form modifiers={formModifiers(t)}>
						<Section modifiers={sectionModifiers(t)}>
							<FormTextField
								label="Name"
								value={form.machineName}
								onChangeText={form.setMachineName}
								// Not an example name: right-aligned and grey, a Form row's
								// placeholder reads as a filled value, as in Settings.
								placeholder="Required"
								maxLength={48}
								returnKeyType="next"
								testID="manual-connect-name"
							/>
						</Section>
						<FormSection title="Connection" error={connectionError} hint={form.connectHint} modifiers={sectionModifiers(t)}>
							{/* The port is a few digits: it shares the host's row, at its end. */}
							<FormTextFieldRow
								label="Host"
								fields={[
									{
										label: "Host",
										value: cfg.host,
										onChangeText: form.setField("host"),
										placeholder: "192.168.x.x",
										autoCapitalize: "none",
										autoCorrect: false,
										keyboardType: "url",
										width: "grow",
										testID: "manual-connect-host",
									},
									{
										label: "Port",
										value: cfg.httpPort,
										onChangeText: form.setField("httpPort"),
										placeholder: "Port",
										keyboardType: "number-pad",
										width: 56,
										testID: "manual-connect-port",
									},
								]}
							/>
							<FormPasswordField
								label="Password"
								value={cfg.password}
								onChangeText={form.setField("password")}
								placeholder="Pairing code or password"
								testID="manual-connect-password"
							/>
						</FormSection>
						{props.onScanInstead ? (
							<Section modifiers={sectionModifiers(t)}>
								<Button label="Connect with QR code" systemImage="qrcode.viewfinder" onPress={props.onScanInstead} modifiers={busy ? [disabled(true)] : undefined} />
							</Section>
						) : null}
						{failure?.showLocalNetworkHint ? (
							<Section footer={<FormFooter>{LOCAL_NETWORK_HINT}</FormFooter>} modifiers={sectionModifiers(t)}>
								<Button label="Open settings" systemImage="gearshape" onPress={() => void Linking.openSettings()} />
							</Section>
						) : null}
					</Form>
				</ScreenHost>
			</FormFocusContext>
		</>
	);
}
