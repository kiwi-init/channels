package com.kiwiinit.channels

import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import com.github.takahirom.roborazzi.RobolectricDeviceQualifiers
import com.kiwiinit.channels.engine.EngineException
import com.kiwiinit.channels.model.AppModel
import com.kiwiinit.channels.model.Spot
import com.kiwiinit.channels.theme.ChannelsTheme
import com.kiwiinit.channels.ui.ConversationScreen
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = RobolectricDeviceQualifiers.Pixel7)
class LateTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()

    @get:Rule
    val rules: RuleChain = RuleChain.outerRule(Registered).around(compose)

    private val design = Spot(DEV, DESIGN_ROOM)
    private val lead = Spot(DEV, LEAD_CHAT)
    private val asked = mutableListOf<String>()

    private fun start(refuses: Boolean = false): AppModel = sample(RuntimeEnvironment.getApplication()) { request ->
        if (request.getValue("op").jsonPrimitive.content == "read") asked += request.getValue("place").jsonPrimitive.content
        if (refuses) throw EngineException("no such channel")
        JsonNull
    }

    private fun opens(model: AppModel, spot: Spot, late: Boolean = true) {
        val room = model.rooms.getValue(spot.code)
        model.rooms[spot.code] = room.copy(places = room.places.map { if (it.key == spot.place) it.copy(late = late) else it })
    }

    private fun settle() = shadowOf(Looper.getMainLooper()).idle()

    @Test
    fun aLateLineIsUnreadBelowYourOwnNewestLine() {
        val model = start()
        model.markRead(design)
        settle()
        assertFalse(model.unread(design))
        assertEquals(emptyList<String>(), asked)

        opens(model, design)
        assertTrue(model.unread(design))
        model.markRead(design)
        assertFalse(model.unread(design))
        settle()
        assertEquals(listOf(DESIGN_ROOM), asked)
        assertEquals(41, model.placeSeen[design.id])
    }

    @Test
    fun aViewThatStillHasItLateShowsItAgain() {
        val model = start(refuses = true)
        opens(model, lead)
        model.markRead(lead)
        settle()
        assertFalse(model.unread(lead))
        opens(model, lead)
        assertTrue(model.unread(lead))
        model.markRead(lead)
        settle()
        assertEquals(listOf(LEAD_CHAT, LEAD_CHAT), asked)
    }

    @Test
    fun markedAsUnreadStaysWhenTheLateLineIsRead() {
        val model = start()
        opens(model, lead)
        model.markRead(lead)
        model.markUnread(lead)
        assertTrue(model.unread(lead))
        opens(model, lead, late = false)
        assertTrue(model.unread(lead))
        model.markRead(lead)
        assertFalse(model.unread(lead))
        settle()
        assertEquals(listOf(LEAD_CHAT), asked)
    }

    @Test
    fun anOpenConversationReadsALateLine() {
        val model = start()
        compose.setContent {
            ChannelsTheme {
                Surface(Modifier.fillMaxSize()) { ConversationScreen(model, design, back = {}) }
            }
        }
        compose.waitForIdle()
        assertEquals(41, model.placeSeen[design.id])
        assertEquals(emptyList<String>(), asked)

        opens(model, design)
        compose.waitForIdle()
        assertEquals(listOf(DESIGN_ROOM), asked)
        assertFalse(model.unread(design))
        opens(model, design)
        compose.waitForIdle()
        assertEquals(2, asked.size)
    }
}
