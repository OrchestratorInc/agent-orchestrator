import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { ProfilePage } from "../components/profile/ProfilePage";
import { useCloudGate } from "../hooks/useCloudGate";
import { useCloudSession } from "../lib/cloud-session";
import { useUiStore } from "../stores/ui-store";

export const Route = createFileRoute("/_shell/profile")({
	component: ProfileRoute,
});

// Signed in, the profile is a Settings page; signed out, this page offers the sign-in.
function ProfileRoute() {
	const navigate = useNavigate();
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const { cloudEnabled } = useCloudGate();
	const { configured, status } = useCloudSession();
	const signedIn = cloudEnabled && configured && status === "authenticated";

	useEffect(() => {
		if (!signedIn) return;
		openGlobalSettings("profile");
		void navigate({ to: "/", replace: true });
	}, [navigate, openGlobalSettings, signedIn]);

	return signedIn ? null : <ProfilePage />;
}
