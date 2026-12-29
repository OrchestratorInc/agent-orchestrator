import * as Notifications from "expo-notifications";
import * as TaskManager from "expo-task-manager";
import { Platform } from "react-native";
import { isNotificationReply } from "./launchNotification";

const REPLY_TASK = "ao-notification-reply";

async function take(response: Notifications.NotificationResponse | null): Promise<void> {
	if (!response || !isNotificationReply(response)) return;
	const { replyFromNotification } = await import("./notificationReply");
	await replyFromNotification(response);
}

// Android runs the task with no screen when the app is closed, so it is defined as the bundle loads.
TaskManager.defineTask<Notifications.NotificationTaskPayload>(REPLY_TASK, async ({ data }) => {
	if (data && "actionIdentifier" in data) await take(data);
});

export function startNotificationReplies(): void {
	void import("./notificationReply").then(({ registerReplyCategory }) => registerReplyCategory()).catch(() => {});
	if (Platform.OS === "android") void Notifications.registerTaskAsync(REPLY_TASK).catch(() => {});
	Notifications.addNotificationResponseReceivedListener((response) => void take(response));
	void Notifications.getLastNotificationResponseAsync().then(take).catch(() => {});
}
