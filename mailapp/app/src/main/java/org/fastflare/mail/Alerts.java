package org.fastflare.mail;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Looks for new mail about every 15 minutes (the shortest Android allows) and shows a notification. */
public final class Alerts extends JobService {
    private static final int JOB = 1;
    private static final String CHANNEL = "mail";
    private volatile Thread work;

    static SharedPreferences settings(Context c) { return c.getSharedPreferences("settings", MODE_PRIVATE); }

    static boolean allowed(Context c) {
        if (Build.VERSION.SDK_INT >= 33 && c.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return false;
        return c.getSystemService(NotificationManager.class).areNotificationsEnabled();
    }

    static boolean on(Context c) { return settings(c).getBoolean("notify", true) && allowed(c); }

    static void schedule(Context c) {
        JobScheduler jobs = c.getSystemService(JobScheduler.class);
        if (!on(c) || !new Api(BuildConfig.SERVER, new Vault(c)).signedIn()) { jobs.cancel(JOB); return; }
        if (jobs.getPendingJob(JOB) != null) return;
        jobs.schedule(new JobInfo.Builder(JOB, new ComponentName(c, Alerts.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPeriodic(15 * 60 * 1000L).setPersisted(true).build());
    }

    static void stop(Context c) {
        c.getSystemService(JobScheduler.class).cancel(JOB);
        c.getSystemService(NotificationManager.class).cancelAll();
        settings(c).edit().remove("newest").apply();
    }

    /** Mail up to this ID has been on screen, so it needs no notification. */
    static synchronized void shown(Context c, long newest) {
        if (newest > settings(c).getLong("newest", -1)) settings(c).edit().putLong("newest", newest).commit();
    }

    @Override public boolean onStartJob(JobParameters p) {
        work = new Thread(() -> {
            boolean retry = false;
            try { retry = !check(this); } catch (JSONException ignored) { }
            jobFinished(p, retry);
        });
        work.start();
        return true;
    }

    @Override public boolean onStopJob(JobParameters p) { return true; }

    static boolean check(Context c) throws JSONException {
        Api.Result r = new Api(BuildConfig.SERVER, new Vault(c)).request("/api/mail?folder=inbox&offset=0", null);
        if (r.status == 0) return false;
        if (r.status != 200) return true;
        JSONArray rows = new JSONObject(r.body).getJSONArray("rows");
        long before = settings(c).getLong("newest", -1);
        shown(c, rows.length() > 0 ? rows.getJSONObject(0).getLong("id") : 0);
        if (before < 0 || !on(c)) return true; // first look: nothing here is news
        int shown = 0;
        for (int i = rows.length() - 1; i >= 0; i--) {
            JSONObject m = rows.getJSONObject(i);
            if (m.getLong("id") > before && m.optInt("seen") == 0) { show(c, m); shown++; }
        }
        if (shown > 1) group(c, shown);
        return true;
    }

    private static Notification.Builder base(Context c, long id) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel(CHANNEL, "New mail", NotificationManager.IMPORTANCE_DEFAULT));
        Intent open = new Intent(c, MainActivity.class).setAction("open." + id).putExtra("message", id)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return new Notification.Builder(c, CHANNEL).setSmallIcon(R.drawable.ic_notify).setColor(0xffff6a4d)
                .setAutoCancel(true).setCategory(Notification.CATEGORY_EMAIL).setGroup("mail")
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setContentIntent(PendingIntent.getActivity(c, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
    }

    private static void show(Context c, JSONObject m) {
        String from = m.optString("sender").replaceAll("^\\s*\"?([^\"<]+?)\"?\\s*<.*$", "$1");
        String subject = m.optString("subject").isEmpty() ? "(No subject)" : m.optString("subject");
        String preview = m.optString("preview").replaceAll("\\s+", " ").trim();
        c.getSystemService(NotificationManager.class).notify((int) m.optLong("id"), base(c, m.optLong("id"))
                .setContentTitle(from).setContentText(subject)
                .setStyle(new Notification.BigTextStyle().bigText(preview.isEmpty() ? subject : subject + "\n" + preview)).build());
    }

    private static void group(Context c, int n) {
        c.getSystemService(NotificationManager.class).notify(0, base(c, 0)
                .setGroupSummary(true).setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN)
                .setContentTitle(n + " new messages").build());
    }
}
