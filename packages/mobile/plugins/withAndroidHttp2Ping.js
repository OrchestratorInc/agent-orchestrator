const { withMainApplication } = require("@expo/config-plugins");

// React Native builds its Android HTTP client (OkHttp) with no timeouts and no
// HTTP/2 ping, and fetch and expo/fetch both use it. An HTTP/2 server such as
// Orchestrator Cloud gets one shared connection per host. When that connection
// dies without being closed (a network change, a NAT that forgot it, a close
// the phone never received while in the background), OkHttp still counts it
// healthy: it only checks an HTTP/2 connection after a stream timeout, and
// there are none. lib/request.ts gives up on each request and cancels it, but
// cancelling ends only that stream, so every later request goes down the same
// dead connection and the app says "Couldn't reach Orchestrator Cloud" until
// it is restarted. A ping every PING_SECONDS fails such a connection when its
// pong doesn't come back by the next ping, and the next request opens a new
// one.
//
// The factory serves every OkHttpClientProvider caller: fetch (NetworkingModule),
// expo/fetch, expo-modules-core and expo-asset. Each gets React Native's own
// builder, so its own cookie jar and dispatcher as before, but they share one
// connection pool (one pinged connection per host, not one per module) and
// one Cache on React Native's http-cache directory (OkHttp allows one Cache
// per directory). Callers that used to get a client without a cache
// (getOkHttpClient: expo-modules-core, expo-asset) now share it; it follows the
// responses' own caching headers.
//
// Why 20 s: OkHttp fails a connection whose pong hasn't come back by the next
// ping, and the ping waits behind upload data already in the socket. Cloud's
// load balancer grants 64 KB per request stream and the app uploads one file
// at a time, so at most ~64 KB sits ahead of it: 20 s covers uplinks down to
// ~26 kbit/s (a 512 KB upload at 32 kbit/s finished; at 10 s it was reset after
// 20 s). A dead connection is dropped within ~40 s, instead of never.

const PING_SECONDS = 20;
const MARKER = "// ao: ping HTTP/2 connections (withAndroidHttp2Ping)";

/** The lines to add, at the indentation of the onCreate body they go into. */
function install(indent) {
	return [
		MARKER,
		"val aoHttpPool = okhttp3.ConnectionPool()",
		'val aoHttpCache = okhttp3.Cache(java.io.File(cacheDir, "http-cache"), 10L * 1024 * 1024)',
		"com.facebook.react.modules.network.OkHttpClientProvider.setOkHttpClientFactory(",
		"  com.facebook.react.modules.network.OkHttpClientFactory {",
		"    com.facebook.react.modules.network.OkHttpClientProvider.createClientBuilder()",
		"      .connectionPool(aoHttpPool)",
		"      .cache(aoHttpCache)",
		`      .pingInterval(${PING_SECONDS}L, java.util.concurrent.TimeUnit.SECONDS)`,
		"      .build()",
		"  }",
		")",
	].map((line) => `${indent}${line.replace(/^( {2})+/, (step) => (indent.startsWith("\t") ? "\t".repeat(step.length / 2) : step))}\n`).join("");
}

/** MainApplication.kt with the client factory installed once, first thing in onCreate. */
function addHttp2Ping(contents) {
	if (contents.includes(MARKER)) return contents;
	if (/setOkHttpClientFactory\(/.test(contents)) throw new Error("withAndroidHttp2Ping: MainApplication already sets an OkHttpClientFactory");
	const onCreate = /override fun onCreate\(\) \{\r?\n([ \t]*)super\.onCreate\(\)\r?\n/;
	if (!onCreate.test(contents)) throw new Error("withAndroidHttp2Ping: MainApplication.onCreate not found");
	return contents.replace(onCreate, (open, indent) => `${open}${install(indent)}`);
}

/** The withMainApplication step: Kotlin only, since the lines it adds are Kotlin. */
function patchMainApplication(modResults) {
	if (modResults.language !== "kt") throw new Error("withAndroidHttp2Ping: expected a Kotlin MainApplication");
	modResults.contents = addHttp2Ping(modResults.contents);
	return modResults;
}

function withAndroidHttp2Ping(config) {
	return withMainApplication(config, (mod) => {
		patchMainApplication(mod.modResults);
		return mod;
	});
}

module.exports = withAndroidHttp2Ping;
module.exports.addHttp2Ping = addHttp2Ping;
module.exports.patchMainApplication = patchMainApplication;
module.exports.PING_SECONDS = PING_SECONDS;
