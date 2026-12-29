import { copyFileSync, readFileSync, realpathSync, writeFileSync } from "node:fs";

if (!/^\/tmp\/mobile-board\.[A-Za-z0-9]{8}\/packages\/mobile$/.test(realpathSync("."))) {
	throw new Error("Run build.sh to prepare a disposable export");
}

const rows = JSON.parse(readFileSync(process.argv[2], "utf8"));
if (!Array.isArray(rows) || !rows.length || rows.length > 3000 ||
	rows.some(row => !["lab-local", "orchestrator-cloud"].includes(row.hostId) ||
		typeof row.id !== "string" || !row.id || typeof row.projectId !== "string" || !row.projectId) ||
	new Set(rows.map(row => JSON.stringify([row.hostId, row.id]))).size !== rows.length) {
	throw new Error("Expected 1–3000 synthetic workers with distinct host and worker keys");
}

const names = new Map();
for (const { hostId, hostName } of rows) {
	if (typeof hostName !== "string" || !hostName.trim() || (names.has(hostId) && names.get(hostId) !== hostName)) {
		throw new Error("Expected one non-empty machine name per host");
	}
	names.set(hostId, hostName);
}

const owners = new Set(rows.map(row => JSON.stringify([row.hostId, "owner-" + row.projectId])));
if (rows.some(row => owners.has(JSON.stringify([row.hostId, row.id])))) {
	throw new Error("Worker ID collides with a generated orchestrator on the same host");
}

const app = JSON.parse(readFileSync("app.json", "utf8"));
app.expo.android.package = "aoagents.dev.test";
app.expo.android.blockedPermissions = ["android.permission.INTERNET"];
app.expo.updates = { enabled: false };
writeFileSync("app.json", JSON.stringify(app, null, 2));

const store = readFileSync("lib/store.tsx", "utf8");
const provider = "export function AppProvider({ children }: { children: ReactNode }) {";
const parts = store.split(provider);
if (parts.length !== 2 || !parts[1].trim().endsWith("</AppContext.Provider>;\n}")) {
	throw new Error("Check the board store's provider boundary before adapting the fixture");
}
copyFileSync(new URL("./fixture.ts", import.meta.url), "lib/boardFixture.ts");
writeFileSync("lib/syntheticRows.ts", 'import type { HostedSession } from "./hostedRows";\nexport const rows: HostedSession[] = ' + JSON.stringify(rows) + ";\n");
writeFileSync("lib/store.tsx", parts[0] + `import { boardFixture } from "./boardFixture";

${provider}
	const [value] = useState(boardFixture);
	return <AppContext.Provider value={value}>
		<AppStoreChannelProvider value={value}>{children}</AppStoreChannelProvider>
	</AppContext.Provider>;
}
`);
