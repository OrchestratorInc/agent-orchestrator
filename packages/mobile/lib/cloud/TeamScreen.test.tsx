import { createElement, useEffect, type ReactNode } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudShareCandidate, CloudShareEntry, CloudTeam, CloudTeamDetail, CloudTeamMember } from "./types";

// Renders the Teams list and a team's page with React Native's views as host
// elements and a fake Cloud client, so each control can be pressed and the
// calls it makes read back.

type AlertButton = { text: string; style?: string; onPress?: () => void };

const fixtures = vi.hoisted(() => ({
	theme: new Proxy({}, { get: () => "#000000" }),
	alerts: [] as Array<{ title: string; message: string; buttons: AlertButton[] }>,
	router: { push: vi.fn(), back: vi.fn(), replace: vi.fn(), canGoBack: () => true },
	cloud: undefined as unknown as Record<string, unknown>,
	candidates: [] as CloudShareCandidate[],
	toasts: [] as string[],
	toastAction: undefined as { label: string; run: () => void } | undefined,
}));

function host(name: string) {
	return function HostView({ children, ...props }: { children?: ReactNode }) {
		return createElement(name, props, children);
	};
}

vi.mock("react-native", () => ({
	Platform: { OS: "ios" },
	View: "View",
	Text: "Text",
	TextInput: "TextInput",
	Pressable: "Pressable",
	ScrollView: "ScrollView",
	Alert: { alert: (title: string, message: string, buttons: AlertButton[]) => fixtures.alerts.push({ title, message, buttons }) },
	StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
}));
vi.mock("expo-router", () => ({
	Stack: { Screen: host("StackScreen") },
	useRouter: () => fixtures.router,
	useFocusEffect: (effect: () => void) => useEffect(effect, [effect]),
}));
vi.mock("../ThemeProvider", () => ({
	useTheme: () => fixtures.theme,
	useThemedStyles: (factory: (theme: object) => object) => factory(fixtures.theme),
}));
vi.mock("../useHeaderOverlap", () => ({ useGlassBarInset: () => 0 }));
vi.mock("../Spinner", () => ({ Spinner: "Spinner" }));
vi.mock("../AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("../ui", () => ({ Button: "Button", EmptyState: "EmptyState" }));
vi.mock("../Toast", () => ({ ToastHost: "ToastHost" }));
vi.mock("../useToast", () => ({
	useToast: () => ({
		current: undefined,
		show: (text: string, options?: { action?: { label: string; run: () => void } }) => {
			fixtures.toasts.push(text);
			fixtures.toastAction = options?.action;
		},
		hide: () => {},
	}),
}));
vi.mock("../haptics", () => ({ haptics: new Proxy({}, { get: () => () => {} }) }));
vi.mock("../textSelection", () => ({ textSelectionColors: () => ({}) }));
vi.mock("./CloudProvider", () => ({ useCloud: () => fixtures.cloud }));
vi.mock("./ShareMenu", () => ({ ShareMenu: "ShareMenu" }));
vi.mock("./useShareCandidates", () => ({ useShareCandidates: () => ({ candidates: fixtures.candidates, loading: false }) }));
vi.mock("./shareParts", () => ({
	makeShareStyles: () => new Proxy({}, { get: () => ({}) }),
	Section: host("Section"),
	Card: host("Card"),
	Row: ({ leading, trailing, ...props }: { leading?: ReactNode; trailing?: ReactNode }) => createElement("Row", props, leading, trailing),
	OptionRow: host("OptionRow"),
	NewTeamRow: host("NewTeamRow"),
	PeopleSearchField: host("PeopleSearchField"),
	PersonAvatar: host("PersonAvatar"),
	TeamTile: host("TeamTile"),
}));

const { TeamScreen } = await import("./TeamScreen");
const { TeamsScreen } = await import("./TeamsScreen");

const member = (id: string, extra: Partial<CloudTeamMember> = {}): CloudTeamMember => ({
	id, teamId: "t1", role: "member", invited: false, you: false, workspaceMember: false, addedAt: "2026-12-01T00:00:00Z", ...extra,
});
const team = (extra: Partial<CloudTeam> = {}): CloudTeam => ({ id: "t1", name: "Core", memberCount: 3, canManage: true, yourRole: "owner", ...extra });
const share = (grantId: string, extra: Partial<CloudShareEntry> = {}): CloudShareEntry => ({
	grantId, subject: { kind: "team", teamId: "t1", teamName: "Core" }, scope: "session", sessionId: `s-${grantId}`, sessionName: "Fix login",
	projectId: "p1", projectName: "web", role: "viewer", modeCap: "read-only", deniedCommands: [], source: "direct", sharedByName: "Asha", createdAt: "2026-12-01T00:00:00Z", ...extra,
});

function detail(extra: Partial<CloudTeamDetail> = {}): CloudTeamDetail {
	return {
		team: team(),
		members: [
			member("me", { name: "Asha", email: "asha@x.io", role: "owner", you: true, workspaceMember: true }),
			member("ann", { name: "Ann", email: "ann@x.io" }),
			member("bo", { email: "bo@x.io", invited: true }),
		],
		...extra,
	};
}

function fakeClient(start: CloudTeamDetail) {
	let current = start;
	return {
		listTeams: vi.fn(async () => ({ teams: [team({ sharedSessions: 2 }), team({ id: "t2", name: "Design", yourRole: "member", memberCount: 1 })] })),
		getTeam: vi.fn(async () => current),
		renameTeam: vi.fn(async (_org: string, _team: string, name: string) => {
			current = { ...current, team: { ...current.team, name } };
			return current;
		}),
		addTeamMembers: vi.fn(async (_org: string, _team: string, people: Array<{ email: string }>) => {
			current = { ...current, members: [...(current.members ?? []), ...people.map(({ email }) => member(`new-${email}`, { email, invited: true }))] };
			return current;
		}),
		teamMemberImpact: vi.fn(async () => ({ people: 1, sessions: 2, projects: 0, keeps: [] })),
		removeTeamMember: vi.fn(async () => undefined),
		teamImpact: vi.fn(async () => ({ people: 2, sessions: 1, projects: 1, keeps: [] })),
		listMyTeams: vi.fn(async () => ({ teams: [] as CloudTeam[] })),
		getMyTeam: vi.fn(async () => current),
		updateShareEntry: vi.fn(async (_org: string, _project: string, grantId: string, body: { role: CloudShareEntry["role"]; modeCap?: CloudShareEntry["modeCap"] }) => ({ entry: { ...share(grantId), ...body } })),
		revokeShareGrant: vi.fn(async () => undefined),
		createShareGrants: vi.fn(async (_org: string, projectId: string, body: { sessionId?: string; role: CloudShareEntry["role"]; modeCap?: CloudShareEntry["modeCap"] }) => ({
			entries: [share("g9", { projectId, scope: body.sessionId ? "session" : "project", sessionId: body.sessionId, role: body.role, modeCap: body.modeCap })],
		})),
		deleteTeam: vi.fn(async () => undefined),
		updateTeamMember: vi.fn(async (_org: string, _team: string, memberId: string, role: "owner" | "member") => {
			current = { ...current, members: (current.members ?? []).map((m) => (m.id === memberId ? { ...m, role } : m)) };
			return current;
		}),
		leaveTeamImpact: vi.fn(async () => ({ people: 1, sessions: 1, projects: 0, keeps: [] })),
		leaveTeam: vi.fn(async () => undefined),
	};
}

let renderer: ReactTestRenderer | undefined;
let client: ReturnType<typeof fakeClient>;

async function render(element: ReactNode) {
	await act(async () => { renderer = create(element as never); });
	await act(async () => {});
	return renderer!;
}
const byTestId = (id: string) => renderer!.root.find((node: ReactTestInstance) => node.props.testID === id && typeof node.type === "string");
const allByType = (type: string) => renderer!.root.findAllByType(type as never);
async function answer(action: string) {
	const alert = fixtures.alerts.at(-1)!;
	await act(async () => { alert.buttons.find((button) => button.text === action)!.onPress!(); });
	await act(async () => {});
}

beforeEach(() => {
	fixtures.alerts.length = 0;
	fixtures.candidates = [];
	fixtures.toasts.length = 0;
	fixtures.toastAction = undefined;
	fixtures.router.push.mockReset();
	fixtures.router.back.mockReset();
	client = fakeClient(detail());
	fixtures.cloud = { status: "ready", org: { id: "o1" }, client, me: { user: { email: "asha@x.io" } } };
});
afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
});

