import AVFoundation
import Foundation
import Speech

// Streams one dictation as JSON lines on stdout. "stop" on stdin (or EOF)
// ends the audio and waits for the final transcript; "cancel" exits at once.
// With --authorize it only asks macOS for the speech and microphone access
// dictation needs, reports the answer as one "authorization" line, and exits.

let output = DispatchQueue(label: "ao.dictation.output")

/// The value after `name` on the command line, if given.
func argument(_ name: String) -> String? {
	guard let index = CommandLine.arguments.firstIndex(of: name), CommandLine.arguments.indices.contains(index + 1) else { return nil }
	return CommandLine.arguments[index + 1]
}

/// A forced recognition language, or nil to follow the system.
let forcedLanguage = argument("--language")
let locale = forcedLanguage.map { Locale(identifier: $0) } ?? Locale.current

/// macOS names locales with underscores (`de_DE`); the setting uses tags (`de-DE`).
func sameLocale(_ candidate: Locale) -> Bool {
	candidate.identifier.replacingOccurrences(of: "_", with: "-").caseInsensitiveCompare(locale.identifier) == .orderedSame
}

// Serialized on the output queue: the meter's levels come from the real-time
// audio thread, which must not do this work.
func emit(_ event: [String: Any]) {
	output.async {
		guard let data = try? JSONSerialization.data(withJSONObject: event) else { return }
		FileHandle.standardOutput.write(data)
		FileHandle.standardOutput.write(Data([0x0A]))
	}
}

func finish(_ event: [String: Any], code: Int32) -> Never {
	emit(event)
	output.sync {}
	exit(code)
}

func fail(_ message: String) -> Never {
	finish(["type": "error", "message": message], code: 1)
}

// Loudness of one render cycle of the first channel, mapped from -60...-10 dBFS onto 0...1.
func level(_ samples: UnsafePointer<Float>, count: Int) -> Double {
	var sum: Float = 0
	for index in 0..<count { sum += samples[index] * samples[index] }
	let decibels = 20 * log10(max(sqrt(sum / Float(count)), 1e-6))
	return (Double(min(max((decibels + 60) / 50, 0), 1)) * 1000).rounded() / 1000
}

final class Dictation {
	private let engine = AVAudioEngine()
	private let request = SFSpeechAudioBufferRecognitionRequest()
	private var task: SFSpeechRecognitionTask?
	private var text = ""
	/** What was heard, one utterance per pause. `end` is the audio time an ended utterance ran to. */
	private var utterances: [(text: String, end: TimeInterval?)] = []
	private var stopping = false

