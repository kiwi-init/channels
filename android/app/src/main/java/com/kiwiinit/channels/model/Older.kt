package com.kiwiinit.channels.model

import com.kiwiinit.channels.engine.ChangeView
import com.kiwiinit.channels.engine.Connection
import com.kiwiinit.channels.engine.MessageView
import com.kiwiinit.channels.engine.OlderEnd
import com.kiwiinit.channels.engine.OlderView
import com.kiwiinit.channels.engine.RoomView

data class Older(
    val before: Int,
    val messages: List<MessageView> = emptyList(),
    val end: OlderEnd = OlderEnd.More,
    val unsure: Boolean = false,
    val error: String? = null,
    private val load: Int = 0,
    private val heard: List<ChangeView> = emptyList(),
) {
    val loading: Boolean get() = load != 0

    fun isIn(load: Int): Boolean = this.load == load

    fun starts(load: Int): Older = copy(load = load, error = null, heard = emptyList())

    fun ends(error: String? = this.error): Older = copy(load = 0, error = error, heard = emptyList())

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

fun AppModel.mayHaveEarlier(spot: Spot): Boolean {
    val room = shown(spot) ?: return false
    if (room.whole) return false
    val came = rooms[spot.code]?.let { spot.place == it.sideKey || spot.place == it.place } == true || spot.id in feeds
    return room.messages.isNotEmpty() || (came && room.connection == Connection.Live)
}
