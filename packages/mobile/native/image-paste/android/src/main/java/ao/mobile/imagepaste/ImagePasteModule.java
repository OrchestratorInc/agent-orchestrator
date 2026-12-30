package ao.mobile.imagepaste;

import android.content.ContentResolver;
import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ProviderInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.Base64;
import android.util.Pair;
import android.view.ActionMode;
import android.view.Menu;
import android.view.MenuItem;
import android.view.View;
import android.view.inputmethod.InputContentInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import androidx.core.view.ContentInfoCompat;
import androidx.core.view.ViewCompat;
import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.UIManager;
import com.facebook.react.bridge.UiThreadUtil;
import com.facebook.react.bridge.WritableArray;
import com.facebook.react.bridge.WritableMap;
import com.facebook.react.modules.core.DeviceEventManagerModule;
import com.facebook.react.uimanager.UIManagerHelper;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Lets the RN composer EditText receive images: the long-press Paste item and a
 * keyboard's image insertion (Gboard's clipboard strip, stickers) both arrive
 * through OnReceiveContentListener. Text in the same payload is left to the field.
 */
public final class ImagePasteModule extends ReactContextBaseJavaModule {
  private static final String[] MIME_TYPES = {"image/*"};
  // Matches the composer's 10 MB per-image limit; anything larger is reported by size, unread.
  private static final int MAX_IMAGE_BYTES = 10 * 1024 * 1024;
  // The composer's batch limits (8 attachments, 25 MB of images). Applied here too, so
  // a large multi-image paste isn't read and encoded only to be discarded in JS.
  private static final int MAX_IMAGES = 8;
  private static final long MAX_BATCH_BYTES = 25L * 1024 * 1024;
  private static final Set<String> PASSTHROUGH_TYPES = new HashSet<>(Arrays.asList(
      "image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/bmp"));
  private final Map<Integer, Binding> bindings = new HashMap<>();
  private final Map<String, AtomicReference<ContentInfoCompat>> batches = new ConcurrentHashMap<>();
  private final ExecutorService reader = Executors.newSingleThreadExecutor();

  /** Wraps RN's toolbar callback only to learn which ActionMode is showing. */
  private static final class TrackedCallback implements ActionMode.Callback {
    final ActionMode.Callback previous;
    ActionMode current;
    TrackedCallback(ActionMode.Callback previous) { this.previous = previous; }
    @Override public boolean onCreateActionMode(ActionMode mode, Menu menu) {
      boolean show = previous == null || previous.onCreateActionMode(mode, menu);
      current = show ? mode : null;
      return show;
    }
    @Override public boolean onPrepareActionMode(ActionMode mode, Menu menu) {
      return previous != null && previous.onPrepareActionMode(mode, menu);
    }
    @Override public boolean onActionItemClicked(ActionMode mode, MenuItem item) {
      return previous != null && previous.onActionItemClicked(mode, item);
    }
    @Override public void onDestroyActionMode(ActionMode mode) {
      if (current == mode) current = null;
      if (previous != null) previous.onDestroyActionMode(mode);
    }
    void finish() { if (current != null) current.finish(); }
  }

  private static final class Binding {
    final WeakReference<EditText> field;
    final TrackedCallback insertion;
    final TrackedCallback selection;
    Binding(EditText field) {
      this.field = new WeakReference<>(field);
      insertion = new TrackedCallback(field.getCustomInsertionActionModeCallback());
      selection = new TrackedCallback(field.getCustomSelectionActionModeCallback());
      field.setCustomInsertionActionModeCallback(insertion);
      field.setCustomSelectionActionModeCallback(selection);
    }
    // A text paste changes the text, which closes the Paste toolbar; an image doesn't.
    void finishToolbars() { insertion.finish(); selection.finish(); }
    void restore(EditText view) {
      if (view.getCustomInsertionActionModeCallback() == insertion) view.setCustomInsertionActionModeCallback(insertion.previous);
      if (view.getCustomSelectionActionModeCallback() == selection) view.setCustomSelectionActionModeCallback(selection.previous);
    }
  }

