package com.kiwiinit.channels

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import com.github.takahirom.roborazzi.RobolectricDeviceQualifiers
import com.kiwiinit.channels.engine.AskView
import com.kiwiinit.channels.engine.EngineException
import com.kiwiinit.channels.model.AppModel
import com.kiwiinit.channels.model.Attached
import com.kiwiinit.channels.model.Draft
import com.kiwiinit.channels.model.Pending
import com.kiwiinit.channels.model.Spot
import com.kiwiinit.channels.model.Unsent
import com.kiwiinit.channels.theme.ChannelsTheme
import com.kiwiinit.channels.ui.Dock
import com.kiwiinit.channels.ui.NeedsList
import java.io.File
import javax.crypto.spec.SecretKeySpec
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = RobolectricDeviceQualifiers.Pixel7)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class AnswerTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()

    @get:Rule
    val rules: RuleChain = RuleChain.outerRule(Registered).around(compose)

    @Test
    fun aTypedAnswerThatDoesNotSendStaysWithWhy() {
        details()
        compose.onAllNodesWithText("Something else")[0].performClick()
        compose.onNode(hasSetTextAction()).performClick().performTextInput("Not tonight")
        compose.onNodeWithContentDescription("Send answer").performClick()
        compose.waitForIdle()
        compose.onNode(hasSetTextAction()).assert(hasText("Not tonight"))
        compose.onNodeWithText("Couldn't send · Try again").assertExists()
    }

    @Test
    fun aChoiceThatDoesNotSendSaysSo() {
        details()
        compose.onNodeWithText("Remove it").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("Couldn't send · Try again").assertExists()
    }

    private val sent = mutableListOf<JsonObject>()

    @Test
    fun aPhotoGoesOutInsideItsAnswer() {
        var answeringNow = true
        withPhoto { answeringNow = false }
        compose.onNode(hasSetTextAction()).performTextInput("this one")
        compose.onNodeWithContentDescription("Send").performClick()
        compose.waitForIdle()
        assertEquals(listOf("answer"), sent.map { it.getValue("op").jsonPrimitive.content })
        assertEquals("this one", sent[0].getValue("text").jsonPrimitive.content)
        assertEquals(ASK_SEQ.toString(), sent[0].getValue("seq").jsonPrimitive.content)
        assertEquals(1, (sent[0].getValue("imgs") as JsonArray).size)
        assertFalse(answeringNow)
    }

    @Test
    fun anAnswerRefusedAfterTheScreenWasLeftIsBackInTheBoxOnce() {
        val left = answeredWhileAway { throw EngineException("no connection") }
        compose.onNode(hasSetTextAction()).assert(hasText("this one"))
        compose.onAllNodesWithContentDescription("Attached photo").assertCountEquals(1)
        compose.onNodeWithText("Not sent: no connection").assertExists()
        assertEquals(listOf("answer"), left.sent())
        assertEquals(0, left.model.pending[Spot(DEV).id].orEmpty().size)
    }

    @Test
    fun anAnswerThatArrivesAfterTheScreenWasLeftIsGoneFromTheBox() {
        val left = answeredWhileAway {}
        compose.onNode(hasSetTextAction()).assert(hasText(""))
        compose.onNodeWithContentDescription("Attached photo").assertDoesNotExist()
        assertEquals(listOf("answer"), left.sent())
        assertEquals(emptyList<Pending>(), left.model.pending[Spot(DEV).id].orEmpty())
    }

    private inner class Left(val model: AppModel) {
        fun sent() = this@AnswerTest.sent.map { it.getValue("op").jsonPrimitive.content }
    }

    private fun answeredWhileAway(answers: () -> Unit): Left {
        val app = RuntimeEnvironment.getApplication()
        val dir = File(app.noBackupFilesDir, "away-test")
        val gate = CompletableDeferred<Unit>()
        val model = sample(app, Unsent(dir) { SecretKeySpec(ByteArray(32) { 7 }, "AES") }) { request ->
            sent += request
            gate.await()
            answers()
            JsonNull
        }
        model.claim("jow-key")
        val spot = Spot(DEV)
        model.keep(Draft(attached = listOf(Attached("p1", ImageBitmap(4, 4), ByteArray(8), "image/jpeg"))), spot)
        val room = model.rooms.getValue(DEV)
        val ask = room.asks.first { it.seq == ASK_SEQ }
        var open by mutableStateOf(true)
        var answering by mutableStateOf<AskView?>(ask)
        val focus = FocusRequester()
        compose.setContent {
            ChannelsTheme {
                Surface(Modifier.fillMaxSize()) {
                    if (open) Dock(model, room, spot, replyTo = null, answering = answering, focus = focus, clearReply = {}, clearAnswer = {})
                }
            }
        }
        val left = Left(model)
        compose.onNode(hasSetTextAction()).performTextInput("this one")
        compose.onNodeWithContentDescription("Send").performClick()
        compose.waitForIdle()
        open = false
        compose.waitForIdle()
        assertTrue(model.draft(spot).isEmpty)
        answering = null
        open = true
        compose.waitForIdle()
        compose.onNodeWithContentDescription("Attached photo").assertDoesNotExist()
        gate.complete(Unit)
        compose.waitForIdle()
        return left
    }

    @Test
    fun aPhotoAloneDoesNotAnswerAQuestion() {
        withPhoto {}
        compose.onNodeWithContentDescription("Attached photo").assertExists()
        compose.onNodeWithContentDescription("Send").assertDoesNotExist()
        assertEquals(0, sent.size)
    }

    private fun withPhoto(clearAnswer: () -> Unit) {
        val model = sample(RuntimeEnvironment.getApplication()) { request ->
            sent += request
            JsonNull
        }
        model.claim("jow-key")
        val spot = Spot(DEV)
        model.keep(Draft(attached = listOf(Attached("p1", ImageBitmap(4, 4), ByteArray(8), "image/jpeg"))), spot)
        val room = model.rooms.getValue(DEV)
        val ask = room.asks.first { it.seq == ASK_SEQ }
        val focus = FocusRequester()
        compose.setContent {
            ChannelsTheme {
                Surface(Modifier.fillMaxSize()) {
                    Dock(model, room, spot, replyTo = null, answering = ask, focus = focus, clearReply = {}, clearAnswer = clearAnswer)
                }
            }
        }
        compose.waitForIdle()
    }

    private fun details() {
        val model = sample(RuntimeEnvironment.getApplication())
        compose.setContent {
            ChannelsTheme {
                Surface(Modifier.fillMaxSize()) { NeedsList(model) }
            }
        }
        compose.waitForIdle()
    }

    private companion object {
        const val ASK_SEQ = 7
    }
}
