import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render as renderView, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudCpSessionLive, CloudCpShareLink } from "../lib/cloud-cp";
import type { SessionPerson } from "../lib/session-people";
import { useAccessRequestStore } from "../stores/access-request-store";
import { SessionPeopleControl, SessionPeopleStack } from "./SessionPeople";

const mocks = vi.hoisted(() => ({
	live: undefined as CloudCpSessionLive | undefined,
	dialog: vi.fn(),
	teams: true,
	links: [] as CloudCpShareLink[],
	createShareLink: vi.fn(),
	listShareLinks: vi.fn(),
	listSessionAccessRequests: vi.fn(async () => ({ maxMode: "trusted", requests: [] as { id: string; name: string; email: string }[] })),
}));
vi.mock("../hooks/useTeamsEnabled", () => ({ useTeamsEnabled: () => mocks.teams }));
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({
		userId: "me",
		ready: true,
		baseUrl: "https://cp.test",
		client: { listSessionAccessRequests: mocks.listSessionAccessRequests, listShareLinks: mocks.listShareLinks, createShareLink: mocks.createShareLink, revokeShareLink: vi.fn() },
	}),
}));
vi.mock("../hooks/useCloudSessionLive", () => ({ useCloudSessionLive: () => mocks.live }));
vi.mock("./ShareSessionDialog", () => ({
	ShareSessionDialog: (props: { open: boolean; people?: boolean; sessionId?: string; sessionName?: string; projectName?: string }) => {
		mocks.dialog(props.open);
		return props.open ? (
			<div
				data-testid="share-dialog"
				data-people={String(props.people)}
				data-session={props.sessionId ?? ""}
				data-session-name={props.sessionName ?? ""}
				data-project-name={props.projectName ?? ""}
			/>
		) : null;
	},
}));

function render(ui: React.ReactElement) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return renderView(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const person = (userId: string, name: string, state: SessionPerson["state"], present = true): SessionPerson => ({ userId, name, present, state });

function live(viewers: { userId: string; name: string; avatarUrl?: string }[], holder?: string): CloudCpSessionLive {
	return {
		type: "session.live",
		viewers: viewers.map((viewer) => ({ ...viewer, role: "editor" as const })),
		composer: { holder: holder ? { userId: holder, name: holder } : null, epoch: 1, waitlist: [] },
		canTakeOver: false, you: "me", chatSettings: {}, canConfigure: false,
	};
}

describe("SessionPeopleStack", () => {
	it("shows at most two circles, the writer first and ringed, and folds the rest into +N", () => {
		const { container } = render(
			<SessionPeopleStack people={[
				person("a", "Vaibhaav Tiwari", "idle"),
				person("b", "Vaanya Gupta", "working"),
				person("c", "Carol", "idle"),
				person("d", "Dan", "waiting"),
			]} />,
		);
		const circles = [...container.querySelectorAll("[data-session-people] > span")].map((circle) => circle.textContent);
		expect(circles).toEqual(["VG", "D", "+2"]);
		expect(container.querySelector("[data-person-state=working]")?.className).toContain("ring-status-working");
	});

	it("shows sign-in photos and falls back to initials when missing or broken", () => {
		const writer = { ...person("a", "Ada Lovelace", "working"), avatarUrl: "https://lh3.googleusercontent.com/ada" };
		const { container, rerender } = render(<SessionPeopleStack people={[writer, person("b", "Bob", "idle")]} />);
		const photo = container.querySelector("img")!;
		expect(photo.getAttribute("src")).toBe(writer.avatarUrl);
		expect(photo.getAttribute("referrerpolicy")).toBe("no-referrer");
		expect(container.querySelector("[data-person-state=working]")?.className).toContain("ring-status-working");
		expect(container.querySelector("[data-person-state=idle]")?.textContent).toBe("B");
		fireEvent.error(photo);
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("[data-person-state=working]")?.textContent).toBe("AL");
		rerender(<SessionPeopleStack people={[{ ...writer, avatarUrl: "https://lh3.googleusercontent.com/updated" }]} />);
		expect(container.querySelector("img")?.getAttribute("src")).toBe("https://lh3.googleusercontent.com/updated");
	});

	it("lists everyone and what they are doing on hover", async () => {
		render(<SessionPeopleStack people={[person("me", "Mohak", "idle"), person("b", "Bob", "working"), person("c", "Carol", "waiting")]} me="me" />);
		fireEvent.focus(screen.getByRole("group"));
		await waitFor(() => expect(document.querySelector("[data-session-people-list]")).not.toBeNull());
		const rows = [...document.querySelectorAll("[data-session-people-list] li")].map((row) => row.textContent);
		expect(rows).toEqual(["Bobworking", "Carolin line", "Mohak (you)idle"]);
	});
});

