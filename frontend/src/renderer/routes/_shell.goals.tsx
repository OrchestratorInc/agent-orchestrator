import { createFileRoute } from "@tanstack/react-router";
import { GoalsView } from "../components/GoalsView";

export const Route = createFileRoute("/_shell/goals")({ component: GoalsView });
