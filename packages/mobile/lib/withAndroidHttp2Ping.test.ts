import { createRequire } from "node:module";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { addHttp2Ping, PING_SECONDS } = require("../plugins/withAndroidHttp2Ping") as { addHttp2Ping(contents: string): string; PING_SECONDS: number };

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
	// React Native's own builder: its cookie jar and HTTP cache stay.
	expect(patched).toContain("OkHttpClientProvider.createClientBuilder(this)");
});

it("adds it once, however often prebuild runs", () => {
	const once = addHttp2Ping(MAIN_APPLICATION);
	expect(addHttp2Ping(once)).toBe(once);
});

it("refuses a MainApplication it can't safely change", () => {
	expect(() => addHttp2Ping("class Other {}\n")).toThrow(/onCreate not found/);
	expect(() => addHttp2Ping(MAIN_APPLICATION.replace("loadReactNative(this)", "OkHttpClientProvider.setOkHttpClientFactory(f)\n    loadReactNative(this)"))).toThrow(/already sets/);
});
