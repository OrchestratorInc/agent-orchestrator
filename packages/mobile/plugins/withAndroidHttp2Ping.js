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
// one. The rest of the client is React Native's own (cookie jar, HTTP cache).

const PING_SECONDS = 10;
const MARKER = "// ao: ping HTTP/2 connections (withAndroidHttp2Ping)";
const INSTALL = `    ${MARKER}
    com.facebook.react.modules.network.OkHttpClientProvider.setOkHttpClientFactory(
      com.facebook.react.modules.network.OkHttpClientFactory {
        com.facebook.react.modules.network.OkHttpClientProvider.createClientBuilder(this)
          .pingInterval(${PING_SECONDS}L, java.util.concurrent.TimeUnit.SECONDS)
          .build()
      }
    )
`;

/** MainApplication.kt with the client factory installed once, first thing in onCreate. */
function addHttp2Ping(contents) {
	if (contents.includes(MARKER)) return contents;
	if (/setOkHttpClientFactory\(/.test(contents)) throw new Error("withAndroidHttp2Ping: MainApplication already sets an OkHttpClientFactory");
	const onCreate = /override fun onCreate\(\) \{\n(\s*)super\.onCreate\(\)\n/;
	if (!onCreate.test(contents)) throw new Error("withAndroidHttp2Ping: MainApplication.onCreate not found");
	return contents.replace(onCreate, (open) => `${open}${INSTALL}`);
}

function withAndroidHttp2Ping(config) {
	return withMainApplication(config, (mod) => {
		if (mod.modResults.language !== "kt") throw new Error("withAndroidHttp2Ping: expected a Kotlin MainApplication");
		mod.modResults.contents = addHttp2Ping(mod.modResults.contents);
		return mod;
	});
}

module.exports = withAndroidHttp2Ping;
module.exports.addHttp2Ping = addHttp2Ping;
module.exports.PING_SECONDS = PING_SECONDS;
