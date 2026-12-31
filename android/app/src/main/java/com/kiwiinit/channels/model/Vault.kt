package com.kiwiinit.channels.model

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class VaultException(why: String, cause: Throwable) : Exception(why, cause)

fun seal(key: SecretKey, data: ByteArray): ByteArray {
    val cipher = Cipher.getInstance(MODE)
    cipher.init(Cipher.ENCRYPT_MODE, key)
    return cipher.iv + cipher.doFinal(data)
}

fun unseal(key: SecretKey, sealed: ByteArray): ByteArray {
    val cipher = Cipher.getInstance(MODE)
    cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG, sealed, 0, IV))
    return cipher.doFinal(sealed, IV, sealed.size - IV)
}

private const val MODE = "AES/GCM/NoPadding"
private const val IV = 12
private const val TAG = 128

class Vault(context: Context, name: String = "linked", private val alias: String = "channels.linked") {
    private val file = AtomicFile(File(context.noBackupFilesDir, "$name.bin"))
    private val backup = File(file.baseFile.path + ".bak")

    fun exists(): Boolean = file.baseFile.exists() || backup.exists()

    fun load(): ByteArray? {
        if (!exists()) return null
        return try {
            val sealed = file.readFully()
            if (sealed.size <= IV) return null
            unseal(key(), sealed)
        } catch (e: GeneralSecurityException) {
            // A key the keystore lost (a restore to another phone, a wiped lock screen) can't open it: this phone links again.
            null
        } catch (e: IOException) {
            // An unreadable file is the same as none: this phone links again.
            null
        } catch (e: ProviderException) {
            // The keystore failed this time, not for good: the keys stay and the caller says so.
            throw VaultException("the keystore didn't answer (${e.message ?: "no reason given"})", e)
        }
    }

    fun kept(): ByteArray? {
        if (!exists()) return null
        return try {
            val sealed = file.readFully()
            if (sealed.size <= IV) throw IOException("the file is cut short")
            unseal(made() ?: throw GeneralSecurityException("its key isn't in the keystore"), sealed)
        } catch (e: GeneralSecurityException) {
            // It is there and can't be opened now, which is not the same as none.
            throw VaultException("the keystore couldn't open it (${e.message ?: "no reason given"})", e)
        } catch (e: IOException) {
            // It is there and can't be read now, which is not the same as none.
            throw VaultException("the file can't be read (${e.message ?: "no reason given"})", e)
        } catch (e: ProviderException) {
            // The keystore failed this time, not for good.
            throw VaultException("the keystore didn't answer (${e.message ?: "no reason given"})", e)
        }
    }

    fun save(data: ByteArray) {
        val out = try {
            file.startWrite()
        } catch (e: IOException) {
            // Nothing was written; the keys stay as they were and the caller says so.
            throw VaultException("the disk refused it (${e.message ?: "no reason given"})", e)
        }
        try {
            out.write(seal(key(), data))
            file.finishWrite(out)
        } catch (e: GeneralSecurityException) {
            // The keystore refused: the old file stays whole and the caller says so.
            file.failWrite(out)
            throw VaultException("the keystore refused it (${e.message ?: "no reason given"})", e)
        } catch (e: IOException) {
            // The disk refused: the old file stays whole and the caller says so.
            file.failWrite(out)
            throw VaultException("the disk refused it (${e.message ?: "no reason given"})", e)
        } catch (e: ProviderException) {
            // The keystore failed this time: the old file stays whole and the caller says so.
            file.failWrite(out)
            throw VaultException("the keystore refused it (${e.message ?: "no reason given"})", e)
        }
    }

    fun wipe() {
        file.delete()
        try {
            store().deleteEntry(alias)
        } catch (e: GeneralSecurityException) {
            // The file is gone already; a key left behind opens nothing.
        } catch (e: IOException) {
            // The file is gone already; a key left behind opens nothing.
        } catch (e: ProviderException) {
            // The file is gone already; a key left behind opens nothing.
        }
    }

    private fun store(): KeyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }

    private fun made(): SecretKey? = store().getKey(alias, null) as? SecretKey

    private fun key(): SecretKey {
        made()?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return generator.generateKey()
    }

    private companion object {
        const val KEYSTORE = "AndroidKeyStore"
    }
}