describe("TeamsScreen", () => {
	it("lists the workspace's teams with their size, share count and role, and opens one", async () => {
		await render(<TeamsScreen />);
		expect(client.listTeams).toHaveBeenCalledWith("o1");
		const row = byTestId("teams-row-t1");
		expect(row.props.accessibilityLabel).toBe("Core, 3 people · 2 sessions shared, Owner");
		await act(async () => row.props.onPress());
		expect(fixtures.router.push).toHaveBeenCalledWith({ pathname: "/settings/cloud/teams/[team]", params: { team: "t1" } });
	});

	it("opens New team for this workspace", async () => {
		await render(<TeamsScreen />);
		await act(async () => byTestId("teams-new").props.onPress());
		expect(fixtures.router.push).toHaveBeenCalledWith({ pathname: "/cloud/new-team", params: { orgId: "o1", request: expect.any(String) } });
	});

	it("says when there are no teams yet", async () => {
		client.listTeams.mockResolvedValueOnce({ teams: [] });
		await render(<TeamsScreen />);
		expect(byTestId("teams-empty")).toBeTruthy();
	});
});

describe("TeamsScreen: teams in other workspaces", () => {
	it("lists them second, with their workspace, and opens one in its workspace", async () => {
		client.listMyTeams.mockResolvedValue({ teams: [
			team({ orgId: "o1" }),
			team({ id: "x1", name: "Partners", orgId: "o2", orgName: "Acme", memberCount: 4, yourRole: "member", canManage: false }),
		] });
		await render(<TeamsScreen />);
		expect(allByType("Section").map((section) => section.props.title)).toEqual(["Your teams", "Teams you're in · other workspaces"]);
		// The workspace's own team isn't listed twice.
		expect(renderer!.root.findAll((node) => node.props.testID === "teams-row-t1" && typeof node.type === "string")).toHaveLength(1);
		const row = byTestId("teams-row-x1");
		expect(row.props.accessibilityLabel).toBe("Partners, Acme · 4\u00a0people, Member");
		await act(async () => row.props.onPress());
		expect(fixtures.router.push).toHaveBeenCalledWith({ pathname: "/settings/cloud/teams/[team]", params: { team: "x1", org: "o2" } });
	});

	it("keeps Your teams, with New team, when only other workspaces have teams", async () => {
		client.listTeams.mockResolvedValue({ teams: [] });
		client.listMyTeams.mockResolvedValue({ teams: [team({ id: "x1", name: "Partners", orgId: "o2", orgName: "Acme" })] });
		await render(<TeamsScreen />);
		expect(byTestId("teams-none-here").props.children).toBe("No teams in this workspace yet.");
		expect(allByType("NewTeamRow")).toHaveLength(1);
		expect(renderer!.root.findAll((node) => node.props.testID === "teams-empty")).toHaveLength(0);
	});

	it("still lists the workspace's teams when the caller's own list fails", async () => {
		client.listMyTeams.mockRejectedValue(new Error("offline"));
		await render(<TeamsScreen />);
		expect(allByType("Section").map((section) => section.props.title)).toEqual(["Your teams"]);
	});
});

