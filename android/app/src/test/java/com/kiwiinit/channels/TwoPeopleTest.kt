package com.kiwiinit.channels

import android.graphics.Bitmap
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import com.github.takahirom.roborazzi.RobolectricDeviceQualifiers
import com.github.takahirom.roborazzi.captureRoboImage
import com.kiwiinit.channels.engine.EngineException
import com.kiwiinit.channels.engine.LaterException
import com.kiwiinit.channels.model.Attached
import com.kiwiinit.channels.model.Spot
import com.kiwiinit.channels.model.Unsent
import com.kiwiinit.channels.model.spotTitle
import com.kiwiinit.channels.theme.ChannelsTheme
import com.kiwiinit.channels.ui.ConversationScreen
import java.io.ByteArrayOutputStream
import java.io.File
import javax.crypto.spec.SecretKeySpec
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = RobolectricDeviceQualifiers.Pixel7)
class TwoPeopleTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()

    @get:Rule
    val rules: RuleChain = RuleChain.outerRule(Registered).around(compose)

    @Test
    fun anOpenQuestionSaysWhoReadsTheAnswerOnItsCardAndAboveTheBox() {
        val model = sample(RuntimeEnvironment.getApplication())
        twoPeople(model)
        compose.setContent {
            ChannelsTheme {
                Surface(Modifier.fillMaxSize()) { ConversationScreen(model, Spot(DEV, TWO_PEOPLE), back = {}) }
            }
        }
        compose.onNodeWithText("From here on, new messages are sent to you and Ana alone").assertExists()
        compose.onAllNodesWithText(NOTICE).assertCountEquals(1)
        compose.onNodeWithText("Something else…").performClick()
        compose.waitForIdle()
        compose.onAllNodesWithText(NOTICE).assertCountEquals(2)
        compose.onRoot().captureRoboImage("build/screens/two-people-answer.png")
    }

    @Test
    fun theTitleNamesThePersonTheConversationIsWith() {
        val model = sample(RuntimeEnvironment.getApplication())
        twoPeople(model)
        val room = model.rooms.getValue(DEV)
        assertEquals("Ana", room.spotTitle(TWO_PEOPLE))
        assertEquals("Codex Builder", room.spotTitle("dm:gentle-jaguar~jow"))
        assertEquals("Teamlead Channels", room.spotTitle(LEAD_CHAT))
        assertEquals("channels-dev", room.spotTitle("main"))
    }

    @Test
    fun aRefusedFirstLineSaysWhyAndCanBeTriedAgain() {
        val sent = mutableListOf<String>()
        val model = sample(RuntimeEnvironment.getApplication()) { request ->
            if (request.getValue("op").jsonPrimitive.content != "send") return@sample JsonNull
            sent += request.getValue("body").jsonPrimitive.content
            if (sent.size == 1) throw LaterException(WHY)
            JsonPrimitive(954)
        }
        twoPeople(model, room = false)
        compose.setContent {
            ChannelsTheme {
                Surface(Modifier.fillMaxSize()) { ConversationScreen(model, Spot(DEV, TWO_PEOPLE), back = {}) }
            }
        }
        compose.onAllNodesWithText(NOTICE).assertCountEquals(0)
        compose.onNode(hasSetTextAction()).performTextInput("Tuesday is fine")
        compose.onNodeWithContentDescription("Send").performClick()
        compose.waitForIdle()
        compose.onNodeWithText(WHY).assertExists()
        compose.onRoot().captureRoboImage("build/screens/two-people-refused.png")
        compose.onNodeWithContentDescription("Not delivered").performClick()
        compose.onNodeWithText("Try again").performClick()
        compose.waitForIdle()
        compose.onNodeWithText(WHY).assertDoesNotExist()
        compose.onNodeWithText("Tuesday is fine").assertExists()
        assertEquals(listOf("Tuesday is fine", "Tuesday is fine"), sent)
    }

    @Test
    fun aLineThatDidNotGoOutIsKeptWithItsPictureAndEveryTryIsTheSameLine() {
        val dir = File(RuntimeEnvironment.getApplication().noBackupFilesDir, "kept-test")
        val sent = mutableListOf<JsonObject>()
        val photo = ByteArrayOutputStream().also { Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888).compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
        fun lines() = Unsent(dir) { SecretKeySpec(ByteArray(32) { 7 }, "AES") }
        fun opened(refuses: Boolean) = sample(RuntimeEnvironment.getApplication(), lines()) { request ->
            sent += request
            if (refuses) throw EngineException("no connection")
            JsonPrimitive(954)
        }
        val spot = Spot(DEV, TWO_PEOPLE)
        opened(refuses = true).post(spot, "Tuesday is fine", null, listOf(Attached("p1", ImageBitmap(8, 8), photo, "image/png")))
        shadowOf(Looper.getMainLooper()).idle()
        assertFalse(dir.walk().filter { it.isFile }.any { "Tuesday" in it.readText() })

        val later = opened(refuses = false)
        later.readUnsent()
        shadowOf(Looper.getMainLooper()).idle()
        val kept = later.pending.getValue(spot.id).single()
        assertEquals("Tuesday is fine", kept.body)
        assertEquals(true, kept.failed)
        assertArrayEquals(photo, kept.attached.single().data)
        assertEquals(1, sent.size)

        later.retry(kept, spot)
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(listOf(kept.id, kept.id), sent.map { it.getValue("line").jsonObject.getValue("id").jsonPrimitive.content })
        assertEquals(listOf(1, 1), sent.map { it.getValue("imgs").jsonArray.size })
        assertEquals(emptyMap<String, Any>(), lines().all())
    }

    private companion object {
        const val WHY = "Ana's app is too old for direct messages like this and has to be updated first, so nothing was sent."
        const val NOTICE = "Everyone in the channel can read this"
    }
}
