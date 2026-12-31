package com.kiwiinit.channels.model

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.util.AtomicFile
import android.util.Base64
import android.util.Log
import androidx.compose.ui.graphics.asImageBitmap
import com.kiwiinit.channels.engine.Aim
import com.kiwiinit.channels.engine.wire
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.MessageDigest
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec
import kotlinx.serialization.Serializable

class Unsent(private val dir: File, private val forget: () -> Unit = {}, private val key: (Boolean) -> SecretKey?) {
    @Serializable
    private data class Photo(val id: String, val mime: String, val data: String)

    @Serializable
    private data class Row(
        val owner: String,
        val id: String,
        val code: String,
        val place: String,
        val to: Aim? = null,
        val body: String,
        val re: Int? = null,
        val at: Long,
        val n: Int,
        val photos: List<Photo>,
        val answer: Answering? = null,
        val why: String? = null,
    )

    var owner: String? = null
        private set
    private var next = 0

    private fun channel(owner: String, code: String) = File(File(dir, owner), hash(code))

    private fun file(owner: String, code: String, id: String) = AtomicFile(File(channel(owner, code), "$id$END"))

    private fun inside(folder: File): List<File> =
        if (folder.exists()) folder.listFiles()?.toList() ?: throw IOException("a folder can't be read") else emptyList()

    private fun rows(owner: String): List<File> = inside(File(dir, owner)).flatMap { inside(it) }.filter { it.name.endsWith(END) }

    fun claim(account: String?): Map<String, List<Pending>>? {
        val now = account?.let { hash(it) }
        if (now == owner) return null
        owner = now
        if (now == null) return emptyMap()
        try {
            for (other in inside(dir)) if (other.name != now) other.deleteRecursively()
            val files = rows(now)
            if (files.isEmpty()) {
                forget()
                return emptyMap()
            }
            val secret = key(false)
            if (secret == null) {
                File(dir, now).deleteRecursively()
                return emptyMap()
            }
            return open(files, now, secret)
        } catch (e: IOException) {
            // The folder can't be read now: the lines stay for the next start.
            Log.w(TAG, "the lines stay unread", e)
        } catch (e: VaultException) {
            // The key can't be read now: the lines stay for the next start.
            Log.w(TAG, "the lines stay unread", e)
        }
        return emptyMap()
    }

    private fun open(files: List<File>, owner: String, secret: SecretKey): Map<String, List<Pending>> {
        val found = files.mapNotNull { read(it, secret) }.filter { it.owner == owner }.sortedWith(compareBy<Row>({ it.at }, { it.n }))
        next = found.maxOfOrNull { it.n } ?: 0
        return found.groupBy(
            { Spot(it.code, it.place).id },
            { Pending(it.id, it.body, it.re, it.at, failed = true, why = it.why, attached = it.photos.map(::photo), to = it.to, answer = it.answer) },
        )
    }

    private fun read(file: File, secret: SecretKey): Row? =
        try {
            wire.decodeFromString(Row.serializer(), unseal(secret, AtomicFile(file).readFully()).decodeToString())
        } catch (e: IOException) {
            // It can't be read now: the file stays for the next start.
            null
        } catch (e: GeneralSecurityException) {
            // It can't be opened now: the file stays for the next start.
            null
        } catch (e: IllegalArgumentException) {
            // This build can't read it: the file stays for one that can.
            null
        }

    private fun photo(photo: Photo): Attached {
        val data = Base64.decode(photo.data, Base64.NO_WRAP)
        val look = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(data, 0, data.size, look)
        val small = BitmapFactory.Options().apply { inSampleSize = maxOf(1, maxOf(look.outWidth, look.outHeight) / PREVIEW) }
        val shown = BitmapFactory.decodeByteArray(data, 0, data.size, small) ?: Bitmap.createBitmap(UNSEEN, UNSEEN, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.GRAY) }
        return Attached(photo.id, shown.asImageBitmap(), data, photo.mime)
    }

    fun save(item: Pending, spot: Spot) {
        val mine = owner ?: return
        if (spot.place.startsWith("dm:") && item.to == null) return
        val photos = item.attached.map { Photo(it.id, it.mime, Base64.encodeToString(it.data, Base64.NO_WRAP)) }
        try {
            val secret = key(rows(mine).isEmpty()) ?: throw IOException("the lines on this phone have no key")
            next += 1
            val row = Row(mine, item.id, spot.code, spot.place, item.to, item.body, item.re, item.at, next, photos, item.answer, item.why)
            val data = seal(secret, wire.encodeToString(Row.serializer(), row).encodeToByteArray())
            channel(mine, spot.code).mkdirs()
            val file = file(mine, spot.code, item.id)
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

    fun drop(id: String, code: String) {
        val mine = owner ?: return
        file(mine, code, id).delete()
    }

    fun leave(code: String) {
        val mine = owner ?: return
        channel(mine, code).deleteRecursively()
    }

    fun wipe() {
        forget()
        dir.deleteRecursively()
        owner = null
    }

    companion object {
        private const val TAG = "unsent"
        private const val END = ".line"
        private const val PREVIEW = 512
        private const val UNSEEN = 64

        private fun hash(text: String): String = MessageDigest.getInstance("SHA-256").digest(text.encodeToByteArray()).joinToString("") { "%02x".format(it) }

        fun onPhone(context: Context): Unsent {
            val vault = Vault(context, "unsent", "channels.unsent")
            return Unsent(File(context.noBackupFilesDir, "unsent"), vault::wipe) { fresh ->
                val kept = vault.kept()
                when {
                    kept != null -> SecretKeySpec(kept, "AES")
                    fresh -> KeyGenerator.getInstance("AES").apply { init(256) }.generateKey().also { vault.save(it.encoded) }
                    else -> null
                }
            }
        }
    }
}
