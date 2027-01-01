package ao.mobile.devicestream

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Paint
import android.graphics.Rect
import android.view.SurfaceHolder
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.IOException

/**
 * Plays the simulator's multipart/x-mixed-replace MJPEG stream onto a Surface.
 * One thread reads parts off the socket and keeps only the newest; another
 * decodes and draws it. A phone that cannot keep up therefore skips frames
 * instead of falling behind, which is what keeps taps and swipes feeling live.
 */
class MjpegPlayer(
  private val client: OkHttpClient,
  private val holder: () -> SurfaceHolder?,
  /** The picture's size changed; [connection] is the number its start was given. */
  private val onSize: (connection: Int, width: Int, height: Int) -> Unit,
  /** The connection's first frame is on screen. */
  private val onFrame: (connection: Int) -> Unit,
  /** The live connection ended on its own; [connection] is the number its start was given. */
  private val onEnded: (connection: Int) -> Unit,
) {
  private val lock = Object()
  /** Held while drawing; [releaseSurface] takes it so no draw outlives the surface. */
  private val drawLock = Any()
  private val paint = Paint(Paint.FILTER_BITMAP_FLAG)
  /** Degrees clockwise each frame is drawn turned (see DeviceStreamView.turn). */
  @Volatile var turn = 0
  private var latest: ByteArray? = null
  private var call: Call? = null
  private var reader: Thread? = null
  private var decoder: Thread? = null

  /**
   * The live connection's number. Each start takes a new one and stop moves
   * past it, so a reader or decoder left over from an earlier connection sees
   * it is no longer current and exits, instead of ending or racing the new one
   * (a shared "running" flag let a cancelled reader stop its replacement).
   */
  @Volatile private var generation = 0L
  private val statsLock = Any()
  private var statsBytes = 0L
  private var statsFrames = 0
  private var statsBusyNs = 0L
  private var statsSinceNs = System.nanoTime()
  private var width = 0
  private var height = 0

  fun start(url: String, headers: Map<String, String>, connection: Int) {
    stop()
    val gen = synchronized(lock) { ++generation }
    val request = Request.Builder().url(url).apply { headers.forEach { (name, value) -> addHeader(name, value) } }.build()
    val live = client.newCall(request)
    call = live
    reader = Thread({ read(live, gen, connection) }, "device-mjpeg-read").also { it.isDaemon = true; it.start() }
    decoder = Thread({ decode(gen, connection) }, "device-mjpeg-decode").also { it.isDaemon = true; it.start() }
  }

  fun stop() {
    synchronized(lock) {
      generation++
      latest = null
      lock.notifyAll()
    }
    call?.cancel()
    call = null
    reader = null
    decoder = null
  }

  /**
   * Stops and waits for a draw in progress: called from surfaceDestroyed, after
   * which the surface is gone and touching it throws on the decode thread.
   */
  fun releaseSurface() {
    synchronized(drawLock) { stop() }
  }

  private fun current(gen: Long) = generation == gen

  private fun read(live: Call, gen: Long, connection: Int) {
    try {
      live.execute().use { response ->
        if (!response.isSuccessful) throw IOException("stream ${response.code}")
        val source = response.body?.source() ?: throw IOException("empty stream")
        var previous: ByteArray? = null
        while (current(gen)) {
          val line = source.readUtf8LineStrict()
          if (!line.startsWith("--")) continue
          var length = -1
          while (true) {
            val header = source.readUtf8LineStrict()
            if (header.isEmpty()) break
            if (header.startsWith("Content-Length:", ignoreCase = true)) length = header.substring(15).trim().toIntOrNull() ?: -1
          }
          if (length <= 0 || length > MAX_PART) throw IOException("bad part length $length")
          val partStart = System.nanoTime()
          val bytes = source.readByteArray(length.toLong())
          synchronized(statsLock) {
            statsBusyNs += System.nanoTime() - partStart
            statsBytes += length
            statsFrames++
          }
          // The simulator repeats an unchanged screen: decoding and drawing the
          // same picture again is work with nothing to show.
          if (previous != null && previous.contentEquals(bytes)) continue
          previous = bytes
          synchronized(lock) {
            if (generation != gen) return
            latest = bytes // an unshown older frame is simply replaced
            lock.notifyAll()
          }
        }
      }
    } catch (_: Exception) {
      // Closed by stop() or lost: either way the view decides what happens next.
    } finally {
      // Only the live connection's end is news; a replaced one just stops.
      val ended = synchronized(lock) {
        if (generation == gen) {
          generation++
          lock.notifyAll()
          true
        } else {
          false
        }
      }
      if (ended) onEnded(connection)
    }
  }

  /**
   * How the link has carried the stream since the last call: kilobytes per
   * second, parts, and `busy`, the share of the time spent receiving a part.
   * The hub sends the newest frame as soon as the last one is through, so a
   * link that cannot carry the stream is busy nearly all the time.
   */
  fun takeStats(): Map<String, Any> = synchronized(statsLock) {
    val now = System.nanoTime()
    val span = maxOf(now - statsSinceNs, 1_000_000L).toDouble()
    val stats = mapOf(
      "kbps" to statsBytes * 8 / 1000.0 / (span / 1e9),
      "frames" to statsFrames,
      "busy" to minOf(1.0, statsBusyNs / span),
    )
    statsBytes = 0
    statsFrames = 0
    statsBusyNs = 0
    statsSinceNs = now
    stats
  }

  private fun decode(gen: Long, connection: Int) {
    var reusable: Bitmap? = null
    var first = true
    while (current(gen)) {
      val data = synchronized(lock) {
        while (latest == null && generation == gen) lock.wait()
        if (generation != gen) return
        val taken = latest
        latest = null
        taken
      } ?: continue
      val options = BitmapFactory.Options().apply {
        inMutable = true
        inBitmap = reusable
      }
      val bitmap = try {
        BitmapFactory.decodeByteArray(data, 0, data.size, options)
      } catch (_: IllegalArgumentException) {
        // The recycled bitmap no longer fits (the picture changed size): decode into a new one.
        runCatching { BitmapFactory.decodeByteArray(data, 0, data.size) }.getOrNull()
      } ?: continue
      reusable = bitmap
      // A slow decode can finish after this connection was replaced.
      if (!current(gen)) return
      if (bitmap.width != width || bitmap.height != height) {
        width = bitmap.width
        height = bitmap.height
        onSize(connection, width, height)
      }
      when (draw(bitmap, gen)) {
        Drawn.STOPPED -> return
        // Not on screen (no surface yet, or it went away mid-draw): the first
        // picture is still to come, and the view's deadline still runs.
        Drawn.DROPPED -> continue
        Drawn.POSTED -> if (first) {
          first = false
          onFrame(connection)
        }
      }
    }
  }

  private enum class Drawn { POSTED, DROPPED, STOPPED }

  /**
   * Draws a frame for the live connection: posted to the surface, dropped, or
   * stopped once the connection is no longer live.
   * Under [drawLock], so surfaceDestroyed waits for it. A surface that goes
   * away anyway (the lock and canvas calls throw then) drops the frame: an
   * uncaught throw on this thread would end the app.
   */
  private fun draw(bitmap: Bitmap, gen: Long): Drawn = synchronized(drawLock) {
    if (!current(gen)) return Drawn.STOPPED
    val surface = holder() ?: return Drawn.DROPPED
    try {
      val canvas = surface.lockHardwareCanvas() ?: return Drawn.DROPPED
      try {
        val w = canvas.width
        val h = canvas.height
        val degrees = turn
        if (degrees == 0) {
          canvas.drawBitmap(bitmap, null, Rect(0, 0, w, h), paint)
        } else {
          val sideways = degrees % 180 != 0
          val dw = if (sideways) h else w
          val dh = if (sideways) w else h
          canvas.save()
          canvas.rotate(degrees.toFloat(), w / 2f, h / 2f)
          canvas.drawBitmap(bitmap, null, Rect((w - dw) / 2, (h - dh) / 2, (w + dw) / 2, (h + dh) / 2), paint)
          canvas.restore()
        }
      } finally {
        surface.unlockCanvasAndPost(canvas)
      }
    } catch (_: IllegalStateException) {
      return Drawn.DROPPED
    } catch (_: IllegalArgumentException) {
      return Drawn.DROPPED
    }
    Drawn.POSTED
  }

  private companion object {
    const val MAX_PART = 16 shl 20
  }
}
