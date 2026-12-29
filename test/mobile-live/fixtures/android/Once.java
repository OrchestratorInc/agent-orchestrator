package dev.orchestrator.mobilefixture;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.Binder;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.provider.OpenableColumns;
import android.util.Log;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;

public final class Once extends ContentProvider {
    @Override public boolean onCreate() { return true; }
    @Override public String getType(Uri uri) { return "image/png"; }

    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (!"r".equals(mode)) throw new FileNotFoundException();
        File dir = getContext().getFilesDir();
        String name = uri.getLastPathSegment();
        try {
            int caller = Binder.getCallingUid();
            File marker = new File(dir, uri.getPathSegments().get(0) + "-" + caller);
            boolean first = marker.createNewFile();
            Log.i("MobileFixture", "open " + uri + " uid=" + caller + " first=" + first);
            if (!first) throw new FileNotFoundException();
            SystemClock.sleep(Integer.parseInt(uri.getPathSegments().get(1)));
            File image = new File(dir, name);
            synchronized (this) {
                if (!image.exists()) {
                    try (InputStream input = getContext().getAssets().open(name)) {
                        Files.copy(input, image.toPath());
                    }
                }
            }
            return ParcelFileDescriptor.open(image, ParcelFileDescriptor.MODE_READ_ONLY);
        } catch (IOException error) {
            throw new FileNotFoundException(error.toString());
        }
    }

    @Override public Cursor query(Uri uri, String[] columns, String filter, String[] args, String order) {
        if (columns == null) columns = new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
        MatrixCursor cursor = new MatrixCursor(columns);
        String name = uri.getLastPathSegment();
        try (AssetFileDescriptor file = getContext().getAssets().openFd(name)) {
            MatrixCursor.RowBuilder row = cursor.newRow();
            for (String column : columns) {
                if (OpenableColumns.DISPLAY_NAME.equals(column)) row.add(name);
                else if (OpenableColumns.SIZE.equals(column)) row.add(file.getLength());
                else row.add(null);
            }
        } catch (IOException error) {
            Log.w("MobileFixture", "Missing fixture " + name, error);
        }
        return cursor;
    }

    @Override public int update(Uri uri, ContentValues values, String filter, String[] args) { return 0; }
    @Override public int delete(Uri uri, String filter, String[] args) { return 0; }
    @Override public Uri insert(Uri uri, ContentValues values) { return null; }
}
