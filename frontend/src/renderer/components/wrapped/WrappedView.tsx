import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { WrappedStats } from "../../../shared/wrapped";
import { aoBridge } from "../../lib/bridge";
import { WandSparkles } from "../app-icons";
import { EmptyState } from "../EmptyState";
import { PageTopbar, PageTopbarTitle } from "../PageTopbar";
import { Button } from "../ui/button";
import template from "./template.html?raw";

function pageFor(stats: WrappedStats): string {
	const data = JSON.stringify(stats).replace(/</g, "\\u003c");
	return template.replace("/*DATA*/null", () => data);
}

export default function WrappedView() {
	const { t } = useTranslation();
	const stats = useQuery({ queryKey: ["wrapped"], queryFn: () => aoBridge.wrapped.stats(), staleTime: Infinity, gcTime: 0, retry: false, refetchOnWindowFocus: false });
	const page = useMemo(() => (stats.data ? pageFor(stats.data) : null), [stats.data]);
	return (
		<div className="flex min-h-0 flex-1 flex-col bg-background">
			<PageTopbar lead={<PageTopbarTitle as="h1" icon={<WandSparkles className="size-icon-sm" aria-hidden="true" />}>{t("wrapped.title")}</PageTopbarTitle>} />
			<div className="relative flex min-h-0 flex-1 items-center justify-center">
				{page ? <iframe title={t("wrapped.title")} srcDoc={page} allow="clipboard-write" className="absolute inset-0 size-full border-0" /> : null}
				{stats.isSuccess && !page ? (
					<EmptyState title={t("wrapped.empty")} description={t("wrapped.start")} />
				) : null}
				{stats.isError ? (
					<EmptyState
						title={t("wrapped.error")}
						description={t("wrapped.check")}
						actions={<Button variant="secondary" onClick={() => void stats.refetch()}>{t("appError.tryAgain")}</Button>}
					/>
				) : null}
			</div>
		</div>
	);
}
