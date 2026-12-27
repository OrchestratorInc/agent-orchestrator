import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { components } from "../../api/schema";
import { formatBytes } from "../components/ReadOnlyFileView";
import type { MessageKey } from "../i18n";
import { clientForSessionHost } from "../lib/host-clients";
import type { HostId } from "../lib/hosts";

type RepositoryProgress = components["schemas"]["MoveRepositoryProgress"];

const PHASE_TEXT: Record<NonNullable<RepositoryProgress["phase"]>, MessageKey> = {
	enumerating_objects: "move.progress.preparing",
	counting_objects: "move.progress.preparing",
	compressing_objects: "move.progress.preparing",
	receiving_objects: "move.progress.downloading",
	writing_objects: "move.progress.uploading",
	resolving_deltas: "move.progress.unpacking",
	updating_files: "move.progress.writingFiles",
	filtering_content: "move.progress.writingFiles",
	retrying: "move.progress.retrying",
};

/** What a move does now; announced leaves out the numbers, which change every second. */
export interface MoveProgressText {
	text: string;
	announced: string;
}

export function useMoveProgress(moveId: string, running: boolean, hostId?: HostId): MoveProgressText | undefined {
	const { t, i18n } = useTranslation();
	const { data } = useQuery({
		queryKey: ["move-progress", hostId, moveId, running],
		enabled: running,
		queryFn: async ({ signal }) => {
			const { data, response } = await clientForSessionHost(hostId).GET("/api/v1/sessions/move/progress", { params: { query: { moveId } }, signal });
			return response?.status === 404 ? null : (data?.repositories ?? []);
		},
		refetchInterval: (query) => (query.state.data === null ? false : 1_000),
		retry: false,
		gcTime: 0,
	});
	const index = running && data ? data.findIndex((repo) => !repo.done) : -1;
	if (!data || index < 0) return undefined;
	const { repository, phase, percent, bytes, attempt } = data[index];
	const key = phase ? PHASE_TEXT[phase] : "move.progress.connecting";
	const announced = t(key, { attempt });
	const text = percent == null || key === "move.progress.preparing"
		? announced
		: `${announced} ${new Intl.NumberFormat(i18n.language, { style: "percent" }).format(percent / 100)}${bytes ? ` · ${formatBytes(bytes)}` : ""}`;
	const ofRepository = (state: string) => data.length > 1 ? t("move.progress.repository", { repo: repository, index: index + 1, total: data.length, state }) : state;
	return { text: ofRepository(text), announced: ofRepository(announced) };
}
