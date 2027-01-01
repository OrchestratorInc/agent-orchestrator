import { readdirSync, readFileSync } from "node:fs";
import { sep } from "node:path";
import { describe, expect, it } from "vitest";

// Route files are React Native modules, so vitest reads their source instead of
// importing them. What expo-router acts on is the `ErrorBoundary` export, plus a
// layout's `unstable_settings.screenErrorBoundary` or a navigator's
// `unstable_screenErrorBoundary` prop — all visible in the text.
const appDir = new URL("../app/", import.meta.url);
const source = (route: string) => readFileSync(new URL(route, appDir), "utf8");

// An exported fallback here could not render: see RouteErrorBoundary.
const rootLayout = "_layout.tsx";

const screenRoutes = [
	"+not-found.tsx",
	"_sitemap.tsx",
	"(tabs)/(workers)/index.tsx",
	"(tabs)/(projects)/projects.tsx",
	"prs/index.tsx",
	"(tabs)/compose.tsx",
	"artifact/[sessionId].tsx",
	"artifact-share/[sessionId].tsx",
	"artifact-version/[sessionId].tsx",
	"artifacts/[sessionId].tsx",
	"connect.tsx",
	"conversation-actions.tsx",
	"files/[sessionId]/file.tsx",
	"files/[sessionId]/index.tsx",
	"files/[sessionId]/folder.tsx",
	"settings/machine/[id]/index.tsx",
	"settings/machine/[id]/edit.tsx",
	"settings/machine/[id]/orchestrators.tsx",
	"settings/cloud/index.tsx",
	"settings/cloud/agent/[agent].tsx",
	"cloud/browser.tsx",
	"cloud/terminal.tsx",
	"cloud/share.tsx",
	"cloud/share-session.tsx",
	"cloud/new-team.tsx",
	"browser/[id].tsx",
	"device/[id].tsx",
	"settings/theme.tsx",
	"settings/notifications.tsx",
	"settings/dictation.tsx",
	"settings/experimental.tsx",
	"notifications/index.tsx",
	"onboarding.tsx",
	"allow-notifications.tsx",
	"pair.tsx",
	"spawn.tsx",
	"preview/[id].tsx",
	"project/[id].tsx",
	"orchestrator/new.tsx",
	"orchestrator/[projectId].tsx",
	"orchestrator/text/[projectId].tsx",
	"render.tsx",
	"media.tsx",
	"shared-artifact.tsx",
	"review/[sessionId].tsx",
	"reviewer/[reviewId].tsx",
	"session/[id].tsx",
	"settings/index.tsx",
	"shell/[handleId].tsx",
];

const sheetRoutes = [
	"cloud/new-project.tsx",
	"sheets/account.tsx",
	"sheets/agent.tsx",
	"sheets/artifact-history.tsx",
	"sheets/cloud-plan.tsx",
	"sheets/conversation-usage.tsx",
	"sheets/files-branch.tsx",
	"sheets/files-changes.tsx",
	"sheets/machine-name.tsx",
	"sheets/machines.tsx",
	"sheets/model.tsx",
	"sheets/orchestrator-intro.tsx",
	"sheets/orchestrator-look.tsx",
	"sheets/review-actions.tsx",
	"files/[sessionId]/review.tsx",
	"share.tsx",
];

// The navigators alone: they render no screen of their own, and a fallback there
// would swallow the failure of whichever page is mounted inside them.
const deferredRoutes = [
	"(tabs)/_layout.tsx",
	"(tabs)/(workers)/_layout.tsx",
	"(tabs)/(projects)/_layout.tsx",
	"settings/_layout.tsx",
	"notifications/_layout.tsx",
	"prs/_layout.tsx",
];

describe("route error boundaries", () => {
	it("places every route file on exactly one list", () => {
		// expo-router takes any .js/.jsx/.ts/.tsx under app/ as a route, bar the
		// `+api`, `+html`, `+middleware` and `+native-intent` files (`+not-found` is a
		// route). This app has only `+native-intent`. The recursive listing joins with the platform separator.
		const routes = readdirSync(appDir, { recursive: true, encoding: "utf8" })
			.filter((file) => /\.[jt]sx?$/.test(file) && !/^\+native-intent\.[jt]sx?$/.test(file))
			.map((file) => file.split(sep).join("/"))
			.sort();
		const placed = [rootLayout, ...screenRoutes, ...sheetRoutes, ...deferredRoutes];
		expect(new Set(placed).size).toBe(placed.length);
		expect(routes).toEqual([...placed].sort());
	});

	it("keeps any boundary out of the root layout", () => {
		// Wider than the export on purpose: a `screenErrorBoundary` setting there
		// would give every child route a fallback (the deferred ones included) without
		// appearing on these lists, and a hand-written class boundary would too.
		expect(source(rootLayout)).not.toMatch(/Boundary|componentDidCatch|getDerivedStateFromError/);
	});

	it.each(screenRoutes)("installs the screen fallback on %s", (route) => {
		expect(source(route)).toMatch(/^export \{ RouteErrorBoundary as ErrorBoundary \} from "(\.\.\/)+lib\/RouteErrorBoundary";$/m);
	});

	// A sheet's opener parks a callback the route releases on unmount, so its
	// fallback closes instead of retrying in place.
	it.each(sheetRoutes)("installs the close-only fallback on %s", (route) => {
		expect(source(route)).toMatch(/^export \{ SheetErrorBoundary as ErrorBoundary \} from "(\.\.\/)+lib\/RouteErrorBoundary";$/m);
	});
});
