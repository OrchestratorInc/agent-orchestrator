import Foundation

struct UpdateRequest: Codable, Equatable {
    let version: String
    let appPath: String
    let parentPID: Int32
    let startedAt: Double
    var shipItLogPath: String? = nil

    var valid: Bool {
        !version.isEmpty && appPath.hasPrefix("/") && appPath.hasSuffix(".app") &&
        parentPID > 0 && startedAt.isFinite && startedAt > 0
    }
}

struct ActiveAttempt: Decodable, Equatable {
    let attempt: String
    let startedAt: Double?
}

func isSupersededAttempt(
    active: ActiveAttempt?,
    activeRequest: UpdateRequest?,
    selfAttempt: String,
    selfRequest: UpdateRequest
) -> Bool {
    guard let active, active.attempt.hasPrefix("attempt-"), active.attempt != selfAttempt else { return false }
    let activeStartedAt = active.startedAt ?? activeRequest?.startedAt ?? 0
    return activeStartedAt > selfRequest.startedAt
}

enum ShipItLogEvent: Equatable {
    case none
    case installing(atMs: Double)
    case completed(atMs: Double)
    case cancelledAppRunning(atMs: Double)
    case failed(atMs: Double, reason: String)
}

func shortShipItReason(_ message: String) -> String {
    if message.contains("No space left on device") || message.contains("ENOSPC") {
        return "The disk ran out of space while installing the update"
    }
    if message.contains("Permission denied") || message.contains("EACCES") || message.contains("Operation not permitted") {
        return "macOS denied permission to replace Orchestrator"
    }
    if message.contains("Failed to copy bundle") || message.contains("doesn’t exist") || message.contains("doesn't exist") || message.contains("No such file") {
        return "The staged update files could not be copied"
    }
    if message.lowercased().contains("signature") || message.lowercased().contains("code signing") {
        return "The update failed macOS signature verification"
    }
    return "The macOS installer reported an error"
}

func isTargetShipItExecutablePath(_ procPath: String, appPath: String, bundleID: String) -> Bool {
    guard procPath.hasSuffix("/ShipIt") else { return false }
    let appPrefix = appPath.hasSuffix("/") ? appPath : appPath + "/"
    if procPath.hasPrefix(appPrefix) { return true }
    guard !bundleID.isEmpty else { return false }
    let marker = "/\(bundleID).ShipIt"
    guard let range = procPath.range(of: marker), range.upperBound < procPath.endIndex else { return false }
    let nextChar = procPath[range.upperBound]
    // Matches ~/Library/Caches/<id>.ShipIt/... and $TMPDIR/<id>.ShipIt.<rand>/...
    return nextChar == "/" || nextChar == "."
}

func isTargetAppExecutablePath(_ procPath: String, appPath: String) -> Bool {
    let base = appPath.hasSuffix("/") ? String(appPath.dropLast()) : appPath
    return procPath.hasPrefix("\(base)/Contents/MacOS/")
}

private let lifecycleScrubRules: [(NSRegularExpression, String)] = [
    ("[a-z][a-z0-9+.-]*://[^\\s<>\"'`)]+", "[url]"),
    ("\\b(?:bearer|basic)\\s+[^\\s\"']+", "[credential]"),
    ("\\b([A-Za-z_]*(?:token|secret|password|passwd|apikey|api_key|api-key|authorization|cookie|credential)[A-Za-z_]*)([\"']?\\s*[:=]\\s*)(?:\"[^\"\\n]*\"|'[^'\\n]*'|[^\\s\"',;]+)", "$1$2[redacted]"),
    ("([\"'`])[^\"'`\\n]{40,}\\1", "$1[text]$1"),
    ("[A-Za-z0-9+_=-]{32,}", "[opaque]"),
].compactMap { pattern, replacement in
    (try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive])).map { ($0, replacement) }
}

func scrubLifecycleText(_ value: String, homeDir: String, limit: Int = 200) -> String {
    var out = homeDir.count > 1 ? value.replacingOccurrences(of: homeDir, with: "~") : value
    for (regex, replacement) in lifecycleScrubRules {
        let range = NSRange(out.startIndex..<out.endIndex, in: out)
        out = regex.stringByReplacingMatches(in: out, options: [], range: range, withTemplate: replacement)
    }
    guard out.count > limit else { return out }
    return String(out.prefix(limit)) + "…"
}

func canReopenManually(parentAlive: Bool, shipItActive: Bool) -> Bool {
    !parentAlive && !shipItActive
}

private let shipItFormatterLock = NSLock()
private var cachedShipItFormatters: [String: DateFormatter] = [:]

