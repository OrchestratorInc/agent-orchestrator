import AppKit
import Darwin
import CoreGraphics

func processAlive(_ pid: Int32) -> Bool {
    kill(pid, 0) == 0 || errno == EPERM
}

func readJSON<T: Decodable>(_ type: T.Type, at url: URL) -> T? {
    guard let data = try? Data(contentsOf: url), data.count <= 16_384 else { return nil }
    return try? JSONDecoder().decode(type, from: data)
}

func readTailText(at url: URL, maxBytes: UInt64 = 65_536) -> String? {
    guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
    defer { try? handle.close() }
    guard let endOffset = try? handle.seekToEnd() else { return nil }
    let startOffset = endOffset > maxBytes ? endOffset - maxBytes : 0
    if startOffset > 0 { try? handle.seek(toOffset: startOffset) }
    guard let data = try? handle.readToEnd() else { return nil }
    return String(decoding: data, as: UTF8.self)
}

struct TargetProcessSnapshot {
    let shipItActive: Bool
    let targetAppRunning: Bool
}

func scanTargetProcesses(appPath: String, bundleID: String, parentPID: Int32) -> TargetProcessSnapshot {
    let count = proc_listallpids(nil, 0)
    guard count > 0 && count < 65536 else { return TargetProcessSnapshot(shipItActive: false, targetAppRunning: false) }
    var pids = [pid_t](repeating: 0, count: Int(count) + 128)
    let actual = pids.withUnsafeMutableBytes { proc_listallpids($0.baseAddress, Int32($0.count)) }
    guard actual > 0 else { return TargetProcessSnapshot(shipItActive: false, targetAppRunning: false) }
    var shipItActive = false
    var targetAppRunning = false
    var pathBuffer = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
    for pid in pids.prefix(min(Int(actual), pids.count)) {
        guard pid > 0 else { continue }
        let len = proc_pidpath(pid, &pathBuffer, UInt32(pathBuffer.count))
        guard len > 0 else { continue }
        let procPath = String(cString: pathBuffer)
        if !shipItActive && isTargetShipItExecutablePath(procPath, appPath: appPath, bundleID: bundleID) {
            shipItActive = true
        }
        if !targetAppRunning && pid != parentPID && isTargetAppExecutablePath(procPath, appPath: appPath) {
            targetAppRunning = true
        }
        if shipItActive && targetAppRunning { break }
    }
    return TargetProcessSnapshot(shipItActive: shipItActive, targetAppRunning: targetAppRunning)
}

func launchAppHeadless(appPath: String) {
    let openPath = "/usr/bin/open"
    let argv: [UnsafeMutablePointer<CChar>?] = [strdup(openPath), strdup(appPath), nil]
    defer { argv.forEach { free($0) } }
    var pid: pid_t = 0
    _ = posix_spawn(&pid, openPath, nil, nil, argv, environ)
}

func appendLifecycleEvent(stateDir: URL, event: String, version: String, detail: String? = nil) {
    let logURL = stateDir.appendingPathComponent("logs/desktop-lifecycle.jsonl")
    let homeDir = FileManager.default.homeDirectoryForCurrentUser.path
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    var payload: [String: Any] = [
        "ts": formatter.string(from: Date()),
        "pid": Int(getpid()),
        "version": scrubLifecycleText(version, homeDir: homeDir, limit: 64),
        "event": event,
    ]
    if let detail { payload["detail"] = scrubLifecycleText(detail, homeDir: homeDir, limit: 200) }
    guard let json = try? JSONSerialization.data(withJSONObject: payload),
          var line = String(data: json, encoding: .utf8) else { return }
    line.append("\n")
    guard let data = line.data(using: .utf8) else { return }
    let fd = open(logURL.path, O_WRONLY | O_APPEND | O_NOFOLLOW)
    guard fd >= 0 else { return }
    defer { close(fd) }
    var st = stat()
    guard fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else { return }
    data.withUnsafeBytes { raw in
        guard let base = raw.baseAddress else { return }
        _ = Darwin.write(fd, base, raw.count)
    }
}

let shipItPollIntervalMs: Double = 1_500

