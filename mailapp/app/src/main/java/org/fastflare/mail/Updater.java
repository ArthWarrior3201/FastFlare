package org.fastflare.mail;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.os.Build;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.function.IntConsumer;

/**
 * Updates this same app in place. latest.json names the newest build; the download must match its
 * SHA-256, and Android itself refuses any file not signed with the key this app was signed with.
 */
final class Updater {
    private static HttpURLConnection connect(String url) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(30000);
        c.setUseCaches(false);
        c.setRequestProperty("Cache-Control", "no-cache");
        return c;
    }

    static JSONObject latest() throws Exception {
        HttpURLConnection c = connect(BuildConfig.UPDATES);
        try {
            int status = c.getResponseCode();
            if (status == 404) return new JSONObject().put("versionCode", 0); // nothing published yet
            if (status != 200) throw new IOException("Updates can't be checked right now.");
            ByteArrayOutputStream b = new ByteArrayOutputStream();
            try (InputStream in = c.getInputStream()) { Api.copy(in, b, 65536); }
            return new JSONObject(b.toString("UTF-8"));
        } finally { c.disconnect(); }
    }

    static void install(Context app, JSONObject u, IntConsumer progress) throws Exception {
        String url = new URL(new URL(BuildConfig.UPDATES), u.getString("file")).toString();
        if (!BuildConfig.DEBUG && !url.startsWith("https://")) throw new IOException("Unsafe update address.");
        File apk = new File(app.getCacheDir(), "update.apk");
        try {
            MessageDigest sha = MessageDigest.getInstance("SHA-256");
            HttpURLConnection c = connect(url);
            try (InputStream in = c.getInputStream(); OutputStream out = new FileOutputStream(apk)) {
                long total = Math.max(1, u.optLong("bytes", c.getContentLength())), done = 0;
                byte[] b = new byte[65536];
                for (int n; (n = in.read(b)) > 0; ) {
                    out.write(b, 0, n);
                    sha.update(b, 0, n);
                    done += n;
                    progress.accept((int) Math.min(100, done * 100 / total));
                }
            } finally { c.disconnect(); }
            StringBuilder hex = new StringBuilder();
            for (byte x : sha.digest()) hex.append(String.format("%02x", x));
            if (!hex.toString().equalsIgnoreCase(u.getString("sha256"))) throw new IOException("The download was damaged. Please try again.");

            PackageInstaller installer = app.getPackageManager().getPackageInstaller();
            PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
            params.setAppPackageName(app.getPackageName());
            int id = installer.createSession(params);
            try (PackageInstaller.Session s = installer.openSession(id)) {
                try (InputStream in = new FileInputStream(apk); OutputStream out = s.openWrite("app", 0, apk.length())) {
                    Api.copy(in, out, Long.MAX_VALUE);
                    s.fsync(out);
                }
                Intent back = new Intent(app, InstallStep.class);
                int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
                s.commit(PendingIntent.getActivity(app, id, back, flags).getIntentSender());
            }
        } finally { apk.delete(); }
    }
}