describe("SessionPeopleControl", () => {
	it("counts waiting access requests on Share and opens it from their notification", async () => {
		mocks.listSessionAccessRequests.mockResolvedValueOnce({ maxMode: "trusted", requests: [{ id: "r", name: "Alex", email: "alex@example.test" }] });
		render(<SessionPeopleControl orgId="org" projectId="project" sessionId="session" canShare />);
		expect(await screen.findByText("Access requests, 1 pending")).toBeInTheDocument();
		expect(screen.queryByTestId("share-dialog")).toBeNull();
		act(() => useAccessRequestStore.getState().show("session"));
		expect(screen.getByTestId("share-dialog")).toBeInTheDocument();
		act(() => useAccessRequestStore.getState().clear());
	});

	beforeEach(() => {
		mocks.live = undefined;
		mocks.dialog.mockClear();
		mocks.teams = true;
		mocks.links = [];
		mocks.createShareLink.mockReset();
		mocks.listShareLinks.mockReset().mockImplementation(async () => ({ links: mocks.links }));
	});
	afterEach(() => vi.restoreAllMocks());

	it("in a build without Teams, Share opens the dialog with links only", () => {
		mocks.teams = false;
		mocks.live = live([{ userId: "me", name: "Mohak" }]);
		render(<SessionPeopleControl orgId="org" projectId="project" sessionId="session" canShare />);
		fireEvent.click(screen.getByRole("button", { name: "Share" }));
		expect(screen.getByTestId("share-dialog").dataset.people).toBe("false");
	});

	it("in a build with Teams, Share opens the people and teams dialog", () => {
		mocks.live = live([{ userId: "me", name: "Mohak" }]);
		render(<SessionPeopleControl orgId="org" projectId="project" sessionId="session" canShare />);
		fireEvent.click(screen.getByRole("button", { name: "Share" }));
		expect(screen.getByTestId("share-dialog").dataset.people).toBe("true");
	});

	it("is one plain Share button, with no menu beside it, that opens this session's dialog", async () => {
		mocks.live = live([{ userId: "me", name: "Mohak" }]);
		const { container } = render(<SessionPeopleControl orgId="org" projectId="project" sessionId="session" canShare />);
		// Google Docs' Share: the one control in the header is the button itself.
		expect(screen.getAllByRole("button")).toHaveLength(1);
		const share = screen.getByRole("button", { name: "Share" });
		expect(share).not.toHaveAttribute("aria-haspopup");
		expect(share.className).not.toContain("rounded-r-none");
		expect(screen.queryByRole("button", { name: "More sharing options" })).toBeNull();
		expect(container.querySelector("[data-share-menu], [data-share-split]")).toBeNull();
		await userEvent.click(share);
		expect(screen.getByTestId("share-dialog").dataset.session).toBe("session");
		// Nothing to copy from the header: Copy link is in the dialog, never a disabled menu item here.
		expect(screen.queryByRole("menu")).toBeNull();
		expect(screen.queryByRole("menuitem")).toBeNull();
		expect(screen.queryByText("Link access is off")).toBeNull();
		// It reads no links of its own: the dialog does.
		expect(mocks.listShareLinks).not.toHaveBeenCalled();
	});

	it("keeps no menu beside the circles when someone else is here", () => {
		mocks.live = live([{ userId: "me", name: "Mohak" }, { userId: "b", name: "Bob" }], "b");
		const { container } = render(<SessionPeopleControl orgId="org" projectId="project" sessionId="session" canShare />);
		expect(screen.getAllByRole("button")).toHaveLength(1);
		expect(screen.queryByRole("button", { name: "More sharing options" })).toBeNull();
		expect(container.querySelector("[data-share-menu], [data-share-split]")).toBeNull();
		fireEvent.click(container.querySelector("[data-session-people]")!);
		expect(screen.getByTestId("share-dialog").dataset.session).toBe("session");
	});

	it("shows the owner a Share button while nobody else is here", () => {
		mocks.live = live([{ userId: "me", name: "Mohak" }]);
		render(<SessionPeopleControl orgId="org" projectId="project" sessionId="session" canShare />);
		fireEvent.click(screen.getByRole("button", { name: "Share" }));
		expect(screen.getByTestId("share-dialog")).toBeTruthy();
	});

	it("shows who else is here instead, and the circles open the share dialog", () => {
		mocks.live = live([{ userId: "me", name: "Mohak" }, { userId: "b", name: "Bob", avatarUrl: "https://lh3.googleusercontent.com/bob" }], "b");
		const { container } = render(<SessionPeopleControl orgId="org" projectId="project" sessionId="session" canShare />);
		expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
		expect(container.querySelector("[data-session-people] img")?.getAttribute("src")).toBe("https://lh3.googleusercontent.com/bob");
		fireEvent.click(container.querySelector("[data-session-people]")!);
		expect(screen.getByTestId("share-dialog")).toBeTruthy();
	});

	it("shares the whole project from an orchestrator, from the Share button and from the circles, never the session", () => {
		mocks.live = live([{ userId: "me", name: "Mohak" }]);
		const alone = render(<SessionPeopleControl orgId="org" projectId="project" sessionId="orchestrator" sessionName="Orchestrator" projectName="acme/web" canShare shareProject />);
		fireEvent.click(screen.getByRole("button", { name: "Share" }));
		const dialog = screen.getByTestId("share-dialog");
		// No session: the dialog shares the project only, titled with its name.
		expect(dialog.dataset.session).toBe("");
		expect(dialog.dataset.sessionName).toBe("");
		expect(dialog.dataset.projectName).toBe("acme/web");
		alone.unmount();

		mocks.live = live([{ userId: "me", name: "Mohak" }, { userId: "b", name: "Bob" }], "b");
		const { container } = render(<SessionPeopleControl orgId="org" projectId="project" sessionId="orchestrator" projectName="acme/web" canShare shareProject />);
		fireEvent.click(container.querySelector("[data-session-people]")!);
		expect(screen.getByTestId("share-dialog").dataset.session).toBe("");
	});

	it("keeps both the session and the project to share from a worker", () => {
		mocks.live = live([{ userId: "me", name: "Mohak" }]);
		render(<SessionPeopleControl orgId="org" projectId="project" sessionId="worker" sessionName="Fix login" projectName="acme/web" canShare />);
		fireEvent.click(screen.getByRole("button", { name: "Share" }));
		expect(screen.getByTestId("share-dialog").dataset.session).toBe("worker");
		expect(screen.getByTestId("share-dialog").dataset.sessionName).toBe("Fix login");
	});

	it("shows a guest only who else is here, never a way to share", () => {
		mocks.live = live([{ userId: "me", name: "Mohak" }]);
		const alone = render(<SessionPeopleControl orgId="org" projectId="project" sessionId="session" canShare={false} />);
		expect(alone.container.textContent).toBe("");
		alone.unmount();

		mocks.live = live([{ userId: "me", name: "Mohak" }, { userId: "b", name: "Bob" }]);
		const { container } = render(<SessionPeopleControl orgId="org" projectId="project" sessionId="session" canShare={false} />);
		expect(container.querySelector("button[data-session-people]")).toBeNull();
		expect(container.querySelector("[data-session-people]")?.textContent).toBe("B");
		expect(mocks.dialog).not.toHaveBeenCalled();
	});
});
