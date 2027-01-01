package com.kiwiinit.channels.model

import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import com.kiwiinit.channels.engine.AskView
import com.kiwiinit.channels.engine.Connection
import com.kiwiinit.channels.engine.MemberView
import com.kiwiinit.channels.engine.MessageView
import com.kiwiinit.channels.engine.NeedView
import com.kiwiinit.channels.engine.PlaceView
import com.kiwiinit.channels.engine.ReviewView
import com.kiwiinit.channels.engine.RoomView
import androidx.annotation.StringRes
import com.kiwiinit.channels.R

data class Spot(val code: String, val place: String = "main") {
    val id: String get() = "$code|$place"
    val general: Boolean get() = place == "main"

    companion object {
        val saver: Saver<Spot, Any> = listSaver(save = { listOf(it.code, it.place) }, restore = { Spot(it[0], it[1]) })
    }
}

enum class RowKind { Group, Lead, Room, Person }

enum class Filter(@StringRes val title: Int) {
    All(R.string.all),
    Needs(R.string.needs_you),
    Unread(R.string.unread),
}

data class Row(
    val spot: Spot,
    val kind: RowKind,
    val room: RoomView,
    val place: PlaceView?,
    val title: String,
    val qualifier: String?,
    val unread: Boolean,
    val asks: List<AskView>,
    val reviews: List<ReviewView>,
    val draft: Draft?,
    val others: List<NeedView> = emptyList(),
) {
    val id: String get() = spot.id
    val last: MessageView? get() = place?.last
    val lastAt: Double get() = last?.at ?: 0.0
    val needs: Int get() = asks.size + reviews.size + others.size
    val need: String? get() = (asks.firstOrNull()?.plain ?: reviews.firstOrNull()?.let { "${taskLabel(it.task)} ${it.title}" } ?: others.firstOrNull()?.let { it.title ?: it.name })?.oneLine()
    val face: String?
        get() = when (kind) {
            RowKind.Lead -> room.lead
            RowKind.Person -> place?.let(room::other)
            RowKind.Group, RowKind.Room -> null
        }

    val working: Boolean
        get() = when (kind) {
            RowKind.Group -> room.working > 0
            RowKind.Lead -> face?.let { room.member(it) }?.working ?: false
            RowKind.Room, RowKind.Person -> false
        }

    val fullTitle: String get() = qualifier?.let { "$title · $it" } ?: title

    fun line(w: Words): String {
        if (room.connection == Connection.Connecting && last == null) return w(R.string.connecting)
        need?.let { return w(R.string.needs_you_line, it) }
        draft?.let { return w(R.string.draft_line, if (it.text.isEmpty()) w(R.string.photo) else it.text.oneLine()) }
        val newest = last ?: return if (kind == RowKind.Lead) w(R.string.message_your_lead) else w(R.string.no_messages_yet)
        val body = if (newest.deleted) {
            w(R.string.message_deleted)
        } else if (newest.body.isEmpty() && newest.images > 0) {
            if (newest.images == 1) w(R.string.photo) else w.count(R.plurals.n_photos, newest.images)
        } else {
            newest.plain.oneLine()
        }
        if (face != null) return if (newest.mine) w(R.string.you_line, body) else body
        return w(R.string.from_line, if (newest.mine) w(R.string.you) else room.display(newest.from), body)
    }
}

data class TaskCounts(val working: Int, val review: Int, val todo: Int) {
    fun line(w: Words): String =
        listOfNotNull(
            if (working > 0) w.count(R.plurals.n_working, working) else null,
            if (review > 0) w.count(R.plurals.n_in_review, review) else null,
            if (todo > 0) w.count(R.plurals.n_to_do, todo) else null,
        ).joinToString(" · ").ifEmpty { w(R.string.nothing_open) }

    companion object {
        fun of(room: RoomView): TaskCounts {
            val live = room.tasks.filter { !it.archived }
            return TaskCounts(live.count { it.state == "doing" }, live.count { it.state == "review" }, live.count { it.state == "todo" })
        }
    }
}

fun String.oneLine(): String = replace("\n", " ")

fun taskLabel(id: Int): String = "T$id"

val RoomView.leadSpot: Spot? get() = sideKey?.let { Spot(code, it) }

fun RoomView.other(than: Spot): Spot? = if (than.general) leadSpot else Spot(code)

fun isRoomKey(key: String): Boolean = key.startsWith("room:")

fun RoomView.withPerson(place: PlaceView): Boolean {
    if (place.key == sideKey || place.to?.person != true) return false
    val name = other(place) ?: return false
    val them = member(name) ?: return true
    return name != me && (them.person == null || them.person != member(me)?.person)
}

