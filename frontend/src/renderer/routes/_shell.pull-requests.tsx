import { createFileRoute } from "@tanstack/react-router";
import { PullRequestsView } from "../components/PullRequestsView";

export const Route = createFileRoute("/_shell/pull-requests")({ component: PullRequestsView });