	func start() {
		if let forcedLanguage, !SFSpeechRecognizer.supportedLocales().contains(where: sameLocale) {
			fail("macOS speech recognition does not support \(forcedLanguage). Choose another language or leave it automatic.")
		}
		guard let recognizer = SFSpeechRecognizer(locale: locale) ?? SFSpeechRecognizer(), recognizer.isAvailable else {
			fail(forcedLanguage.map { "Speech recognition is not available for \($0)." } ?? "Speech recognition is not available for your language.")
		}
		request.shouldReportPartialResults = true
		if #available(macOS 13, *) { request.addsPunctuation = true }
		if recognizer.supportsOnDeviceRecognition {
			request.requiresOnDeviceRecognition = true
		} else if CommandLine.arguments.contains("--on-device-only") {
			fail("On-device speech recognition is unavailable for this language. Choose a downloaded model in Settings → Dictation.")
		}

		let input = engine.inputNode
		let format = input.outputFormat(forBus: 0)
		guard format.sampleRate > 0, format.channelCount > 0 else { fail("No microphone found.") }
		let request = self.request
		input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, _ in
			request.append(buffer)
		}
		// The tap hands over about 100 ms at a time, too late for the meter. A sink
		// node runs every render cycle, so levels leave within a few milliseconds.
		let sink = AVAudioSinkNode { _, frameCount, audio in
			let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: audio))
			guard frameCount > 0, let samples = buffers.first?.mData?.assumingMemoryBound(to: Float.self) else { return noErr }
			emit(["type": "levels", "values": [level(samples, count: Int(frameCount))]])
			return noErr
		}
		engine.attach(sink)
		engine.connect(input, to: sink, format: format)

		task = recognizer.recognitionTask(with: request) { [weak self] result, error in
			DispatchQueue.main.async {
				guard let self else { return }
				if let result {
					self.hear(result)
					if result.isFinal { finish(["type": "end", "text": self.text], code: 0) }
					emit(["type": "text", "text": self.text])
				} else if error != nil {
					// Stopping with no speech also ends here; keep whatever was heard.
					if self.stopping { finish(["type": "end", "text": self.text], code: 0) }
					fail(error?.localizedDescription ?? "Dictation stopped.")
				}
			}
		}

		engine.prepare()
		do { try engine.start() } catch { fail("Could not start the microphone.") }
		emit(["type": "listening"])
	}

	// The recognizer reports one utterance at a time: partial results while it
	// hears words (their timestamps are all zero), then, at a pause, the ended
	// utterance with real audio timestamps. The next partial starts a new
	// utterance. An ended utterance can come back revised (the final result on
	// stop often does); its words start inside that utterance's audio, so it
	// replaces the utterance instead of adding a copy.
	private func hear(_ result: SFSpeechRecognitionResult) {
		let heard = result.bestTranscription.formattedString
		let segments = result.bestTranscription.segments
		let ended = result.speechRecognitionMetadata != nil || result.isFinal
		let end = segments.last.map { $0.timestamp + $0.duration }
		let index: Int?
		if ended, let start = segments.first?.timestamp {
			// The ended utterance whose audio this result starts in, else the open one.
			index = utterances.lastIndex { $0.end.map { start < $0 - 0.05 } ?? true }
		} else {
			index = utterances.isEmpty || utterances[utterances.count - 1].end != nil ? nil : utterances.count - 1
		}
		if heard.isEmpty {
			if let index, utterances[index].end == nil { utterances.remove(at: index) }
		} else if let index {
			utterances[index] = (heard, ended ? end : nil)
			// Anything heard after a revised utterance was part of it.
			utterances.removeSubrange((index + 1)...)
		} else {
			utterances.append((heard, ended ? end : nil))
		}
		text = utterances.map(\.text).joined(separator: " ")
	}

	func stop() {
		guard !stopping else { return }
		stopping = true
		// Stopped before access was granted and listening began: nothing to finish.
		guard task != nil else { finish(["type": "end", "text": ""], code: 0) }
		emit(["type": "finishing"])
		engine.stop()
		engine.inputNode.removeTap(onBus: 0)
		request.endAudio()
		DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
			finish(["type": "end", "text": self?.text ?? ""], code: 0)
		}
	}
}

/// TinyASR runs in a separate, user-installed program (`ao-tinyasr`): this
/// helper only captures 16 kHz mono audio, pipes it to that program's stdin,
/// and applies the recognition events it streams back. No TinyASR (GPL-3.0)
/// code is linked into or shipped with Orchestrator (Apache-2.0); the runner
/// is an external component the user builds and installs, found via
/// `--tinyasr-bin`, the AO_TINYASR_BIN environment variable, in that order.
/// See tinyasr-runner/README.md.
///
/// Threading: the runner's stdout is read on a reader thread, which enqueues
/// event applies on `decodeQueue` (serial, so applies stay in stream order).
/// `stop()` closes stdin from a detached thread, waits for the reader to
/// drain (reader completion happens-before the finish block is enqueued, so
/// the runner's finish events apply before the final text is read), then
/// syncs onto `decodeQueue` to emit the end — the finish events the in-process
/// implementation applied synchronously are therefore never lost. PCM writes
/// to the runner are non-blocking POSIX writes: a hung runner drops audio
/// chunks (the backlog bound drops them anyway) instead of wedging the queue.
final class TinyASRDictation {
	private let engine = AVAudioEngine()
	private let packDir: String
	private let explicitRunner: String?
	private let decodeQueue = DispatchQueue(label: "ao.tinyasr.decode", qos: .userInitiated)
	private let queueLock = NSLock()
	private var process: Process?
	private var runnerInput: FileHandle?
	private var runnerFD: Int32 = -1
	private var readerDone: DispatchSemaphore?
	private var readyArrived = false
	private var readyError: String?
	private var launching = false
	private var listening = false
	private var stopping = false
	private var runnerLost = false
	private var committed: [WordPiece] = []
	private var openWords: [WordPiece] = []
	private var tailWords: [WordPiece] = []
	private var lastEmitted = ""
	private var queuedSamples = 0
	private var capturedSamples = 0

