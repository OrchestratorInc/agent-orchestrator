export function buildEnvironment() {
	const env = { GOTELEMETRY: "off", GOPROXY: "off" };
	for (const key of [
		"PATH", "HOME", "TMPDIR", "TEMP", "TMP", "USER", "LOGNAME", "LANG", "LC_ALL",
		"USERPROFILE", "SystemRoot", "LOCALAPPDATA", "APPDATA", "PATHEXT", "COMSPEC",
		"GOTOOLCHAIN", "GOPATH", "GOCACHE", "GOMODCACHE", "GOROOT", "CGO_ENABLED",
		"SDKROOT", "DEVELOPER_DIR", "npm_config_cache", "npm_config_offline",
	]) {
		if (process.env[key]) env[key] = process.env[key];
	}
	return env;
}
