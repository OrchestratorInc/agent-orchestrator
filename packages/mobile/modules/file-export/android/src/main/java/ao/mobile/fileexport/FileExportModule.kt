package ao.mobile.fileexport

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.webkit.MimeTypeMap
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File

/**
 * Saves a file the app holds to a place the user picks, as the desktop's Save
 * dialog does: the system's "Save as" screen (ACTION_CREATE_DOCUMENT), with
 * the name filled in and no storage permission needed. The system picks where it
 * starts (Downloads, in testing): no public URI names Downloads as a document.
 * The file is then copied into the document the user created.
 */
class FileExportModule : Module() {
  private class Pending(val source: File, val promise: Promise)

  private var pending: Pending? = null

  override fun definition() = ModuleDefinition {
    Name("AOFileExport")

    // Resolves true once the file is saved, false when the user backs out.
    AsyncFunction("saveAsync") { fileUri: String, name: String, promise: Promise ->
      if (pending != null) {
        promise.reject("ERR_SAVE_IN_PROGRESS", "Another file is being saved.", null)
        return@AsyncFunction
      }
      val source = Uri.parse(fileUri).path?.let(::File)
      if (source == null || !source.isFile) {
        promise.reject("ERR_FILE_MISSING", "The downloaded file is missing.", null)
        return@AsyncFunction
      }
      val activity = appContext.currentActivity
      if (activity == null) {
        promise.reject("ERR_NO_ACTIVITY", "There is no screen to show Save as on.", null)
        return@AsyncFunction
      }
      val title = name.ifBlank { source.name }
      val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
        .addCategory(Intent.CATEGORY_OPENABLE)
        .setType(mimeTypeOf(title))
        .putExtra(Intent.EXTRA_TITLE, title)
      pending = Pending(source, promise)
      try {
        activity.startActivityForResult(intent, SAVE_REQUEST_CODE)
      } catch (cause: Exception) {
        pending = null
        promise.reject("ERR_NO_SAVE_SCREEN", "This phone has no screen for saving files.", cause)
      }
    }

    OnActivityResult { _, (requestCode, resultCode, data) ->
      if (requestCode != SAVE_REQUEST_CODE) return@OnActivityResult
      val save = pending ?: return@OnActivityResult
      pending = null
      val target = data?.data
      if (resultCode != Activity.RESULT_OK || target == null) {
        save.promise.resolve(false)
        return@OnActivityResult
      }
      val resolver = appContext.reactContext?.contentResolver
      if (resolver == null) {
        save.promise.reject("ERR_SAVE_FAILED", "The file couldn't be saved.", null)
        return@OnActivityResult
      }
      // A large file is copied off the main thread.
      Thread {
        try {
          val output = resolver.openOutputStream(target, "w") ?: throw IllegalStateException("The chosen place can't be written to.")
          output.use { out -> save.source.inputStream().use { it.copyTo(out) } }
          save.promise.resolve(true)
        } catch (cause: Exception) {
          // The picker already made an empty document; leave nothing half-written behind.
          runCatching { DocumentsContract.deleteDocument(resolver, target) }
          save.promise.reject("ERR_SAVE_FAILED", cause.message ?: "The file couldn't be saved.", cause)
        }
      }.start()
    }
  }

  /**
   * The type the picker creates the document as, looked up the way the
   * system's storage provider checks it: a type that does not match the
   * name's extension makes it append another ("notes.md.txt").
   */
  private fun mimeTypeOf(name: String): String {
    val extension = name.substringAfterLast('.', "").lowercase()
    if (extension.isEmpty()) return "application/octet-stream"
    return MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension) ?: "application/octet-stream"
  }

  companion object {
    private const val SAVE_REQUEST_CODE = 0x5A7E
  }
}