describe("TeamScreen: what's shared with the team", () => {
	const withShares = () => detail({ shares: [share("g1"), share("g2", { scope: "project", sessionId: undefined, sessionName: undefined, role: "editor", modeCap: "trusted", sharedByName: undefined })] });

	it("lists each share with who shared it, and its access in a menu", async () => {
		client.getTeam.mockResolvedValue(withShares());
		await render(<TeamScreen teamId="t1" />);
		expect(allByType("Section").map((section) => section.props.title)).toContain("Shared with Core");
		const rows = renderer!.root.findAll((node) => typeof node.props.testID === "string" && node.props.testID.startsWith("team-share-row-") && (node.type as unknown) === "Row");
		expect(rows.map((row) => [row.props.title, row.props.subtitle])).toEqual([
			["Fix login", "web · shared by Asha"],
			["web", "Whole project · shared by Someone"],
		]);
		expect(byTestId("team-share-g1").props.label).toBe("Can watch");
		expect(byTestId("team-share-g2").props.label).toBe("Can start sessions · Trusted");
		expect(byTestId("team-share-g1").props.groups.at(-1).items).toEqual([{ id: "stop", title: "Stop sharing with Core", destructive: true }]);
	});

	it("reads a share of your standalone agent as Standalone", async () => {
		fixtures.cloud = { ...fixtures.cloud, projects: [{ id: "p9", name: "Plan the FIFA ni…", standaloneAgent: true }] };
		client.getTeam.mockResolvedValue(detail({ shares: [share("g5", { projectId: "p9", projectName: "Plan the FIFA ni…", sessionName: "Plan the FIFA night" })] }));
		await render(<TeamScreen teamId="t1" />);
		expect(byTestId("team-share-row-g5").props.subtitle).toBe("Standalone · shared by Asha");
	});

	it("changes a share's access at once, and puts it back if Cloud refuses", async () => {
		client.getTeam.mockResolvedValue(withShares());
		await render(<TeamScreen teamId="t1" />);
		await act(async () => byTestId("team-share-g1").props.onSelect("role:editor"));
		expect(client.updateShareEntry).toHaveBeenCalledWith("o1", "p1", "g1", { role: "editor", modeCap: "standard" });
		expect(byTestId("team-share-g1").props.label).toBe("Can write");

		client.updateShareEntry.mockRejectedValueOnce(new Error("Not yours to change."));
		await act(async () => byTestId("team-share-g1").props.onSelect("cap:trusted"));
		await act(async () => {});
		expect(byTestId("team-share-g1").props.label).toBe("Can write");
		expect(byTestId("team-error").props.children).toBe("Not yours to change.");
	});

	it("stops sharing, says so, and brings the row back if Cloud refuses", async () => {
		client.getTeam.mockResolvedValue(withShares());
		await render(<TeamScreen teamId="t1" />);
		await act(async () => byTestId("team-share-g1").props.onSelect("stop"));
		expect(client.revokeShareGrant).toHaveBeenCalledWith("o1", "p1", "g1");
		expect(renderer!.root.findAll((node) => node.props.testID === "team-share-g1")).toHaveLength(0);
		expect(fixtures.toasts).toEqual(["Stopped sharing Fix login with Core"]);

		client.revokeShareGrant.mockRejectedValueOnce(new Error("offline"));
		await act(async () => byTestId("team-share-g2").props.onSelect("stop"));
		await act(async () => {});
		expect(byTestId("team-share-g2").props.label).toBe("Can start sessions · Trusted");
		expect(byTestId("team-error").props.children).toBe("offline");
	});

	it("offers Undo after stopping, which shares it with the team again with the same access", async () => {
		client.getTeam.mockResolvedValue(withShares());
		await render(<TeamScreen teamId="t1" />);
		await act(async () => byTestId("team-share-g2").props.onSelect("stop"));
		expect(fixtures.toastAction?.label).toBe("Undo");

		await act(async () => fixtures.toastAction!.run());
		expect(client.createShareGrants).toHaveBeenCalledWith("o1", "p1", { subjects: [{ teamId: "t1" }], role: "editor", modeCap: "trusted" });
		// Back where it was, now carried by the grant Cloud made.
		const rows = renderer!.root.findAll((node) => typeof node.props.testID === "string" && node.props.testID.startsWith("team-share-row-") && (node.type as unknown) === "Row");
		expect(rows.map((row) => row.props.testID)).toEqual(["team-share-row-g1", "team-share-row-g9"]);
	});

	it("takes the row away again and says so when Undo can't restore access", async () => {
		client.getTeam.mockResolvedValue(withShares());
		client.createShareGrants.mockRejectedValueOnce(new Error("offline"));
		await render(<TeamScreen teamId="t1" />);
		await act(async () => byTestId("team-share-g1").props.onSelect("stop"));
		await act(async () => fixtures.toastAction!.run());
		await act(async () => {});
		expect(client.createShareGrants).toHaveBeenCalledWith("o1", "p1", { sessionId: "s-g1", subjects: [{ teamId: "t1" }], role: "viewer", modeCap: "read-only" });
		expect(renderer!.root.findAll((node) => node.props.testID === "team-share-g1")).toHaveLength(0);
		expect(byTestId("team-error").props.children).toBe("Couldn't restore access. Check your connection and share again.");
	});

	it("shows shares without controls to someone who can't manage the team, and says when there are none", async () => {
		client.getTeam.mockResolvedValue({ ...withShares(), team: team({ canManage: false, yourRole: "member" }) });
		await render(<TeamScreen teamId="t1" />);
		expect(renderer!.root.findAll((node) => node.props.testID === "team-share-g1" && (node.type as unknown) === "ShareMenu")).toHaveLength(0);
		expect(allByType("Text").some((text) => text.props.children === "Can start sessions")).toBe(true);
	});

	it("says nothing is shared yet, pointing a manager at the Share button", async () => {
		await render(<TeamScreen teamId="t1" />);
		expect(byTestId("team-shares-empty").props.children).toBe("Nothing is shared with this team yet. Share a session from its Share button.");
	});
});

