import type { components } from "../../api/schema";
import { apiErrorCode, type apiClient } from "./api-client";

/**
 * Adds a folder on client's machine. In Orchestrator V2 a folder already in use
 * becomes a new orchestrator, asked for only after the refusal: an older daemon
 * does not know the field, and then its refusal stands. A prepared clone is the
 * same add sent again, so it keeps the refusal that names its project.
 */
export async function addFolder(client: Pick<typeof apiClient, "POST">, body: components["schemas"]["AddProjectInput"], v2: boolean) {
	const answer = await client.POST("/api/v1/projects", { body });
	if (!v2 || body.clonePreparationId || apiErrorCode(answer.error) !== "PATH_ALREADY_REGISTERED") return answer;
	const again = await client.POST("/api/v1/projects", { body: { ...body, newOrchestrator: true } });
	return apiErrorCode(again.error) === "INVALID_JSON" ? answer : again;
}
