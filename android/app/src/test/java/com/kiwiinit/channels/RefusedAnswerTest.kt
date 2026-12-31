package com.kiwiinit.channels

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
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
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import com.github.takahirom.roborazzi.RobolectricDeviceQualifiers
import com.github.takahirom.roborazzi.captureRoboImage
import com.kiwiinit.channels.engine.AskView
import com.kiwiinit.channels.engine.EngineException
import com.kiwiinit.channels.engine.MessageView
import com.kiwiinit.channels.model.AppModel
import com.kiwiinit.channels.model.Attached
import com.kiwiinit.channels.model.Draft
import com.kiwiinit.channels.model.Feed
import com.kiwiinit.channels.model.Spot
import com.kiwiinit.channels.model.Unsent
import com.kiwiinit.channels.theme.ChannelsTheme
import com.kiwiinit.channels.ui.ConversationScreen
import java.io.File
import javax.crypto.spec.SecretKeySpec
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = RobolectricDeviceQualifiers.Pixel7)
class RefusedAnswerTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()

    @get:Rule
    val rules: RuleChain = RuleChain.outerRule(Registered).around(compose)

    private val app = RuntimeEnvironment.getApplication()
    private val dir = File(app.noBackupFilesDir, "refused-test")
    private val spot = Spot(DEV, TWO_PEOPLE)
    private val sent = mutableListOf<JsonObject>()
    private var relay: suspend () -> Unit = { throw EngineException("no connection") }
    private var shown by mutableStateOf<AppModel?>(null)

    @Before
    fun show() {
        compose.setContent {
            ChannelsTheme {
                Surface(Modifier.fillMaxSize()) {
                    shown?.let { ConversationScreen(it, spot, back = {}) }
                }
            }
        }
    }

    @Test
    fun anAnswerIsKeptBeforeItIsClearThatItArrived() {
        relay = { CompletableDeferred<Unit>().await() }
        start(photo)
        answer(FIRST, "this one")
        close()

        relay = {}
        start()
        holdsTheAnswer()
        compose.onNodeWithText(UNCLEAR).assertExists()
        compose.onRoot().captureRoboImage("build/screens/two-people-answer-kept.png")
        send()
        assertEquals(2, sent.size)
        assertEquals(sent[0].getValue("line"), sent[1].getValue("line"))
        assertEquals(sent[0].getValue("imgs"), sent[1].getValue("imgs"))
        assertEquals("ana-key", sent[1].getValue("line").jsonObject.getValue("to").jsonObject.getValue("pk").jsonPrimitive.content)
        nothingIsKept()
    }

    @Test
    fun aRefusedAnswerComesBackAfterTheAppWasClosed() {
        start(photo)
        answer(FIRST, "this one")
        holdsTheAnswer()
        compose.onNodeWithText(REFUSED).assertExists()
        close()

        start()
        holdsTheAnswer()
        compose.onNodeWithText(REFUSED).assertExists()
        assertEquals(1, sent.size)
        assertEquals(1, sent[0].getValue("imgs").jsonArray.size)
    }

    @Test
    fun aRefusedAnswerThatWasChangedIsKeptAsItIsNowAndIsANewAnswer() {
        start()
        answer(FIRST, "this one")
        write("the other one")
        close()

        start()
        boxHas("the other one")
        send()
        assertNotEquals(lineOf(0), lineOf(1))
        send()
        assertEquals(lineOf(1), lineOf(2))
    }

    @Test
    fun aRefusedAnswerThatWasClearedDoesNotComeBack() {
        start()
        answer(FIRST, "this one")
        write("")
        compose.onNodeWithText(REFUSED).assertDoesNotExist()
        close()
        nothingIsKept()
    }

    @Test
    fun anAnswerRefusedAfterTheScreenWasLeftWaitsForItsReturn() {
        val gate = CompletableDeferred<Unit>()
        relay = {
            gate.await()
            throw EngineException("no connection")
        }
        val model = start(photo)
        answer(FIRST, "this one")
        close()
        compose.runOnIdle { gate.complete(Unit) }
        show(model)
        holdsTheAnswer()
        compose.onNodeWithText(REFUSED).assertExists()
        assertEquals(1, sent.size)
        assertEquals(true, model.draft(spot).isEmpty)
        assertEquals(0, model.pending[spot.id].orEmpty().size)
    }

    @Test
    fun anAnswerThatArrivesAfterTheScreenWasLeftIsGone() {
        val gate = CompletableDeferred<Unit>()
        relay = { gate.await() }
        val model = start(photo)
        answer(FIRST, "this one")
        close()
        compose.runOnIdle { gate.complete(Unit) }
        show(model)
        boxHas("")
        compose.onAllNodesWithContentDescription("Attached photo").assertCountEquals(0)
        assertEquals(1, sent.size)
        nothingIsKept()
    }

    @Test
    fun aSecondQuestionIsAnsweredBesideARefusedOne() {
        start(second = true)
        answer(FIRST, "this one")
        relay = {}
        open(SECOND)
        boxHas("")
        waits(1)
        write("me")
        send()
        assertEquals(listOf(FIRST.toString(), SECOND.toString()), sent.map { it.getValue("seq").jsonPrimitive.content })
        assertEquals("me", sent[1].getValue("text").jsonPrimitive.content)
        boxHas("")
        compose.onNodeWithText(WAITS).performClick()
        compose.waitForIdle()
        boxHas("this one")
        waits(0)
    }

    @Test
    fun aRefusedAnswerNeverEndsUpUnderAnotherQuestion() {
        val gate = CompletableDeferred<Unit>()
        relay = {
            gate.await()
            throw EngineException("no connection")
        }
        start(photo, second = true)
        answer(FIRST, "this one")
        open(SECOND)
        write("me")
        compose.runOnIdle { gate.complete(Unit) }
        compose.waitForIdle()
        boxHas("me")
        compose.onAllNodesWithContentDescription("Attached photo").assertCountEquals(0)
        waits(1)
        compose.onNodeWithText(WAITS).performClick()
        compose.waitForIdle()
        holdsTheAnswer()
    }

    @Test
    fun anAnswerThatTurnsUpInTheChannelLetsOnlyItsQuestionGo() {
        val model = uncertain()
        boxHas("this one")
        turnsUp(model)
        boxHas("my own line")
        isOpen("Which day do we ship?", 0)
        nothingIsKept()
    }

    @Test
    fun anotherQuestionStaysOpenWhenAnAnswerTurnsUp() {
        val model = uncertain()
        open(SECOND)
        waits(1)
        turnsUp(model)
        waits(0)
        boxHas("my own line")
        isOpen("Who writes the post?", 1)
        nothingIsKept()
    }

    private val photo get() = Draft(attached = listOf(Attached("p1", ImageBitmap(4, 4), ByteArray(8), "image/jpeg")))

    private fun uncertain(): AppModel {
        relay = { CompletableDeferred<Unit>().await() }
        start(second = true)
        answer(FIRST, "this one")
        close()
        return start(Draft("my own line"), second = true)
    }

    private fun turnsUp(model: AppModel) {
        compose.runOnIdle {
            val feed = model.feeds.getValue(spot.id)
            val mine = MessageView(60, "jow", System.currentTimeMillis().toDouble(), "msg", "this one", mine = true, line = lineOf(0))
            model.feeds[spot.id] = Feed(feed.messages + mine, whole = true)
            model.settle(DEV)
        }
        compose.waitForIdle()
    }

    private fun start(draft: Draft = Draft(), second: Boolean = false): AppModel {
        val model = sample(app, Unsent(dir) { SecretKeySpec(ByteArray(32) { 7 }, "AES") }) { request ->
            if (request.getValue("op").jsonPrimitive.content == "answer") {
                sent += request
                relay()
            }
            JsonNull
        }
        twoPeople(model, room = false)
        if (second) askAgain(model)
        model.claim("jow-key")
        model.keep(draft, spot)
        show(model)
        return model
    }

    private fun askAgain(model: AppModel) {
        val room = model.rooms.getValue(DEV)
        val feed = model.feeds.getValue(spot.id)
        val at = System.currentTimeMillis().toDouble()
        val question = MessageView(SECOND, "ana", at, "msg", "Who writes the post?", choices = listOf("Ana", "Jow"), waiting = true)
        model.feeds[spot.id] = Feed(feed.messages + question, whole = true)
        model.rooms[DEV] = room.copy(asks = room.asks + AskView(SECOND, "ana", question.body, at, "Question for you", question.choices, place = TWO_PEOPLE))
    }

    private fun show(model: AppModel?) {
        shown = model
        compose.waitForIdle()
    }

    private fun close() = show(null)

    private fun open(seq: Int) {
        val buttons = compose.onAllNodesWithText("Something else…")
        val tops = buttons.fetchSemanticsNodes().map { it.boundsInRoot.top }
        buttons[tops.indexOf(if (seq == FIRST) tops.min() else tops.max())].performClick()
        compose.waitForIdle()
    }

    private fun write(text: String) {
        compose.onNode(hasSetTextAction()).performTextReplacement(text)
        compose.waitForIdle()
    }

    private fun send() {
        compose.onNodeWithContentDescription("Send").performClick()
        compose.waitForIdle()
    }

    private fun answer(seq: Int, text: String) {
        open(seq)
        write(text)
        send()
    }

    private fun lineOf(i: Int) = sent[i].getValue("line").jsonObject.getValue("id").jsonPrimitive.content

    private fun boxHas(text: String) {
        compose.onNode(hasSetTextAction()).assert(hasText(text))
    }

    private fun holdsTheAnswer() {
        boxHas("this one")
        compose.onAllNodesWithContentDescription("Attached photo").assertCountEquals(1)
        isOpen("Which day do we ship?", 1)
    }

    private fun waits(count: Int) {
        compose.onAllNodesWithText(WAITS).assertCountEquals(count)
    }

    private fun isOpen(question: String, count: Int) {
        compose.onAllNodesWithText("Ana: $question").assertCountEquals(count)
    }

    private fun nothingIsKept() = assertEquals(emptyList<File>(), dir.walk().filter { it.isFile }.toList())

    private companion object {
        const val FIRST = 51
        const val SECOND = 54
        const val REFUSED = "Not sent: no connection"
        const val WAITS = "Not sent: Ana: Which day do we ship?"
        const val UNCLEAR = "The app was closed before it was clear whether this answer arrived."
    }
}
