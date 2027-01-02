package com.kiwiinit.channels

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import com.github.takahirom.roborazzi.RobolectricDeviceQualifiers
import com.github.takahirom.roborazzi.captureRoboImage
import com.kiwiinit.channels.engine.ChangeView
import com.kiwiinit.channels.engine.Chosen
import com.kiwiinit.channels.engine.Connection
import com.kiwiinit.channels.engine.EngineException
import com.kiwiinit.channels.engine.MessageView
import com.kiwiinit.channels.engine.OlderEnd
import com.kiwiinit.channels.engine.OlderView
import com.kiwiinit.channels.engine.Push
import com.kiwiinit.channels.engine.wire
import com.kiwiinit.channels.model.AppModel
import com.kiwiinit.channels.model.Feed
import com.kiwiinit.channels.model.Older
import com.kiwiinit.channels.model.Spot
import com.kiwiinit.channels.model.mayHaveEarlier
import com.kiwiinit.channels.theme.ChannelsTheme
import com.kiwiinit.channels.ui.ConversationScreen
import com.kiwiinit.channels.ui.Line
import java.io.File
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import kotlinx.serialization.json.JsonNull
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
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = RobolectricDeviceQualifiers.Pixel7)
class OlderTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()

    @get:Rule
    val rules: RuleChain = RuleChain.outerRule(Registered).around(compose)

    private val design = Spot(DEV, DESIGN_ROOM)
    private val asked = mutableListOf<Int>()

    private fun words(seq: Int) = "Line $seq" + " and a little more of it".repeat(seq % 4)

    private fun line(seq: Int, words: String = words(seq)) =
        MessageView(seq, if (seq % 3 == 0) "jow" else "ana", 1_767_000_000_000.0 + seq * 60_000.0, "msg", words, shown = words, plain = words)

    private fun lines(from: Int, to: Int): List<MessageView> = (from..to).map(::line)

    private fun page(before: Int, size: Int, end: OlderEnd = OlderEnd.More, left: Int = 0) = OlderView(lines(before - size, before - 1), before - size, end, left)

    private fun start(from: Int = 361, answer: suspend (Int) -> OlderView): AppModel {
        val model = sample(RuntimeEnvironment.getApplication()) { request ->
            if (request.getValue("op").jsonPrimitive.content != "older") return@sample JsonNull
            val before = request.getValue("before").jsonPrimitive.int
            asked += before
            wire.encodeToJsonElement(OlderView.serializer(), answer(before))
        }
        model.feeds[design.id] = Feed(lines(from, 400), whole = false)
        return model
    }

    private fun show(model: AppModel) {
        compose.setContent { ChannelsTheme { Surface(Modifier.fillMaxSize()) { ConversationScreen(model, design, back = {}) } } }
        compose.waitForIdle()
    }

    private fun tops(): Map<Int, Float> = compose.onAllNodesWithText("Line ", substring = true).fetchSemanticsNodes().mapNotNull { node ->
        val text = node.config.getOrNull(SemanticsProperties.Text)?.firstOrNull()?.text ?: return@mapNotNull null
        text.removePrefix("Line ").substringBefore(" ").toIntOrNull()?.let { it to node.positionInRoot.y }
    }.toMap()

    private fun swipe() = compose.onNode(hasScrollToIndexAction()).performTouchInput { swipeDown() }

    private fun shoot(name: String) = compose.onRoot().captureRoboImage("build/screens/$name.png")

    private fun edit(seq: Int, words: String) = ChangeView(seq, body = words, shown = words, plain = words)

    private fun AppModel.seqs() = shown(design)?.messages.orEmpty().map { it.seq }

    private fun AppModel.hears(vararg changed: ChangeView) = take(Push.Room(rooms.getValue(DEV).copy(changed = changed.toList())))

    @Test
    fun linesThatComeInAboveMoveNothing() {
        val gate = CompletableDeferred<Unit>()
        val model = start { before ->
            gate.await()
            page(before, 100)
        }
        show(model)
        assertEquals("nothing is read before somebody scrolls up", emptyList<Int>(), asked)
        var swipes = 0
        while (compose.onAllNodesWithText("Loading earlier messages…").fetchSemanticsNodes().isEmpty() && swipes < 12) {
            swipe()
            compose.waitForIdle()
            swipes += 1
        }
        compose.onNodeWithText("Loading earlier messages…").assertExists()
        shoot("older-loading")
        runBlocking { model.earlier(design) }
        assertEquals("a second request waits for the first", listOf(361), asked)
        val before = tops()
        assertTrue("the oldest line is on the screen: ${before.keys}", 361 in before)
        gate.complete(Unit)
        compose.waitForIdle()
        assertEquals((261..400).toList(), model.seqs())
        assertEquals(before, tops().filterKeys { it in before })
        swipe()
        compose.waitForIdle()
        assertTrue("one more swipe shows older lines: ${tops().keys}", tops().keys.any { it < 361 })
        shoot("older-loaded")
    }

    @Test
    fun linesThatComeInDuringASwipeDontMakeItJump() {
        val model = start { before -> page(before, 100, if (before <= 161) OlderEnd.Start else OlderEnd.More) }
        show(model)
        compose.mainClock.autoAdvance = false
        var was = tops()
        val steps = mutableListOf<String>()
        val wrong = mutableListOf<String>()
        for (round in 1..8) {
            swipe()
            for (i in 1..14) {
                compose.mainClock.advanceTimeBy(48)
                val now = tops()
                val lowest = now.keys.filter { it in was }.maxOrNull()
                val moved = now.filterKeys { it in was && it != lowest }.mapValues { (seq, y) -> y - was.getValue(seq) }.toSortedMap()
                steps += "round $round, step $i, asked $asked: $moved at $now"
                val by = moved.values
                if (by.isNotEmpty() && by.max() - by.min() >= 2f) wrong += "round $round, step $i: lines move apart"
                if (by.isNotEmpty() && by.min() <= -2f) wrong += "round $round, step $i: lines move back"
                was = now
            }
        }
        File("build/screens/older-steps.txt").writeText((wrong + steps).joinToString("\n"))
        assertEquals(emptyList<String>(), wrong)
        assertTrue("older lines were reached: ${was.keys}", asked.isNotEmpty() && was.keys.any { it < 361 })
        compose.mainClock.autoAdvance = true
    }

    @Test
    fun theButtonSaysWhatHappenedAndGoesAtTheBeginning() {
        val answers = ArrayDeque<(Int) -> OlderView>()
        answers += { _ -> throw EngineException("no connection") }
        answers += { before -> page(before, 3, left = 2) }
        answers += { before -> page(before, 3, OlderEnd.Start) }
        val model = start(398) { before -> answers.removeFirst()(before) }
        show(model)
        shoot("older-button")
        compose.onNodeWithText("Show earlier messages").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("Couldn't load earlier messages: no connection").assertExists()
        shoot("older-failed")
        compose.onNodeWithText("Try again").performClick()
        compose.waitForIdle()
        assertEquals((395..400).toList(), model.seqs())
        compose.onNodeWithText("Couldn't load earlier messages", substring = true).assertDoesNotExist()
        compose.onNodeWithText("Some messages aren't shown here", substring = true).assertExists()
        shoot("older-unsure")
        compose.onNodeWithText("Show earlier messages").performClick()
        compose.waitForIdle()
        assertEquals((392..400).toList(), model.seqs())
        compose.onNodeWithText("Show earlier messages").assertDoesNotExist()
        shoot("older-start")
        runBlocking { model.earlier(design) }
        assertEquals("at the beginning nothing is read any more", listOf(398, 398, 395), asked)
    }

    @Test
    fun whatTheServerNoLongerHasIsSaid() {
        val model = start(398) { before -> page(before, 3, OlderEnd.Gone) }
        show(model)
        compose.onNodeWithText("Show earlier messages").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("Messages from before this are no longer on the server").assertExists()
        compose.onNodeWithText("Show earlier messages").assertDoesNotExist()
        shoot("older-gone")
        runBlocking { model.earlier(design) }
        assertEquals(listOf(398), asked)
    }

    @Test
    fun anAnswerWithoutLinesIsFollowedByTheNextRequest() {
        val model = start { before -> if (before > 200) OlderView(before = before - 100, end = OlderEnd.More, wait = 5) else page(before, 100) }
        runBlocking { model.earlier(design) }
        assertEquals(listOf(361, 261, 161), asked)
        assertEquals((61..160).toList() + (361..400), model.seqs())
    }

    @Test
    fun aDeletionOrAnEditReachesOlderLinesAlsoWhileTheyLoad() {
        lateinit var model: AppModel
        model = start { before ->
            model.hears(ChangeView(300, deleted = true))
            page(before, 100)
        }
        runBlocking { model.earlier(design) }
        fun line(seq: Int) = model.shown(design)!!.messages.first { it.seq == seq }
        assertTrue(line(300).deleted)
        assertEquals("", line(300).shown)
        model.hears(ChangeView(299, body = "new", shown = "new", plain = "new"))
        assertEquals("new", line(299).shown)
        model.hears()
        assertEquals("new", line(299).shown)
        assertTrue(line(300).deleted)
    }

    @Test
    fun noLineIsMissingBetweenOlderLinesAndNewOnes() {
        val model = start { before -> page(before, 100) }
        runBlocking { model.earlier(design) }
        val room = model.rooms.getValue(DEV)
        model.take(Push.Room(room.copy(place = DESIGN_ROOM, messages = lines(381, 420), whole = false)))
        assertEquals((261..420).toList(), model.seqs())
        model.take(Push.Room(room.copy(place = DESIGN_ROOM, messages = lines(501, 540), whole = false)))
        assertEquals("after a gap the older lines go", (501..540).toList(), model.seqs())

        val held = Older(before = 100, messages = lines(100, 199))
        assertEquals((100..259).toList(), held.follows(lines(200, 499), lines(260, 559))?.messages?.map { it.seq })
        assertNull(held.follows(lines(200, 499), lines(600, 620)))
        assertNull(held.follows(lines(200, 499), emptyList()))
    }

    @Test
    fun olderLinesGoWithTheirConversation() {
        val model = start { before -> page(before, 100) }
        val room = model.rooms.getValue(DEV)
        runBlocking { model.earlier(design) }
        model.take(Push.Room(room.copy(places = room.places.filter { it.key != DESIGN_ROOM })))
        assertTrue("a room this phone may no longer read", model.older.isEmpty())
        model.take(Push.Room(room))
        runBlocking { model.earlier(design) }
        assertEquals(setOf(design.id), model.older.keys.toSet())
        model.open(Spot(DEV, "main"))
        assertTrue("another conversation was opened", model.older.isEmpty())
        runBlocking { model.earlier(design) }
        model.gone(DEV)
        assertTrue("the channel is gone", model.older.isEmpty())
    }

    @Test
    fun anEmptyConversationOffersEarlierMessagesOnceItIsLoaded() {
        val model = start { before -> page(before, 100) }
        model.feeds.remove(design.id)
        assertFalse("still loading", model.mayHaveEarlier(design))
        model.feeds[design.id] = Feed(emptyList(), whole = false)
        assertTrue(model.mayHaveEarlier(design))
        model.feeds[design.id] = Feed(emptyList(), whole = true)
        assertFalse(model.mayHaveEarlier(design))
        model.feeds[design.id] = Feed(emptyList(), whole = false)
        model.rooms[DEV] = model.rooms.getValue(DEV).copy(connection = Connection.Connecting)
        assertFalse("not connected", model.mayHaveEarlier(design))
    }

    @Test
    fun anEditHeardInAFailedLoadIsNotPutOverANewerOne() {
        lateinit var model: AppModel
        model = start { before ->
            if (asked.size == 1) {
                model.hears(edit(300, "first edit"))
                throw EngineException("no connection")
            }
            OlderView(page(before, 100).messages.map { if (it.seq == 300) line(300, "second edit") else it }, before - 100, OlderEnd.More)
        }
        runBlocking { model.earlier(design) }
        model.hears(edit(300, "second edit"))
        runBlocking { model.earlier(design) }
        assertEquals("second edit", model.shown(design)!!.messages.first { it.seq == 300 }.shown)
    }

    @Test
    fun theLastOfTwoEditsHeardInOneLoadStands() {
        lateinit var model: AppModel
        model = start { before ->
            model.hears(edit(300, "first edit"))
            model.hears(edit(300, "second edit"))
            page(before, 100)
        }
        runBlocking { model.earlier(design) }
        assertEquals("second edit", model.shown(design)!!.messages.first { it.seq == 300 }.shown)
    }

    @Test
    fun aLateAnswerDoesNotGoIntoALaterLoad() {
        val gate = CompletableDeferred<Unit>()
        val model = start { before ->
            if (asked.size == 2) {
                gate.await()
            }
            page(before, 100)
        }
        runBlocking {
            model.earlier(design)
            val late = launch { model.earlier(design) }
            while (asked.size < 2) yield()
            model.leaves(design)
            model.earlier(design)
            gate.complete(Unit)
            late.join()
        }
        assertEquals(listOf(361, 261, 361), asked)
        assertEquals((261..400).toList(), model.seqs())
        assertFalse(model.older.getValue(design.id).loading)
    }

    @Test
    fun linesOfOneLeadNeverStandInTheChatWithAnother() {
        val ana = Spot(DEV, TWO_PEOPLE)
        val swan = Spot(DEV, LEAD_CHAT)
        fun side(from: Int, to: Int, by: String) = (from..to).map { line(it, "$by says $it").copy(from = by) }
        val model = start { before -> page(before, 100) }
        val room = model.rooms.getValue(DEV).copy(sideKey = LEAD_CHAT, side = side(300, 450, "swan"), sideWhole = false)
        val other = room.copy(lead = "ana", sideKey = TWO_PEOPLE, side = side(401, 440, "ana"))
        model.take(Push.Room(room))
        model.feeds[ana.id] = Feed(side(401, 440, "ana"), whole = false)
        runBlocking { model.earlier(ana) }
        assertEquals(setOf(ana.id), model.older.keys.toSet())
        model.take(Push.Room(other))
        assertEquals((401..440).toList(), model.shown(ana)!!.messages.map { it.seq })
        assertEquals(emptySet<String>(), model.older.keys.toSet())
        runBlocking { model.earlier(ana) }
        model.take(Push.Room(room))
        assertEquals(emptySet<String>(), model.older.keys.toSet())
        assertEquals((300..450).toList(), model.shown(swan)!!.messages.map { it.seq })
        runBlocking { model.earlier(swan) }
        model.take(Push.Room(other))
        assertEquals(emptySet<String>(), model.older.keys.toSet())
    }

    @Test
    fun theSideChatSaysForItselfWhetherItIsWhole() {
        val model = start { before -> page(before, 100) }
        val room = model.rooms.getValue(DEV)
        model.take(Push.Room(room.copy(whole = true, sideWhole = false)))
        assertEquals(false, model.shown(Spot(DEV, LEAD_CHAT))?.whole)
        model.take(Push.Room(room.copy(whole = false, sideWhole = true)))
        assertEquals(true, model.shown(Spot(DEV, LEAD_CHAT))?.whole)
    }

    @Test
    fun olderLinesGoWhenTheConversationIsLeft() {
        val model = start { before -> page(before, 100) }
        var open by mutableStateOf(true)
        compose.setContent { ChannelsTheme { Surface(Modifier.fillMaxSize()) { if (open) ConversationScreen(model, design, back = {}) } } }
        compose.waitForIdle()
        runBlocking { model.earlier(design) }
        assertEquals((261..400).toList(), model.seqs())
        open = false
        compose.waitForIdle()
        assertTrue("back to the list", model.older.isEmpty())
    }

    @Test
    fun onlyTheLineThatAnsweredAPollIsLeftOut() {
        fun by(seq: Int, words: String) = line(seq, words).copy(from = "jow")
        val poll = line(2, "Which day?").copy(choices = listOf("Tuesday", "Friday"), chosen = Chosen("Tuesday", "jow", 4))
        fun shown(vararg messages: MessageView) = Line.build(messages.toList(), emptyList(), emptyList(), emptyList(), emptyMap()).filterIsInstance<Line.Bubble>().map { it.message.seq }
        assertEquals(listOf(1, 2, 3, 5), shown(by(1, "Tuesday"), poll, by(3, "Tuesday"), by(4, "Tuesday"), by(5, "Tuesday")))
        assertEquals("the answer isn't among these lines", listOf(2, 5), shown(poll, by(5, "Tuesday")))
        assertEquals("edited since", listOf(2, 4), shown(poll, by(4, "Tuesday, after lunch")))
    }
}
