package com.kiwiinit.channels

import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import com.github.takahirom.roborazzi.RobolectricDeviceQualifiers
import com.github.takahirom.roborazzi.captureRoboImage
import com.kiwiinit.channels.engine.ChangeView
import com.kiwiinit.channels.engine.MessageView
import com.kiwiinit.channels.engine.Push
import com.kiwiinit.channels.engine.QuoteView
import com.kiwiinit.channels.engine.RoomView
import com.kiwiinit.channels.engine.readPush
import com.kiwiinit.channels.engine.wire
import com.kiwiinit.channels.model.AppModel
import com.kiwiinit.channels.model.Feed
import com.kiwiinit.channels.model.Filter
import com.kiwiinit.channels.model.Spot
import com.kiwiinit.channels.model.rows
import com.kiwiinit.channels.theme.ChannelsTheme
import com.kiwiinit.channels.ui.ConversationScreen
import java.io.File
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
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

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = RobolectricDeviceQualifiers.Pixel7)
class DeletedTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()

    @get:Rule
    val rules: RuleChain = RuleChain.outerRule(Registered).around(compose)

    private val design = Spot(DEV, DESIGN_ROOM)
    private val app get() = RuntimeEnvironment.getApplication()

    private val pictures = mutableListOf<Int>()

    private fun start(): AppModel = sample(app) { request ->
        if (request.getValue("op").jsonPrimitive.content != "image") return@sample JsonNull
        pictures += request.getValue("seq").jsonPrimitive.int
        JsonPrimitive(PICTURE)
    }

    private fun MessageView.gone() = copy(body = "", shown = "", plain = "", images = 0, reactions = emptyList(), deleted = true)

    private fun MessageView.now(words: String) = copy(body = words, shown = words, plain = words, edited = true)

    private fun AppModel.hears(vararg changed: MessageView) {
        val now = changed.associateBy { it.seq }
        val room = rooms.getValue(DEV)
        fun fresh(m: MessageView) = now[m.seq] ?: m
        val places = room.places.map { place -> place.copy(last = place.last?.let(::fresh)) }
        take(Push.Room(room.copy(messages = room.messages.map(::fresh), places = places, changed = changed.map { ChangeView(it.seq, it.deleted, it.body, it.shown, it.plain) })))
        shadowOf(Looper.getMainLooper()).idle()
    }

    private fun line(model: AppModel, seq: Int): MessageView = model.rooms.getValue(DEV).messages.first { it.seq == seq }

    private fun show(model: AppModel, spot: Spot) {
        compose.setContent {
            ChannelsTheme {
                Surface(Modifier.fillMaxSize()) { ConversationScreen(model, spot, back = {}) }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun aDeletedMessageSaysSoAndAnEditedOneShowsItsNewWords() {
        val model = start()
        show(model, design)
        val (first, second) = model.feeds.getValue(design.id).messages
        for (m in listOf(first, second)) compose.onNodeWithText(m.body).assertExists()
        compose.onRoot().captureRoboImage("build/screens/message-before.png")
        model.hears(first.now("Mockups for the list are up."), second.gone())
        compose.waitForIdle()
        for (m in listOf(first, second)) compose.onNodeWithText(m.body).assertDoesNotExist()
        compose.onNodeWithText("Message deleted").assertExists()
        compose.onNodeWithText("Mockups for the list are up.").assertExists()
        compose.onNodeWithText("edited").assertExists()
        compose.onRoot().captureRoboImage("build/screens/message-deleted.png")
    }

    @Test
    fun theReplyBarLosesTheWordsOfAMessageThatIsDeleted() {
        val model = start()
        show(model, design)
        compose.onNodeWithText("Love it. Keep the lead first, I talk to it the most.").performTouchInput { longClick() }
        compose.waitForIdle()
        compose.onNodeWithText("Reply").performClick()
        compose.waitForIdle()
        val replied = model.feeds.getValue(design.id).messages.last()
        model.hears(replied.now("Keep the lead first."))
        model.feeds[design.id] = Feed(emptyList(), whole = true)
        model.hears()
        compose.waitForIdle()
        compose.onNodeWithText("Jow: Keep the lead first.").assertExists()
        model.hears(replied.gone())
        compose.waitForIdle()
        compose.onNodeWithText("Keep the lead first.", substring = true).assertDoesNotExist()
        compose.onNodeWithText("Jow: Message deleted").assertExists()
        compose.onNodeWithText("Reply to Jow").assertExists()
    }

    @Test
    fun aConversationThatIsNotOpenForgetsTheWordsToo() {
        val model = start()
        val (first, second) = model.feeds.getValue(design.id).messages
        val quoting = MessageView(42, "jow", second.at + 1, "msg", "This one", quote = QuoteView(first.seq, first.from, first.plain))
        model.feeds[design.id] = model.feeds.getValue(design.id).let { it.copy(messages = it.messages + quoting) }
        model.hears(first.gone(), second.now("Keep the lead first."))
        val lines = model.feeds.getValue(design.id).messages
        assertEquals(listOf("", "Keep the lead first.", "This one"), lines.map { it.shown })
        assertEquals(listOf(true, false, false), lines.map { it.deleted })
        assertEquals(QuoteView(first.seq, first.from, "", deleted = true), lines.last().quote)
    }

    @Test
    fun aPictureThatIsOpenClosesWhenItsMessageIsDeleted() {
        val model = start()
        val sketch = model.feeds.getValue(design.id).messages.last().copy(images = 1)
        model.feeds[design.id] = Feed(listOf(sketch), whole = true)
        show(model, design)
        compose.waitUntil(5_000) { compose.onAllNodesWithContentDescription("Picture").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithContentDescription("Picture").performClick()
        compose.onNodeWithContentDescription("Share").assertExists()
        assertEquals(listOf(sketch.seq), pictures)

        model.hears(sketch.gone())
        compose.waitForIdle()
        compose.onNodeWithContentDescription("Share").assertDoesNotExist()
        compose.onNodeWithContentDescription("Picture").assertDoesNotExist()
        runBlocking { model.image(DEV, sketch.seq, 0) }
        assertEquals("it isn't in memory any more", listOf(sketch.seq, sketch.seq), pictures)
    }

    @Test
    fun theListSaysThatTheLastMessageIsDeleted() {
        val model = start()
        model.hears(model.feeds.getValue(design.id).messages.last().gone())
        val row = model.rows(Filter.All).first { it.spot == design }
        assertEquals("You: Message deleted", row.line(model.words))
    }

    @Test
    fun theCopyOfASharedPictureGoesWithADeletion() {
        val model = start()
        val copy = File(File(app.cacheDir, "shared").apply { mkdirs() }, "picture.jpg").apply { writeText("picture") }
        model.hears(line(model, 2).now("new words"))
        assertTrue(copy.exists())
        model.hears(line(model, 2).gone())
        assertFalse(copy.exists())
    }

    @Test
    fun aRoomThatCantBeReadIsToldToTheEngine() {
        var missed = 0
        val read = { text: String -> readPush(text) { missed += 1 } }
        assertTrue(read("""{"type":"room","room":{"code":"c","title":"t","me":"jow"}}""") is Push.Room)
        for (other in listOf("""{"type":"a newer push"}""", "[]", "nonsense")) assertNull(read(other))
        assertEquals(0, missed)
        assertNull(read("""{"type":"room","room":{"code":"c","title":"t","me":"jow","head":2147483648}}"""))
        assertEquals(1, missed)
    }

    @Test
    fun aRoomFromTheEngineCarriesWhatChanged() {
        val text = """{"code":"c","title":"t","me":"jow","changed":[{"seq":1,"deleted":true,"body":"","shown":"","plain":""},{"seq":2,"deleted":false,"body":"new","shown":"new","plain":"new"}]}"""
        val room = wire.decodeFromString<RoomView>(text)
        assertEquals(listOf(ChangeView(1, deleted = true), ChangeView(2, body = "new", shown = "new", plain = "new")), room.changed)
    }
}
