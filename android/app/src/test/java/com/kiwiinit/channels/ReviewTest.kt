package com.kiwiinit.channels

import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.dp
import com.github.takahirom.roborazzi.RobolectricDeviceQualifiers
import com.github.takahirom.roborazzi.captureRoboImage
import com.kiwiinit.channels.engine.ChangedException
import com.kiwiinit.channels.engine.ChangedView
import com.kiwiinit.channels.engine.EngineException
import com.kiwiinit.channels.engine.NewsView
import com.kiwiinit.channels.engine.SentException
import com.kiwiinit.channels.engine.ShownView
import com.kiwiinit.channels.model.AppModel
import com.kiwiinit.channels.model.Attached
import com.kiwiinit.channels.model.Draft
import com.kiwiinit.channels.model.Spot
import com.kiwiinit.channels.model.Words
import com.kiwiinit.channels.model.changedWords
import com.kiwiinit.channels.theme.ChannelsTheme
import com.kiwiinit.channels.ui.ConversationScreen
import com.kiwiinit.channels.ui.Dock
import com.kiwiinit.channels.ui.Guarded
import com.kiwiinit.channels.ui.NeedsList
import java.io.File
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadow.api.Shadow
import org.robolectric.util.ReflectionHelpers
import org.robolectric.util.ReflectionHelpers.ClassParameter

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = RobolectricDeviceQualifiers.Pixel7)
class ReviewTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()

    @get:Rule
    val rules: RuleChain = RuleChain.outerRule(Registered).around(compose)

    @Test
    fun aTaskThreadInReviewShowsItsReviewCard() {
        open(Spot(DEV, "task:543"))
        compose.onNodeWithText("Approve").assertExists()
        compose.onNodeWithText("Send back…").assertExists()
    }

    @Test
    fun anotherTasksThreadShowsNoReviewCard() {
        open(Spot(DEV, "task:24"))
        compose.onNodeWithText("Approve").assertDoesNotExist()
    }

    @Test
    fun aRefusedApprovalSaysWhyInTheThread() {
        open(Spot(DEV, "task:543"), SentException(REFUSED))
        press("review-refused-thread")
        compose.onNodeWithText(REFUSED).assertExists()
        compose.onNodeWithText(UNSENT).assertDoesNotExist()
    }

    @Test
    fun aRefusedApprovalSaysWhyInNeeds() {
        needs(SentException(REFUSED))
        press("review-refused-needs")
        compose.onNodeWithText(REFUSED).assertExists()
        compose.onNodeWithText(UNSENT).assertDoesNotExist()
    }

    @Test
    fun anApprovalThatDidNotGoOutOffersAnotherTryInTheThread() {
        open(Spot(DEV, "task:543"), EngineException("the relay is away"))
        press("review-unsent-thread")
        compose.onNodeWithText(UNSENT).assertExists()
    }

    @Test
    fun anApprovalThatDidNotGoOutOffersAnotherTryInNeeds() {
        needs(EngineException("the relay is away"))
        press("review-unsent-needs")
        compose.onNodeWithText(UNSENT).assertExists()
    }

    @Test
    fun aReviewShowsItsOwnerRoundAndCommitAndHandsThemBack() {
        val asked = mutableListOf<JsonObject>()
        val model = numbered { asked += it }
        show { ConversationScreen(model, Spot(DEV, "task:543"), back = {}) }
        compose.onNodeWithText("Android Builder · round 1 at aaaaaaaaa").assertExists()
        press("review-round-thread")
        assertEquals(listOf(shown(1, "a")), pressed(asked))
    }

    @Test
    fun aChangedReviewSaysWhatChangedInTheThread() {
        val model = numbered { if ("press" in it) throw changed() }
        show { ConversationScreen(model, Spot(DEV, "task:543"), back = {}) }
        press("review-changed-thread")
        compose.onNodeWithText(CHANGED).assertExists()
        compose.onNodeWithText(UNSENT).assertDoesNotExist()
    }

    @Test
    fun sendingBackCountsForTheRoundItWasWrittenAboutAndThenForTheOneTheAnswerNamed() {
        val asked = mutableListOf<JsonObject>()
        val model = numbered {
            asked += it
            if ("press" in it && pressed(asked).size == 1) throw changed()
        }
        show { NeedsList(model) {} }
        compose.onNodeWithText("Send back").performClick()
        compose.onNode(hasSetTextAction()).performTextInput("add a test")
        model.rooms[DEV] = model.rooms.getValue(DEV).let { room -> room.copy(reviews = room.reviews.map { it.copy(on = ShownView(90, 2, "b".repeat(40))) }) }
        compose.waitForIdle()
        compose.onNodeWithContentDescription("Send back").performClick()
        compose.waitForIdle()
        compose.onNodeWithText(CHANGED).assertExists()
        compose.onRoot().captureRoboImage("build/screens/review-changed-needs.png")
        compose.onNodeWithContentDescription("Send back").performClick()
        compose.waitForIdle()
        assertEquals(listOf(shown(1, "a"), shown(2, "b")), pressed(asked))
    }

    @Test
    fun whatTheCardReportsIsWhatTheRuleIsCheckedWith() {
        val asked = mutableListOf<JsonObject>()
        lateinit var model: AppModel
        model = numbered {
            asked += it
            if ("press" in it && pressed(asked).size == 1) throw appeared()
            if ("press" in it && pressed(asked).size == 2) {
                model.rooms[DEV] = model.rooms.getValue(DEV).let { room -> room.copy(reviews = room.reviews.map { r -> r.copy(on = ShownView(90, 2, "b".repeat(40))) }) }
                throw changed()
            }
        }
        val locked = mutableStateOf(false)
        val away = mutableStateOf(false)
        show {
            Guarded(locked.value, unlock = {}) {
                Box(Modifier.offset(y = if (away.value) 5000.dp else 0.dp)) { ConversationScreen(model, Spot(DEV, "task:543"), back = {}) }
            }
        }
        flip(locked)
        flip(away)
        repeat(3) {
            compose.onNodeWithText("Approve").performClick()
            compose.waitForIdle()
        }
        val steps = Json.parseToJsonElement(File("../../test/fixtures/phone-cards.json").readText()).jsonArray.map { it.jsonObject }
        assertEquals(steps.map { step(it, it["round"]) }, asked.filter { it.text("op") in setOf("card", "approve") }.take(steps.size).map { step(it, (it["press"]?.jsonObject ?: it)["on"]?.jsonObject?.get("round")) })
    }

    @Test
    fun aRefusedPressBringsTheLineIntoView() {
        val asked = mutableListOf<JsonObject>()
        val model = numbered {
            asked += it
            if ("press" in it) throw appeared()
        }
        show { Box { Box(Modifier.height(170.dp)) { NeedsList(model) {} } } }
        val list = compose.onNode(hasScrollToNodeAction())
        val line = compose.onNodeWithText("Android Builder · round 1 at aaaaaaaaa")
        assertEquals(170f, list.getUnclippedBoundsInRoot().bottom.value, 1f)
        val gone = line.getUnclippedBoundsInRoot().let { (it.top + it.bottom) / 2 } - list.getUnclippedBoundsInRoot().top
        list.performSemanticsAction(SemanticsActions.ScrollBy) { it(0f, with(compose.density) { gone.toPx() }) }
        compose.waitForIdle()
        assertTrue("half of the line is above the list", line.getUnclippedBoundsInRoot().top < list.getUnclippedBoundsInRoot().top - 2.dp)
        compose.onNodeWithText("Approve").assertIsDisplayed()
        assertNotEquals("the line is not on the screen", "true", asked.lastOrNull()?.text("visible"))
        compose.onNodeWithText("Approve").performClick()
        compose.waitForIdle()
        assertTrue("the whole line is back", line.getUnclippedBoundsInRoot().top >= list.getUnclippedBoundsInRoot().top - 1.dp)
        assertEquals("true", asked.last().text("visible"))
        compose.onRoot().captureRoboImage("build/screens/review-line-back.png")
    }

    @Test
    fun aWindowOverTheAppTakesTheCardOffTheScreen() {
        val asked = mutableListOf<JsonObject>()
        val model = numbered { asked += it }
        show { ConversationScreen(model, Spot(DEV, "task:543"), back = {}) }
        assertEquals(listOf("true"), asked.mapNotNull { it.text("visible") })
        focused(false)
        assertEquals(listOf("true", "false"), asked.mapNotNull { it.text("visible") })
        focused(true)
        assertEquals(listOf("true", "false", "true"), asked.mapNotNull { it.text("visible") })
    }

    @Test
    fun aReasonStaysWithItsReviewWhileTheListIsAway() {
        val model = numbered {}
        val away = mutableStateOf(false)
        show { if (!away.value) NeedsList(model) {} }
        compose.onNodeWithText("Send back").performClick()
        compose.onNode(hasSetTextAction()).performTextInput("add a test")
        flip(away)
        compose.onNodeWithText("add a test").assertExists()
    }

    @Test
    fun wordsTypedWhileARejectionIsOnItsWayStay() {
        val confirmed = CompletableDeferred<Unit>()
        val model = numbered { if ("press" in it) confirmed.await() }
        val away = mutableStateOf(false)
        show { if (!away.value) NeedsList(model) {} }
        compose.onNodeWithText("Send back").performClick()
        compose.onNode(hasSetTextAction()).performTextInput("add a test")
        compose.onNodeWithContentDescription("Send back").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("add a test").performTextInput(" and a note")
        flip(away)
        confirmed.complete(Unit)
        compose.waitForIdle()
        compose.onNodeWithText("and a note").assertExists()
    }

    @Test
    fun wordsStayWithTheReviewTheyWereTypedFor() {
        val asked = mutableListOf<JsonObject>()
        val model = numbered { asked += it }
        val room = model.rooms.getValue(DEV)
        val other = room.reviews.single().copy(task = 535, title = "android / device: the emulator step hangs", at = room.reviews.single().at + 1)
        model.rooms[DEV] = room.copy(reviews = room.reviews + other)
        val spot = Spot(DEV)
        model.keep(Draft(attached = listOf(Attached("p1", ImageBitmap(4, 4), ByteArray(8), "image/jpeg"))), spot)
        val focus = FocusRequester()
        show { Dock(model, model.rooms.getValue(DEV), spot, replyTo = null, answering = null, focus = focus, clearReply = {}, clearAnswer = {}) }
        val field = compose.onNode(hasSetTextAction())
        compose.onNodeWithContentDescription("Attached photo").assertExists()
        field.performTextInput("good morning")
        model.sendingBack[spot] = room.reviews.single()
        compose.waitForIdle()
        field.performTextInput("add a test")
        model.sendingBack[spot] = other
        compose.waitForIdle()
        field.assert(!hasText("add a test"))
        assertEquals("a photo in the chat isn't part of the reason", 0, compose.onAllNodesWithContentDescription("Attached photo").fetchSemanticsNodes().size)
        field.performTextInput("wrong job")
        compose.onNodeWithContentDescription("Send").performClick()
        compose.waitForIdle()
        val sent = asked.single { it.text("op") == "sendBack" }
        assertEquals(listOf("535", "wrong job"), listOf(sent.text("task"), sent.text("why")))
        field.assert(hasText("good morning"))
        compose.onNodeWithContentDescription("Attached photo").assertExists()
        assertEquals("nothing but the reason goes out", setOf("card", "sendBack"), asked.map { it.text("op") }.toSet())
        model.sendingBack[spot] = room.reviews.single()
        compose.waitForIdle()
        field.assert(hasText("add a test"))
    }

    @Test
    fun theRoundIsFixedWhenSendBackIsOpenedInTheList() {
        val asked = mutableListOf<JsonObject>()
        val model = unnumbered(asked)
        show { NeedsList(model) {} }
        compose.onNodeWithText("Send back").performClick()
        moves(model)
        compose.onNode(hasSetTextAction()).performTextInput("add a test")
        compose.onNodeWithContentDescription("Send back").performClick()
        compose.waitForIdle()
        assertEquals(listOf(shown(1, "a", null)), pressed(asked))
    }

    @Test
    fun theRoundIsFixedWhenSendBackIsOpenedInAConversation() {
        val asked = mutableListOf<JsonObject>()
        val model = unnumbered(asked)
        show { ConversationScreen(model, Spot(DEV, "task:543"), back = {}) }
        compose.onNodeWithText("Send back…").performClick()
        moves(model)
        compose.onNode(hasSetTextAction()).performTextInput("add a test")
        compose.onNodeWithContentDescription("Send").performClick()
        compose.waitForIdle()
        assertEquals(listOf(shown(1, "a", null)), pressed(asked))
    }

    private fun unnumbered(asked: MutableList<JsonObject>): AppModel {
        val model = numbered { asked += it }
        model.rooms[DEV] = model.rooms.getValue(DEV).let { room -> room.copy(reviews = room.reviews.map { it.copy(on = it.on.copy(seen = null)) }) }
        return model
    }

    private fun moves(model: AppModel) {
        model.rooms[DEV] = model.rooms.getValue(DEV).let { room -> room.copy(reviews = room.reviews.map { it.copy(on = ShownView(null, 2, "b".repeat(40))) }) }
        compose.waitForIdle()
    }

    @Test
    fun aRejectionStartedByMistakeCanBeTakenBack() {
        val model = numbered {}
        val away = mutableStateOf(false)
        show { if (!away.value) NeedsList(model) {} }
        compose.onNodeWithText("Send back").performClick()
        flip(away)
        compose.onNodeWithText("Approve").assertDoesNotExist()
        compose.onNodeWithContentDescription("Cancel").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("Approve").assertExists()
        compose.onNodeWithText("Send back").assertExists()
    }

    private fun focused(has: Boolean) {
        compose.runOnUiThread {
            val root = ReflectionHelpers.callInstanceMethod<Any>(compose.activity.window.decorView, "getViewRootImpl")
            ReflectionHelpers.callInstanceMethod<Any?>(Shadow.extract<Any>(root), "callWindowFocusChanged", ClassParameter.from(Boolean::class.java, has))
        }
        shadowOf(Looper.getMainLooper()).idle()
        compose.waitForIdle()
    }

    private fun flip(state: MutableState<Boolean>) {
        state.value = true
        compose.waitForIdle()
        state.value = false
        compose.waitForIdle()
    }

    private fun pressed(asked: List<JsonObject>) = asked.mapNotNull { it["press"]?.jsonObject?.get("on") }

    private fun JsonObject.text(key: String): String? = this[key]?.jsonPrimitive?.content

    private fun step(request: JsonObject, round: JsonElement?): List<String?> {
        val press = request["press"]?.jsonObject ?: request
        return listOf(request.text("op"), press.text("card"), round?.jsonPrimitive?.content, request.text("visible"))
    }

    private fun shown(round: Int, commit: String, seen: Int? = if (round == 1) 41 else 90): JsonObject = buildJsonObject {
        seen?.let { put("seen", it) }
        put("round", round)
        put("at", commit.repeat(40))
    }

    private fun appeared(): ChangedException {
        val now = ShownView(41, 1, "a".repeat(40))
        val changed = ChangedView(543, sent = false, news = listOf(NewsView("new", name = "Android Builder", round = 1, at = now.at)), shown = now)
        return ChangedException(changedWords(Words(RuntimeEnvironment.getApplication().resources), changed), changed)
    }

    private fun changed(): ChangedException {
        val news = listOf(NewsView("owner", name = "Mac Builder"), NewsView("round", round = 2, at = "b".repeat(40)))
        val changed = ChangedView(543, sent = false, news = news, shown = ShownView(90, 2, "b".repeat(40)))
        return ChangedException(changedWords(Words(RuntimeEnvironment.getApplication().resources), changed), changed)
    }

    private fun numbered(calls: suspend (JsonObject) -> Unit): AppModel {
        val model = sample(RuntimeEnvironment.getApplication()) {
            calls(it)
            JsonNull
        }
        val room = model.rooms.getValue(DEV)
        model.rooms[DEV] = room.copy(asks = emptyList(), reviews = room.reviews.map { it.copy(owner = "hearty-badger", on = ShownView(41, 1, "a".repeat(40))) })
        return model
    }

    private fun press(shot: String) {
        compose.onNodeWithText("Approve").performClick()
        compose.waitForIdle()
        compose.onRoot().captureRoboImage("build/screens/$shot.png")
    }

    private fun needs(error: EngineException) {
        val model = sample(RuntimeEnvironment.getApplication()) { throw error }
        model.rooms[DEV] = model.rooms.getValue(DEV).copy(asks = emptyList())
        show { NeedsList(model) {} }
    }

    private fun open(spot: Spot, error: EngineException? = null) {
        val model = sample(RuntimeEnvironment.getApplication(), calls = if (error == null) null else ({ _ -> throw error }))
        show { ConversationScreen(model, spot, back = {}) }
    }

    private fun show(screen: @Composable () -> Unit) {
        compose.setContent {
            ChannelsTheme {
                Surface(Modifier.fillMaxSize()) { screen() }
            }
        }
        compose.waitForIdle()
    }

    private companion object {
        const val REFUSED = "T543 wasn't approved: round 1 of T543 isn't the open one: round 2 is"
        const val CHANGED = "Nothing was sent. T543 was reassigned and is now with Mac Builder. T543 is now in round 2 at bbbbbbbbb. Check it and press again."
        const val UNSENT = "Couldn't send · Try again"
    }
}