	private struct WordPiece {
		let text: String
		let join: Bool
	}

	init(packDir: String, runnerPath: String?) {
		self.packDir = packDir
		self.explicitRunner = runnerPath
	}

	/// The installed runner's path, or nil when none is installed. The
	/// explicit path (from the app, which knows the data directory) and the
	/// environment override must be absolute executable files.
	static func resolvedRunner(_ explicit: String?) -> String? {
		var candidates: [String] = []
		if let explicit, !explicit.isEmpty { candidates.append(explicit) }
		if let env = getenv("AO_TINYASR_BIN"), !String(cString: env).isEmpty {
			candidates.append(String(cString: env))
		}
		return candidates.first {
			($0 as NSString).isAbsolutePath && FileManager.default.isExecutableFile(atPath: $0)
		}
	}

	static func missingRunnerMessage() -> String {
		"TinyASR runner is not installed. Install the separate ao-tinyasr program (see Settings → Dictation), or set AO_TINYASR_BIN to its path."
	}

	/// Terminates a runner that ignores SIGTERM: wait briefly for its reader
	/// to reach EOF, then SIGKILL, so a timeout here never orphans it.
	private static func terminateEscalating(_ proc: Process?, readerDone done: DispatchSemaphore?) {
		guard let proc, proc.isRunning else { return }
		proc.terminate()
		if done?.wait(timeout: .now() + 5) != .timedOut {
			return
		}
		// A terminated process reports pid -1/0, and kill(0/-1) would signal
		// far more than the runner: only a live pid may be SIGKILLed.
		let pid = proc.processIdentifier
		if pid > 0 {
			Darwin.kill(pid, SIGKILL)
		}
		_ = done?.wait(timeout: .now() + 5)
	}

	/// `--tinyasr-check`: loads the model in the runner and reports whether it
	/// answers ready. Returns an error message, or nil when ready.
	static func runCheck(packDir: String, runnerPath: String?) -> String? {
		guard let runner = resolvedRunner(runnerPath) else { return missingRunnerMessage() }
		let proc = Process()
		proc.executableURL = URL(fileURLWithPath: runner)
		proc.arguments = [packDir, "--check"]
		let stdout = Pipe()
		proc.standardOutput = stdout
		proc.standardError = FileHandle.standardError
		let answered = DispatchSemaphore(value: 0)
		let done = DispatchSemaphore(value: 0)
		var outcome: String?
		let lock = NSLock()
		let thread = Thread {
			var buffer = Data()
			while let data = try? stdout.fileHandleForReading.read(upToCount: 4096), !data.isEmpty {
				buffer.append(data)
				while let newline = buffer.firstIndex(of: 0x0A) {
					let line = String(data: buffer.prefix(upTo: newline), encoding: .utf8) ?? ""
					buffer.removeSubrange(...newline)
					guard let parsed = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
						let type = parsed["type"] as? String
					else { continue }
					lock.lock()
					outcome = type == "ready" ? nil : (parsed["message"] as? String) ?? "TinyASR runner failed to load the model."
					lock.unlock()
					answered.signal()
					return
				}
			}
			lock.lock()
			if outcome == nil { outcome = "TinyASR runner exited without answering." }
			lock.unlock()
			done.signal()
			answered.signal()
		}
		do {
			try proc.run()
		} catch {
			return "TinyASR runner could not start: \(error.localizedDescription)"
		}
		thread.start()
		if answered.wait(timeout: .now() + 60) == .timedOut {
			terminateEscalating(proc, readerDone: done)
			return "TinyASR runner timed out loading the model."
		}
		terminateEscalating(proc, readerDone: done)
		lock.lock()
		defer { lock.unlock() }
		return outcome
	}