final class ProgressController: NSObject, NSApplicationDelegate, NSWindowDelegate {
    let attempt: URL
    let request: UpdateRequest
    let resolvedAppPath: String
    let bundleID: String
    let shipItLogURL: URL
    var state: UpdateProgressState
    var window: NSWindow!
    var timer: Timer?
    var displayedStage: UpdateStage?
    var windowPresented = false
    var loggedStages = Set<String>()
    var lastShipItProbeAt: Double?
    var cachedProcessSnapshot = TargetProcessSnapshot(shipItActive: false, targetAppRunning: false)
    var cachedShipItEvent: ShipItLogEvent = .none
    var cachedDiskVersion: String?
    // Views are created only once AppKit starts, which happens only when a
    // stage needs the window (see the bottom of this file).
    lazy var title = NSTextField(labelWithString: "")
    lazy var detail = NSTextField(wrappingLabelWithString: "")
    lazy var spinner = NSProgressIndicator()
    lazy var recovery = NSStackView()
    lazy var reopenButton = NSButton(title: "Reopen Orchestrator", target: self, action: #selector(reopenApp))
    lazy var keepWaitingButton = NSButton(title: "Keep Waiting", target: self, action: #selector(keepWaiting))
    lazy var downloadButton = NSButton(title: "Download Latest App", target: self, action: #selector(download))
    lazy var closeButton = NSButton(title: "Close", target: self, action: #selector(closeWindow))

    init(attempt: URL, request: UpdateRequest) {
        self.attempt = attempt
        self.request = request
        let appURL = URL(fileURLWithPath: request.appPath).standardizedFileURL
        self.resolvedAppPath = appURL.resolvingSymlinksInPath().path
        let infoURL = appURL.appendingPathComponent("Contents/Info.plist")
        let info = NSDictionary(contentsOf: infoURL)
        self.bundleID = (info?["CFBundleIdentifier"] as? String) ?? "dev.agent-orchestrator.desktop"
        if let customLog = request.shipItLogPath, !customLog.isEmpty {
            self.shipItLogURL = URL(fileURLWithPath: customLog)
        } else {
            self.shipItLogURL = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent("Library/Caches/\(self.bundleID).ShipIt/ShipIt_stderr.log")
        }
        // A copy started by detachForWindow() keeps the original's stall clock.
        let since = ProcessInfo.processInfo.environment[detachedSinceKey].flatMap(Double.init)
        self.state = UpdateProgressState(request: request, now: since ?? Date().timeIntervalSince1970 * 1000)
    }

    var stateDir: URL {
        attempt.deletingLastPathComponent().deletingLastPathComponent()
    }

    func logOnce(_ key: String, event: String, detail: String? = nil) {
        guard !loggedStages.contains(key) else { return }
        loggedStages.insert(key)
        appendLifecycleEvent(stateDir: stateDir, event: event, version: request.version, detail: detail)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Start as an accessory: no Dock icon and no window on launch. A normal
        // update just closes AO and reopens it, with no second window in the way.
        NSApp.setActivationPolicy(.accessory)
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 540, height: 270),
                          styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Updating Orchestrator"
        window.isReleasedWhenClosed = false
        window.delegate = self
        title.font = .systemFont(ofSize: 22, weight: .semibold)
        detail.font = .systemFont(ofSize: 14)
        detail.textColor = .secondaryLabelColor
        detail.preferredMaxLayoutWidth = 470
        spinner.style = .spinning
        spinner.controlSize = .regular
        spinner.isIndeterminate = true
        let version = NSTextField(labelWithString: "Updating to \(request.version)")
        version.font = .systemFont(ofSize: 12)
        version.textColor = .secondaryLabelColor
        recovery.orientation = .horizontal
        recovery.spacing = 10
        recovery.addArrangedSubview(reopenButton)
        recovery.addArrangedSubview(keepWaitingButton)
        recovery.addArrangedSubview(downloadButton)
        recovery.addArrangedSubview(closeButton)
        let stack = NSStackView(views: [spinner, title, detail, version, recovery])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        window.contentView!.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: window.contentView!.leadingAnchor, constant: 32),
            stack.trailingAnchor.constraint(equalTo: window.contentView!.trailingAnchor, constant: -32),
            stack.centerYAnchor.constraint(equalTo: window.contentView!.centerYAnchor),
        ])
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in self?.refresh() }
    }

    func isSuperseded() -> Bool {
        let root = attempt.deletingLastPathComponent()
        guard let active = readJSON(ActiveAttempt.self, at: root.appendingPathComponent("active.json")) else {
            return false
        }
        let activeRequest: UpdateRequest? = active.startedAt == nil && active.attempt.hasPrefix("attempt-")
            ? readJSON(UpdateRequest.self, at: root.appendingPathComponent(active.attempt).appendingPathComponent("request.json"))
            : nil
        return isSupersededAttempt(
            active: active,
            activeRequest: activeRequest,
            selfAttempt: attempt.lastPathComponent,
            selfRequest: request
        )
    }

    func legacyEvidence(now: Double) -> LegacyLaunchEvidence? {
        guard !processAlive(request.parentPID) else { return nil }
        let markerURL = stateDir.appendingPathComponent("app-state.json")
        let marker = readJSON(LegacyAppMarker.self, at: markerURL).flatMap { $0.matchesLegacyLaunch(request, now: now) ? $0 : nil }
        let pastBudget = now - state.waitingSince >= stallBudgetMs
        guard marker != nil || pastBudget else { return nil }
        guard let app = NSWorkspace.shared.runningApplications.first(where: {
            $0.processIdentifier != request.parentPID && !$0.isTerminated && $0.isFinishedLaunching &&
            $0.bundleURL?.standardizedFileURL.path == request.appPath
        }) else { return nil }
        // Public window metadata only. Do not read window titles, capture pixels,
        // request Screen Recording/Accessibility permission, or activate the app.
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
        let visible = windows?.contains(where: { info in
            guard (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == app.processIdentifier,
                  (info[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
                  (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 0 > 0,
                  let bounds = info[kCGWindowBounds as String] as? [String: Any],
                  (bounds["Width"] as? NSNumber)?.doubleValue ?? 0 >= 100,
                  (bounds["Height"] as? NSNumber)?.doubleValue ?? 0 >= 80 else { return false }
            return true
        }) ?? false
        return LegacyLaunchEvidence(marker: marker, pid: app.processIdentifier,
                                    appPath: app.bundleURL?.standardizedFileURL.path,
                                    finishedLaunching: app.isFinishedLaunching, visibleWindow: visible,
                                    bundleVersion: bundleVersion(app.bundleURL))
    }

    // Read Info.plist fresh each time: Bundle caches per process, and a read
    // taken mid-install would pin the old version.
    func bundleVersion(_ url: URL?) -> String? {
        guard let url, let info = NSDictionary(contentsOf: url.appendingPathComponent("Contents/Info.plist")) else { return nil }
        return info["CFBundleShortVersionString"] as? String
    }

    // Bring the window on screen. Called only on slow-install or stall/failure
    // paths (while orphaned on launchd), never on a fast close-and-reopen.
    func presentWindow() {
        guard !windowPresented else { return }
        windowPresented = true
        NSApp.setActivationPolicy(.regular)
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func refreshShipItProbe(now: Double, force: Bool = false) {
        if !force, let last = lastShipItProbeAt, now - last < shipItPollIntervalMs { return }
        lastShipItProbeAt = now
        cachedProcessSnapshot = scanTargetProcesses(appPath: resolvedAppPath, bundleID: bundleID, parentPID: request.parentPID)
        cachedShipItEvent = readTailText(at: shipItLogURL).map { parseShipItLog($0, sinceMs: request.startedAt) } ?? .none
        cachedDiskVersion = bundleVersion(URL(fileURLWithPath: request.appPath))
    }

    func evaluateStage(
        now: Double,
        parentAlive: Bool,
        completion: UpdateCompletion?,
        failure: String?,
        superseded: Bool,
        legacy: LegacyLaunchEvidence?
    ) -> UpdateStage {
        state.stage(
            now: now,
            parentAlive: parentAlive,
            completion: completion,
            failure: failure,
            legacy: legacy,
            superseded: superseded,
            shipItActive: !parentAlive ? cachedProcessSnapshot.shipItActive : false,
            shipItEvent: !parentAlive ? cachedShipItEvent : .none,
            diskBundleVersion: !parentAlive ? cachedDiskVersion : nil,
            targetAppRunning: !parentAlive ? cachedProcessSnapshot.targetAppRunning : false
        )
    }

    func currentStage() -> UpdateStage {
        let now = Date().timeIntervalSince1970 * 1000
        let parentAlive = processAlive(request.parentPID)
        if !parentAlive {
            refreshShipItProbe(now: now)
            state.noteShipItActive(cachedProcessSnapshot.shipItActive, now: now)
        } else {
            state.noteShipItActive(false, now: now)
        }
        let completion = readJSON(UpdateCompletion.self, at: attempt.appendingPathComponent("complete.json"))
        let failure = readJSON(UpdateFailure.self, at: attempt.appendingPathComponent("error.json"))
        if failure != nil { state.noteFailure(now: now) }
        let superseded = isSuperseded()
        let legacy = legacyEvidence(now: now)
        let stage = evaluateStage(
            now: now,
            parentAlive: parentAlive,
            completion: completion,
            failure: failure?.message,
            superseded: superseded,
            legacy: legacy
        )
        if !parentAlive, lastShipItProbeAt != now, stage.requiresFreshShipItProbe {
            refreshShipItProbe(now: now, force: true)
            state.noteShipItActive(cachedProcessSnapshot.shipItActive, now: now)
            return evaluateStage(
                now: now,
                parentAlive: parentAlive,
                completion: completion,
                failure: failure?.message,
                superseded: superseded,
                legacy: legacy
            )
        }
        return stage
    }

    func triggerRelaunch(useWorkspace: Bool) {
        state.noteRelaunchAttempt(now: Date().timeIntervalSince1970 * 1000)
        logOnce("relaunch", event: "update_helper_relaunch_app")
        if useWorkspace {
            NSWorkspace.shared.openApplication(
                at: URL(fileURLWithPath: request.appPath),
                configuration: NSWorkspace.OpenConfiguration(),
                completionHandler: nil
            )
        } else {
            launchAppHeadless(appPath: request.appPath)
        }
    }

    func refresh() {
        let next = currentStage()
        if next == .complete || next == .legacyComplete || next == .abandoned {
            cleanup()
            NSApp.terminate(nil)
            return
        }
        if next == .relaunchApp {
            triggerRelaunch(useWorkspace: true)
            return
        }
        if case .recovery = next, next == displayedStage {
            reopenButton.isHidden = !canReopenManually(parentAlive: processAlive(request.parentPID), shipItActive: cachedProcessSnapshot.shipItActive)
            return
        }
        guard next != displayedStage else { return }
        displayedStage = next
        recovery.arrangedSubviews.forEach { $0.isHidden = false }
        if next.presentsWindow { presentWindow() }
        switch next {
        case .closing:
            title.stringValue = "Closing Orchestrator"
            detail.stringValue = "Preparing to install your update. This window will stay open while Orchestrator restarts."
            recovery.isHidden = true
            spinner.startAnimation(nil)
        case .installing:
            title.stringValue = "Installing and reopening Orchestrator"
            detail.stringValue = "macOS is installing the update. Orchestrator will reopen automatically when it is ready."
            recovery.isHidden = true
            spinner.startAnimation(nil)
        case .slowInstalling:
            logOnce("slowInstalling", event: "update_helper_slow_install")
            window.setContentSize(NSSize(width: 500, height: 240))
            title.stringValue = "Installing Orchestrator update"
            detail.stringValue = "macOS is replacing Orchestrator. Please wait — do not reopen the app until installation finishes."
            recovery.isHidden = true
            spinner.startAnimation(nil)
        case .shipItFailed(let message):
            logOnce("shipItFailed", event: "update_helper_shipit_failed", detail: message)
            window.setContentSize(NSSize(width: 540, height: 320))
            title.stringValue = "Couldn't finish updating Orchestrator"
            detail.stringValue = String(message.prefix(260))
            reopenButton.isHidden = false
            keepWaitingButton.isHidden = true
            downloadButton.isHidden = false
            closeButton.isHidden = false
            recovery.isHidden = false
            spinner.stopAnimation(nil)
        case .recovery(let message):
            logOnce("recovery", event: "update_helper_recovery", detail: message)
            let parentAlive = processAlive(request.parentPID)
            let shipItActive = !parentAlive && cachedProcessSnapshot.shipItActive
            window.setContentSize(NSSize(width: 560, height: 340))
            title.stringValue = "Still waiting for Orchestrator"
            detail.stringValue = String(message.prefix(260))
            reopenButton.isHidden = !canReopenManually(parentAlive: parentAlive, shipItActive: shipItActive)
            keepWaitingButton.isHidden = false
            downloadButton.isHidden = false
            closeButton.isHidden = false
            recovery.isHidden = false
            spinner.stopAnimation(nil)
        case .reopened:
            title.stringValue = "Orchestrator has reopened"
            detail.stringValue = "This version of Orchestrator cannot confirm when its window is ready. You can close this progress window."
            reopenButton.isHidden = true
            keepWaitingButton.isHidden = true
            downloadButton.isHidden = true
            closeButton.isHidden = false
            recovery.isHidden = false
            spinner.stopAnimation(nil)
        case .relaunchApp, .complete, .legacyComplete, .abandoned: break
        }
    }

    @objc func reopenApp() {
        let now = Date().timeIntervalSince1970 * 1000
        refreshShipItProbe(now: now, force: true)
        if !canReopenManually(parentAlive: processAlive(request.parentPID), shipItActive: cachedProcessSnapshot.shipItActive) {
            keepWaiting()
            return
        }
        NSWorkspace.shared.openApplication(
            at: URL(fileURLWithPath: request.appPath),
            configuration: NSWorkspace.OpenConfiguration(),
            completionHandler: nil
        )
        if !processAlive(request.parentPID) { cleanup() }
        NSApp.terminate(nil)
    }
    @objc func keepWaiting() {
        state.keepWaiting(now: Date().timeIntervalSince1970 * 1000)
        refresh()
    }
    @objc func download() {
        NSWorkspace.shared.open(URL(string: "https://github.com/OrchestratorInc/agent-orchestrator/releases/latest")!)
    }
    @objc func closeWindow() { window.performClose(nil) }
    func windowWillClose(_ notification: Notification) {
        if !processAlive(request.parentPID) { cleanup() }
        NSApp.terminate(nil)
    }
    func cleanup() {
        timer?.invalidate()
        // The executable and its data have a dedicated directory. Never touch active.json:
        // a newer attempt may already own that pointer.
        try? FileManager.default.removeItem(at: attempt)
    }
}

let detachedSinceKey = "AO_UPDATE_PROGRESS_SINCE"

// Start a copy of this helper and let this process exit, so the copy is
// orphaned (its parent becomes launchd) before it starts AppKit. macOS files an
// AppKit process under the app that is its parent, so a window shown while AO
// is still our parent would be counted as a running AO, and ShipIt cancels the
// install when AO finally quits. Returns false if the copy could not start.
func detachForWindow(executable: URL, attempt: URL, since: Double) -> Bool {
    var actions: posix_spawn_file_actions_t?
    posix_spawn_file_actions_init(&actions)
    defer { posix_spawn_file_actions_destroy(&actions) }
    // AO stopped reading our stdout after READY; the copy must not write to it.
    posix_spawn_file_actions_addopen(&actions, 1, "/dev/null", O_WRONLY, 0)
    var environment = ProcessInfo.processInfo.environment
    environment[detachedSinceKey] = String(since)
    let argv: [UnsafeMutablePointer<CChar>?] = [strdup(executable.path), strdup(attempt.path), nil]
    let envp: [UnsafeMutablePointer<CChar>?] = environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
    defer { (argv + envp).forEach { free($0) } }
    var pid: pid_t = 0
    return posix_spawn(&pid, executable.path, &actions, nil, argv, envp) == 0
}

// Only a copied helper, outside any .app, may run. Refuse an arbitrary cleanup path.
guard CommandLine.arguments.count == 2 else { exit(2) }
let attempt = URL(fileURLWithPath: CommandLine.arguments[1]).standardizedFileURL
let executable = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL.resolvingSymlinksInPath()
guard attempt == attempt.resolvingSymlinksInPath(),
      attempt.deletingLastPathComponent().lastPathComponent == "update-restart",
      attempt.lastPathComponent.hasPrefix("attempt-"),
      !attempt.pathComponents.contains(where: { $0.hasSuffix(".app") }),
      executable == attempt.appendingPathComponent("ao-update-progress"),
      let request = readJSON(UpdateRequest.self, at: attempt.appendingPathComponent("request.json")), request.valid else { exit(2) }
let controller = ProgressController(attempt: attempt, request: request)
let isDetachedCopy = ProcessInfo.processInfo.environment[detachedSinceKey] != nil
var detachTried = false
// READY is the handshake the parent waits for before it lets Squirrel quit AO.
FileHandle.standardOutput.write(Data("READY\n".utf8))
// Stay a plain process, not an AppKit app, until a stage needs the window.
// macOS files an AppKit process whose parent is AO under AO's own bundle
// identifier (an embedded Info.plist does not change that), and
// Squirrel's ShipIt cancels the install while any app with that identifier is
// running ("App Still Running Error"). Starting NSApplication here made this
// helper cancel the very update it was reporting on (#6911).
while true {
    let next = controller.currentStage()
    if next == .complete || next == .legacyComplete || next == .abandoned {
        controller.cleanup()
        exit(0)
    }
    if next == .relaunchApp {
        controller.triggerRelaunch(useWorkspace: false)
    }
    if next.presentsWindow {
        if getppid() == 1 { break }
        // AO is still our parent (its quit has stalled for three minutes):
        // hand the window to an orphaned copy. If that copy can't start, or
        // this is the copy and its starter hasn't exited yet, stay headless
        // until launchd adopts us rather than start AppKit as AO's child.
        if !isDetachedCopy && !detachTried {
            detachTried = true
            if detachForWindow(executable: executable, attempt: attempt, since: controller.state.waitingSince) { exit(0) }
        }
    }
    Thread.sleep(forTimeInterval: isDetachedCopy ? 0.05 : 0.5)
}
NSApplication.shared.delegate = controller
NSApplication.shared.run()