describe("TeamScreen: a team from another workspace", () => {
	it("reads it through the caller's teams, names its workspace, and changes it there", async () => {
		const outside = detail({ team: team({ id: "x1", name: "Partners", orgId: "o2", orgName: "Acme", canManage: false, yourRole: "member" }) });
		client.getMyTeam.mockResolvedValue(outside);
		client.leaveTeamImpact.mockResolvedValue({ people: 1, sessions: 0, projects: 0, keeps: [] });
		await render(<TeamScreen teamId="x1" externalOrgId="o2" />);
		expect(client.getMyTeam).toHaveBeenCalledWith("x1");
		expect(client.getTeam).not.toHaveBeenCalled();
		expect(byTestId("team-name").props.subtitle).toBe("Acme workspace · 3 people");
		await act(async () => byTestId("team-leave").findByType("Button" as never).props.onPress());
		await answer("Leave team");
		expect(client.leaveTeam).toHaveBeenCalledWith("x1");
	});

	it("lets an owner there manage it in that workspace", async () => {
		const outside = detail({ team: team({ id: "x1", name: "Partners", orgId: "o2", orgName: "Acme" }) });
		client.getMyTeam.mockResolvedValue(outside);
		await render(<TeamScreen teamId="x1" externalOrgId="o2" />);
		expect(byTestId("team-workspace").props.children).toBe("Acme workspace");
		await act(async () => byTestId("team-member-actions-ann").props.onSelect("remove"));
		expect(client.teamMemberImpact).toHaveBeenCalledWith("o2", "x1", "ann");
	});
});

