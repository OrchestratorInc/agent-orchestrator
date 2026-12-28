import { Stack, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { Alert, ScrollView, StyleSheet, Text, View } from "react-native";
import { decideDeviceTestRequest, listHostDeviceTestRequests, type DeviceTestRequest } from "../../../../lib/deviceTestRequests";
import { haptics } from "../../../../lib/haptics";
import { hostIdFromMachineRoute } from "../../../../lib/machineRoute";
import { SettingsButtonRow, SettingsForm, SettingsSection, SettingsValueRow } from "../../../../lib/SettingsForm";
import { Spinner } from "../../../../lib/Spinner";
import { useTheme } from "../../../../lib/ThemeProvider";
import { EmptyState } from "../../../../lib/ui";

export { RouteErrorBoundary as ErrorBoundary } from "../../../../lib/RouteErrorBoundary";

export default function DeviceTestRequestsScreen() {
  const { id: segment } = useLocalSearchParams<{ id: string }>();
  const hostId = hostIdFromMachineRoute(segment);
  const t = useTheme();
  const [requests, setRequests] = useState<DeviceTestRequest[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [acting, setActing] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!hostId) return;
    setLoading(true);
    try {
      const items = await listHostDeviceTestRequests(hostId);
      setRequests(items);
    } catch {
      setRequests([]);
    } finally {
      setLoading(false);
    }
  }, [hostId]);

  useEffect(() => { void refresh(); }, [refresh]);

  async function handleApprove(req: DeviceTestRequest) {
    Alert.prompt(
      "Approve device test",
      `Allow ${req.platform} test on this host?\n\nTest: ${req.testPlan}\n\nEnter device ID:`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Approve (5 min)",
          onPress: async (deviceId) => {
            if (!deviceId?.trim()) return;
            await doAction(req, "approve", { deviceId: deviceId.trim(), durationSeconds: 300 });
          },
        },
      ],
      "plain-text",
    );
  }

  async function doAction(
    req: DeviceTestRequest,
    action: "approve" | "deny" | "revoke",
    options?: { deviceId?: string; durationSeconds?: number },
  ) {
    if (!hostId) return;
    setActing(req.id);
    haptics.select();
    try {
      await decideDeviceTestRequest(hostId, req.id, action, options);
      await refresh();
    } catch {
      Alert.alert("Error", `Could not ${action} the request.`);
    } finally {
      setActing(null);
    }
  }

  return (
    <View style={[styles.container, { backgroundColor: t.colors.background }]}>
      <Stack.Screen options={{ title: "Device Test Requests" }} />
      {loading ? (
        <View style={styles.center}><Spinner /></View>
      ) : !requests?.length ? (
        <EmptyState title="No pending requests" message="Device test requests from Cloud sessions will appear here." />
      ) : (
        <ScrollView>
          <SettingsForm>
            {requests.map((req) => (
              <SettingsSection key={req.id} title={`${req.platform.toUpperCase()} - ${req.status}`}>
                <SettingsValueRow label="Test plan" value={req.testPlan} wraps />
                {req.buildRef ? <SettingsValueRow label="Build" value={req.buildRef} /> : null}
                {req.dataCapture ? <SettingsValueRow label="Captures" value={req.dataCapture} /> : null}
                <SettingsValueRow label="Session" value={req.sessionId.slice(0, 8)} />
                <SettingsValueRow label="Expires" value={new Date(req.expiresAt).toLocaleTimeString()} />
                {req.status === "pending" && (
                  <>
                    <SettingsButtonRow
                      label="Approve"
                      loading={acting === req.id}
                      onPress={() => handleApprove(req)}
                    />
                    <SettingsButtonRow
                      label="Deny"
                      destructive
                      loading={acting === req.id}
                      onPress={() => doAction(req, "deny")}
                    />
                  </>
                )}
                {req.status === "approved" && (
                  <>
                    <SettingsValueRow label="Device" value={req.deviceId ?? "—"} />
                    <SettingsButtonRow
                      label="Revoke"
                      destructive
                      loading={acting === req.id}
                      onPress={() => doAction(req, "revoke")}
                    />
                  </>
                )}
              </SettingsSection>
            ))}
          </SettingsForm>
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  center: { flex: 1, justifyContent: "center", alignItems: "center" },
});
