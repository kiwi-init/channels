package com.kiwiinit.channels

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import com.github.takahirom.roborazzi.RobolectricDeviceQualifiers
import com.github.takahirom.roborazzi.captureRoboImage
import com.kiwiinit.channels.engine.EngineException
import com.kiwiinit.channels.engine.SentException
import com.kiwiinit.channels.model.Spot
import com.kiwiinit.channels.theme.ChannelsTheme
import com.kiwiinit.channels.ui.ConversationScreen
import com.kiwiinit.channels.ui.NeedsList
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
        val model = sample(RuntimeEnvironment.getApplication(), if (error == null) null else ({ _ -> throw error }))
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
        const val UNSENT = "Couldn't send · Try again"
    }
}
