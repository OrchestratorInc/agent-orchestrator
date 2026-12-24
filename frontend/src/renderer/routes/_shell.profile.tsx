import { createFileRoute } from "@tanstack/react-router";
import { ProfilePage } from "../components/profile/ProfilePage";

export const Route = createFileRoute("/_shell/profile")({
	component: ProfilePage,
});
