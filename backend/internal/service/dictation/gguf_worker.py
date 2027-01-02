"""Private transcribe.cpp worker: local PCM in, cumulative transcripts out."""
import array
import base64
import json
import math
import queue
import sys
import threading
import time

wire = sys.stdout
sys.stdout = sys.stderr


def emit(kind, **fields):
    wire.write(json.dumps(dict(type=kind, **fields)) + "\n")
    wire.flush()


try:
    import transcribe_cpp as speech

    model = speech.Model(sys.argv[1])
    vad_model = speech.Model(sys.argv[2], backend="cpu")
    vad = vad_model.vad_session(n_threads=1)

    # Reading on a thread shows whether audio or a stop is already waiting.
    commands = queue.Queue()

    def read():
        for line in sys.stdin:
            commands.put(line)
        commands.put(None)

    class Pace:
        """Spaces the repeated passes that show live text for models that cannot stream."""

        # A stop or cancel waits for the pass in progress, and the daemon allows a cancel 2.5 s.
        slowest = 2.0

        def __init__(self):
            self.gpu = model.backend.lower() != "cpu"
            self.cold = self.gpu
            self.fastest = None

        def first(self):
            """Samples a segment needs before its first pass. A CPU must prove fast enough on a final pass."""
            usable = self.gpu if self.fastest is None else self.fastest <= self.slowest
            return 16000 if usable else math.inf

        def after(self, seconds):
            """Samples to add before the next pass, leaving at least half the time idle."""
            if self.cold:  # The first GPU pass also compiles shaders.
                self.cold = False
                return 16000
            self.fastest = seconds if self.fastest is None else min(self.fastest, seconds)
            return max(16000, 2 * seconds * 16000) if seconds <= self.slowest else math.inf

    pace = Pace()

    class Recording:
        def __init__(self, language=""):
            self.language = language or None
            vad.stream_reset()
            self.pending = array.array("f")
            self.preroll = array.array("f")
            self.segment = array.array("f")
            self.finals = []
            self.quiet = 0
            self.fed = 0
            self.gap = pace.first()
            self.session = None
            self.stream = None
            limit = model.capabilities.max_audio_ms
            self.limit = min(20000, limit if limit > 0 else 20000) * 16

        def text(self, partial=""):
            return " ".join(filter(None, [*self.finals, partial.strip()]))

        def batch(self, pcm):
            try:
                return self.session.run(pcm, language=self.language).text.strip()
            except (speech.OutputTruncated, speech.InputTooLong):
                if len(pcm) <= 4000:
                    raise
                middle = len(pcm) // 2
                return " ".join(filter(None, [self.batch(pcm[:middle]), self.batch(pcm[middle:])]))

        def preview(self):
            """Shows the open segment so far; its final pass replaces this text."""
            if self.session is None:
                self.session = model.session()
            self.fed = len(self.segment)
            began = time.monotonic()
            try:
                text = self.session.run(self.segment, language=self.language).text.strip()
            except (speech.OutputTruncated, speech.InputTooLong):
                text = ""
            self.gap = pace.after(time.monotonic() - began)
            if text:
                emit("text", text=self.text(text))

        def decode(self, final=False):
            if not self.segment:
                return
            if self.session is None:
                self.session = model.session()
                if model.capabilities.supports_streaming:
                    self.stream = self.session.stream(language=self.language)
            if self.stream is not None:
                if len(self.segment) > self.fed:
                    self.stream.feed(self.segment[self.fed:])
                    self.fed = len(self.segment)
                if final:
                    self.stream.finalize()
                text = self.stream.text().full.strip()
            elif final:
                began = time.monotonic()
                text = self.batch(self.segment)
                pace.after(time.monotonic() - began)
            else:
                return
            if final:
                self.finals.append(text)
                if self.stream is not None:
                    self.stream.reset()
                self.session.close()
                self.session = self.stream = None
                self.segment = array.array("f")
                self.quiet = self.fed = 0
                self.gap = pace.first()
                emit("text", text=self.text())
            else:
                emit("text", text=self.text(text))

        def frame(self, frame, probability):
            voiced = probability >= 0.5
            if not self.segment:
                if not voiced:
                    self.preroll.extend(frame)
                    self.preroll = self.preroll[-3200:]
                    return
                self.segment = self.preroll
                self.preroll = array.array("f")
            self.segment.extend(frame)
            self.quiet = 0 if voiced else self.quiet + len(frame)
            if self.quiet >= 11200 or len(self.segment) >= self.limit - 512:
                self.decode(final=True)
            elif model.capabilities.supports_streaming:
                if len(self.segment) - self.fed >= 8000:
                    self.decode()
            elif voiced and len(self.segment) - self.fed >= self.gap and commands.empty():
                self.preview()

        def feed(self, block):
            self.pending.extend(block)
            while len(self.pending) >= 512:
                frame = self.pending[:512]
                del self.pending[:512]
                result = vad.stream_feed(frame)
                self.frame(frame, result.probs[-1])

        def finish(self):
            if self.pending:
                frame = self.pending + array.array("f", [0]) * (512 - len(self.pending))
                result = vad.stream_feed(frame)
                self.frame(frame, result.probs[-1])
            self.decode(final=True)
            return self.text()

    def reset_recording(current):
        if current is not None:
            if current.stream is not None:
                current.stream.reset()
            if current.session is not None:
                current.session.close()

    recording = None
    emit("ready")
    threading.Thread(target=read, daemon=True).start()
    for line in iter(commands.get, None):
        command = json.loads(line)
        kind = command["type"]
        if kind == "start":
            reset_recording(recording)
            recording = None
            language = command.get("language") or ""
            if language and model.capabilities.languages and language.split("-")[0] not in model.capabilities.languages:
                emit("error", message=f"This model does not support {language}.")
                continue
            recording = Recording(language)
            emit("listening")
        elif kind == "audio" and recording is not None:
            block = array.array("f")
            block.frombytes(base64.b64decode(command["audio"], validate=True))
            if sys.byteorder != "little":
                block.byteswap()
            if not all(math.isfinite(value) for value in block):
                reset_recording(recording)
                recording = None
                emit("error", message="Invalid microphone samples")
                continue
            recording.feed(block)
        elif kind == "stop" and recording is not None:
            emit("finishing")
            text = recording.finish()
            recording = None
            emit("end", text=text)
        elif kind == "cancel":
            reset_recording(recording)
            recording = None
            emit("cancelled")
        else:
            reset_recording(recording)
            recording = None
            emit("error", message="Invalid dictation command")
except Exception as error:
    emit("error", message=str(error))
    sys.exit(1)
