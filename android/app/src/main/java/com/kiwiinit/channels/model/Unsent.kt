package com.kiwiinit.channels.model

import android.content.Context
import android.graphics.BitmapFactory
import android.util.AtomicFile
import android.util.Base64
import android.util.Log
import androidx.compose.ui.graphics.asImageBitmap
import com.kiwiinit.channels.engine.wire
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec
import kotlinx.serialization.Serializable

class Unsent(private val dir: File, private val forget: () -> Unit = {}, private val key: () -> SecretKey) {
    @Serializable
    private data class Photo(val id: String, val mime: String, val data: String)

    @Serializable
    private data class Row(val id: String, val code: String, val place: String, val body: String, val re: Int?, val at: Long, val photos: List<Photo>)

    private var secret: SecretKey? = null

    private fun secret(): SecretKey = secret ?: key().also { secret = it }

    private fun file(id: String) = AtomicFile(File(dir, "$id.line"))

    fun save(item: Pending, spot: Spot) {
        val photos = item.attached.map { Photo(it.id, it.mime, Base64.encodeToString(it.data, Base64.NO_WRAP)) }
        val row = Row(item.id, spot.code, spot.place, item.body, item.re, item.at, photos)
        try {
            val data = seal(secret(), wire.encodeToString(Row.serializer(), row).encodeToByteArray())
            dir.mkdirs()
            val file = file(item.id)
            val out = file.startWrite()
            try {
                out.write(data)
                file.finishWrite(out)
            } catch (e: IOException) {
                file.failWrite(out)
                throw e
            }
        } catch (e: IOException) {
            // The disk refused: the line still goes out and shows, it is only not kept over a close.
            Log.w(TAG, "a line wasn't kept", e)
        } catch (e: GeneralSecurityException) {
            // The key didn't work this time: the line still goes out and shows, it is only not kept over a close.
            Log.w(TAG, "a line wasn't kept", e)
        } catch (e: VaultException) {
            // The keystore didn't answer: the line still goes out and shows, it is only not kept over a close.
            Log.w(TAG, "a line wasn't kept", e)
        }
    }

    fun all(): Map<String, List<Pending>> {
        val ids = dir.list().orEmpty().filter { it.endsWith(END) }.map { it.removeSuffix(END) }
        return ids.mapNotNull(::read).sortedBy { it.second.at }.groupBy({ it.first }, { it.second })
    }

    private fun read(id: String): Pair<String, Pending>? =
        try {
            val row = wire.decodeFromString(Row.serializer(), unseal(secret(), file(id).readFully()).decodeToString())
            Spot(row.code, row.place).id to Pending(row.id, row.body, row.re, row.at, failed = true, attached = row.photos.mapNotNull(::photo))
        } catch (e: IOException) {
            // It can't be read now: the file stays for the next start.
            null
        } catch (e: GeneralSecurityException) {
            // It can't be opened now: the file stays for the next start.
            null
        } catch (e: VaultException) {
            // The keystore didn't answer: the file stays for the next start.
            null
        } catch (e: IllegalArgumentException) {
            // This build can't read it: the file stays for one that can.
            null
        }

    private fun photo(photo: Photo): Attached? {
        val data = Base64.decode(photo.data, Base64.NO_WRAP)
        val look = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(data, 0, data.size, look)
        val small = BitmapFactory.Options().apply { inSampleSize = maxOf(1, maxOf(look.outWidth, look.outHeight) / PREVIEW) }
        return BitmapFactory.decodeByteArray(data, 0, data.size, small)?.let { Attached(photo.id, it.asImageBitmap(), data, photo.mime) }
    }

    fun drop(id: String) = file(id).delete()

    fun wipe() {
        dir.deleteRecursively()
        secret = null
        forget()
    }

    companion object {
        private const val TAG = "unsent"
        private const val END = ".line"
        private const val PREVIEW = 512

        fun onPhone(context: Context): Unsent {
            val vault = Vault(context, "unsent", "channels.unsent")
            return Unsent(File(context.noBackupFilesDir, "unsent"), vault::wipe) {
                val kept = vault.load()
                if (kept != null) {
                    SecretKeySpec(kept, "AES")
                } else {
                    KeyGenerator.getInstance("AES").apply { init(256) }.generateKey().also { vault.save(it.encoded) }
                }
            }
        }
    }
}
