package org.fastflare.mail;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

/**
 * Talks to the FastFlare Mail server. Plain Java, so it can be tested without a phone.
 * The server's sign-ins last 12 hours; when one runs out and the person chose to stay
 * signed in, this signs in again and repeats the request, so they never notice.
 */
final class Api {
    interface Store {
        String get(String key);
        void put(String key, String value); // null removes
    }

    static final class Result {
        final int status; // 0 = the server could not be reached
        final String body;
        Result(int status, String body) { this.status = status; this.body = body; }
    }

    private static final String COOKIE = "__Host-ffmail=";
    // Proves the security answer was right; lives ten minutes and is never written to storage.
    private static final String RESET = "__Host-ffreset=";
    private volatile String reset;
    private static final Object SIGN_IN = new Object();
    private final String base;
    private final Store store;

    Api(String base, Store store) { this.base = base; this.store = store; }

    boolean signedIn() { return store.get("cookie") != null || store.get("login") != null; }

    void forget() { store.put("cookie", null); store.put("login", null); }

    /** Signs in or up. login is kept (encrypted) only when the person asked to stay signed in. */
    Result signIn(String path, String body, String login) {
        synchronized (SIGN_IN) {
            store.put("cookie", null);
            Result r = send(path, body, null);
            if (ok(r)) store.put("login", login);
            return r;
        }
    }

    void signOut() {
        if (store.get("cookie") != null) send("/api/logout", "{}", null);
        forget();
    }

    Result request(String path, String body) { return request(path, body, null); }

    /** For the pages that work without being signed in. */
    Result open(String path, String body) { return send(path, body, null); }

    /** After the server accepted a new password, the remembered sign-in must use it too. */
    void remember(String newLoginPassword, java.util.function.BinaryOperator<String> replace) {
        synchronized (SIGN_IN) {
            String login = store.get("login");
            if (login != null) store.put("login", replace.apply(login, newLoginPassword));
        }
    }

    /** With out set, a successful reply is written there instead of being returned. */
    Result request(String path, String body, OutputStream out) {
        String used = store.get("cookie");
        Result r = used == null ? new Result(401, "") : send(path, body, out);
        if (r.status != 401 || store.get("login") == null) return r;
        synchronized (SIGN_IN) {
            String now = store.get("cookie");
            if (now == null || now.equals(used)) { // nobody else has renewed it meanwhile
                String login = store.get("login");
                if (login == null) return r;
                store.put("cookie", null);
                Result again = send("/api/login", login, null);
                if (again.status == 401) return again;       // the password no longer works
                if (!ok(again)) return new Result(0, "");     // busy or unreachable: try later, stay signed in
            }
        }
        return send(path, body, out);
    }

    private static boolean ok(Result r) { return r.status >= 200 && r.status < 300; }

    private Result send(String path, String body, OutputStream out) {
        HttpURLConnection c = null;
        try {
            if (!path.startsWith("/")) throw new IOException("bad path");
            c = (HttpURLConnection) new URL(base + path).openConnection();
            c.setInstanceFollowRedirects(false);
            c.setConnectTimeout(15000);
            c.setReadTimeout(60000);
            c.setUseCaches(false);
            c.setRequestProperty("Accept", "application/json");
            c.setRequestProperty("User-Agent", "FastFlareMail-Android");
            String cookie = store.get("cookie");
            boolean recovering = reset != null && path.startsWith("/api/recovery/");
            if (cookie != null || recovering) c.setRequestProperty("Cookie",
                    (cookie == null ? "" : COOKIE + cookie) + (cookie != null && recovering ? "; " : "") + (recovering ? RESET + reset : ""));
            if (body != null) {
                byte[] data = body.getBytes(StandardCharsets.UTF_8);
                c.setRequestMethod("POST");
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json");
                c.setRequestProperty("X-Webmail", "1");
                // A fresh connection and a fixed length stop Java from quietly repeating a POST,
                // which could send the same mail twice.
                c.setRequestProperty("Connection", "close");
                c.setFixedLengthStreamingMode(data.length);
                try (OutputStream o = c.getOutputStream()) { o.write(data); }
            }
            int status = c.getResponseCode();
            for (Map.Entry<String, List<String>> h : c.getHeaderFields().entrySet()) {
                if (h.getKey() == null || !h.getKey().equalsIgnoreCase("Set-Cookie")) continue;
                for (String v : h.getValue()) {
                    if (v.startsWith(RESET)) {
                        String token = v.substring(RESET.length()).split(";", 2)[0].replace("\"", "");
                        reset = token.isEmpty() ? null : token;
                    }
                    if (!v.startsWith(COOKIE)) continue;
                    String value = v.substring(COOKIE.length()).split(";", 2)[0].replace("\"", "");
                    store.put("cookie", value.isEmpty() ? null : value);
                }
            }
            boolean good = status >= 200 && status < 300;
            InputStream in = good ? c.getInputStream() : c.getErrorStream();
            if (in == null) return new Result(status, "");
            try (InputStream i = in) {
                if (good && out != null) { copy(i, out, Long.MAX_VALUE); return new Result(status, ""); }
                ByteArrayOutputStream text = new ByteArrayOutputStream();
                copy(i, text, 8 << 20);
                return new Result(status, new String(text.toByteArray(), StandardCharsets.UTF_8));
            }
        } catch (IOException e) {
            return new Result(0, "");
        } finally {
            if (c != null) c.disconnect();
        }
    }

    static void copy(InputStream in, OutputStream out, long max) throws IOException {
        byte[] b = new byte[32768];
        long total = 0;
        for (int n; (n = in.read(b)) > 0; ) {
            if ((total += n) > max) throw new IOException("too large");
            out.write(b, 0, n);
        }
    }
}
