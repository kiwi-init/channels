package com.kiwiinit.channels

import android.net.Uri
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.ActivityResultRegistryOwner
import androidx.activity.result.contract.ActivityResultContract
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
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
import androidx.core.app.ActivityOptionsCompat
import com.github.takahirom.roborazzi.RobolectricDeviceQualifiers
import com.github.takahirom.roborazzi.captureRoboImage
import com.kiwiinit.channels.engine.AskView
import com.kiwiinit.channels.engine.Connection
import com.kiwiinit.channels.engine.EngineException
import com.kiwiinit.channels.engine.MessageView
import com.kiwiinit.channels.model.AppModel
import com.kiwiinit.channels.model.Attached
import com.kiwiinit.channels.model.Buzz
import com.kiwiinit.channels.model.Draft
import com.kiwiinit.channels.model.Feed
import com.kiwiinit.channels.model.Pending
import com.kiwiinit.channels.model.Spot
import com.kiwiinit.channels.model.Unsent
import com.kiwiinit.channels.theme.ChannelsTheme
import com.kiwiinit.channels.ui.ConversationScreen
import java.io.File
import java.time.Duration
import javax.crypto.spec.SecretKeySpec
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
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
import org.robolectric.Shadows.shadowOf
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

    private var choice = listOf(photoAt(0))
    private var holding = false
    private var held: Int? = null

    private val gallery = object : ActivityResultRegistryOwner {
        override val activityResultRegistry = object : ActivityResultRegistry() {
            override fun <I, O> onLaunch(requestCode: Int, contract: ActivityResultContract<I, O>, input: I, options: ActivityOptionsCompat?) {
                if (holding) held = requestCode else dispatchResult(requestCode, choice)
            }
        }
    }

    @Before
    fun show() {
        compose.setContent {
            ChannelsTheme {
                CompositionLocalProvider(LocalActivityResultRegistryOwner provides gallery) {
                    Surface(Modifier.fillMaxSize()) {
                        shown?.let { ConversationScreen(it, spot, back = {}) }
                    }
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

    @Test
    fun aRefusedAnswerThatIsThrownAwayIsGone() {
        start(photo)
        answer(FIRST, "this one")
        throwAway()
        isOpen("Which day do we ship?", 0)
        boxHas("")
        pictures(0)
        nothingIsKept()
        close()
        nothingIsKept()
    }

    @Test
    fun aRetryThatFailsAfterItsAnswerTurnedUpCountsAsSent() {
        val gate = CompletableDeferred<Unit>()
        val model = uncertain()
        val felt = mutableListOf<Buzz>()
        val ear = CoroutineScope(Dispatchers.Unconfined)
        ear.launch { model.buzz.collect { felt += it } }
        relay = { refuseAfter(gate) }
        send()
        turnsUp(model, settles = false)
        assertEquals(1, model.answers[spot.id].orEmpty().size)
        finish(gate)
        ear.cancel()
        assertEquals(emptyList<Buzz>(), felt)
        compose.onNodeWithText(REFUSED).assertDoesNotExist()
        isOpen("Which day do we ship?", 0)
        boxHas("my own line")
        nothingIsKept()
    }

    @Test
    fun aRetryShowsItsOwnAnswerAndTakesNoChanges() {
        val gate = CompletableDeferred<Unit>()
        relay = { CompletableDeferred<Unit>().await() }
        start(photo)
        answer(FIRST, "this one")
        close()
        val model = start(Draft("my own line"))
        relay = { refuseAfter(gate) }
        send()
        compose.onNodeWithText("this one").assertExists()
        compose.onNode(hasSetTextAction()).assertDoesNotExist()
        pictures(1)
        compose.onNodeWithContentDescription("Remove").assertDoesNotExist()
        compose.onNodeWithContentDescription("Add photos").assertIsNotEnabled()
        finish(gate)
        holdsTheAnswer()
        compose.onNodeWithText(REFUSED).assertExists()
        relay = {}
        send()
        boxHas("my own line")
        pictures(0)
        close()
        assertEquals("my own line", model.draft(spot).text)
        assertEquals(0, model.draft(spot).attached.size)
    }

    @Test
    fun aPictureTakenOutIsSavedAtOnceAndWordsAfterAPause() {
        start(photo)
        answer(FIRST, "this one")
        compose.onNodeWithContentDescription("Remove").performClick()
        compose.waitForIdle()
        assertEquals(0, onDisk().attached.size)
        assertEquals("this one", onDisk().body)
        write("the other one")
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(600))
        assertEquals("the other one", onDisk().body)
        assertEquals("no connection", onDisk().why)
    }

    @Test
    fun aPictureThatIsReadyAfterItsAnswerWasThrownAwayGoesNowhere() {
        val model = start()
        answer(FIRST, "this one")
        val ready = pick(model).single()
        throwAway()
        finish(ready, late())
        boxHas("")
        noPictureAnywhere(model)
        nothingIsKept()
    }

    @Test
    fun aPictureThatIsReadyAfterItsAnswerTurnedUpGoesNowhere() {
        val model = uncertain()
        val ready = pick(model).single()
        turnsUp(model)
        finish(ready, late())
        boxHas("my own line")
        noPictureAnywhere(model)
        assertEquals("my own line", model.draft(spot).text)
    }

    @Test
    fun sendWaitsForAPictureThatIsNotReady() {
        val model = start(Draft("my own line"))
        val ready = pick(model, 2)
        slots(2)
        compose.onNodeWithContentDescription("Send").assertIsNotEnabled()
        compose.onRoot().captureRoboImage("build/screens/two-people-photo-loading.png")
        compose.onAllNodesWithContentDescription("Remove")[1].performClick()
        compose.waitForIdle()
        slots(1)
        compose.onNodeWithContentDescription("Send").assertIsNotEnabled()
        finish(ready[0], late())
        slots(0)
        pictures(1)
        compose.onNodeWithContentDescription("Send").assertIsEnabled()
        finish(ready[1], late())
        pictures(1)
    }

    @Test
    fun aRetryWaitsForAPictureUnlessItIsTakenAway() {
        val model = start()
        answer(FIRST, "this one")
        val ready = pick(model).single()
        compose.onNodeWithContentDescription("Send").assertIsNotEnabled()
        compose.onNodeWithContentDescription("Remove").performClick()
        relay = {}
        send()
        assertEquals(2, sent.size)
        assertEquals(0, sent[1].getValue("imgs").jsonArray.size)
        finish(ready, late())
        noPictureAnywhere(model)
        nothingIsKept()
    }

    @Test
    fun aPictureThatCannotBeReadIsSaidAndSendsNothing() {
        val model = start(Draft("my own line"))
        val ready = pick(model).single()
        finish(ready, null)
        slots(0)
        pictures(0)
        compose.onNodeWithText("1 photo couldn't be added").assertExists()
        compose.onNodeWithContentDescription("Send").assertIsEnabled()
        assertEquals(0, model.pending[spot.id].orEmpty().size)
        send()
        compose.onNodeWithText("1 photo couldn't be added").assertDoesNotExist()
    }

    @Test
    fun aPictureThatMayNotBeReadDoesNotHoldUpTheNext() {
        val model = start(Draft("my own line"))
        val ready = pick(model, 2)
        compose.runOnIdle { ready[0].completeExceptionally(SecurityException("reading is denied")) }
        compose.waitForIdle()
        slots(1)
        compose.onNodeWithText("1 photo couldn't be added").assertExists()
        compose.onNodeWithContentDescription("Send").assertIsNotEnabled()
        finish(ready[1], late())
        slots(0)
        pictures(1)
        compose.onAllNodesWithText("1 photo couldn't be added").assertCountEquals(1)
        compose.onNodeWithContentDescription("Send").assertIsEnabled()
        assertEquals(0, model.pending[spot.id].orEmpty().size)
    }

    @Test
    fun aPictureWithoutWordsIsNotTakenForAClearedBox() {
        val model = start()
        val ready = pick(model).single()
        compose.onNodeWithContentDescription("Send").assertIsNotEnabled()
        finish(ready, late())
        pictures(1)
        compose.onNodeWithContentDescription("Send").assertIsEnabled()
    }

    @Test
    fun aPictureThatIsReadyAfterItsAnswerWasClearedByHandGoesNowhere() {
        val model = start(second = true)
        answer(FIRST, "this one")
        val ready = pick(model).single()
        write("")
        slots(0)
        open(SECOND)
        finish(ready, late())
        pictures(0)
        waits(0)
        nothingIsKept()
        assertEquals(0, model.answers[spot.id].orEmpty().size)
        noPictureAnywhere(model)
        nothingIsKept()
    }

    @Test
    fun takingOutTheLastPictureClearsAnAnswerWithoutWords() {
        start(photo)
        answer(FIRST, "this one")
        write("")
        pictures(1)
        val model = shown!!
        val ready = pick(model).single()
        compose.onAllNodesWithContentDescription("Remove")[0].performClick()
        compose.waitForIdle()
        finish(ready, late())
        slots(0)
        pictures(0)
        nothingIsKept()
    }

    @Test
    fun aChoiceMadeAfterItsAnswerSettledGoesNowhere() {
        val model = uncertain()
        val request = holdThePicker()
        turnsUp(model)
        returnTheChoice(request)
        slots(0)
        boxHas("my own line")
        noPictureAnywhere(model)
        assertEquals("my own line", model.draft(spot).text)
    }

    @Test
    fun aChoiceMadeAfterTheChannelWasLeftGoesNowhere() {
        val model = start()
        val request = holdThePicker()
        compose.runOnIdle { model.left(DEV) }
        returnTheChoice(request)
        slots(0)
        noPictureAnywhere(model)
    }

    @Test
    fun anAnswerWhosePictureIsLoadingWaitsForItWhenItIsOpenedAgain() {
        val model = start(second = true)
        answer(FIRST, "this one")
        val ready = pick(model).single()
        relay = {}
        open(SECOND)
        slots(0)
        write("me")
        send()
        assertEquals(2, sent.size)
        compose.onNodeWithText(WAITS).performClick()
        compose.waitForIdle()
        boxHas("this one")
        slots(1)
        compose.onNodeWithContentDescription("Send").assertIsNotEnabled()
        finish(ready, late())
        slots(0)
        holdsTheAnswer()
        assertEquals(1, onDisk().attached.size)
    }

    @Test
    fun aPicturePickedForAQuestionDoesNotGoToTheNext() {
        val model = start(second = true)
        open(FIRST)
        val ready = pick(model).single()
        open(SECOND)
        slots(0)
        finish(ready, late())
        pictures(0)
        noPictureAnywhere(model)
    }

    @Test
    fun aPictureForAQuestionAnsweredWithATapGoesNowhere() {
        relay = {}
        val model = start()
        open(FIRST)
        val ready = pick(model).single()
        slots(1)
        compose.onNodeWithText("Tuesday").performClick()
        compose.waitForIdle()
        assertEquals(1, sent.size)
        slots(0)
        finish(ready, late())
        pictures(0)
        noPictureAnywhere(model)
    }

    @Test
    fun aPictureForAQuestionSettledElsewhereGoesNowhere() {
        val model = start(second = true)
        open(FIRST)
        val ready = pick(model).single()
        settledElsewhere(model, SECOND, Connection.Live)
        slots(1)
        settledElsewhere(model, FIRST, Connection.Reconnecting)
        slots(1)
        settledElsewhere(model, FIRST, Connection.Live)
        slots(0)
        finish(ready, late())
        pictures(0)
        noPictureAnywhere(model)
    }

    @Test
    fun aPictureThatIsReadyInAnotherConversationGoesToTheAnswerItWasPickedFor() {
        val model = start()
        answer(FIRST, "this one")
        val ready = pick(model).single()
        toGeneral()
        finish(ready, late())
        pictures(0)
        assertEquals(1, onDisk().attached.size)
        noPictureAnywhere(model)
        show(model)
        holdsTheAnswer()
    }

    @Test
    fun aPictureThatIsReadyInAnotherConversationDoesNotLandThere() {
        val model = start()
        val ready = pick(model).single()
        toGeneral()
        finish(ready, late())
        noPictureAnywhere(model)
    }

    @Test
    fun aPictureLandsInTheConversationItWasPickedFor() {
        val model = start()
        val ready = pick(model).single()
        finish(ready, late())
        pictures(1)
        close()
        assertEquals(1, model.draft(spot).attached.size)
    }

    private suspend fun refuseAfter(gate: CompletableDeferred<Unit>) {
        gate.await()
        throw EngineException("no connection")
    }

    private fun finish(gate: CompletableDeferred<Unit>) {
        compose.runOnIdle { gate.complete(Unit) }
        compose.waitForIdle()
    }

    private fun throwAway() {
        compose.onNodeWithContentDescription("Cancel").performClick()
        compose.waitForIdle()
    }

    private fun toGeneral() {
        compose.onNodeWithContentDescription("Open # general").performClick()
        compose.waitForIdle()
    }

    private fun late() = Attached("p2", ImageBitmap(4, 4), ByteArray(9), "image/jpeg")

    private fun photoAt(n: Int) = Uri.parse("content://photos/$n")

    private fun pick(model: AppModel, count: Int = 1): List<CompletableDeferred<Attached?>> {
        val ready = List(count) { CompletableDeferred<Attached?>() }
        choice = List(count, ::photoAt)
        model.prepare = { uri -> ready[choice.indexOf(uri)].await() }
        compose.onNodeWithContentDescription("Add photos").performClick()
        compose.waitForIdle()
        return ready
    }

    private fun holdThePicker(): Int {
        shown!!.prepare = { late() }
        holding = true
        compose.onNodeWithContentDescription("Add photos").performClick()
        compose.waitForIdle()
        return held!!
    }

    private fun returnTheChoice(request: Int) {
        compose.runOnIdle { gallery.activityResultRegistry.dispatchResult(request, choice) }
        compose.waitForIdle()
    }

    private fun finish(ready: CompletableDeferred<Attached?>, photo: Attached?) {
        compose.runOnIdle { ready.complete(photo) }
        compose.waitForIdle()
    }

    private fun slots(count: Int) {
        compose.onAllNodesWithContentDescription("Loading photo").assertCountEquals(count)
    }

    private fun noPictureAnywhere(model: AppModel) {
        close()
        assertEquals(0, model.draft(spot).attached.size)
        assertEquals(0, model.draft(Spot(DEV)).attached.size)
    }

    private fun onDisk(): Pending = store().claim("jow-key")!!.getValue(spot.id).single()

    private fun store() = Unsent(dir) { SecretKeySpec(ByteArray(32) { 7 }, "AES") }

    private fun pictures(count: Int) {
        compose.onAllNodesWithContentDescription("Attached photo").assertCountEquals(count)
    }

    private val photo get() = Draft(attached = listOf(Attached("p1", ImageBitmap(4, 4), ByteArray(8), "image/jpeg")))

    private fun uncertain(): AppModel {
        relay = { CompletableDeferred<Unit>().await() }
        start(second = true)
        answer(FIRST, "this one")
        close()
        return start(Draft("my own line"), second = true)
    }

    private fun turnsUp(model: AppModel, settles: Boolean = true) {
        compose.runOnIdle {
            val feed = model.feeds.getValue(spot.id)
            val mine = MessageView(60, "jow", System.currentTimeMillis().toDouble(), "msg", "this one", mine = true, line = lineOf(0))
            model.feeds[spot.id] = Feed(feed.messages + mine, whole = true)
            if (settles) model.settle(DEV)
        }
        compose.waitForIdle()
    }

    private fun settledElsewhere(model: AppModel, seq: Int, connection: Connection) {
        compose.runOnIdle {
            val room = model.rooms.getValue(DEV)
            model.rooms[DEV] = room.copy(asks = room.asks.filter { it.seq != seq }, connection = connection)
            model.settle(DEV)
        }
        compose.waitForIdle()
    }

    private fun start(draft: Draft = Draft(), second: Boolean = false): AppModel {
        val model = sample(app, store()) { request ->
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
        pictures(1)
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