// Unlike TS shipItLogState, waits for !shipItActive + grace instead of settling on "ShipIt quitting" so launchd retries can resume.
func parseShipItLog(_ text: String, sinceMs: Double, timeZone: TimeZone = .current) -> ShipItLogEvent {
    shipItFormatterLock.lock()
    defer { shipItFormatterLock.unlock() }
    let key = timeZone.identifier
    let formatter: DateFormatter
    if let existing = cachedShipItFormatters[key] {
        formatter = existing
    } else {
        let created = DateFormatter()
        created.locale = Locale(identifier: "en_US_POSIX")
        created.timeZone = timeZone
        created.dateFormat = "yyyy-MM-dd HH:mm:ss.SSS"
        cachedShipItFormatters[key] = created
        formatter = created
    }

    var latest: ShipItLogEvent = .none
    let cutoffMs = sinceMs - 2_000
    for rawLine in text.split(whereSeparator: \.isNewline) {
        let line = String(rawLine)
        guard line.count > 32 else { continue }
        let tsEnd = line.index(line.startIndex, offsetBy: 23)
        let afterTs = line[tsEnd...]
        guard afterTs.hasPrefix(" ShipIt["),
              let bracketEnd = afterTs.range(of: "] ") else { continue }
        let tsString = String(line[..<tsEnd])
        guard let date = formatter.date(from: tsString) else { continue }
        let tsMs = date.timeIntervalSince1970 * 1000
        guard tsMs >= cutoffMs else { continue }
        let message = String(afterTs[bracketEnd.upperBound...])
        if message.contains("Beginning installation") || message.contains("Resuming installation") {
            latest = .installing(atMs: tsMs)
        } else if message.contains("Installation completed successfully") {
            latest = .completed(atMs: tsMs)
        } else if message.contains("Installation cancelled:") {
            if message.contains("App Still Running Error") || message.contains("Code=-9") {
                latest = .cancelledAppRunning(atMs: tsMs)
            } else {
                latest = .failed(atMs: tsMs, reason: shortShipItReason(message))
            }
        } else if message.contains("Installation error:") {
            latest = .failed(atMs: tsMs, reason: shortShipItReason(message))
        }
    }
    return latest
}

struct UpdateCompletion: Codable {
    let version: String
    let appPath: String
    let parentPID: Int32
    let startedAt: Double
    let pid: Int32

    func matches(_ request: UpdateRequest) -> Bool {
        version == request.version && appPath == request.appPath &&
        parentPID == request.parentPID && startedAt == request.startedAt &&
        pid > 0 && pid != request.parentPID
    }
}

struct UpdateFailure: Codable { let message: String }

struct LegacyAppMarker: Decodable {
    let appPath: String
    let version: String
    let lastReconciledAt: String
    let updateRestartProtocol: Int?

    func matchesLegacyLaunch(_ request: UpdateRequest, now: Double) -> Bool {
        // Only old clients lack the explicit acknowledgement capability. Never weaken
        // readiness for new clients, even if their window appears before their shell.
        guard updateRestartProtocol == nil, appPath == request.appPath, version == request.version else { return false }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var date = formatter.date(from: lastReconciledAt)
        if date == nil {
            formatter.formatOptions = [.withInternetDateTime]
            date = formatter.date(from: lastReconciledAt)
        }
        guard let date else { return false }
        let timestamp = date.timeIntervalSince1970 * 1000
        return timestamp >= request.startedAt && timestamp <= now
    }
}

struct LegacyLaunchEvidence {
    let marker: LegacyAppMarker?
    let pid: Int32?
    let appPath: String?
    let finishedLaunching: Bool
    let visibleWindow: Bool
    // CFBundleShortVersionString of the running bundle, as installed on disk.
    var bundleVersion: String? = nil

    func launched(_ request: UpdateRequest, now: Double) -> Bool {
        guard let marker, marker.matchesLegacyLaunch(request, now: now) else { return false }
        return reopened(request)
    }

    // A different, finished-launching process is running from the app path.
    func reopened(_ request: UpdateRequest) -> Bool {
        guard let pid, pid > 0, pid != request.parentPID,
              appPath == request.appPath, finishedLaunching else { return false }
        return true
    }
}

enum UpdateStage: Equatable {
    case closing
    case installing
    case slowInstalling
    case relaunchApp
    case shipItFailed(String)
    case recovery(String)
    case complete
    case reopened
    case legacyComplete
    // The install failed and AO stayed open. AO's own update dialog shows the
    // error, so the helper cleans up and exits instead of lingering with a
    // window that AO's next quit would count as a running AO (#6911).
    case abandoned

    // Whether this stage should bring the helper window on screen. Normal fast
    // close-and-reopen stays silent; slow ShipIt copies (>15s while orphaned)
    // and stall/failure stages surface a window.
    var presentsWindow: Bool {
        switch self {
        case .closing, .installing, .relaunchApp, .complete, .legacyComplete, .abandoned:
            return false
        case .slowInstalling, .shipItFailed, .recovery, .reopened:
            return true
        }
    }

