import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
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
	const stats = useQuery({ queryKey: ["wrapped"], queryFn: () => aoBridge.wrapped.stats(), staleTime: Infinity, gcTime: 0, retry: false, refetchOnWindowFocus: false });
	const page = useMemo(() => (stats.data ? pageFor(stats.data) : null), [stats.data]);
	return (
		<div className="flex min-h-0 flex-1 flex-col bg-background">
			<PageTopbar lead={<PageTopbarTitle as="h1" icon={<WandSparkles className="size-icon-sm" aria-hidden="true" />}>Wrapped 2026</PageTopbarTitle>} />
			<div className="relative flex min-h-0 flex-1 items-center justify-center">
				{page ? <iframe title="Wrapped 2026" srcDoc={page} allow="clipboard-write" className="absolute inset-0 size-full border-0" /> : null}
				{stats.isSuccess && !page ? (
					<EmptyState title="Nothing to wrap up yet" description="Start a few sessions in Orchestrator and come back. Your year is made from them." />
				) : null}
				{stats.isError ? (
					<EmptyState
						title="Couldn't read your sessions"
						description="Wrapped reads the Orchestrator app's own database on this computer. Check that you've opened the app here before."
						actions={<Button variant="secondary" onClick={() => void stats.refetch()}>Try again</Button>}
					/>
				) : null}
			</div>
		</div>
	);
}
