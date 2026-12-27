import { createFileRoute } from "@tanstack/react-router";
import { SessionsBoard } from "../components/SessionsBoard";

export const Route = createFileRoute("/_shell/board")({
	component: GlobalBoardRoute,
});

function GlobalBoardRoute() {
	return <SessionsBoard includeRemoteHosts />;
}
