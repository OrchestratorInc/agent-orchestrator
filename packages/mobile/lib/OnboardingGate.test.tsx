import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AccountState } from "./account";

const fixtures = vi.hoisted(() => ({
	pathname: "/",
	config: null as { host: string } | null,
	account: { kind: "loading" } as AccountState,
	replace: vi.fn(),
}));
vi.mock("expo-router", () => ({
	usePathname: () => fixtures.pathname,
	useRootNavigationState: () => ({ key: "root" }),
	useRouter: () => ({ replace: fixtures.replace }),
}));
vi.mock("./store", () => ({
	useApp: () => ({ config: fixtures.config }),
	useAppSelector: <T,>(selector: (state: { config: typeof fixtures.config }) => T) => selector({ config: fixtures.config }),
}));
vi.mock("./account", () => ({ useAccountState: () => fixtures.account }));
vi.mock("./onboardingStore", () => ({ loadOnboardingSkipped: async () => false }));

import { OnboardingGate } from "./OnboardingGate";

const A = { id: "user_a", email: "a@example.com" };
const B = { id: "user_b", email: "b@example.com" };
const MACHINE = { host: "192.168.1.20" };
// DEFAULT_CONFIG: no machine selected.
const NO_MACHINE = { host: "" };

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.replace.mockClear();
	fixtures.pathname = "/";
	fixtures.config = null;
	fixtures.account = { kind: "loading" };
});
afterEach(() => { act(() => renderer?.unmount()); vi.unstubAllGlobals(); });

async function mount() {
	await act(async () => { renderer = create(<OnboardingGate />); });
}
async function update(change: () => void) {
	change();
	await act(async () => { renderer!.update(<OnboardingGate />); });
}

it("onboards a fresh install once the account is known to be signed out", async () => {
	fixtures.config = NO_MACHINE;
	await mount();
	expect(fixtures.replace).not.toHaveBeenCalled();
	await update(() => { fixtures.account = { kind: "signed-out" }; });
	expect(fixtures.replace).toHaveBeenCalledWith("/onboarding");
});

// Settings sits above the board: sign out of A (its machines are forgotten),
// sign in to B, and B's machines arrive only after /me/hosts and a reconnect,
// or never when B has Cloud alone. Back on the board meanwhile, the phone
// must not read as a first run.
it("keeps a phone signed out of one account and into another on the board", async () => {
	fixtures.config = MACHINE;
	fixtures.account = { kind: "signed-in", account: A };
	await mount();
	await update(() => { fixtures.pathname = "/settings"; });
	await update(() => { fixtures.config = NO_MACHINE; fixtures.account = { kind: "signed-out" }; });
	await update(() => { fixtures.account = { kind: "signing-in" }; });
	await update(() => { fixtures.account = { kind: "signed-in", account: B }; });
	await update(() => { fixtures.pathname = "/"; });
	expect(fixtures.replace).not.toHaveBeenCalled();
});

it("keeps a signed-in account with Cloud and no machine on the board at launch", async () => {
	fixtures.config = NO_MACHINE;
	fixtures.account = { kind: "signed-in", account: B };
	await mount();
	expect(fixtures.replace).not.toHaveBeenCalled();
});

it("keeps an expired account's phone on the board", async () => {
	fixtures.config = NO_MACHINE;
	fixtures.account = { kind: "expired", account: A };
	await mount();
	expect(fixtures.replace).not.toHaveBeenCalled();
});

// Signed out and back on the board with no machine left: the welcome screen is
// the way back in.
it("onboards after signing out leaves no machine", async () => {
	fixtures.config = MACHINE;
	fixtures.account = { kind: "signed-in", account: A };
	await mount();
	await update(() => { fixtures.pathname = "/settings"; });
	await update(() => { fixtures.config = NO_MACHINE; fixtures.account = { kind: "signed-out" }; });
	expect(fixtures.replace).not.toHaveBeenCalled();
	await update(() => { fixtures.pathname = "/"; });
	expect(fixtures.replace).toHaveBeenCalledWith("/onboarding");
});