describe("TeamScreen", () => {
	it("shows the team's people, each with a role menu, and a member menu for everyone else", async () => {
		await render(<TeamScreen teamId="t1" />);
		expect(client.getTeam).toHaveBeenCalledWith("o1", "t1");
		const titles = allByType("Row").map((row) => row.props.title);
		expect(titles).toEqual(["Asha (you)", "Ann", "bo@x.io"]);
		expect(allByType("ShareMenu").map((menu) => menu.props.testID)).toEqual([
			"team-member-role-me", "team-member-role-ann", "team-member-actions-ann", "team-member-role-bo", "team-member-actions-bo",
		]);
		expect(allByType("Section").map((section) => section.props.title)).toEqual(["Name", "People · 3", "Shared with Core"]);
	});

	it("removes someone after saying what they lose", async () => {
		await render(<TeamScreen teamId="t1" />);
		await act(async () => byTestId("team-member-actions-ann").props.onSelect("remove"));
		expect(client.teamMemberImpact).toHaveBeenCalledWith("o1", "t1", "ann");
		expect(fixtures.alerts.at(-1)).toMatchObject({ title: "Remove Ann from Core?", message: "Ann loses 2 sessions shared with Core." });
		await answer("Remove");
		expect(client.removeTeamMember).toHaveBeenCalledWith("o1", "t1", "ann");
		expect(allByType("Row").map((row) => row.props.title)).toEqual(["Asha (you)", "bo@x.io"]);
	});

	it("keeps someone when the removal is cancelled", async () => {
		await render(<TeamScreen teamId="t1" />);
		await act(async () => byTestId("team-member-actions-ann").props.onSelect("remove"));
		await answer("Cancel");
		expect(client.removeTeamMember).not.toHaveBeenCalled();
		expect(allByType("Row")).toHaveLength(3);
	});

	it("deletes the team after the impact check, and goes back", async () => {
		await render(<TeamScreen teamId="t1" />);
		const button = byTestId("team-delete").findByType("Button" as never);
		await act(async () => button.props.onPress());
		expect(client.teamImpact).toHaveBeenCalledWith("o1", "t1");
		expect(fixtures.alerts.at(-1)).toMatchObject({
			title: "Delete Core?",
			message: "2 people lose what was shared with Core: 1 session and 1 project. Anything shared with them another way stays. This can't be undone.",
		});
		await answer("Delete team");
		expect(client.deleteTeam).toHaveBeenCalledWith("o1", "t1");
		expect(fixtures.router.back).toHaveBeenCalled();
	});

	it("still asks, saying nothing about what's lost, when the impact check fails (as the desktop does)", async () => {
		client.teamImpact.mockRejectedValueOnce(new Error("offline"));
		await render(<TeamScreen teamId="t1" />);
		await act(async () => byTestId("team-delete").findByType("Button" as never).props.onPress());
		expect(fixtures.alerts.at(-1)).toMatchObject({ title: "Delete Core?", message: "" });
		await answer("Delete team");
		expect(client.deleteTeam).toHaveBeenCalledWith("o1", "t1");
	});

	it("says Cloud's reason when a change fails, or the desktop's fallback", async () => {
		client.removeTeamMember.mockRejectedValueOnce(new Error("Ann owns a shared project."));
		await render(<TeamScreen teamId="t1" />);
		await act(async () => byTestId("team-member-actions-ann").props.onSelect("remove"));
		await answer("Remove");
		expect(byTestId("team-error").props.children).toBe("Ann owns a shared project.");
		expect(allByType("Row")).toHaveLength(3);
	});

	it("changes a role at once, and puts it back if Cloud refuses", async () => {
		const others = [
			member("me", { name: "Asha", role: "owner", you: true, workspaceMember: true }),
			member("cy", { name: "Cy", workspaceMember: true }),
		];
		client = fakeClient(detail({ members: others }));
		fixtures.cloud = { ...fixtures.cloud, client };
		await render(<TeamScreen teamId="t1" />);
		const roleMenu = () => byTestId("team-member-role-cy");
		expect(roleMenu().props.label).toBe("Member");
		expect(roleMenu().props.groups[0].items).toEqual([
			{ id: "role:owner", title: "Owner", checked: false, disabled: false },
			{ id: "role:member", title: "Member", checked: true, disabled: false },
		]);
		await act(async () => roleMenu().props.onSelect("role:owner"));
		expect(client.updateTeamMember).toHaveBeenCalledWith("o1", "t1", "cy", "owner");
		expect(roleMenu().props.label).toBe("Owner");

		client.updateTeamMember.mockRejectedValueOnce(new Error("offline"));
		await act(async () => roleMenu().props.onSelect("role:member"));
		await act(async () => {});
		expect(roleMenu().props.label).toBe("Owner");
		expect(byTestId("team-error").props.children).toBe("offline");
	});

	it("says why a role can't be picked, and doesn't pick it", async () => {
		await render(<TeamScreen teamId="t1" />);
		// Ann isn't in the workspace, so she can't be an owner.
		const ann = byTestId("team-member-role-ann");
		expect(ann.props.groups[0].title).toBe("Only people in this workspace can be owners");
		expect(ann.props.groups[0].items[0]).toMatchObject({ id: "role:owner", disabled: true });
		await act(async () => ann.props.onSelect("role:owner"));
		// Asha is the only owner, so she stays one.
		const me = byTestId("team-member-role-me");
		expect(me.props.groups[0].title).toBe("A team needs an owner. Make someone else an owner first.");
		await act(async () => me.props.onSelect("role:member"));
		expect(client.updateTeamMember).not.toHaveBeenCalled();
	});

	it("leaves the team after saying what you lose, and goes back", async () => {
		client.getTeam.mockResolvedValue(detail({ team: team({ canManage: false, yourRole: "member" }) }));
		await render(<TeamScreen teamId="t1" />);
		await act(async () => byTestId("team-leave").findByType("Button" as never).props.onPress());
		expect(client.leaveTeamImpact).toHaveBeenCalledWith("t1");
		expect(fixtures.alerts.at(-1)).toMatchObject({ title: "Leave Core?", message: "You lose 1 session shared with Core. An owner can add you back." });
		await answer("Leave team");
		expect(client.leaveTeam).toHaveBeenCalledWith("t1");
		expect(fixtures.router.back).toHaveBeenCalled();
	});

	it("doesn't let the only owner leave, and says why", async () => {
		await render(<TeamScreen teamId="t1" />);
		expect(byTestId("team-leave").findByType("Button" as never).props.disabled).toBe(true);
		expect(byTestId("team-leave-reason").props.children).toBe("You're its only owner. Make someone else an owner first, or delete the team.");
	});

	it("renames the team when editing ends, and puts the name back if Cloud refuses", async () => {
		await render(<TeamScreen teamId="t1" />);
		const field = () => byTestId("team-name");
		await act(async () => field().props.onChangeText("  Platform "));
		await act(async () => field().props.onEndEditing());
		await act(async () => {});
		expect(client.renameTeam).toHaveBeenCalledWith("o1", "t1", "Platform");
		expect(allByType("StackScreen").at(-1)!.props.options.title).toBe("Platform");

		client.renameTeam.mockRejectedValueOnce(new Error("taken"));
		await act(async () => field().props.onChangeText("Design"));
		await act(async () => field().props.onEndEditing());
		await act(async () => {});
		expect(allByType("StackScreen").at(-1)!.props.options.title).toBe("Platform");
		expect(field().props.value).toBe("Design");
		expect(byTestId("team-error").props.children).toBe("taken");
	});

	it("adds someone picked from the people field, marking who's already in", async () => {
		fixtures.candidates = [
			{ kind: "user", name: "Ann", email: "ann@x.io" },
			{ kind: "user", name: "Cy", email: "cy@x.io", workspaceMember: true },
		];
		await render(<TeamScreen teamId="t1" />);
		await act(async () => byTestId("team-people-field").props.onChange("a"));
		const options = allByType("OptionRow");
		expect(options.map((option) => [option.props.option.title, option.props.option.blocked])).toEqual([["Ann", "listed"], ["Cy", undefined]]);
		expect(options[0]!.props.listedLabel).toBe("In the team");
		await act(async () => options[1]!.props.onPress());
		await act(async () => {});
		expect(client.addTeamMembers).toHaveBeenCalledWith("o1", "t1", [{ email: "cy@x.io" }]);
		expect(allByType("Row").map((row) => row.props.title)).toContain("cy@x.io");
	});

	it("shows a team someone can't manage without the controls", async () => {
		client.getTeam.mockResolvedValue(detail({ team: team({ canManage: false, yourRole: "member" }) }));
		await render(<TeamScreen teamId="t1" />);
		expect(allByType("PeopleSearchField")).toHaveLength(0);
		expect(allByType("ShareMenu")).toHaveLength(0);
		expect(allByType("TextInput")).toHaveLength(0);
		expect(renderer!.root.findAll((node) => node.props.testID === "team-delete")).toHaveLength(0);
		expect(allByType("Text").filter((text) => text.props.children === "Member")).toHaveLength(2);
		expect(byTestId("team-leave").findByType("Button" as never).props.disabled).toBe(false);
	});
});
