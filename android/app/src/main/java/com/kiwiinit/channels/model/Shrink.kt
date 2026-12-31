package com.kiwiinit.channels.model

import android.content.Context
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.net.Uri
import android.os.Build
import androidx.compose.ui.graphics.asImageBitmap
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private const val PREVIEW_SIDE = 512

suspend fun shrink(context: Context, uri: Uri): Attached? =
    withContext(Dispatchers.IO) {
        try {
            val source = ImageDecoder.createSource(context.contentResolver, uri)
            val full = ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
                val (w, h) = capped(info.size.width, info.size.height)
                decoder.setTargetSize(w, h)
                decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            }
            val webp = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
            val format = if (webp) Bitmap.CompressFormat.WEBP_LOSSY else Bitmap.CompressFormat.JPEG
            var drawn = full
            val fit = fitImage(full.width, full.height, MAX_IMAGE_BYTES, if (webp) WEBP_FLOOR else JPEG_FLOOR) { w, h, quality ->
                if (drawn.width != w || drawn.height != h) drawn = Bitmap.createScaledBitmap(full, w, h, true)
                val out = ByteArrayOutputStream()
                if (drawn.compress(format, quality, out)) out.toByteArray() else null
            } ?: return@withContext null
            val thumb = PREVIEW_SIDE.toFloat() / maxOf(drawn.width, drawn.height)
            val preview = if (thumb < 1f) Bitmap.createScaledBitmap(drawn, maxOf(1, (drawn.width * thumb).toInt()), maxOf(1, (drawn.height * thumb).toInt()), true) else drawn
            Attached(UUID.randomUUID().toString(), preview.asImageBitmap(), fit.bytes, if (webp) "image/webp" else "image/jpeg")
        } catch (e: IOException) {
            // A file the decoder can't read isn't attached; the others still are.
            null
        }
    }
