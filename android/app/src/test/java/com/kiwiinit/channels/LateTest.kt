package com.kiwiinit.channels

import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.performClick
import com.github.takahirom.roborazzi.RobolectricDeviceQualifiers
import com.kiwiinit.channels.engine.EngineException
import com.kiwiinit.channels.model.AppModel
import com.kiwiinit.channels.model.Spot
import com.kiwiinit.channels.theme.ChannelsTheme
import com.kiwiinit.channels.ui.ConversationScreen
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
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

    private fun show(model: AppModel, spot: Spot) {
        compose.setContent {
            ChannelsTheme {
                Surface(Modifier.fillMaxSize()) { ConversationScreen(model, spot, back = {}) }
            }
        }
        compose.waitForIdle()
    }

    private fun handedBack(model: AppModel): JsonElement = model.starting(buildJsonObject {}).getValue("late")

    @Test
    fun whatWaitsIsHandedBackAtTheNextStart() {
        val record = buildJsonObject {
            put("after", 4)
            putJsonArray("locked") { add(7) }
            putJsonArray("opened") { add(5) }
        }
        val model = start()
        assertEquals(JsonObject(emptyMap()), handedBack(model))
        model.keepLate(DEV, record)
        assertEquals(JsonObject(mapOf(DEV to record)), handedBack(model))
        assertEquals(JsonObject(mapOf(DEV to record)), handedBack(start()))

        model.gone(DEV)
        assertEquals("it goes with the channel", JsonObject(emptyMap()), handedBack(start()))

        model.keepLate("site", record)
        model.unlink()
        model.keepLate("site", record)
        assertEquals("it goes when the phone is unlinked", JsonObject(emptyMap()), handedBack(model))
        assertEquals(JsonObject(emptyMap()), handedBack(start()))
    }

    @Test
    fun nothingIsReadBehindTheUpdatesSheet() {
        val model = start()
        val general = Spot(DEV)
        show(model, general)
        assertEquals(8, model.seen[DEV])

        compose.onNode(hasContentDescription("Updates") and hasClickAction()).performClick()
        compose.waitForIdle()
        opens(model, general)
        val room = model.rooms.getValue(DEV)
        model.rooms[DEV] = room.copy(places = room.places.map { if (it.key == "main") it.copy(lastSeq = 9) else it })
        compose.waitForIdle()
        assertEquals(emptyList<String>(), asked)
        assertEquals(8, model.seen[DEV])
        assertTrue(model.unread(general))

        compose.onNode(hasContentDescription("Close") and hasClickAction()).performClick()
        compose.waitForIdle()
        assertEquals(listOf("main"), asked)
        assertEquals(9, model.seen[DEV])
        assertFalse(model.unread(general))
    }

    @Test
    fun anOpenConversationReadsALateLine() {
        val model = start()
        show(model, design)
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
