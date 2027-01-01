package com.kiwiinit.channels

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import com.github.takahirom.roborazzi.RobolectricDeviceQualifiers
import com.github.takahirom.roborazzi.captureRoboImage
import com.kiwiinit.channels.engine.MessageView
import com.kiwiinit.channels.model.AppModel
import com.kiwiinit.channels.model.Feed
import com.kiwiinit.channels.model.Spot
import com.kiwiinit.channels.theme.ChannelsTheme
import com.kiwiinit.channels.ui.ConversationScreen
import java.io.File
import org.junit.Assert.assertEquals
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
    private var frame = 0

    private fun words(seq: Int) = "Line $seq" + " and a little more of it".repeat(seq % 4)

    private fun lines(from: Int, to: Int): List<MessageView> = (from..to).map { MessageView(it, if (it % 3 == 0) "jow" else "ana", 1_767_000_000_000.0 + it * 60_000.0, "msg", words(it), shown = words(it), plain = words(it)) }

    private fun AppModel.holds(from: Int) = compose.runOnUiThread { feeds[design.id] = Feed(lines(from, 400), whole = false) }

    private fun tops(): Map<Int, Float> = compose.onAllNodesWithText("Line ", substring = true).fetchSemanticsNodes().mapNotNull { node ->
        val text = node.config.getOrNull(SemanticsProperties.Text)?.firstOrNull()?.text ?: return@mapNotNull null
        text.removePrefix("Line ").substringBefore(" ").toIntOrNull()?.let { it to node.positionInRoot.y }
    }.toMap()

    private fun shoot() {
        frame += 1
        compose.onRoot().captureRoboImage("build/screens/older/frame-%03d.png".format(frame))
    }

    private fun show(): AppModel {
        val model = sample(RuntimeEnvironment.getApplication())
        model.holds(361)
        compose.setContent { ChannelsTheme { Surface(Modifier.fillMaxSize()) { ConversationScreen(model, design, back = {}) } } }
        compose.waitForIdle()
        return model
    }

    private fun swipe() = compose.onNode(hasScrollToIndexAction()).performTouchInput { swipeDown() }

    @Test
    fun linesThatComeInAboveMoveNothing() {
        val model = show()
        var swipes = 0
        while (361 !in tops() && swipes < 12) {
            swipe()
            compose.waitForIdle()
            swipes += 1
        }
        val before = tops()
        assertTrue("the oldest line is on the screen after $swipes swipes: ${before.keys}", 361 in before)
        model.holds(161)
        compose.waitForIdle()
        val after = tops()
        assertEquals(before, after.filterKeys { it in before })
        swipe()
        compose.waitForIdle()
        assertTrue("one more swipe shows older lines: ${tops().keys}", tops().keys.any { it < 361 })
    }

    @Test
    fun linesThatComeInDuringASwipeDontMakeItJump() {
        val model = show()
        compose.mainClock.autoAdvance = false
        var was = tops()
        var loaded = 361
        val steps = mutableListOf<String>()
        val wrong = mutableListOf<String>()
        for (round in 1..4) {
            swipe()
            for (i in 1..14) {
                compose.mainClock.advanceTimeBy(48)
                val now = tops()
                if (loaded > 161 && now.keys.any { it <= loaded + 6 }) {
                    loaded -= 100
                    model.holds(loaded)
                    steps += "frame ${frame + 1}: 100 lines above"
                }
                val moved = now.filterKeys { it in was }.mapValues { (seq, y) -> y - was.getValue(seq) }.toSortedMap()
                steps += "frame ${frame + 1}: $moved at $now"
                val by = moved.values
                if (by.isNotEmpty() && by.max() - by.min() >= 2f) wrong += "frame ${frame + 1}: lines move apart"
                if (by.isNotEmpty() && by.min() <= -2f) wrong += "frame ${frame + 1}: lines move back"
                was = now
                shoot()
            }
        }
        File("build/screens/older/steps.txt").writeText((wrong + steps).joinToString("\n"))
        assertEquals(emptyList<String>(), wrong)
        assertTrue("older lines were reached: ${was.keys} $steps", was.keys.any { it < 361 })
        compose.mainClock.autoAdvance = true
    }
}
