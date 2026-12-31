package com.kiwiinit.channels

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import com.github.takahirom.roborazzi.RobolectricDeviceQualifiers
import com.github.takahirom.roborazzi.captureRoboImage
import com.kiwiinit.channels.model.Spot
import com.kiwiinit.channels.theme.ChannelsTheme
import com.kiwiinit.channels.ui.ConversationScreen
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

    private companion object {
        const val NOTICE = "Everyone in the channel can read this"
    }
}