    var requiresFreshShipItProbe: Bool {
        switch self {
        case .relaunchApp, .shipItFailed:
            return true
        case .closing, .installing, .slowInstalling, .recovery, .complete, .reopened, .legacyComplete, .abandoned:
            return false
        }
    }
}

let failureGraceMs: Double = 20_000
// How long a normal close-and-reopen may take before the helper shows recovery.
let stallBudgetMs: Double = 180_000
let slowInstallNoticeMs: Double = 15_000
let shipItFailureGraceMs: Double = 10_000
let relaunchAfterSwapMs: Double = 10_000

struct UpdateProgressState {
    let request: UpdateRequest
    private(set) var waitingSince: Double
    // When a failure was first seen while AO was still running.
    private(set) var failureSeenAt: Double?
    private(set) var shipItActiveSince: Double?
    private(set) var relaunchAttemptedAt: Double?

    init(request: UpdateRequest, now: Double) {
        self.request = request
        waitingSince = now
    }

    mutating func keepWaiting(now: Double) {
        waitingSince = now
        if shipItActiveSince != nil { shipItActiveSince = now }
    }
    mutating func noteFailure(now: Double) { if failureSeenAt == nil { failureSeenAt = now } }
    mutating func noteShipItActive(_ active: Bool, now: Double) {
        if active {
            if shipItActiveSince == nil { shipItActiveSince = now }
        } else {
            shipItActiveSince = nil
        }
    }
    mutating func noteRelaunchAttempt(now: Double) { if relaunchAttemptedAt == nil { relaunchAttemptedAt = now } }

    func stage(
        now: Double,
        parentAlive: Bool,
        completion: UpdateCompletion?,
        failure: String?,
        legacy: LegacyLaunchEvidence? = nil,
        superseded: Bool = false,
        shipItActive: Bool = false,
        shipItEvent: ShipItLogEvent = .none,
        diskBundleVersion: String? = nil,
        targetAppRunning: Bool = false
    ) -> UpdateStage {
        if superseded { return .abandoned }
        // A stale or unrelated acknowledgement never dismisses the only visible UI.
        if !parentAlive, let completion, completion.matches(request) { return .complete }
        if !parentAlive, let legacy, legacy.launched(request, now: now) {
            return legacy.visibleWindow ? .legacyComplete : .reopened
        }
        if let failure, !failure.isEmpty {
            guard parentAlive else { return .recovery(failure) }
            // AO may already be quitting when the failure lands (Squirrel can
            // fail after quitAndInstall). It exits within its 15 s shutdown
            // deadline, and then the recovery window is the only UI left.
            // Only an AO still open after that keeps its own error dialog.
            return now - (failureSeenAt ?? now) < failureGraceMs ? .closing : .abandoned
        }
        if !parentAlive, !shipItActive, diskBundleVersion == request.version,
           relaunchAttemptedAt == nil, !targetAppRunning, legacy?.reopened(request) != true,
           case .completed(let atMs) = shipItEvent, now - atMs >= relaunchAfterSwapMs {
            return .relaunchApp
        }
        if !parentAlive, !shipItActive, diskBundleVersion != request.version {
            switch shipItEvent {
            case .cancelledAppRunning(let atMs) where now - atMs >= shipItFailureGraceMs && atMs >= waitingSince - 2_000:
                return .shipItFailed("The macOS installer stopped because another copy of Orchestrator was running. Quit all copies of Orchestrator, then reopen and retry the update.")
            case .failed(let atMs, let reason) where now - atMs >= shipItFailureGraceMs && atMs >= waitingSince - 2_000:
                return .shipItFailed("\(reason). Reopen Orchestrator to retry, or download the latest app.")
            default:
                break
            }
        }
        if now - waitingSince < stallBudgetMs {
            if !parentAlive, shipItActive,
               let activeSince = shipItActiveSince, now - activeSince >= slowInstallNoticeMs {
                return .slowInstalling
            }
            return parentAlive ? .closing : .installing
        }
        // The updated Orchestrator is back on screen, so there is nothing left to
        // report even if its acknowledgement never arrived. Exit quietly instead
        // of showing "not reopened yet" over the app the user is looking at. An
        // old build reopened after a failed install keeps the recovery window.
        if !parentAlive, let legacy, legacy.reopened(request), legacy.visibleWindow,
           legacy.bundleVersion == request.version { return .legacyComplete }
        return .recovery(parentAlive
            ? "Orchestrator is taking longer than expected to close. The update will continue when Orchestrator has closed."
            : "Orchestrator has not reopened yet. The installer may still be working. You can keep waiting or download the latest app.")
    }
}
