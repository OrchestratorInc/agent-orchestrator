import { createRequire } from "node:module";
import { expect, it } from "vitest";

type ModResults = { language: string; contents: string };
const require = createRequire(import.meta.url);
const { addHttp2Ping, patchMainApplication, PING_SECONDS } = require("../plugins/withAndroidHttp2Ping") as {
	addHttp2Ping(contents: string): string;
	patchMainApplication(modResults: ModResults): ModResults;
	PING_SECONDS: number;
};

// The generated MainApplication, as `expo prebuild` writes it (trimmed).
const MAIN_APPLICATION = `package aoagents.dev

class MainApplication : Application(), ReactApplication {
  override fun onCreate() {
    super.onCreate()
    loadReactNative(this)
    ApplicationLifecycleDispatcher.onApplicationCreate(this)
  }
}
`;

// A dead HTTP/2 connection to Cloud stays in OkHttp's pool until something
// pings it; the factory has to be in place before React Native builds a client.
it("installs a pinging client factory before React Native starts", () => {
	const patched = addHttp2Ping(MAIN_APPLICATION);
	const install = patched.indexOf("OkHttpClientProvider.setOkHttpClientFactory(");
	expect(install).toBeGreaterThan(patched.indexOf("super.onCreate()"));
	expect(install).toBeLessThan(patched.indexOf("loadReactNative(this)"));
	expect(patched).toContain(`.pingInterval(${PING_SECONDS}L, java.util.concurrent.TimeUnit.SECONDS)`);
});

// Every caller of OkHttpClientProvider gets a client from the factory (fetch,
// expo/fetch, expo-modules-core, expo-asset). They share one connection pool,
// so one pinged HTTP/2 connection per host, and one Cache on React Native's
// http-cache directory (OkHttp allows one per directory). Each still starts
// from React Native's builder, so each keeps its own cookie jar and dispatcher.
it("shares one connection pool and one HTTP cache across the clients it builds", () => {
	const patched = addHttp2Ping(MAIN_APPLICATION);
	const factory = patched.indexOf("setOkHttpClientFactory(");
	const pool = patched.indexOf("= okhttp3.ConnectionPool()");
	const cache = patched.indexOf('= okhttp3.Cache(java.io.File(cacheDir, "http-cache"), 10L * 1024 * 1024)');
	expect(pool).toBeGreaterThan(-1);
	expect(cache).toBeGreaterThan(-1);
	expect(pool).toBeLessThan(factory);
	expect(cache).toBeLessThan(factory);
	const lambda = patched.slice(factory);
	expect(lambda).toContain("OkHttpClientProvider.createClientBuilder()");
	expect(lambda).toMatch(/\.connectionPool\(aoHttpPool\)/);
	expect(lambda).toMatch(/\.cache\(aoHttpCache\)/);
	// Not React Native's per-call cache builder: that made a new Cache on the same directory each time.
	expect(patched).not.toContain("createClientBuilder(this)");
});

it("indents what it adds like the onCreate it adds it to", () => {
	const tabbed = MAIN_APPLICATION.replace(/^ {4}/gm, "\t\t").replace(/^ {2}/gm, "\t");
	const patched = addHttp2Ping(tabbed);
	const added = patched.split("\n").filter((line) => line.includes("aoHttp") || line.includes("withAndroidHttp2Ping"));
	expect(added.length).toBeGreaterThan(0);
	for (const line of added) expect(line.startsWith("\t\t")).toBe(true);
	expect(patched).not.toMatch(/^ {4}\S/m);
});

it("adds it once, however often prebuild runs", () => {
	const once = addHttp2Ping(MAIN_APPLICATION);
	expect(addHttp2Ping(once)).toBe(once);
});

it("refuses a MainApplication it can't safely change", () => {
	expect(() => addHttp2Ping("class Other {}\n")).toThrow(/onCreate not found/);
	expect(() => addHttp2Ping(MAIN_APPLICATION.replace("loadReactNative(this)", "OkHttpClientProvider.setOkHttpClientFactory(f)\n    loadReactNative(this)"))).toThrow(/already sets/);
	expect(() => patchMainApplication({ language: "java", contents: MAIN_APPLICATION })).toThrow(/expected a Kotlin MainApplication/);
	expect(patchMainApplication({ language: "kt", contents: MAIN_APPLICATION }).contents).toContain("setOkHttpClientFactory(");
});
