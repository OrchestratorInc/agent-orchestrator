import ExpoModulesCore
import UIKit

/// Saves a file the app holds to a place the user picks, as the desktop's
/// Save dialog does: the system's "Save to Files" picker, which copies the file
/// into the folder chosen (On My iPhone, iCloud Drive, a file provider).
/// The file keeps its name, so the caller names it before handing it over.
public final class FileExportModule: Module {
  /// The picker on screen, kept until it reports, since UIKit holds its delegate weakly.
  private var pending: FileExportDelegate?

  public func definition() -> ModuleDefinition {
    Name("AOFileExport")

    // Resolves true once the file is saved, false when the picker is cancelled.
    AsyncFunction("saveAsync") { (fileUri: URL, _: String, promise: Promise) in
      guard self.pending == nil else {
        promise.reject("ERR_SAVE_IN_PROGRESS", "Another file is being saved.")
        return
      }
      guard fileUri.isFileURL, FileManager.default.fileExists(atPath: fileUri.path) else {
        promise.reject("ERR_FILE_MISSING", "The downloaded file is missing.")
        return
      }
      guard let presenter = self.appContext?.utilities?.currentViewController() else {
        promise.reject("ERR_NO_VIEW_CONTROLLER", "There is no screen to show Save to Files on.")
        return
      }
      let picker = UIDocumentPickerViewController(forExporting: [fileUri], asCopy: true)
      // The delegate lets go of this closure once it reports, so holding self here is no cycle.
      let delegate = FileExportDelegate { saved in
        self.pending = nil
        promise.resolve(saved)
      }
      picker.delegate = delegate
      // A swipe down dismisses the sheet without calling the picker's delegate.
      picker.presentationController?.delegate = delegate
      self.pending = delegate
      presenter.present(picker, animated: true)
    }.runOnQueue(.main)
  }
}

final class FileExportDelegate: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
  private var finish: ((Bool) -> Void)?

  init(finish: @escaping (Bool) -> Void) {
    self.finish = finish
  }

  /// Reports once: a picker can be both picked from and dismissed.
  private func report(_ saved: Bool) {
    finish?(saved)
    finish = nil
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    report(!urls.isEmpty)
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    report(false)
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    report(false)
  }
}
