import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useNotificationPreferences } from "../../hooks/useNotificationPreferences";
import type { CloudCpNotificationPreferences } from "../../lib/cloud-cp/types";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { ManageNotificationsPage, NotificationsSettingsSection } from "./NotificationSettings";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { isWebApp } from "../../lib/web-app";

/**
 * Settings › Notifications: this computer's notifications (the master switch,
 * sound, and Manage notifications, which opens in place of the page), then,
 * signed in to a control plane with mentions, the mention switches: one for
 * mentions of you, one for mentions of a team you're in, and, once the control
 * plane has asides, one for new replies in asides you're in. Those stop the
 * desktop alert and the phone push; the bell lists them anyway.
 */
export function NotificationsSection(_props: { titleHidden: boolean }) {
	const { t } = useTranslation();
	const { cloudEnabled } = useCloudGate();
	const preferences = useNotificationPreferences(cloudEnabled);
	const [saveFailed, setSaveFailed] = useState(false);
	// Manage notifications opens in place of the page; back returns to its row.
	// The Mentions row there returns to the mention switches instead.
	const [managePage, setManagePage] = useState<"closed" | "open" | "returned" | "mentions">("closed");
	const current = preferences.preferences;
	const mentionsRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (managePage === "mentions") mentionsRef.current?.querySelector<HTMLElement>("[role=switch], button")?.focus();
	}, [managePage]);

	const save = (change: Partial<CloudCpNotificationPreferences>) => {
		setSaveFailed(false);
		void preferences.save(change).catch(() => setSaveFailed(true));
	};

	if (managePage === "open") {
		return <ManageNotificationsPage onBack={() => setManagePage("returned")} onMentions={() => setManagePage("mentions")} />;
	}

	// A control plane with asides answers the third switch; one without leaves it out.
	const asides = current?.asideReplies !== undefined;
	const rows: Array<{ key: keyof CloudCpNotificationPreferences; label: string }> = [
		{ key: "mentions", label: t("settings.notifications.mentionMe") },
		{ key: "teamMentions", label: t("settings.notifications.mentionTeam") },
		...(asides ? [{ key: "asideReplies" as const, label: t("settings.notifications.asideReplies") }] : []),
	];

	// Mentions show once the control plane answered with them (or failed to);
	// without AO Cloud, or before mentions, the page is this computer's alone.
	const mentions = preferences.available || preferences.isError;

	return (
		<>
			<NotificationsSettingsSection
				onManage={() => setManagePage("open")}
				focusManage={managePage === "returned"}
			/>
			{isWebApp ? null : <p className="px-(--settings-row-inset) text-control text-settings-muted">{t("settings.notifications.deviceNote")}</p>}
			{mentions ? (
				<div className="contents" ref={mentionsRef}>
				<SettingsSection title={asides ? t("settings.notifications.mentionsAndAsides") : t("settings.notifications.mentions")} sectionId="notifications" grouped>
					{preferences.isError ? (
						<SettingsRow label={<span className="text-error" role="alert">{t("settings.notifications.loadFailed")}</span>}>
							<Button onClick={() => void preferences.refetch()} size="sm" type="button" variant="ghost">{t("settings.notifications.retry")}</Button>
						</SettingsRow>
					) : current ? rows.map((row) => (
						<SettingsRow data-notification-preference={row.key} description={t("settings.notifications.alertTargets")} key={row.key} label={row.label}>
							<Switch
								aria-label={row.label}
								checked={current[row.key] !== false}
								onCheckedChange={(checked) => save({ [row.key]: checked })}
							/>
						</SettingsRow>
					)) : null}
				</SettingsSection>
				</div>
			) : null}
			{mentions && saveFailed ? <p className="px-(--settings-row-inset) text-control text-error" role="alert">{t("settings.notifications.saveFailed")}</p> : null}
			{mentions && current ? <p className="px-(--settings-row-inset) text-control text-settings-muted">{asides ? t("settings.notifications.bellNoteAll") : t("settings.notifications.bellNote")}</p> : null}
		</>
	);
}