val RoomView.listed: List<PlaceView> get() = places.filter { it.kind == "room" } + places.filter(::withPerson)

fun RoomView.asksIn(key: String): List<AskView> {
    val own = listOfNotNull(sideKey) + listed.map { it.key }
    return if (key in own) asks.filter { it.place == key } else asks.filter { it.place !in own }
}

fun RoomView.elsewhere(): List<AskView> = asks.filter { it.place != "main" && it.place != sideKey && it.place?.let(::isRoomKey) != true }

fun othersOf(members: List<MemberView>, me: String): List<MemberView> {
    val mine = members.firstOrNull { it.name == me }?.person
    return members.filter { it.name != me && (mine == null || it.person != mine) }
}

fun RoomView.taskIn(key: String): Int? = placeView(key)?.task ?: if (key.startsWith("task:")) key.removePrefix("task:").toIntOrNull() else null

fun RoomView.dmWith(key: String): String? {
    if (!key.startsWith("dm:")) return null
    val pair = key.removePrefix("dm:").split("~")
    val self = root ?: me
    if (pair.size != 2 || self !in pair) return null
    return pair.firstOrNull { it != self }
}

fun RoomView.stillLoading(key: String): Boolean = dmWith(key) != null && placeView(key)?.to == null

fun RoomView.reviewsIn(key: String): List<ReviewView> = if (key == "main") reviews else taskIn(key)?.let { task -> reviews.filter { it.task == task } } ?: emptyList()

fun RoomView.needsIn(key: String): List<NeedView> {
    if (key == "main") return needs
    taskIn(key)?.let { task -> return needs.filter { it.task == task } }
    val other = placeView(key)?.let { other(it) } ?: dmWith(key) ?: return emptyList()
    return needs.filter { it.from == other }
}

fun RoomView.showing(key: String, feed: Feed?): RoomView = copy(place = key, messages = feed?.messages ?: emptyList(), whole = feed?.whole ?: false)

fun RoomView.spotTitle(key: String): String {
    if (isRoomKey(key)) return "# ${placeView(key)?.title ?: "room"}"
    if (key.startsWith("task:")) return placeView(key)?.title ?: key.removePrefix("task:").let { "T$it" }
    if (key == "main") return title
    val other = dmWith(key)
    return other?.let(::member)?.display ?: placeView(key)?.title ?: other ?: title
}

fun AppModel.section(room: RoomView, many: Boolean): List<Row> {
    val out = mutableListOf<Row>()
    val spot = room.leadSpot
    val lead = room.lead
    if (spot != null && lead != null) {
        out += Row(
            spot = spot,
            kind = RowKind.Lead,
            room = room,
            place = room.placeView(spot.place),
            title = room.display(lead),
            qualifier = if (many) room.title else null,
            unread = fresh(room, spot.place),
            asks = room.asksIn(spot.place),
            reviews = emptyList(),
            draft = drafts[spot.id],
        )
    }
    val general = Spot(room.code)
    out += Row(
        spot = general,
        kind = RowKind.Group,
        room = room,
        place = room.placeView("main"),
        title = "# general",
        qualifier = if (many) room.title else null,
        unread = fresh(room, "main"),
        asks = room.asksIn("main"),
        reviews = room.reviews,
        draft = drafts[general.id],
        others = room.needs,
    )
    for (place in room.listed) {
        val at = Spot(room.code, place.key)
        out += Row(
            spot = at,
            kind = if (place.kind == "room") RowKind.Room else RowKind.Person,
            room = room,
            place = place,
            title = room.spotTitle(place.key),
            qualifier = if (many) room.title else null,
            unread = fresh(room, place.key),
            asks = room.asksIn(place.key),
            reviews = emptyList(),
            draft = drafts[at.id],
        )
    }
    return out
}

fun AppModel.rows(filter: Filter = Filter.All): List<Row> {
    val live = channels
    val out = live.flatMap { section(it, live.size > 1) }
    val kept = when (filter) {
        Filter.All -> out
        Filter.Needs -> out.filter { it.needs > 0 }
        Filter.Unread -> out.filter { it.unread }
    }
    return kept.sortedWith(compareByDescending<Row> { it.lastAt }.thenByDescending { it.title })
}

fun AppModel.row(spot: Spot): Row? = rows(Filter.All).firstOrNull { it.spot == spot }

val AppModel.needing: Int get() = channels.sumOf { it.asks.size + it.reviews.size + it.needs.size }
