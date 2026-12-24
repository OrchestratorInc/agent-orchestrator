import { useTranslation } from "react-i18next";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCloudSession } from "../../lib/cloud-session";
import { AccountAvatar, accountName, PlanBadge, useCloudAccountUser, useCloudPlanBadge, useOpenProfile } from "../CloudAccount";
import { Button } from "../ui/button";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

/**
 * The signed-in person's Cloud profile in General: who they are, their plan,
 * and the way to the Profile page, which keeps their name and picture, their
 * data retention and deleting the account.
 */
export function ProfileSettingsSection() {
	const { cloudEnabled } = useCloudGate();
	const { configured, status } = useCloudSession();
	if (!cloudEnabled || !configured || status !== "authenticated") return null;
	return <ProfileSettingsSectionInner />;
}

function ProfileSettingsSectionInner() {
	const { t } = useTranslation();
	const user = useCloudAccountUser();
	const plan = useCloudPlanBadge();
	const openProfile = useOpenProfile();
	const name = accountName(user);
	return (
		<SettingsSection title={t("profile.title")} sectionId="profile" grouped>
			<SettingsRow
				leading={<AccountAvatar size="lg" user={user} />}
				label={(
					<span className="flex min-w-0 items-center gap-1.5">
						<span className="truncate">{name}</span>
						{plan ? <PlanBadge plan={plan} /> : null}
					</span>
				)}
				description={t("profile.settingsDescription")}
			>
				<Button size="sm" variant="secondary" onClick={openProfile}>
					{t("profile.open")}
				</Button>
			</SettingsRow>
		</SettingsSection>
	);
}
