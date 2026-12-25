package org.fastflare.mail;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationManager;
import android.content.Intent;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.DocumentsContract;
import android.provider.Settings;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Shows the app's own bundled page (never a web page) and does the jobs the page asks for. */
public final class MainActivity extends Activity {
    private static final String HOST = "appassets.androidplatform.net";
    private static final int SAVE = 1, ASK_NOTIFY = 2;
    private final ExecutorService pool = Executors.newFixedThreadPool(4);
    private WebView web;
    private Api api;
    private JSONObject insets = new JSONObject();
    private long message;
    private int saveCall, saveFile, notifyCall;
    private boolean paused;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        api = new Api(BuildConfig.SERVER, new Vault(this));
        if (state == null) message = getIntent().getLongExtra("message", 0);
        if (Build.VERSION.SDK_INT >= 30) getWindow().setDecorFitsSystemWindows(false);
        else getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        if (Build.VERSION.SDK_INT >= 29) getWindow().setNavigationBarContrastEnforced(false);

        FrameLayout frame = new FrameLayout(this);
        frame.setBackgroundColor(0xff07091a);
        web = new WebView(this);
        web.setBackgroundColor(0xff07091a);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        web.setVerticalScrollBarEnabled(false);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.addJavascriptInterface(new Bridge(), "Native");
        web.setWebViewClient(new Pages());
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG);
        frame.addView(web, new FrameLayout.LayoutParams(-1, -1));
        frame.setOnApplyWindowInsetsListener((v, i) -> { fit(v, i); return i; });
        setContentView(frame);
        web.loadUrl("https://" + HOST + "/index.html");
    }

    /** Draws behind the system bars, and lifts the page above the keyboard. */
    @SuppressWarnings("deprecation")
    private void fit(View v, WindowInsets i) {
        int top, bottom, left, right, keyboard;
        if (Build.VERSION.SDK_INT >= 30) {
            Insets bars = i.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
            top = bars.top; bottom = bars.bottom; left = bars.left; right = bars.right;
            keyboard = i.getInsets(WindowInsets.Type.ime()).bottom;
        } else {
            top = i.getSystemWindowInsetTop(); left = i.getSystemWindowInsetLeft(); right = i.getSystemWindowInsetRight();
            bottom = i.getStableInsetBottom();
            keyboard = i.getSystemWindowInsetBottom() > bottom ? i.getSystemWindowInsetBottom() : 0;
        }
        v.setPadding(left, 0, right, keyboard);
        float d = getResources().getDisplayMetrics().density;
        try { insets = new JSONObject().put("top", Math.round(top / d)).put("bottom", keyboard > 0 ? 0 : Math.round(bottom / d)); }
        catch (JSONException ignored) { }
        event("insets", insets);
    }

    private final class Pages extends WebViewClient {
        @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
            Uri u = r.getUrl();
            String name = u.getLastPathSegment();
            if (HOST.equals(u.getHost()) && name != null && ("/" + name).equals(u.getPath())) {
                String type = name.endsWith(".html") ? "text/html" : name.endsWith(".css") ? "text/css" : name.endsWith(".js") ? "text/javascript" : null;
                if (type != null) try { return new WebResourceResponse(type, "utf-8", getAssets().open("www/" + name)); } catch (IOException ignored) { }
            }
            return new WebResourceResponse("text/plain", "utf-8", 404, "Not found", null, new ByteArrayInputStream(new byte[0]));
        }
        @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) { return true; }
        @Override public boolean onRenderProcessGone(WebView v, android.webkit.RenderProcessGoneDetail d) { recreate(); return true; }
    }

    /* ---- Page <-> Java ---- */
    private void js(String code) {
        runOnUiThread(() -> { if (web != null && !isDestroyed()) web.evaluateJavascript("window.FF&&" + code, null); });
    }
    private void event(String name, JSONObject data) { js("FF.event('" + name + "'," + data + ")"); }
    private void reply(int id, Object data) { js("FF.reply(" + id + ",true," + data + ")"); }
    private void fail(int id, String text) {
        js("FF.reply(" + id + ",false,{status:-1,message:" + JSONObject.quote(text) + "})");
    }

    private final class Bridge {
        @JavascriptInterface public void call(int id, String op, String json) {
            pool.execute(() -> {
                try { run(id, op, new JSONObject(json)); }
                catch (IOException e) { fail(id, e.getMessage() != null && e.getMessage().endsWith(".") ? e.getMessage() : "Check your connection and try again."); }
                catch (Exception e) { fail(id, "Something went wrong. Please try again."); }
            });
        }
    }

    private static JSONObject result(Api.Result r) throws JSONException {
        Object body = null;
        try { if (!r.body.isEmpty()) body = new JSONTokener(r.body).nextValue(); } catch (JSONException ignored) { }
        return new JSONObject().put("status", r.status).put("body", body instanceof JSONObject || body instanceof JSONArray ? body : new JSONObject());
    }

    private void run(int id, String op, JSONObject a) throws Exception {
        switch (op) {
            case "start": {
                event("insets", insets);
                reply(id, new JSONObject().put("versionName", BuildConfig.VERSION_NAME).put("versionCode", BuildConfig.VERSION_CODE)
                        .put("signedIn", api.signedIn()).put("stay", stays()).put("notify", Alerts.on(this)).put("message", message));
                message = 0;
                return;
            }
            case "request": {
                String path = a.getString("path"), body = a.has("body") ? a.getJSONObject("body").toString() : null;
                Api.Result r = a.optBoolean("open") ? api.open(path, body) : api.request(path, body);
                if (r.status == 200 && a.has("newPassword")) api.remember(a.getString("newPassword"), (login, next) -> {
                    try { return new JSONObject(login).put("password", next).toString(); } catch (JSONException e) { return login; }
                });
                reply(id, result(r));
                return;
            }
            case "signin": {
                JSONObject body = a.getJSONObject("body");
                String login = a.getBoolean("stay") ? new JSONObject().put("username", body.getString("username"))
                        .put("password", body.getString("password")).toString() : null;
                Alerts.stop(this);
                reply(id, result(api.signIn(a.getString("path"), body.toString(), login)));
                return;
            }
            case "logout": Alerts.stop(this); api.signOut(); reply(id, new JSONObject()); return;
            case "forget": Alerts.stop(this); api.forget(); reply(id, new JSONObject()); return;
            case "ready": // the inbox is open: offer notifications once, then keep watching for mail
                if (Build.VERSION.SDK_INT >= 33 && !Alerts.allowed(this) && !Alerts.settings(this).getBoolean("asked", false)) {
                    Alerts.settings(this).edit().putBoolean("asked", true).apply();
                    runOnUiThread(() -> requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, ASK_NOTIFY));
                }
                Alerts.schedule(this);
                reply(id, new JSONObject());
                return;
            case "listed": Alerts.shown(this, a.getLong("newest")); getSystemService(NotificationManager.class).cancelAll(); reply(id, new JSONObject()); return;
            case "seen": getSystemService(NotificationManager.class).cancel((int) a.getLong("id")); reply(id, new JSONObject()); return;
            case "notify": {
                boolean on = a.getBoolean("on");
                Alerts.settings(this).edit().putBoolean("notify", on).commit();
                if (on && !Alerts.allowed(this)) { askNotify(id); return; }
                Alerts.schedule(this);
                reply(id, new JSONObject().put("on", on));
                return;
            }
            case "saveFile": runOnUiThread(() -> {
                    if (saveCall != 0) { fail(id, "Finish saving the other file first."); return; }
                    saveCall = id;
                    saveFile = a.optInt("id");
                    String name = a.optString("name").replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_");
                    try {
                        startActivityForResult(new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                                .setType("application/octet-stream").putExtra(Intent.EXTRA_TITLE, name.isEmpty() ? "attachment" : name), SAVE);
                    } catch (RuntimeException e) { saveCall = 0; fail(id, "This phone has no app for saving files."); }
                }); return;
            case "openUrl": {
                Uri u = Uri.parse(a.getString("url"));
                if (!"https".equals(u.getScheme()) && !"http".equals(u.getScheme())) throw new IOException("That link can't be opened.");
                runOnUiThread(() -> {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, u)); reply(id, new JSONObject()); }
                    catch (RuntimeException e) { fail(id, "No app can open that link."); }
                });
                return;
            }
            case "checkUpdate": reply(id, Updater.latest()); return;
            case "installUpdate": Updater.install(getApplicationContext(), a, p -> {
                    try { event("progress", new JSONObject().put("percent", p)); } catch (JSONException ignored) { }
                }); reply(id, new JSONObject()); return;
            default: fail(id, "Please update the app.");
        }
    }

    private boolean stays() { return new Vault(this).get("login") != null; }

    private void askNotify(int id) {
        notifyCall = id;
        runOnUiThread(() -> {
            if (Build.VERSION.SDK_INT >= 33 && (shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)
                    || !Alerts.settings(this).getBoolean("asked", false))) {
                Alerts.settings(this).edit().putBoolean("asked", true).apply();
                requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, ASK_NOTIFY);
            } else {
                answerNotify();
                startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName()));
            }
        });
    }

    private void answerNotify() {
        Alerts.schedule(this);
        if (notifyCall != 0) try { reply(notifyCall, new JSONObject().put("on", Alerts.on(this))); } catch (JSONException ignored) { }
        notifyCall = 0;
    }

    @Override public void onRequestPermissionsResult(int code, String[] p, int[] r) { if (code == ASK_NOTIFY) answerNotify(); }

    @Override protected void onActivityResult(int code, int result, Intent data) {
        if (code != SAVE || saveCall == 0) return;
        int id = saveCall, file = saveFile;
        saveCall = 0;
        Uri to = result == RESULT_OK && data != null ? data.getData() : null;
        if (to == null) { js("FF.reply(" + id + ",true,{saved:false})"); return; }
        pool.execute(() -> {
            boolean ok = false;
            try (OutputStream out = getContentResolver().openOutputStream(to)) {
                ok = out != null && api.request("/api/files/" + file, null, out).status == 200;
            } catch (IOException | RuntimeException ignored) { }
            if (ok) { js("FF.reply(" + id + ",true,{saved:true})"); return; }
            try { DocumentsContract.deleteDocument(getContentResolver(), to); } catch (Exception ignored) { }
            fail(id, "The attachment could not be saved.");
        });
    }

    /** A tapped notification. */
    @Override protected void onNewIntent(Intent i) {
        super.onNewIntent(i);
        long mid = i.getLongExtra("message", 0);
        try { if (mid > 0) event("openMessage", new JSONObject().put("id", mid)); } catch (JSONException ignored) { }
    }

    @Override protected void onPause() { super.onPause(); paused = true; }
    @Override protected void onResume() { super.onResume(); if (paused) event("resume", new JSONObject()); paused = false; }

    @SuppressWarnings("deprecation")
    @Override public void onBackPressed() {
        web.evaluateJavascript("window.FF?FF.back():false", handled -> { if (!"true".equals(handled)) moveTaskToBack(true); });
    }

    @Override protected void onDestroy() {
        pool.shutdown();
        WebView w = web;
        web = null;
        ((FrameLayout) w.getParent()).removeView(w);
        w.destroy();
        super.onDestroy();
    }
}
