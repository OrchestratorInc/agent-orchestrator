package dev.orchestrator.mobilefixture;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import java.util.UUID;

public final class Copy extends Activity {
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        String names = getIntent().getStringExtra("items");
        int delay = getIntent().getIntExtra("delay", 0);
        if (names == null || names.length() > 100 || delay < 0 || delay > 10000) {
            finish();
            return;
        }
        ClipData clip = null;
        for (String name : names.split(",", -1)) {
            if (!name.matches("mint|rose|bad|truncated|empty|white|bright|pattern|large")) {
                finish();
                return;
            }
            Uri uri = Uri.parse("content://" + getPackageName() + "/" + UUID.randomUUID()
                + "/" + delay + "/" + name + ".png");
            ClipData.Item item = new ClipData.Item(uri);
            if (clip == null) clip = new ClipData("QA", new String[]{"image/png"}, item);
            else clip.addItem(item);
        }
        getSystemService(ClipboardManager.class).setPrimaryClip(clip);
        new Handler(getMainLooper()).postDelayed(this::finish, 500);
    }
}
