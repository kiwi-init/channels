package com.kiwiinit.channels

import com.kiwiinit.channels.engine.MessageView
import com.kiwiinit.channels.ui.Line
import org.junit.Assert.assertEquals
import org.junit.Test

class ReadersTest {
    private fun message(seq: Int, twoOnly: Boolean) = MessageView(seq, "ana", 1_000.0 + seq, "msg", "line $seq", membersOnly = twoOnly)

    private fun lines(vararg messages: MessageView) = Line.build(messages.toList(), emptyList(), emptyList(), emptyList(), emptyMap()).map { it.id }

    @Test
    fun aLineStandsWhereMessagesBecomePrivateAndWhereTheyDoNotStaySo() {
        assertEquals(listOf("t1", "b1", "w2", "b2", "b3", "w4", "b4"), lines(message(1, false), message(2, true), message(3, true), message(4, false)))
    }

    @Test
    fun aConversationThatIsPrivateFromTheStartSaysSoOnce() {
        assertEquals(listOf("t1", "w1", "b1", "b2"), lines(message(1, true), message(2, true)))
    }

    @Test
    fun anOpenConversationHasNoLine() {
        assertEquals(listOf("t1", "b1", "b2"), lines(message(1, false), message(2, false)))
    }
}
