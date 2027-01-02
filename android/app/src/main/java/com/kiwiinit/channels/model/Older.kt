package com.kiwiinit.channels.model

import com.kiwiinit.channels.engine.ChangeView
import com.kiwiinit.channels.engine.MessageView
import com.kiwiinit.channels.engine.OlderEnd
import com.kiwiinit.channels.engine.OlderView
import com.kiwiinit.channels.engine.PlaceView
import com.kiwiinit.channels.engine.RoomView

data class Older(
    val before: Int,
    val messages: List<MessageView> = emptyList(),
    val end: OlderEnd = OlderEnd.More,
    val unsure: Boolean = false,
    val loading: Boolean = false,
    val error: String? = null,
    private val heard: List<ChangeView> = emptyList(),
) {
    fun with(changed: List<ChangeView>): Older =
        if (changed.isEmpty()) this else copy(messages = messages.with(changed), heard = if (loading) heard + changed else heard)

    fun adding(got: OlderView): Older = copy(
        before = minOf(before, got.before),
        messages = (got.messages.with(heard) + messages).distinctBy { it.seq }.sortedBy { it.seq },
        end = got.end,
        unsure = unsure || got.left > 0,
        error = got.error,
        heard = emptyList(),
    )

    fun follows(was: List<MessageView>, now: List<MessageView>): Older? {
        val first = now.minOfOrNull { it.seq } ?: return null
        val last = was.maxOfOrNull { it.seq } ?: return this
        if (first > last) return null
        return copy(messages = (messages + was.filter { it.seq < first }).distinctBy { it.seq })
    }

    private fun List<MessageView>.with(changed: List<ChangeView>) = Feed(this, whole = false).with(changed).messages
}

fun RoomView.with(older: Older?): RoomView {
    if (older == null) return this
    val first = messages.minOfOrNull { it.seq } ?: Int.MAX_VALUE
    return copy(messages = older.messages.filter { it.seq < first } + messages, whole = whole || older.end == OlderEnd.Start)
}

fun RoomView.mayHaveEarlier(): Boolean {
    if (whole) return false
    val place: PlaceView? = placeView(this.place)
    return messages.isNotEmpty() || place == null || place.kind == "main" || place.kind == "room" || place.lastSeq > 0
}
