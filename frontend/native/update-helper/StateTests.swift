import Foundation

@main
struct StateTests {
    static func main() throws {
        let request = UpdateRequest(version: "1.2.3", appPath: "/Applications/AO.app", parentPID: 123, startedAt: 1000)
        var state = UpdateProgressState(request: request, now: 1000)
        func completion(_ json: String) throws -> UpdateCompletion {
            try JSONDecoder().decode(UpdateCompletion.self, from: Data(json.utf8))
        }
        let valid = try completion("{\"version\":\"1.2.3\",\"appPath\":\"/Applications/AO.app\",\"parentPID\":123,\"startedAt\":1000,\"pid\":456}")
        assert(state.stage(now: 1001, parentAlive: true, completion: nil, failure: nil) == .closing)
        assert(state.stage(now: 1001, parentAlive: false, completion: nil, failure: nil) == .installing)
        // A slow-but-healthy close stays hidden well past the old 30s cutoff.
        assert(state.stage(now: 31_000, parentAlive: true, completion: nil, failure: nil) == .closing)
        assert(state.stage(now: 120_000, parentAlive: false, completion: nil, failure: nil) == .installing)
        // Only a genuinely stuck update surfaces a window: no close after 3 minutes,
        if case .recovery = state.stage(now: 181_000, parentAlive: true, completion: nil, failure: nil) {} else { fatalError("closing deadline") }
        // or no reopen after 3 minutes.
        if case .recovery = state.stage(now: 181_000, parentAlive: false, completion: nil, failure: nil) {} else { fatalError("restart deadline") }
        // The healthy close-and-reopen stages must never present a window; only
        // the stall/failure stages do. This is the seam that the window-hiding
        // fix hangs on, so assert it directly.
        assert(UpdateStage.closing.presentsWindow == false)
        assert(UpdateStage.installing.presentsWindow == false)
        assert(UpdateStage.complete.presentsWindow == false)
        assert(UpdateStage.legacyComplete.presentsWindow == false)
        assert(UpdateStage.recovery("x").presentsWindow == true)
        assert(UpdateStage.reopened.presentsWindow == true)
        assert(UpdateStage.abandoned.presentsWindow == false)
        // A failure while AO is open stays hidden while AO may still be quitting,
        // shows recovery if AO then exits, and ends the helper if AO stays open
        // (AO shows the error, and a lingering helper would cancel the install
        // on AO's next quit).
        var failing = UpdateProgressState(request: request, now: 1000)
        failing.noteFailure(now: 2000)
        failing.noteFailure(now: 5000)
        assert(failing.stage(now: 2001, parentAlive: true, completion: nil, failure: "Failed") == .closing)
        assert(failing.stage(now: 15_000, parentAlive: false, completion: nil, failure: "Failed") == .recovery("Failed"))
        assert(failing.stage(now: 22_000, parentAlive: true, completion: nil, failure: "Failed") == .abandoned)
        assert(failing.stage(now: 181_000, parentAlive: true, completion: nil, failure: "Failed") == .abandoned)
        state.keepWaiting(now: 190_000)
        assert(state.stage(now: 190_001, parentAlive: false, completion: nil, failure: nil) == .installing)
        assert(state.stage(now: 190_001, parentAlive: true, completion: valid, failure: nil) == .closing)
        assert(state.stage(now: 190_001, parentAlive: false, completion: valid, failure: "late error") == .complete)
        assert(state.stage(now: 190_001, parentAlive: false, completion: nil, failure: "Failed") == .recovery("Failed"))
        for field in ["version", "appPath", "parentPID", "startedAt", "pid"] {
            var json: [String: Any] = ["version": "1.2.3", "appPath": "/Applications/AO.app", "parentPID": 123, "startedAt": 1000, "pid": 456]
            json[field] = (field == "version" || field == "appPath") ? "wrong" : (field == "pid" ? 123 : 999)
            let mismatch = try JSONDecoder().decode(UpdateCompletion.self, from: JSONSerialization.data(withJSONObject: json))
            assert(!mismatch.matches(request), "mismatch \(field)")
        }
        let zeroPID = try completion("{\"version\":\"1.2.3\",\"appPath\":\"/Applications/AO.app\",\"parentPID\":123,\"startedAt\":1000,\"pid\":0}")
        assert(!zeroPID.matches(request))
        let legacyMarker = LegacyAppMarker(appPath: request.appPath, version: request.version,
                                           lastReconciledAt: "1970-01-01T00:00:01.000Z", updateRestartProtocol: nil)
        func evidence(marker: LegacyAppMarker? = legacyMarker, pid: Int32? = 456,
                      appPath: String? = request.appPath, finished: Bool = true, visible: Bool = true,
                      version: String? = request.version) -> LegacyLaunchEvidence {
            LegacyLaunchEvidence(marker: marker, pid: pid, appPath: appPath, finishedLaunching: finished, visibleWindow: visible,
                                 bundleVersion: version)
        }
        assert(state.stage(now: 190_001, parentAlive: false, completion: nil, failure: nil, legacy: evidence()) == .legacyComplete)
        assert(state.stage(now: 190_001, parentAlive: false, completion: nil, failure: nil, legacy: evidence(visible: false)) == .reopened)
        assert(state.stage(now: 190_001, parentAlive: true, completion: nil, failure: nil, legacy: evidence()) == .closing)
        for invalid in [evidence(marker: nil), evidence(pid: nil), evidence(pid: request.parentPID), evidence(appPath: "/wrong/AO.app"), evidence(finished: false)] {
            assert(state.stage(now: 190_001, parentAlive: false, completion: nil, failure: nil, legacy: invalid) == .installing)
        }
        let invalidMarkers = [
            LegacyAppMarker(appPath: request.appPath, version: request.version, lastReconciledAt: "1970-01-01T00:00:00.999Z", updateRestartProtocol: nil),
            LegacyAppMarker(appPath: "/wrong/AO.app", version: request.version, lastReconciledAt: legacyMarker.lastReconciledAt, updateRestartProtocol: nil),
            LegacyAppMarker(appPath: request.appPath, version: "9.9.9", lastReconciledAt: legacyMarker.lastReconciledAt, updateRestartProtocol: nil),
            LegacyAppMarker(appPath: request.appPath, version: request.version, lastReconciledAt: legacyMarker.lastReconciledAt, updateRestartProtocol: 1),
            LegacyAppMarker(appPath: request.appPath, version: request.version, lastReconciledAt: legacyMarker.lastReconciledAt, updateRestartProtocol: 2),
            LegacyAppMarker(appPath: request.appPath, version: request.version, lastReconciledAt: "garbage", updateRestartProtocol: nil),
            LegacyAppMarker(appPath: request.appPath, version: request.version, lastReconciledAt: "2999-01-01T00:00:01.000Z", updateRestartProtocol: nil),
        ]
        for marker in invalidMarkers {
            assert(!evidence(marker: marker).launched(request, now: 190_001))
            assert(state.stage(now: 190_001, parentAlive: false, completion: nil, failure: nil, legacy: evidence(marker: marker)) == .installing)
        }
        // Past the budget, a new client back on screen ends the helper quietly
        // even without its acknowledgement; anything less still shows recovery.
        let stalled = UpdateProgressState(request: request, now: 1000)
        assert(stalled.stage(now: 120_000, parentAlive: false, completion: nil, failure: nil, legacy: evidence(marker: nil)) == .installing)
        assert(stalled.stage(now: 181_001, parentAlive: false, completion: nil, failure: nil, legacy: evidence(marker: nil)) == .legacyComplete)
        for stillStuck in [evidence(marker: nil, visible: false), evidence(marker: nil, pid: request.parentPID), evidence(marker: nil, appPath: "/wrong/AO.app"), evidence(marker: nil, finished: false),
                           evidence(marker: nil, version: "1.2.2"), evidence(marker: nil, version: nil)] {
            if case .recovery = stalled.stage(now: 181_001, parentAlive: false, completion: nil, failure: nil, legacy: stillStuck) {} else { fatalError("still stuck") }
        }
        if case .recovery = stalled.stage(now: 181_001, parentAlive: true, completion: nil, failure: nil, legacy: evidence(marker: nil)) {} else { fatalError("parent alive") }

        // New stage presentation and fresh-probe contracts.
        assert(UpdateStage.slowInstalling.presentsWindow == true)
        assert(UpdateStage.relaunchApp.presentsWindow == false)
        assert(UpdateStage.shipItFailed("x").presentsWindow == true)
        assert(UpdateStage.relaunchApp.requiresFreshShipItProbe == true)
        assert(UpdateStage.shipItFailed("x").requiresFreshShipItProbe == true)
        assert(UpdateStage.slowInstalling.requiresFreshShipItProbe == false)
        assert(UpdateStage.installing.requiresFreshShipItProbe == false)

        // ShipIt path classifier matches the app bundle, Caches/<id>.ShipIt/, and moved $TMPDIR/<id>.ShipIt.<rand>/.
        let aoApp = "/Applications/Agent Orchestrator.app"
        let aoBundleID = "dev.agent-orchestrator.desktop"
        assert(isTargetShipItExecutablePath("\(aoApp)/Contents/Frameworks/Squirrel.framework/Resources/ShipIt", appPath: aoApp, bundleID: aoBundleID) == true)
        assert(isTargetShipItExecutablePath("/Users/test/Library/Caches/\(aoBundleID).ShipIt/update.123/Agent Orchestrator.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt", appPath: aoApp, bundleID: aoBundleID) == true)
        assert(isTargetShipItExecutablePath("/private/var/folders/vq/abc/T/\(aoBundleID).ShipIt.yVnjaSCv/Agent Orchestrator.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt", appPath: aoApp, bundleID: aoBundleID) == true)
        assert(isTargetShipItExecutablePath("/Applications/Other.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt", appPath: aoApp, bundleID: aoBundleID) == false)
        assert(isTargetShipItExecutablePath("/private/var/folders/vq/abc/T/com.other.app.ShipIt.yVnjaSCv/Other.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt", appPath: aoApp, bundleID: aoBundleID) == false)
        assert(isTargetShipItExecutablePath("/private/var/folders/vq/abc/T/\(aoBundleID).ShipItOther/ShipIt", appPath: aoApp, bundleID: aoBundleID) == false)
        assert(isTargetShipItExecutablePath("/private/var/folders/vq/abc/T/\(aoBundleID).ShipIt.yVnjaSCv/Agent Orchestrator.app/Contents/MacOS/Agent Orchestrator", appPath: aoApp, bundleID: aoBundleID) == false)
        assert(isTargetShipItExecutablePath("/private/var/folders/vq/abc/T/.ShipIt.yVnjaSCv/ShipIt", appPath: aoApp, bundleID: "") == false)

        // Target app classifier matches only the main app binary, never ShipIt or nested helpers.
        assert(isTargetAppExecutablePath("\(aoApp)/Contents/MacOS/Agent Orchestrator", appPath: aoApp) == true)
        assert(isTargetAppExecutablePath("\(aoApp)/Contents/Frameworks/Squirrel.framework/Resources/ShipIt", appPath: aoApp) == false)
        assert(isTargetAppExecutablePath("\(aoApp)/Contents/Frameworks/Agent Orchestrator Helper.app/Contents/MacOS/Agent Orchestrator Helper", appPath: aoApp) == false)
        assert(isTargetAppExecutablePath("/Applications/Other.app/Contents/MacOS/Other", appPath: aoApp) == false)

        // Lifecycle log scrubber matches lifecycle-log.ts rules (home dir, URLs, credentials, secrets, long quotes, opaque tokens).
        let scrubbed = scrubLifecycleText(
            "Failed at /Users/alice/app from https://example.com/dl?k=1 Bearer secret123 token=\"my secret\" \"12345678901234567890123456789012345678901\" ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
            homeDir: "/Users/alice"
        )
        assert(scrubbed.contains("~/app"))
        assert(!scrubbed.contains("/Users/alice"))
        assert(scrubbed.contains("[url]") && !scrubbed.contains("example.com"))
        assert(scrubbed.contains("[credential]") && !scrubbed.contains("secret123"))
        assert(scrubbed.contains("token=[redacted]") && !scrubbed.contains("my secret"))
        assert(scrubbed.contains("\"[text]\"") && !scrubbed.contains("12345678901234567890"))
        assert(scrubbed.contains("[opaque]") && !scrubbed.contains("ABCDEFGHIJKLMNOPQRSTUVWXYZ"))
        assert(scrubLifecycleText("0.16.3-nightly.202612191743", homeDir: "/Users/alice", limit: 64) == "0.16.3-nightly.202612191743")

        // Manual reopen is allowed only once both parent and ShipIt have exited.
        assert(canReopenManually(parentAlive: false, shipItActive: false) == true)
        assert(canReopenManually(parentAlive: true, shipItActive: false) == false)
        assert(canReopenManually(parentAlive: false, shipItActive: true) == false)
        assert(canReopenManually(parentAlive: true, shipItActive: true) == false)

        // Superseded attempts abandon immediately, while older/same active.json never races startup.
        assert(isSupersededAttempt(active: ActiveAttempt(attempt: "attempt-new", startedAt: 2000), activeRequest: nil, selfAttempt: "attempt-old", selfRequest: request) == true)
        assert(isSupersededAttempt(active: ActiveAttempt(attempt: "attempt-old", startedAt: 500), activeRequest: nil, selfAttempt: "attempt-new", selfRequest: request) == false)
        assert(isSupersededAttempt(active: ActiveAttempt(attempt: "attempt-self", startedAt: 2000), activeRequest: nil, selfAttempt: "attempt-self", selfRequest: request) == false)
        assert(isSupersededAttempt(active: ActiveAttempt(attempt: "../escape", startedAt: 2000), activeRequest: nil, selfAttempt: "attempt-old", selfRequest: request) == false)
        assert(isSupersededAttempt(active: ActiveAttempt(attempt: "attempt-new", startedAt: nil), activeRequest: UpdateRequest(version: "1.2.4", appPath: request.appPath, parentPID: 456, startedAt: 2000), selfAttempt: "attempt-old", selfRequest: request) == true)
        assert(state.stage(now: 1001, parentAlive: true, completion: nil, failure: nil, superseded: true) == .abandoned)
        assert(state.stage(now: 1001, parentAlive: false, completion: nil, failure: nil, superseded: true) == .abandoned)

        // Slow healthy ShipIt copy stays silent under 15s of ShipIt activity and resets across delayed starts/retries.
        var slow = UpdateProgressState(request: request, now: 1000)
        slow.noteShipItActive(false, now: 20_000)
        slow.noteShipItActive(true, now: 20_000)
        assert(slow.stage(now: 34_999, parentAlive: false, completion: nil, failure: nil, shipItActive: true) == .installing)
        assert(slow.stage(now: 35_000, parentAlive: false, completion: nil, failure: nil, shipItActive: true) == .slowInstalling)
        assert(slow.stage(now: 35_000, parentAlive: false, completion: nil, failure: nil, shipItActive: false) == .installing)
        assert(slow.stage(now: 35_000, parentAlive: true, completion: nil, failure: nil, shipItActive: true) == .closing)
        slow.noteShipItActive(false, now: 36_000)
        slow.noteShipItActive(true, now: 40_000)
        assert(slow.stage(now: 54_999, parentAlive: false, completion: nil, failure: nil, shipItActive: true) == .installing)
        assert(slow.stage(now: 55_000, parentAlive: false, completion: nil, failure: nil, shipItActive: true) == .slowInstalling)

        // ShipIt log parser ignores older entries, classifies failures cleanly, and clears on retry/success.
        let utc = TimeZone(secondsFromGMT: 0)!
        let startMs = 1_766_140_114_000.0 // 2025-12-19 10:28:34.000 UTC
        let historicalOnly = "2025-12-18 10:28:34.000 ShipIt[1:1] Installation error: Error Domain=SQRLInstallerErrorDomain Code=-1 \"Failed to copy bundle\"\n"
        assert(parseShipItLog(historicalOnly, sinceMs: startMs, timeZone: utc) == .none)
        let appRunningLog = """
        2025-12-19 10:28:46.000 ShipIt[72:1] Beginning installation
        2025-12-19 10:30:13.000 ShipIt[72:1] Installation cancelled: Error Domain=SQRLInstallerErrorDomain Code=-9 "App Still Running Error"
        """
        if case .cancelledAppRunning = parseShipItLog(appRunningLog, sinceMs: startMs, timeZone: utc) {} else { fatalError("expected cancelledAppRunning") }
        let copyErrorLog = """
        2025-12-19 10:31:19.000 ShipIt[44:1] Beginning installation
        2025-12-19 10:31:24.000 ShipIt[44:1] Installation error: Error Domain=SQRLInstallerErrorDomain Code=-1 "Failed to copy bundle /Users/secret/path"
        """
        if case .failed(_, let reason) = parseShipItLog(copyErrorLog, sinceMs: startMs, timeZone: utc) {
            assert(reason == "The staged update files could not be copied")
            assert(!reason.contains("/Users/secret"))
        } else { fatalError("expected copy error") }
        let retriedLog = copyErrorLog + "\n2025-12-19 10:31:30.000 ShipIt[45:1] Resuming installation attempt 2\n"
        if case .installing = parseShipItLog(retriedLog, sinceMs: startMs, timeZone: utc) {} else { fatalError("expected retry to clear failure") }
        let completedLog = retriedLog + "2025-12-19 10:31:45.000 ShipIt[45:1] Installation completed successfully\n"
        if case .completed = parseShipItLog(completedLog, sinceMs: startMs, timeZone: utc) {} else { fatalError("expected completed") }

        // Terminal ShipIt failure waits 10s grace for retries, surfaces shipItFailed, and does not override an on-disk swap.
        var shipFail = UpdateProgressState(request: request, now: 1000)
        assert(shipFail.stage(now: 14_999, parentAlive: false, completion: nil, failure: nil, shipItActive: false, shipItEvent: .cancelledAppRunning(atMs: 5000), diskBundleVersion: "1.2.2") == .installing)
        assert(shipFail.stage(now: 15_000, parentAlive: false, completion: nil, failure: nil, shipItActive: true, shipItEvent: .cancelledAppRunning(atMs: 5000), diskBundleVersion: "1.2.2") == .installing)
        if case .shipItFailed(let msg) = shipFail.stage(now: 15_000, parentAlive: false, completion: nil, failure: nil, shipItActive: false, shipItEvent: .cancelledAppRunning(atMs: 5000), diskBundleVersion: "1.2.2") {
            assert(msg.contains("another copy of Orchestrator"))
        } else { fatalError("expected shipItFailed") }
        if case .shipItFailed(let msg) = shipFail.stage(now: 15_000, parentAlive: false, completion: nil, failure: nil, shipItActive: false, shipItEvent: .failed(atMs: 5000, reason: "The staged update files could not be copied"), diskBundleVersion: "1.2.2") {
            assert(msg.contains("staged update files"))
        } else { fatalError("expected shipItFailed copy") }
        shipFail.keepWaiting(now: 20_000)
        assert(shipFail.stage(now: 20_001, parentAlive: false, completion: nil, failure: nil, shipItActive: false, shipItEvent: .cancelledAppRunning(atMs: 5000), diskBundleVersion: "1.2.2") == .installing)

        // Relaunch requires a .completed log event + 10s, no ShipIt, no running app, and fires at most once.
        var relaunch = UpdateProgressState(request: request, now: 1000)
        relaunch.noteShipItActive(true, now: 2000)
        assert(relaunch.stage(now: 35_000, parentAlive: false, completion: nil, failure: nil, shipItActive: false, shipItEvent: .none, diskBundleVersion: request.version) == .installing)
        assert(relaunch.stage(now: 35_000, parentAlive: false, completion: nil, failure: nil, shipItActive: false, shipItEvent: .installing(atMs: 5000), diskBundleVersion: request.version) == .installing)
        assert(relaunch.stage(now: 19_999, parentAlive: false, completion: nil, failure: nil, shipItActive: false, shipItEvent: .completed(atMs: 10_000), diskBundleVersion: request.version) == .installing)
        assert(relaunch.stage(now: 20_000, parentAlive: false, completion: nil, failure: nil, shipItActive: true, shipItEvent: .completed(atMs: 10_000), diskBundleVersion: request.version) == .slowInstalling)
        assert(relaunch.stage(now: 20_000, parentAlive: false, completion: nil, failure: nil, shipItActive: false, shipItEvent: .completed(atMs: 10_000), diskBundleVersion: request.version, targetAppRunning: true) == .installing)
        assert(relaunch.stage(now: 20_000, parentAlive: false, completion: nil, failure: nil, legacy: evidence(marker: nil), shipItActive: false, shipItEvent: .completed(atMs: 10_000), diskBundleVersion: request.version) == .installing)
        assert(relaunch.stage(now: 20_000, parentAlive: false, completion: nil, failure: nil, shipItActive: false, shipItEvent: .completed(atMs: 10_000), diskBundleVersion: request.version) == .relaunchApp)
        relaunch.noteRelaunchAttempt(now: 20_000)
        assert(relaunch.stage(now: 35_000, parentAlive: false, completion: nil, failure: nil, shipItActive: false, shipItEvent: .completed(atMs: 10_000), diskBundleVersion: request.version) == .installing)
        print("Update helper state tests passed")
    }
}
