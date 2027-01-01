package com.kiwiinit.channels

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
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
import com.kiwiinit.channels.engine.Aim
import com.kiwiinit.channels.engine.EngineException
import com.kiwiinit.channels.engine.LaterException
import com.kiwiinit.channels.engine.MemberView
import com.kiwiinit.channels.engine.PlaceView
import com.kiwiinit.channels.engine.RoomView
import com.kiwiinit.channels.engine.Shut
import com.kiwiinit.channels.model.RowKind
import com.kiwiinit.channels.model.Spot
import com.kiwiinit.channels.model.section
import com.kiwiinit.channels.model.spotTitle
import com.kiwiinit.channels.theme.ChannelsTheme
import com.kiwiinit.channels.ui.ConversationScreen
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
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
    fun aConversationWithAPersonStandsInTheListAndHoldsItsOwnQuestions() {
        val model = sample(RuntimeEnvironment.getApplication())
        twoPeople(model)
        val row = model.section(model.rooms.getValue(DEV), many = false).single { it.kind == RowKind.Person }
        assertEquals(Spot(DEV, TWO_PEOPLE), row.spot)
        assertEquals("Ana", row.title)
        assertEquals("ana", row.face)
        assertEquals(listOf(51), row.asks.map { it.seq })
        val general = model.section(model.rooms.getValue(DEV), many = false).single { it.kind == RowKind.Group }
        assertEquals(emptyList<Int>(), general.asks.map { it.seq }.filter { it == 51 })
    }

    @Test
    fun onlyAConversationWithAnotherPersonIsListed() {
        val model = sample(RuntimeEnvironment.getApplication())
        twoPeople(model)
        val room = model.rooms.getValue(DEV)
        val mine = room.members.map { if (it.name == "jow") it.copy(person = "p-jow") else it }
        val now = room.copy(
            members = mine.filter { it.name != "ana" } + MemberView("jow-2", "Jow's laptop", "human", person = "p-jow"),
            places = room.places +
                PlaceView("dm:gentle-jaguar~jow", "dm", "Codex Builder", with = listOf("gentle-jaguar", "jow"), to = Aim("agent-key", person = false)) +
                PlaceView("dm:jow~jow-2", "dm", "Jow's laptop", with = listOf("jow", "jow-2"), to = Aim("own-key", person = true)) +
                PlaceView("dm:jow~maya", "dm", "Maya", with = listOf("jow", "maya")) +
                PlaceView("dm:ana~maya", "dm", "Ana & Maya", with = listOf("ana", "maya"), withMe = false, shut = Shut.Others),
        )
        fun people(room: RoomView) = model.section(room, many = false).filter { it.kind == RowKind.Person }.map { it.spot.place }
        assertEquals("one who left stays, an agent, an own device, two others and somebody not known yet don't", listOf(TWO_PEOPLE), people(now))
        assertEquals("the lead has its own row, also when it is a person", emptyList<String>(), people(now.copy(lead = "ana", sideKey = TWO_PEOPLE)))
    }

    @Test
    fun noBoxWhereNoLineCanBeSent() {
        val model = sample(RuntimeEnvironment.getApplication())
        twoPeople(model, room = false)
        val room = model.rooms.getValue(DEV)
        fun shut(how: Shut?) {
            model.rooms[DEV] = room.copy(places = room.places.map { if (it.key == TWO_PEOPLE) it.copy(shut = how) else it })
            compose.waitForIdle()
        }
        compose.setContent {
            ChannelsTheme {
                Surface(Modifier.fillMaxSize()) { ConversationScreen(model, Spot(DEV, TWO_PEOPLE), back = {}) }
            }
        }
        compose.onNode(hasSetTextAction()).performTextInput("half a line")
        shut(Shut.Left)
        compose.onNodeWithText("Ana isn't in the channel any more, so you can't write here.").assertExists()
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(0)
        compose.onRoot().captureRoboImage("build/screens/two-people-left.png")
        shut(Shut.Others)
        compose.onNodeWithText("This conversation is between two others, so you can't write here.").assertExists()
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(0)
        compose.onNodeWithText("Something else…").performClick()
        compose.waitForIdle()
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(1)
        shut(null)
        compose.onNodeWithContentDescription("Cancel").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("half a line").assertExists()
    }

    @Test
    fun aRefusedLineWithoutAPhotoSaysWhy() {
        val model = sample(RuntimeEnvironment.getApplication()) { request ->
            if (request.getValue("op").jsonPrimitive.content == "send") throw EngineException("no connection")
            JsonNull
        }
        twoPeople(model)
        compose.setContent {
            ChannelsTheme {
                Surface(Modifier.fillMaxSize()) { ConversationScreen(model, Spot(DEV, TWO_PEOPLE), back = {}) }
            }
        }
        compose.onNode(hasSetTextAction()).performTextInput("Tuesday is fine")
        compose.onNodeWithContentDescription("Send").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("no connection").assertExists()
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

    private companion object {
        const val WHY = "Ana's app is too old for direct messages like this and has to be updated first, so nothing was sent."
        const val NOTICE = "Everyone in the channel can read this"
    }
}
