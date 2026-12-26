package dev.remoteaudio.control.data

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Small key/value boundary so session and lease persistence can be unit tested. */
interface KeyValueStore {
    fun getString(key: String): String?
    fun putString(key: String, value: String)
    fun remove(key: String)
}

/**
 * Plain private SharedPreferences for non-secret UI data (recent searches and
 * last discovery snapshots). Secrets stay in [AndroidSecureStore].
 */
class AndroidPlainStore(context: Context) : KeyValueStore {
    private val prefs = context.applicationContext
        .getSharedPreferences("remote_audio_plain", Context.MODE_PRIVATE)

    @Synchronized
    override fun getString(key: String): String? = prefs.getString(key, null)

    @Synchronized
    override fun putString(key: String, value: String) {
        prefs.edit().putString(key, value).commit()
    }

    @Synchronized
    override fun remove(key: String) {
        prefs.edit().remove(key).commit()
    }
}

/**
 * Android Keystore-backed AES-256-GCM storage for the cookie jar, server
 * address, listener identity and listener lease. Values are encrypted before
 * being written to private SharedPreferences; the key never leaves the
 * AndroidKeyStore and cannot be backed up or exported.
 */
class AndroidSecureStore(context: Context) : KeyValueStore {
    private val prefs = context.applicationContext
        .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    @Synchronized
    override fun getString(key: String): String? {
        val encoded = prefs.getString(key, null) ?: return null
        return try {
            decrypt(encoded)
        } catch (_: Exception) {
            // A restored backup or invalidated keystore key cannot be read.
            prefs.edit().remove(key).commit()
            null
        }
    }

    @Synchronized
    override fun putString(key: String, value: String) {
        val encoded = encrypt(value)
        prefs.edit().putString(key, encoded).commit()
    }

    @Synchronized
    override fun remove(key: String) {
        prefs.edit().remove(key).commit()
    }

    private fun encrypt(plaintext: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val iv = cipher.iv
        val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        val combined = ByteArray(1 + iv.size + ciphertext.size)
        combined[0] = FORMAT_VERSION
        iv.copyInto(combined, destinationOffset = 1)
        ciphertext.copyInto(combined, destinationOffset = 1 + iv.size)
        return Base64.encodeToString(combined, Base64.NO_WRAP)
    }

    private fun decrypt(encoded: String): String {
        val combined = Base64.decode(encoded, Base64.NO_WRAP)
        require(combined.size > 1 + IV_BYTES)
        require(combined[0] == FORMAT_VERSION) { "unsupported secure storage version" }
        val iv = combined.copyOfRange(1, 1 + IV_BYTES)
        val ciphertext = combined.copyOfRange(1 + IV_BYTES, combined.size)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
        return String(cipher.doFinal(ciphertext), Charsets.UTF_8)
    }

    private fun getOrCreateKey(): SecretKey {
        val keyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        val existing = (keyStore.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.secretKey
        if (existing != null) return existing
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build(),
        )
        return generator.generateKey()
    }

    private companion object {
        const val PREFS_NAME = "remote_audio_secure"
        const val KEYSTORE = "AndroidKeyStore"
        const val KEY_ALIAS = "remote_audio_session_key_v1"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        const val FORMAT_VERSION: Byte = 1
    }
}
