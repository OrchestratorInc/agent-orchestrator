import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { FileText } from "@/components/app-icons";
import { artifactTitle } from "../../lib/artifacts";
import { PreviewCard, PreviewCardContent, PreviewCardDescription } from "../PreviewCard";
import { Skeleton } from "../ui/skeleton";
import { clampPreviewText, parseMarkdownFrontmatter } from "../../lib/markdown-frontmatter";
import { loadMarkdownPreviewText, type MarkdownFilePreviewSource } from "../../lib/markdown-file-preview";

export function MarkdownFrontmatterPreview({ path, source }: { path: string; source: MarkdownFilePreviewSource }) {
	const { t } = useTranslation();
	const query = useQuery({
		queryKey: ["markdown-frontmatter", source.hostId ?? "", source.sessionId, path] as const,
		retry: false,
		staleTime: 30_000,
		queryFn: ({ signal }) => loadMarkdownPreviewText(source, path, signal),
	});
	const showLoading = useDelayedPending(query.isPending);
	if (query.isPending) return showLoading ? <LoadingCard /> : null;
	if (query.isError || query.data == null) return <UnavailableCard message={t("files.error.loadFile")} />;
	const meta = parseMarkdownFrontmatter(query.data);
	if (meta.status === "malformed") return <UnavailableCard message={t("markdownPreview.frontmatterReadFailed")} />;
	const name = meta.name ? clampPreviewText(meta.name) : undefined;
	const description = meta.description ? clampPreviewText(meta.description) : undefined;
	if (!name && !description) return null;
	return (
		<PreviewCardContent>
			<PreviewCard
				role="status"
				aria-label={[name, description].filter(Boolean).join(". ")}
				icon={<FileText aria-hidden="true" />}
				title={name ?? artifactTitle(path)}
				meta={path}
			>
				{description ? <PreviewCardDescription>{description}</PreviewCardDescription> : null}
			</PreviewCard>
		</PreviewCardContent>
	);
}

function useDelayedPending(pending: boolean, delayMs = 150) {
	const [elapsed, setElapsed] = useState(false);
	useEffect(() => {
		if (!pending) {
			setElapsed(false);
			return;
		}
		const timer = setTimeout(() => setElapsed(true), delayMs);
		return () => clearTimeout(timer);
	}, [pending, delayMs]);
	return pending && elapsed;
}

function LoadingCard() {
	const { t } = useTranslation();
	return (
		<PreviewCardContent className="p-3">
			<div role="status" aria-label={t("markdownPreview.loading")} className="space-y-2">
				<Skeleton className="h-3 w-32" />
				<Skeleton className="h-2.5 w-44" />
			</div>
		</PreviewCardContent>
	);
}

function UnavailableCard({ message }: { message?: string }) {
	const { t } = useTranslation();
	return (
		<PreviewCardContent className="p-3">
			<p role="status" className="text-sm font-medium text-foreground">{message ?? t("files.error.loadFile")}</p>
		</PreviewCardContent>
	);
}
