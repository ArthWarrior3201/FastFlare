package org.fastflare.mail;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Keeps the sign-in encrypted with a key that lives in the phone's secure hardware and never leaves it. */
final class Vault implements Api.Store {
    private static final String KEY = "fastflare-mail";
    private final SharedPreferences prefs;

    Vault(Context c) { prefs = c.getSharedPreferences("vault", Context.MODE_PRIVATE); }

    private static synchronized SecretKey key() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        KeyStore.Entry e = ks.getEntry(KEY, null);
        if (e instanceof KeyStore.SecretKeyEntry) return ((KeyStore.SecretKeyEntry) e).getSecretKey();
        KeyGenerator g = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        g.init(new KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).build());
        return g.generateKey();
    }

    @Override public String get(String name) {
        String saved = prefs.getString(name, null);
        if (saved == null) return null;
        try {
            byte[] b = Base64.decode(saved, Base64.NO_WRAP);
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, b, 0, 12));
            return new String(c.doFinal(Arrays.copyOfRange(b, 12, b.length)), StandardCharsets.UTF_8);
        } catch (Exception e) {
            return null; // the phone's key is gone: they simply sign in again
        }
    }

    @Override public void put(String name, String value) {
        if (value == null) { prefs.edit().remove(name).commit(); return; }
        try {
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.ENCRYPT_MODE, key());
            byte[] iv = c.getIV(), data = c.doFinal(value.getBytes(StandardCharsets.UTF_8));
            byte[] all = Arrays.copyOf(iv, iv.length + data.length);
            System.arraycopy(data, 0, all, iv.length, data.length);
            prefs.edit().putString(name, Base64.encodeToString(all, Base64.NO_WRAP)).commit();
        } catch (Exception e) {
            throw new IllegalStateException("This phone could not store the sign-in safely.", e);
        }
    }
}
