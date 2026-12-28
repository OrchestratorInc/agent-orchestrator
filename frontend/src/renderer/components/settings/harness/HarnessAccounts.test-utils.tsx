import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { Profiler, type ReactElement } from "react";
import { expect } from "vitest";
import { TooltipProvider } from "../../ui/tooltip";

export function renderLoadingAccounts(panel: ReactElement) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	// render() flushes effects. Capture the live region before LiveStatus fills it.
	let mounted: { node: HTMLElement; text: string | null; live: string | null } | undefined;
	render(
		<QueryClientProvider client={client}>
			<Profiler id="account-loading" onRender={(_id, phase) => {
				if (phase !== "mount") return;
				const node = screen.getByRole("status");
				mounted = { node, text: node.textContent, live: node.getAttribute("aria-live") };
			}}>
				<TooltipProvider>{panel}</TooltipProvider>
			</Profiler>
		</QueryClientProvider>,
	);
	const status = screen.getByRole("status");
	expect(mounted?.node).toBe(status);
	expect(mounted?.text).toBe("");
	expect(mounted?.live).toBe("polite");
	expect(status).toHaveTextContent("Loading accounts…");
	expect(status).toHaveAttribute("aria-live", "polite");
	expect(screen.getAllByText("Loading accounts…").filter((node) => !node.closest('[aria-hidden="true"]'))).toEqual([status]);
	return client;
}