	/// Launches the runner and waits for its ready line, so a missing or
	/// broken runner fails before "listening" (the app then falls back to
	/// Apple dictation). The ready line is only printed once the runner has
	/// created its recognition session, so session-start failures also land
	/// here. Runs on `decodeQueue`; returns an error message, or nil.
	private func launchRunner(_ runner: String) -> String? {
		let proc = Process()
		proc.executableURL = URL(fileURLWithPath: runner)
		proc.arguments = [packDir]
		let stdin = Pipe()
		let stdout = Pipe()
		proc.standardInput = stdin
		proc.standardOutput = stdout
		proc.standardError = FileHandle.standardError
		let ready = DispatchSemaphore(value: 0)
		let done = DispatchSemaphore(value: 0)
		proc.terminationHandler = { [weak self] _ in
			done.signal()
			guard let self else { return }
			self.decodeQueue.async { [weak self] in
				guard let self else { return }
				self.queueLock.lock()
				let unexpected = !self.stopping
				if unexpected { self.runnerLost = true }
				let isListening = self.listening
				self.queueLock.unlock()
				if unexpected, isListening {
					fail("TinyASR runner exited unexpectedly.")
				}
			}
		}
		let thread = Thread { [weak self] in
			guard let self else {
				done.signal()
				return
			}
			var buffer = Data()
			while let data = try? stdout.fileHandleForReading.read(upToCount: 16384), !data.isEmpty {
				buffer.append(data)
				while let newline = buffer.firstIndex(of: 0x0A) {
					let line = String(data: buffer.prefix(upTo: newline), encoding: .utf8) ?? ""
					buffer.removeSubrange(...newline)
					if line.hasPrefix("[") {
						self.decodeQueue.async { [weak self] in
							guard let self else { return }
							self.queueLock.lock()
							let stopping = self.stopping
							self.queueLock.unlock()
							self.apply(eventsJSON: line, emitPreview: !stopping)
						}
						continue
					}
					guard let parsed = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
						let type = parsed["type"] as? String
					else { continue }
					if type == "ready" {
						self.queueLock.lock()
						self.readyArrived = true
						self.queueLock.unlock()
						ready.signal()
					} else if type == "error" {
						let message = (parsed["message"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "TinyASR runner failed."
						self.queueLock.lock()
						let arrived = self.readyArrived
						let stopping = self.stopping
						if !arrived, self.readyError == nil { self.readyError = message }
						self.queueLock.unlock()
						ready.signal()
						if arrived, !stopping {
							fail(message)
						}
					}
				}
			}
			self.queueLock.lock()
			if !self.readyArrived, self.readyError == nil {
				self.readyError = "TinyASR runner exited without answering."
			}
			self.queueLock.unlock()
			ready.signal()
			done.signal()
		}
		do {
			try proc.run()
		} catch {
			return "TinyASR runner could not start: \(error.localizedDescription)"
		}
		// Non-blocking stdin: a runner that stops reading drops chunks (the
		// backlog bound drops them anyway) instead of wedging `decodeQueue`.
		let writeFD = stdin.fileHandleForWriting.fileDescriptor
		let flags = fcntl(writeFD, F_GETFL, 0)
		if flags >= 0 {
			_ = fcntl(writeFD, F_SETFL, flags | O_NONBLOCK)
		}
		queueLock.lock()
		process = proc
		runnerInput = stdin.fileHandleForWriting
		runnerFD = writeFD
		readerDone = done
		queueLock.unlock()
		thread.start()
		if ready.wait(timeout: .now() + 60) == .timedOut {
			Self.terminateEscalating(proc, readerDone: done)
			return "TinyASR runner timed out loading the model."
		}
		queueLock.lock()
		defer { queueLock.unlock() }
		return readyError
	}

	func start() {
		guard let runner = Self.resolvedRunner(explicitRunner) else { fail(Self.missingRunnerMessage()) }
		queueLock.lock()
		launching = true
		queueLock.unlock()
		// Load off the main queue: a stop arriving during the load must be
		// able to run (it marks `stopping`; the completion below honours it
		// instead of starting capture nobody asked for anymore).
		decodeQueue.async { [weak self] in
			guard let self else { return }
			let message = self.launchRunner(runner)
			DispatchQueue.main.async { [weak self] in
				guard let self else { return }
				self.queueLock.lock()
				let stopRequested = self.stopping
				self.queueLock.unlock()
				if stopRequested {
					self.finishAfterStopDuringLaunch()
					return
				}
				if let message {
					fail(message)
				}
				self.queueLock.lock()
				self.launching = false
				self.queueLock.unlock()
				self.beginCapture()
			}
		}
	}

	/// A stop arrived while the runner was loading: kill it and end empty,
	/// exactly as a stop before listening always has.
	private func finishAfterStopDuringLaunch() {
		queueLock.lock()
		let proc = process
		let done = readerDone
		let input = runnerInput
		launching = false
		queueLock.unlock()
		try? input?.close()
		Self.terminateEscalating(proc, readerDone: done)
		finish(["type": "end", "text": ""], code: 0)
	}

	private func beginCapture() {
		let input = engine.inputNode
		let format = input.outputFormat(forBus: 0)
		guard format.sampleRate > 0, format.channelCount > 0 else { fail("No microphone found.") }
		let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)!
		guard let converter = AVAudioConverter(from: format, to: target) else { fail("Could not start the microphone.") }
		input.installTap(onBus: 0, bufferSize: 4096, format: format) { [weak self] buffer, _ in
			guard let self else { return }
			var fed = false
			var convertError: NSError?
			let capacity = AVAudioFrameCount(max(1, Double(buffer.frameLength) * 16000 / format.sampleRate)) + 1
			guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
			converter.convert(to: out, error: &convertError) { _, status in
				if fed {
					status.pointee = .noDataNow
					return nil
				}
				fed = true
				status.pointee = .haveData
				return buffer
			}
			guard convertError == nil, let channel = out.floatChannelData?.pointee, out.frameLength > 0 else { return }
			let samples = Array(UnsafeBufferPointer(start: channel, count: Int(out.frameLength)))
			self.queueLock.lock()
			self.capturedSamples += samples.count
			let reachedLimit = self.capturedSamples >= 4_800_000 && !self.stopping
			let backlog = self.queuedSamples
			if backlog <= 160_000 { self.queuedSamples += samples.count }
			self.queueLock.unlock()
			if reachedLimit {
				DispatchQueue.main.async { self.stop() }
				return
			}
			guard backlog <= 160_000 else { return }
			// 16 kHz mono Int16 little-endian PCM, the runner's stdin format.
			var pcm = [Int16]()
			pcm.reserveCapacity(samples.count)
			for sample in samples {
				let clamped = max(-1.0, min(1.0, Double(sample)))
				pcm.append(Int16(clamped * 32767.0))
			}
			self.decodeQueue.async { [weak self] in
				guard let self else { return }
				self.queueLock.lock()
				self.queuedSamples -= samples.count
				let lost = self.runnerLost
				let stopping = self.stopping
				let fd = self.runnerFD
				self.queueLock.unlock()
				// `stopping` also covers the fd being closed by stop() before
				// this queued write runs; a reused fd must never receive PCM.
				guard !lost, !stopping, fd >= 0 else { return }
				// Non-blocking write: on EAGAIN the rest of this chunk is
				// dropped, like the backlog bound above drops whole chunks.
				// Never split an Int16 sample: a partial write is rounded
				// down to whole samples so the PCM stream stays aligned.
				var written = 0
				let total = pcm.count * MemoryLayout<Int16>.size
				while written < total {
					// Keep every request sample-aligned: round down to whole
					// samples, or spend one byte completing a split sample.
					let count = written % 2 == 0 ? (total - written) & ~1 : 1
					if count <= 0 { break }
					let n = pcm.withUnsafeBytes { raw in
						Darwin.write(fd, raw.baseAddress!.advanced(by: written), count)
					}
					if n <= 0 { break }
					written += n
				}
			}
		}
		let sink = AVAudioSinkNode { _, frameCount, audio in
			let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: audio))
			guard frameCount > 0, let samples = buffers.first?.mData?.assumingMemoryBound(to: Float.self) else { return noErr }
			emit(["type": "levels", "values": [level(samples, count: Int(frameCount))]])
			return noErr
		}
		engine.attach(sink)
		engine.connect(input, to: sink, format: format)
		engine.prepare()
		do { try engine.start() } catch { fail("Could not start the microphone.") }
		queueLock.lock()
		listening = true
		let lostDuringStart = runnerLost
		queueLock.unlock()
		if lostDuringStart {
			fail("TinyASR runner exited unexpectedly.")
		}
		emit(["type": "listening"])
	}

	func stop() {
		queueLock.lock()
		guard !stopping else {
			queueLock.unlock()
			return
		}
		stopping = true
		let isListening = listening
		let isLaunching = launching
		let proc = process
		let done = readerDone
		let input = runnerInput
		queueLock.unlock()
		if isLaunching, !isListening {
			// The launch completion on the main queue finishes the run; just
			// make the runner die so its ready wait unblocks now.
			proc?.terminate()
			return
		}
		guard isListening else {
			try? input?.close()
			Self.terminateEscalating(proc, readerDone: done)
			finish(["type": "end", "text": ""], code: 0)
		}
		emit(["type": "finishing"])
		engine.stop()
		engine.inputNode.removeTap(onBus: 0)
		// Off `decodeQueue`: waiting there for the reader while the reader
		// enqueues applies on the same queue would deadlock. The reader
		// signals completion only after enqueueing every line it read, so
		// the sync below runs after the finish events have applied.
		Thread.detachNewThread { [weak self] in
			guard let self else { return }
			try? input?.close()
			_ = done?.wait(timeout: .now() + 30)
			Self.terminateEscalating(proc, readerDone: done)
			self.decodeQueue.sync { [weak self] in
				guard let self else { return }
				var text = Self.joined(committed + openWords + tailWords)
				if text.isEmpty { text = lastEmitted }
				finish(["type": "end", "text": text], code: 0)
			}
		}
	}

	private func apply(eventsJSON: String, emitPreview: Bool = true) {
		guard let data = eventsJSON.data(using: .utf8),
			let raw = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]]
		else { return }
		var changed = false
		for event in raw {
			switch event["type"] as? String {
			case "commit":
				committed.append(contentsOf: Self.wordPieces(event["words"]))
				openWords = []
				tailWords = []
				changed = true
			case "replace":
				committed = Self.wordPieces(event["words"])
				openWords = []
				tailWords = []
				changed = true
			case "partial":
				openWords = Self.wordPieces(event["open"])
				tailWords = Self.wordPieces(event["tail"])
				changed = true
			default:
				break
			}
		}
		guard changed, emitPreview else { return }
		let text = partial.isEmpty ? Self.joined(committed) : partial
		if text != lastEmitted {
			lastEmitted = text
			emit(["type": "text", "text": text])
		}
	}

	private static func wordPieces(_ value: Any?) -> [WordPiece] {
		guard let pieces = value as? [[String: Any]] else { return [] }
		return pieces.compactMap { piece in
			guard let text = piece["text"] as? String else { return nil }
			return WordPiece(text: text, join: piece["join"] as? Bool ?? false)
		}
	}

	private static func joined(_ words: [WordPiece]) -> String {
		var text = ""
		for word in words {
			if word.text == "\n" || word.text == "\n\n" || word.join || text.isEmpty || text.hasSuffix("\n") {
				text += word.text
			} else {
				text += " " + word.text
			}
		}
		return text.trimmingCharacters(in: .whitespacesAndNewlines)
	}
}