  ImagePasteModule(ReactApplicationContext context) { super(context); }
  @Override public String getName() { return "AOImagePaste"; }

  @ReactMethod public void attach(int tag) {
    UiThreadUtil.runOnUiThread(() -> {
      UIManager manager = UIManagerHelper.getUIManagerForReactTag(getReactApplicationContext(), tag);
      if (manager == null) return;
      final View resolved;
      try { resolved = manager.resolveView(tag); }
      catch (RuntimeException unmounted) { return; }
      if (!(resolved instanceof EditText)) return;
      EditText field = (EditText) resolved;
      detachNow(tag);
      Binding binding = new Binding(field);
      ViewCompat.setOnReceiveContentListener(field, MIME_TYPES, (view, payload) -> {
        ContentResolver resolver = view.getContext().getContentResolver();
        Pair<ContentInfoCompat, ContentInfoCompat> split = payload.partition(
            item -> item.getUri() != null && isImage(resolver, item.getUri(), payload));
        if (split.first != null) {
          List<Uri> uris = new ArrayList<>();
          for (int i = 0; i < split.first.getClip().getItemCount(); i++) uris.add(split.first.getClip().getItemAt(i).getUri());
          String batch = java.util.UUID.randomUUID().toString();
          WritableArray previews = Arguments.createArray();
          for (int i = 0; i < Math.min(uris.size(), MAX_IMAGES); i++) {
            previews.pushMap(Arguments.createMap());
          }
          // Either cancellation or the reader claims the IME grant. An active read keeps it until close.
          AtomicReference<ContentInfoCompat> grant = new AtomicReference<>(payload);
          batches.put(batch, grant);
          if (reader.isShutdown()) {
            cancelBatch(batch);
            return split.second;
          }
          try {
            sendBatch(tag, batch, previews, true, uris.size() > MAX_IMAGES ? "count" : null);
            reader.execute(() -> {
              ContentInfoCompat held = grant.getAndSet(null);
              if (held == null) return;
              try { emit(tag, resolver, uris, batch); }
              finally {
                batches.remove(batch);
                releaseImeGrant(held);
              }
            });
          } catch (RuntimeException failure) {
            cancelBatch(batch);
            if (!(failure instanceof RejectedExecutionException)) throw failure;
          }
          view.post(binding::finishToolbars);
        }
        return split.second;
      });
      bindings.put(tag, binding);
      restartInput(field);
    });
  }

  // NativeEventEmitter's contract; iOS counts listeners, Android always delivers.
  @ReactMethod public void addListener(String eventName) {}
  @ReactMethod public void removeListeners(double count) {}

  @ReactMethod public void cancelBatch(String batch) {
    AtomicReference<ContentInfoCompat> grant = batches.remove(batch);
    if (grant == null) return;
    ContentInfoCompat queued = grant.getAndSet(null);
    if (queued != null) releaseImeGrant(queued);
  }

  @ReactMethod public void detach(int tag) {
    UiThreadUtil.runOnUiThread(() -> detachNow(tag));
  }

  private void detachNow(int tag) {
    Binding old = bindings.remove(tag);
    EditText field = old == null ? null : old.field.get();
    if (field == null) return;
    old.restore(field);
    ViewCompat.setOnReceiveContentListener(field, null, null);
    restartInput(field);
  }

  // Where AndroidX's InputConnectionCompat keeps the IME's InputContentInfo
  // after requesting its read permission.
  private static final String IME_CONTENT_INFO = "androidx.core.view.extra.INPUT_CONTENT_INFO";

