package com.kiwiinit.channels

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import com.github.takahirom.roborazzi.RobolectricDeviceQualifiers
import com.kiwiinit.channels.engine.AskView
import com.kiwiinit.channels.engine.MemberView
import com.kiwiinit.channels.engine.PlaceView
import com.kiwiinit.channels.model.Spot
import com.kiwiinit.channels.theme.ChannelsTheme
import com.kiwiinit.channels.ui.ConversationScreen
import com.kiwiinit.channels.ui.Dock
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = RobolectricDeviceQualifiers.Pixel7)
class DockTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()

    @get:Rule
    val rules: RuleChain = RuleChain.outerRule(Registered).around(compose)

    @Test
    fun aMentionOnANewLineIsOfferedAndCompleted() {
        val model = sample(RuntimeEnvironment.getApplication())
        compose.setContent {
            ChannelsTheme {
                Surface(Modifier.fillMaxSize()) {
                    ConversationScreen(model, Spot(DEV), back = {})
                }
            }
        }
        compose.onNode(hasSetTextAction()).performClick().performTextInput("Thanks\n@liv")
        compose.onNode(hasText("Teamlead Channels") and hasClickAction()).performClick()
        compose.onNode(hasSetTextAction()).assert(hasText("Thanks\n@lively-swan "))
    }

    @Test
    fun aFirstMessageToAPersonSaysThatEveryoneCanReadIt() {
        dock("dm:ana~jow", MemberView("ana", "Ana", "human"))
        compose.onNodeWithText(NOTICE).assertExists()
    }

    @Test
    fun anOwnerWhoseSeatCountsAsAnAgentIsAPersonToo() {
        dock("dm:ana~jow", MemberView("ana", "Ana", "agent", owner = true))
        compose.onNodeWithText(NOTICE).assertExists()
    }

    @Test
    fun aConversationOfTwoHasNoNotice() {
        dock("dm:ana~jow", MemberView("ana", "Ana", "human"), PlaceView("dm:ana~jow", "dm", "ana", with = listOf("ana", "jow"), membersOnly = true))
        compose.onNodeWithText(NOTICE).assertDoesNotExist()
    }

    @Test
    fun anOpenQuestionInAConversationOfTwoHasTheNotice() {
        val asked = AskView(7, "ana", "At ten?", 0.0, "Question for you", place = "dm:ana~jow", readByAll = true)
        dock("dm:ana~jow", MemberView("ana", "Ana", "human"), PlaceView("dm:ana~jow", "dm", "ana", with = listOf("ana", "jow"), membersOnly = true), asked)
        compose.onNodeWithText(NOTICE).assertExists()
    }

    @Test
    fun aMessageToAnAgentHasNoNotice() {
        dock(LEAD_CHAT, MemberView("ana", "Ana", "human"))
        compose.onNodeWithText(NOTICE).assertDoesNotExist()
    }

    @Test
    fun theChannelItselfHasNoNotice() {
        dock("main", MemberView("ana", "Ana", "human"))
        compose.onNodeWithText(NOTICE).assertDoesNotExist()
    }

    private fun dock(place: String, ana: MemberView, at: PlaceView? = null, answering: AskView? = null) {
        val model = sample(RuntimeEnvironment.getApplication())
        val dev = model.rooms.getValue(DEV)
        val room = dev.copy(members = dev.members + ana, places = dev.places + listOfNotNull(at))
        val focus = FocusRequester()
        compose.setContent {
            ChannelsTheme {
                Surface(Modifier.fillMaxSize()) {
                    Dock(model, room, Spot(DEV, place), replyTo = null, answering = answering, focus = focus, clearReply = {}, clearAnswer = {})
                }
            }
        }
        compose.waitForIdle()
    }

    private companion object {
        const val NOTICE = "Everyone in the channel can read this"
    }
}