// macOS asks the responsible process (the app or terminal that launched AO)
// for speech and microphone access, and kills the helper when that process
// has no usage strings. Relaunch once so the helper is responsible for itself
// and macOS reads the usage strings embedded in this binary.
@_silgen_name("responsibility_spawnattrs_setdisclaim")
func responsibility_spawnattrs_setdisclaim(_ attrs: UnsafeMutablePointer<posix_spawnattr_t?>, _ disclaim: Int32) -> Int32

var disclaimedChild: pid_t = 0

if getenv("AO_DICTATION_DISCLAIMED") == nil, let executable = Bundle.main.executablePath {
	setenv("AO_DICTATION_DISCLAIMED", "1", 1)
	var attrs: posix_spawnattr_t?
	posix_spawnattr_init(&attrs)
	_ = responsibility_spawnattrs_setdisclaim(&attrs, 1)
	// Arguments such as --authorize must survive the relaunch.
	let argv: [UnsafeMutablePointer<CChar>?] = [strdup(executable)] + CommandLine.arguments.dropFirst().map { strdup($0) } + [nil]
	if posix_spawn(&disclaimedChild, executable, nil, &attrs, argv, environ) == 0 {
		signal(SIGTERM) { _ in
			kill(disclaimedChild, SIGTERM)
			_exit(0)
		}
		var status: Int32 = 0
		waitpid(disclaimedChild, &status, 0)
		exit((status & 0x7f) == 0 ? (status >> 8) & 0xff : 1)
	}
}

