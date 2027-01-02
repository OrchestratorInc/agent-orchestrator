// @vitest-environment node
import { describe, expect, it } from "vitest";
import { shellTaskLabel } from "./shell-task-label";

describe("shellTaskLabel", () => {
	it.each([
		["PORT=3000 npm run dev > /tmp/dev.log 2>&1", { kind: "devServer", port: "3000" }],
		["cd frontend && pnpm dev --port 5173 &", { kind: "devServer", port: "5173", dir: "frontend" }],
		["nohup npx vite --port=4000 >/tmp/vite.log 2>&1 &", { kind: "devServer", port: "4000" }],
		["yarn start", { kind: "devServer" }],
		["npm run dev:web | tee /tmp/web.log", { kind: "devServer" }],
		["python3 -m http.server 8000", { kind: "devServer", port: "8000" }],
		["next dev -p 3001", { kind: "devServer", port: "3001" }],
		["npx vitest --maxWorkers=2", { kind: "tests" }],
		["go test ./... > /tmp/go.log 2>&1", { kind: "tests" }],
		["npm run build", { kind: "build" }],
		["pnpm lint:fix", { kind: "lint" }],
		["npm ci", { kind: "install" }],
		// Windows: cmd and PowerShell set the port in a step of their own.
		["set PORT=3000&& npm run dev", { kind: "devServer", port: "3000" }],
		['set "PORT=3000" && npm run dev', { kind: "devServer", port: "3000" }],
		["$env:PORT=3000; npm run dev", { kind: "devServer", port: "3000" }],
		["set PORT=%PORT%&& npm run dev", { kind: "devServer" }],
		["export PORT=3000 && npm run dev", { kind: "devServer", port: "3000" }],
		// Only a number is a port.
		["PORT=$PORT npm run dev", { kind: "devServer" }],
		["PORT=abc npm run dev", { kind: "devServer" }],
		// The subcommand decides: building is not serving.
		["npx vite build --watch", { kind: "build" }],
		["vite preview", { kind: "devServer" }],
		["hugo", { kind: "build" }],
		["hugo server -D", { kind: "devServer" }],
		["jekyll build", { kind: "build" }],
		["jekyll serve", { kind: "devServer" }],
		// A wrapper's own options are not the program.
		["npx --yes vite build --watch", { kind: "build" }],
		["npx -y vitest", { kind: "tests" }],
		["npx --yes http-server -p 8089", { kind: "devServer", port: "8089" }],
		["sudo -u bob npm start", { kind: "devServer" }],
		// Shell interpreters hand over the command to read.
		["sh -c 'cd web && npm run dev'", { kind: "devServer", dir: "web" }],
		['bash -lc "npm run test"', { kind: "tests" }],
		[`"C:\\Windows\\system32\\cmd.exe" /c 'npx --yes http-server -p 8089'`, { kind: "devServer", port: "8089" }],
		[`"C:\\\\Windows\\\\system32\\\\cmd.exe" /c "bash -c 'cd frontend && PORT="'$PORT npm run dev'"'"`, { kind: "devServer", dir: "frontend" }],
		["cmd.exe /d /s /c \"npm run build\"", { kind: "build" }],
		// cmd also takes its payload attached to "/c" or "/k".
		["cmd /cnpm run build", { kind: "build" }],
		['cmd /c"npm run build" > build.log', { kind: "build" }],
		["C:/Windows/System32/cmd.exe /knpm run dev", { kind: "devServer" }],
		["C:/Windows/System32/cmd /cnpm run build", { kind: "build" }],
		// A quoted redirection target is still log plumbing.
		['cmd /c"npm run build" 2>"build log.txt"', { kind: "build" }],
		['cmd /c "npm run build" >"build.log"', { kind: "build" }],
		// A quoted command string with ";" in an argument is still read word by word.
		['cmd /c "npm run build -- --banner:js=console.log(1);"', { kind: "build" }],
		["pwsh -NoProfile -Command npm run lint", { kind: "lint" }],
		// Of a lone "&", the step it backgrounds is the task, not the one-shot after it.
		["npm run dev > /tmp/dev.log 2>&1 & echo $!", { kind: "devServer" }],
		// Of steps that run side by side, the one with a known kind is the task.
		["sleep 1 & npm run dev", { kind: "devServer" }],
		["tail -f /tmp/dev.log & npm run dev", { kind: "devServer" }],
		["npm ci && npm run dev &", { kind: "devServer" }],
		// Only the interpreter's own options count; options that take a value skip it.
		["powershell -NoProfile -ExecutionPolicy Bypass -Command npm run dev", { kind: "devServer" }],
		["bash -o pipefail -c 'npm run build'", { kind: "build" }],
		// cmd users may capitalise builtins.
		["Set PORT=3000&& npm run dev", { kind: "devServer", port: "3000" }],
		["Cd web && npm run dev", { kind: "devServer", dir: "web" }],
		// popd only returns; the folder is where the task ran.
		["pushd web && npm run dev && popd", { kind: "devServer", dir: "web" }],
		["chdir api && npm start", { kind: "devServer", dir: "api" }],
		// "..", "~", "-" and variables name no folder.
		["cd frontend && cd .. && npm run dev", { kind: "devServer" }],
		["cd ~ && npm run dev", { kind: "devServer" }],
		["cd - && npm run dev", { kind: "devServer" }],
		["cd $APP_DIR && npm run dev", { kind: "devServer" }],
		["cd ../web && npm run dev", { kind: "devServer", dir: "web" }],
	])("reads %s", (command, label) => {
		expect(shellTaskLabel(command)).toEqual(label);
	});

	it.each([
		["DEBUG=1 nohup ./scripts/watch-assets.sh > /tmp/assets.log 2>&1 &", "./scripts/watch-assets.sh"],
		["ping -n 600 127.0.0.1 > NUL & echo started", "ping -n 600 127.0.0.1"],
		["FOO='a b' node x.js", "node x.js"],
		['PORT=1 node -e "a; b"', 'node -e "a; b"'],
		["npm run start:prod > /tmp/prod.log", "npm run start:prod"],
		// A "-c" after the script is the script's own option.
		["bash ./watch.sh -c config.yml > /tmp/watch.log", "bash ./watch.sh -c config.yml"],
		// cmd does not split at ";": a quoted path holding one stays whole.
		['cmd /c "C:\\Tools; Utilities\\watch.exe"', '"C:\\Tools; Utilities\\watch.exe"'],
		['cmd /c "C:\\Tools; Utilities\\watch.exe" > build.log', '"C:\\Tools; Utilities\\watch.exe"'],
		['cmd /c "C:\\Tools; Utilities\\watch.exe" >"build.log"', '"C:\\Tools; Utilities\\watch.exe"'],
		["pwsh ./build.ps1 -c Release > build.log", "pwsh ./build.ps1 -c Release"],
	])("keeps the words of %s that name the program", (command, text) => {
		expect(shellTaskLabel(command)).toEqual({ kind: "command", text });
	});

	it.each([
		"Start the renderer dev server",
		"Watch the composer tests",
		"Serve the docs site",
		"Vite dev server for the renderer",
		"Jest watch for composer",
		"serve the docs site",
		"jest watch for composer",
		"sh deploy.sh -c prod",
		"sleep 300",
		"Build and test; then report",
		'curl "http://x/a?b=1 & c=2" -o out',
		"curl 'http://x/a?b=1 & c=2'",
		// Two long-running steps: no one name fits both.
		"npm run dev & npm run test:watch",
		// A quote that never closes is not something to take apart.
		"sh -c 'cd web && npm run dev",
		// A macOS or Linux program named cmd takes no attached "/c".
		"./cmd /config/app.yml",
		"/usr/local/bin/cmd /config/app.yml",
	])("leaves %s as written", (description) => {
		expect(shellTaskLabel(description)).toEqual({ kind: "command", text: description });
	});

	it("reads a description padded with spaces", () => {
		expect(shellTaskLabel("  npm run build  ")).toEqual({ kind: "build" });
	});
});
