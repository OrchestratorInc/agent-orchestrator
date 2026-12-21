import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectDialog } from "./PilotProjects";
import { isSharedProject } from "../../shared/pilot-tree";

const register = vi.hoisted(() => vi.fn());
vi.mock("../lib/host-clients", () => ({
	clientForSessionHost: (host?: string) => ({
		POST: (_url: string, { body }: { body: unknown }) => register(host, body),
	}),
}));
afterEach(() => { cleanup(); register.mockReset(); });

it("links two checkouts to one queue and retries only the failed registration", async () => {
	const select = vi.fn();
	const success = (_host: unknown, body: { projectId: string }) => ({ data: { project: { id: body.projectId } } });
	register.mockImplementationOnce(success).mockRejectedValueOnce(new Error("Offline")).mockImplementation(success);
	render(<QueryClientProvider client={new QueryClient()}>
		<ProjectDialog remoteId="paired" connected close={vi.fn()} select={select} />
	</QueryClientProvider>);
	for (const [label, value] of [[/Project name/, "Docs"], [/PC folder/, "C:/work/docs"], [/the-closet folder/, "/home/dev/docs"]] as const)
		fireEvent.change(screen.getByLabelText(label), { target: { value } });
	const save = screen.getByRole("button", { name: "Add project" });
	fireEvent.click(save);
	await screen.findByText(/Offline/);
	expect(select).not.toHaveBeenCalled();
	fireEvent.click(save);
	await waitFor(() => expect(select).toHaveBeenCalledOnce());
	const id = select.mock.calls[0][0];
	expect(isSharedProject(id)).toBe(true);
	expect(register.mock.calls.map(([host, body]) => [host, body.projectId, body.path])).toEqual([
		[undefined, id, "C:/work/docs"], ["paired", id, "/home/dev/docs"], ["paired", id, "/home/dev/docs"],
	]);
});