let dictation = Dictation()

/// Asks macOS for speech recognition, then microphone access. Each prompt only
/// appears while its answer is still undecided, so once both are granted this
/// returns at once. `nil` means both were granted.
func requestAccess(_ completion: @escaping (String?) -> Void) {
	SFSpeechRecognizer.requestAuthorization { status in
		guard status == .authorized else {
			completion("Allow Speech Recognition for Orchestrator in System Settings > Privacy & Security.")
			return
		}
		AVCaptureDevice.requestAccess(for: .audio) { granted in
			completion(granted ? nil : "Allow Microphone access for Orchestrator in System Settings > Privacy & Security.")
		}
	}
}

let tinyasrCheckIndex = CommandLine.arguments.firstIndex(of: "--tinyasr-check")
let tinyasrIndex = CommandLine.arguments.firstIndex(of: "--tinyasr")
let tinyasrBinIndex = CommandLine.arguments.firstIndex(of: "--tinyasr-bin")
let tinyasrRunnerArg: String? = tinyasrBinIndex.flatMap { index in
	index + 1 < CommandLine.arguments.count ? CommandLine.arguments[index + 1] : nil
}

if let checkIndex = tinyasrCheckIndex, checkIndex + 1 < CommandLine.arguments.count {
	if let message = TinyASRDictation.runCheck(
		packDir: CommandLine.arguments[checkIndex + 1],
		runnerPath: tinyasrRunnerArg
	) {
		finish(["type": "error", "message": message], code: 1)
	}
	finish(["type": "ready"], code: 0)
} else if let tinyIndex = tinyasrIndex, tinyIndex + 1 < CommandLine.arguments.count {
	let tiny = TinyASRDictation(
		packDir: CommandLine.arguments[tinyIndex + 1],
		runnerPath: tinyasrRunnerArg
	)
	Thread.detachNewThread {
		while let line = readLine() {
			if line == "cancel" { exit(0) }
			if line == "stop" { break }
		}
		DispatchQueue.main.async { tiny.stop() }
	}
	// Fail before "listening" when no runner is installed, so the app can
	// fall back to Apple dictation instead of starting a dead session.
	if TinyASRDictation.resolvedRunner(tinyasrRunnerArg) == nil {
		fail(TinyASRDictation.missingRunnerMessage())
	}
	AVCaptureDevice.requestAccess(for: .audio) { granted in
		if granted {
			DispatchQueue.main.async { tiny.start() }
		} else {
			fail("Allow Microphone access for Orchestrator in System Settings > Privacy & Security.")
		}
	}
} else if CommandLine.arguments.contains("--authorize") {
	requestAccess { message in
		var event: [String: Any] = ["type": "authorization", "granted": message == nil]
		if let message { event["message"] = message }
		finish(event, code: 0)
	}
} else {
	Thread.detachNewThread {
		while let line = readLine() {
			if line == "cancel" { exit(0) }
			if line == "stop" { break }
		}
		DispatchQueue.main.async { dictation.stop() }
	}

	requestAccess { message in
		if let message { fail(message) }
		DispatchQueue.main.async { dictation.start() }
	}
}

dispatchMain()
