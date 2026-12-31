package com.kiwiinit.channels

import android.graphics.Bitmap
import android.os.Looper
import androidx.compose.ui.graphics.ImageBitmap
import com.kiwiinit.channels.engine.Aim
import com.kiwiinit.channels.engine.EngineException
import com.kiwiinit.channels.model.AppModel
import com.kiwiinit.channels.model.Attached
import com.kiwiinit.channels.model.Pending
import com.kiwiinit.channels.model.Spot
import com.kiwiinit.channels.model.Unsent
import com.kiwiinit.channels.model.VaultException
import com.kiwiinit.channels.model.spotTitle
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34])
class KeptLinesTest {
    private val app = RuntimeEnvironment.getApplication()
    private val dir = File(app.noBackupFilesDir, "kept-test")
    private val spot = Spot(DEV, TWO_PEOPLE)
    private val secret: SecretKey = SecretKeySpec(ByteArray(32) { 7 }, "AES")
    private val sent = mutableListOf<JsonObject>()
    private val ana = Aim("ana-key", person = true)

    private fun lines(key: (Boolean) -> SecretKey? = { secret }) = Unsent(dir, key = key)

    private fun files() = dir.walk().filter { it.isFile }.toList()

    private fun settle() = shadowOf(Looper.getMainLooper()).idle()

    private fun opened(refuses: Boolean = false, account: String = "jow-key"): AppModel {
        val model = sample(app, lines()) { request ->
            sent += request
            if (refuses) throw EngineException("no connection")
            JsonPrimitive(954)
        }
        twoPeople(model)
        model.claim(account)
        return model
    }

    private fun refused(vararg photos: ByteArray): Pending {
        val model = opened(refuses = true)
        model.post(spot, "Tuesday is fine", null, photos.mapIndexed { i, data -> Attached("p$i", ImageBitmap(8, 8), data, "image/png") })
        settle()
        return model.pending.getValue(spot.id).single()
    }

    @Test
    fun aLineIsKeptWithItsPictureAndEveryTryIsTheSameLineToTheSamePerson() {
        val photo = ByteArrayOutputStream().also { Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888).compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
        refused(photo)
        assertFalse(files().any { "Tuesday" in it.readText() })

        val later = opened()
        settle()
        val kept = later.pending.getValue(spot.id).single()
        assertEquals("Tuesday is fine", kept.body)
        assertTrue(kept.failed)
        assertEquals(ana, kept.to)
        assertArrayEquals(photo, kept.attached.single().data)
        assertEquals(1, sent.size)

        later.retry(kept, spot)
        later.retry(kept, spot)
        settle()
        assertEquals(2, sent.size)
        assertEquals(listOf(kept.id, kept.id), sent.map { it.getValue("line").jsonObject.getValue("id").jsonPrimitive.content })
        assertEquals(listOf("ana-key", "ana-key"), sent.map { it.getValue("line").jsonObject.getValue("to").jsonObject.getValue("pk").jsonPrimitive.content })
        assertEquals(sent[0].getValue("imgs"), sent[1].getValue("imgs"))
        assertEquals(emptyList<File>(), files())
    }

    @Test
    fun aPictureWithoutAPreviewStaysWithItsLine() {
        val odd = "not a picture".toByteArray()
        refused(odd)
        val later = opened()
        val kept = later.pending.getValue(spot.id).single()
        assertArrayEquals(odd, kept.attached.single().data)
        later.retry(kept, spot)
        settle()
        assertEquals(1, sent.last().getValue("imgs").jsonArray.size)
    }

    @Test
    fun linesOfTheSameMomentKeepTheirOrder() {
        val lines = lines()
        lines.claim("jow-key")
        val bodies = (1..12).map { "line $it" }
        for (body in bodies) lines.save(Pending(id = "id-${body.hashCode()}", body = body, re = null, at = 5L, to = ana), spot)
        assertEquals(bodies, lines().claim("jow-key")!!.getValue(spot.id).map { it.body })
    }

    @Test
    fun anotherAccountNeverSeesTheLinesAndTheyAreGone() {
        refused()
        assertEquals(emptyMap<String, List<Pending>>(), opened(account = "maya-key").pending.toMap())
        assertEquals(emptyList<File>(), files())
        assertEquals(emptyMap<String, List<Pending>>(), opened().pending.toMap())
    }

    @Test
    fun signingInAsSomebodyElseInTheRunningAppTakesTheLinesAway() {
        val model = opened(refuses = true)
        model.post(spot, "Tuesday is fine", null)
        settle()
        val item = model.pending.getValue(spot.id).single()
        model.claim("maya-key")
        model.retry(item, spot)
        settle()
        assertEquals(1, sent.size)
        assertEquals(emptyList<File>(), files())
    }

    @Test
    fun aKeyThatCannotBeReadNowKeepsTheLinesForTheNextStart() {
        refused()
        val asked = mutableListOf<Boolean>()
        val shut = lines { fresh ->
            asked += fresh
            throw VaultException("the file can't be read", IOException("busy"))
        }
        assertEquals(emptyMap<String, List<Pending>>(), shut.claim("jow-key"))
        shut.save(Pending(id = "p2", body = "Thursday", re = null, at = 6L, to = ana), spot)
        assertEquals(listOf(false, false), asked)
        assertEquals("Tuesday is fine", opened().pending.getValue(spot.id).single().body)
    }

    @Test
    fun loadingNeverMakesAKeyAndTheFirstLineDoes() {
        val asked = mutableListOf<Boolean>()
        val lines = lines { fresh ->
            asked += fresh
            secret
        }
        lines.claim("jow-key")
        assertEquals(emptyList<Boolean>(), asked)
        lines.save(Pending(id = "p1", body = "one", re = null, at = 1L, to = ana), spot)
        lines.save(Pending(id = "p2", body = "two", re = null, at = 2L, to = ana), spot)
        assertEquals(listOf(true, false), asked)
    }

    @Test
    fun aSignOutCutShortAfterItsFirstStepLeavesNothingToRead() {
        refused()
        assertEquals(emptyMap<String, List<Pending>>(), lines { null }.claim("jow-key"))
        assertEquals(emptyList<File>(), files())
    }

    @Test
    fun theNextStartFinishesASignOutThatWasCutShort() {
        refused()
        val linked = File(app.noBackupFilesDir, "linked.bin").apply { writeBytes(ByteArray(40)) }
        val mark = File(app.noBackupFilesDir, "signing-out").apply { writeBytes(ByteArray(0)) }
        val model = AppModel(app, lines())
        assertFalse(model.vault.exists())
        assertFalse(linked.exists())
        assertFalse(mark.exists())
        assertEquals(emptyList<File>(), files())
    }

    @Test
    fun onlyAChannelLeftForGoodTakesItsLines() {
        refused()
        val model = opened()
        model.rooms.remove(DEV)
        assertEquals(1, opened().pending.getValue(spot.id).size)
        model.left("site")
        assertEquals(1, model.pending.getValue(spot.id).size)
        model.left(DEV)
        assertEquals(emptyMap<String, List<Pending>>(), model.pending.toMap())
        assertEquals(emptyList<File>(), files())
    }

    @Test
    fun aPersonWhoLeftKeepsTheirNameInTheTitle() {
        val model = opened()
        val room = model.rooms.getValue(DEV)
        assertEquals("Ana", room.copy(members = room.members.filter { it.name != "ana" }).spotTitle(TWO_PEOPLE))
    }
}