  @SuppressWarnings("deprecation")
  private static void releaseImeGrant(ContentInfoCompat payload) {
    Bundle extras = payload.getExtras();
    if (extras == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.N_MR1) return;
    Object info = extras.get(IME_CONTENT_INFO);
    if (info instanceof InputContentInfo) ((InputContentInfo) info).releasePermission();
  }

  // The keyboard reads the accepted MIME types when its connection opens, so an
  // already-focused field needs a fresh connection to offer image insertion.
  private static void restartInput(EditText field) {
    if (!field.hasFocus()) return;
    InputMethodManager imm = (InputMethodManager) field.getContext().getSystemService(Context.INPUT_METHOD_SERVICE);
    if (imm != null) imm.restartInput(field);
  }

  private static boolean isImage(ContentResolver resolver, Uri uri, ContentInfoCompat payload) {
    String type = null;
    try { type = resolver.getType(uri); } catch (RuntimeException ignored) {}
    if (type != null) return type.startsWith("image/");
    return payload.getClip().getDescription().hasMimeType("image/*");
  }

  private void emit(int tag, ContentResolver resolver, List<Uri> uris, String batch) {
    WritableArray images = Arguments.createArray();
    Set<String> own = ownAuthorities();
    String overflow = null;
    int count = 0;
    long sent = 0;
    for (Uri uri : uris) {
      if (!batches.containsKey(batch)) return;
      if (count >= MAX_IMAGES) { overflow = "count"; break; }
      WritableMap image = isForeignContent(uri, own) ? read(resolver, uri, tag, batch, count, MAX_BATCH_BYTES - sent) : unreadable(null);
      if (image == null) return;
      long bytes = image.hasKey("data") ? (long) image.getDouble("bytes") : 0;
      if (count > 0 && sent + bytes > MAX_BATCH_BYTES) { overflow = "size"; break; }
      sent += bytes;
      images.pushMap(image);
      count++;
    }
    if (batches.remove(batch) != null) sendBatch(tag, batch, images, false, overflow);
  }

  private void sendBatch(int tag, String batch, WritableArray images, boolean pending, String overflow) {
    ReactApplicationContext context = getReactApplicationContext();
    if (!context.hasActiveReactInstance()) return;
    WritableMap event = Arguments.createMap();
    event.putInt("tag", tag);
    event.putString("batch", batch);
    event.putBoolean("pending", pending);
    event.putArray("images", images);
    if (overflow != null) event.putString("overflow", overflow);
    context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class).emit("AOImagePaste", event);
  }

  /**
   * Reads run with this app's own permissions, so a clip may only point at another
   * app's content provider: never a file path, and never one of our own providers,
   * which could otherwise hand a crafted clip our private files.
   */
  private static boolean isForeignContent(Uri uri, Set<String> own) {
    String authority = uri.getAuthority();
    if (own == null || !ContentResolver.SCHEME_CONTENT.equals(uri.getScheme()) || authority == null) return false;
    authority = authority.substring(authority.lastIndexOf('@') + 1);
    for (String provider : own) if (provider.equalsIgnoreCase(authority)) return false;
    return !authority.isEmpty();
  }

  private Set<String> ownAuthorities() {
    Set<String> authorities = new HashSet<>();
    Context context = getReactApplicationContext();
    try {
      PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), PackageManager.GET_PROVIDERS);
      if (info.providers != null) {
        for (ProviderInfo provider : info.providers) {
          if (provider.authority != null) authorities.addAll(Arrays.asList(provider.authority.split(";")));
        }
      }
    } catch (PackageManager.NameNotFoundException ignored) { return null; }
    return authorities;
  }

  private static WritableMap unreadable(String type) {
    WritableMap image = Arguments.createMap();
    image.putString("mimeType", type == null ? "image/png" : type);
    image.putDouble("bytes", 0);
    return image;
  }

  /** `{ mimeType, bytes, data? }`; no data means the image was too large or unreadable. */
  private WritableMap read(ContentResolver resolver, Uri uri, int tag, String batch, int index, long remaining) {
    WritableMap image = Arguments.createMap();
    String type = null;
    try { type = resolver.getType(uri); } catch (RuntimeException ignored) {}
    if (!batches.containsKey(batch)) return null;
    byte[] bytes;
    try (InputStream input = resolver.openInputStream(uri)) {
      if (input == null) throw new IllegalStateException("No stream");
      ByteArrayOutputStream output = new ByteArrayOutputStream();
      byte[] buffer = new byte[64 * 1024];
      int count;
      while (batches.containsKey(batch) && (count = input.read(buffer)) != -1) {
        output.write(buffer, 0, count);
        if (output.size() > MAX_IMAGE_BYTES) {
          image.putString("mimeType", type == null ? "image/png" : type);
          image.putDouble("bytes", output.size());
          return image;
        }
      }
      if (!batches.containsKey(batch)) return null;
      bytes = output.toByteArray();
    } catch (Exception failed) {
      return unreadable(type);
    }
    if (!batches.containsKey(batch)) return null;
    // Use the bytes already read under the paste limits, even for one-shot providers.
    if (PASSTHROUGH_TYPES.contains(type) && bytes.length <= remaining) {
      String preview = thumbnail(bytes);
      ReactApplicationContext context = getReactApplicationContext();
      if (preview != null && batches.containsKey(batch) && context.hasActiveReactInstance()) {
        WritableMap event = Arguments.createMap();
        event.putInt("tag", tag);
        event.putString("batch", batch);
        event.putInt("index", index);
        event.putString("thumbnail", preview);
        context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class).emit("AOImagePaste", event);
      }
    }
    // HEIC and other formats the agents can't take are re-encoded as JPEG.
    if (type == null || !PASSTHROUGH_TYPES.contains(type)) {
      Bitmap bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
      if (bitmap == null) return unreadable(type);
      ByteArrayOutputStream jpeg = new ByteArrayOutputStream();
      try {
        if (!batches.containsKey(batch)) return null;
        bitmap.compress(Bitmap.CompressFormat.JPEG, 90, jpeg);
      } finally {
        bitmap.recycle();
      }
      bytes = jpeg.toByteArray();
      type = "image/jpeg";
    }
    if (!batches.containsKey(batch)) return null;
    image.putString("mimeType", type);
    image.putDouble("bytes", bytes.length);
    if (bytes.length <= MAX_IMAGE_BYTES) image.putString("data", Base64.encodeToString(bytes, Base64.NO_WRAP));
    return image;
  }

  private static String thumbnail(byte[] bytes) {
    Bitmap bitmap = null;
    try {
      BitmapFactory.Options options = new BitmapFactory.Options();
      options.inJustDecodeBounds = true;
      BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
      int edge = Math.max(options.outWidth, options.outHeight);
      if (edge <= 0 || edge > 32768) return null;
      options.inJustDecodeBounds = false;
      options.inSampleSize = 1;
      while (edge > 320 * options.inSampleSize) options.inSampleSize *= 2;
      bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
      if (bitmap == null || bitmap.getWidth() > 320 || bitmap.getHeight() > 320) return null;
      ByteArrayOutputStream jpeg = new ByteArrayOutputStream();
      if (!bitmap.compress(Bitmap.CompressFormat.JPEG, 80, jpeg) || jpeg.size() > 128 * 1024) return null;
      return "data:image/jpeg;base64," + Base64.encodeToString(jpeg.toByteArray(), Base64.NO_WRAP);
    } catch (RuntimeException ignored) {
      return null;
    } finally {
      if (bitmap != null) bitmap.recycle();
    }
  }

  @Override public void invalidate() {
    reader.shutdown();
    for (String batch : batches.keySet()) cancelBatch(batch);
    super.invalidate();
    UiThreadUtil.runOnUiThread(() -> {
      for (Integer tag : new ArrayList<>(bindings.keySet())) detachNow(tag);
    });
  }
}
