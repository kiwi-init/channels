package com.kiwiinit.channels.engine

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

val wire = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    coerceInputValues = true
}

@Serializable
enum class Connection {
    @SerialName("connecting") Connecting,
    @SerialName("live") Live,
    @SerialName("reconnecting") Reconnecting,
}

@Serializable
data class ActivityView(val state: String, val tool: String? = null, val since: Double? = null)

@Serializable
data class MemberView(
    val name: String,
    val display: String,
    val kind: String,
    val role: String? = null,
    val owner: Boolean = false,
    val lead: Boolean = false,
    val color: String? = null,
    val here: Boolean = false,
    val activity: ActivityView? = null,
    val sponsor: String? = null,
    val model: String? = null,
    val harness: String? = null,
    val mono: Boolean = false,
    val doing: List<Int> = emptyList(),
    val person: String? = null,
    val picture: String? = null,
) {
    val isAgent: Boolean get() = kind == "agent"
    val isPerson: Boolean get() = !isAgent || owner
    val working: Boolean get() = activity?.state == "working"
}

@Serializable
data class QuoteView(val seq: Int, val from: String, val words: String, val deleted: Boolean = false)

@Serializable
data class Chosen(val choice: String, val by: String, val seq: Int)

@Serializable
data class StepView(
    val why: String,
    val needsPerson: String,
    @SerialName("do") val todo: List<String> = emptyList(),
    val run: List<String> = emptyList(),
    val expect: String? = null,
    val links: List<String> = emptyList(),
)

@Serializable
enum class StepOutcome {
    @SerialName("done") Done,
    @SerialName("cant") Cant,
    @SerialName("not-needed") NotNeeded,
}

@Serializable
data class StepAnswer(val by: String, val outcome: StepOutcome? = null)

@Serializable
data class LaterView(
    val waits: String,
    val who: String,
    val why: String = "",
)

@Serializable
data class ReactionView(val emoji: String, val who: List<String> = emptyList(), val mine: Boolean = false)

@Serializable
data class ChangeView(val seq: Int, val deleted: Boolean = false, val body: String = "", val shown: String = "", val plain: String = "")

@Serializable
data class MessageView(
    val seq: Int,
    val from: String,
    val at: Double,
    val kind: String,
    val body: String,
    val event: Boolean = false,
    val mine: Boolean = false,
    val quote: QuoteView? = null,
    val choices: List<String> = emptyList(),
    val chosen: Chosen? = null,
    val waiting: Boolean = false,
    val images: Int = 0,
    val task: Int? = null,
    val reactions: List<ReactionView> = emptyList(),
    val shown: String = body,
    val plain: String = body,
    val step: StepView? = null,
    val stepAnswer: StepAnswer? = null,
    val membersOnly: Boolean = false,
    val line: String? = null,
    val deleted: Boolean = false,
    val edited: Boolean = false,
) {
    fun with(change: ChangeView?): MessageView {
        if (change == null) return this
        val now = copy(body = change.body, shown = change.shown, plain = change.plain, deleted = change.deleted, edited = !change.deleted)
        return if (change.deleted) now.copy(images = 0, reactions = emptyList()) else now
    }

    val myReaction: String? get() = reactions.firstOrNull { it.mine }?.emoji
    val millis: Long get() = at.toLong()
}

@Serializable
data class TaskView(
    val id: Int,
    val title: String,
    val state: String,
    val owner: String? = null,
    val review: String? = null,
    val updatedAt: Double = 0.0,
    val createdAt: Double = 0.0,
    val last: String? = null,
    val archived: Boolean = false,
)

@Serializable
data class AskView(
    val seq: Int,
    val from: String,
    val body: String,
    val at: Double,
    val label: String,
    val choices: List<String> = emptyList(),
    val task: Int? = null,
    val place: String? = null,
    val shown: String = body,
    val plain: String = body,
    val readByAll: Boolean = false,
) {
    val millis: Long get() = at.toLong()
}

@Serializable
data class ShownView(
    val seen: Int? = null,
    val round: Int? = null,
    val at: String? = null,
)

@Serializable
data class PressView(
    val card: String,
    val on: ShownView,
    val at: Long,
)

@Serializable
data class UnsureView(
    val task: Int,
    val verdict: String,
    val outcome: String,
)

@Serializable
data class NewsView(
    val kind: String,
    val name: String? = null,
    val round: Int? = null,
    val at: String? = null,
)

@Serializable
data class ChangedView(
    val task: Int,
    val sent: Boolean,
    val news: List<NewsView>,
    val shown: ShownView? = null,
)

@Serializable
data class ReviewView(
    val task: Int,
    val title: String,
    val by: String? = null,
    val at: Double,
    val owner: String? = null,
    val on: ShownView = ShownView(),
) {
    val millis: Long get() = at.toLong()
}

@Serializable
data class NeedView(
    val kind: String,
    val id: String,
    val at: Double,
    val from: String? = null,
    val title: String? = null,
    val summary: String? = null,
    val code: String? = null,
    val canAllow: Boolean = false,
    val allower: String? = null,
    val task: Int? = null,
    val name: String? = null,
    val who: String? = null,
    val runs: String? = null,
    val machine: String? = null,
    val sponsor: String? = null,
    val pinned: Boolean = false,
    val ask: Int? = null,
    val v: Int? = null,
    val changed: Boolean = false,
    val text: String? = null,
    val by: String? = null,
) {
    val asker: String? get() = from ?: by
    val millis: Long get() = at.toLong()
}

@Serializable
data class Aim(val pk: String, val person: Boolean)

@Serializable
enum class Shut {
    @SerialName("left") Left,
    @SerialName("others") Others,
}

@Serializable
enum class OlderEnd {
    @SerialName("more") More,
    @SerialName("start") Start,
    @SerialName("gone") Gone,
}

@Serializable
data class OlderView(
    val messages: List<MessageView> = emptyList(),
    val before: Int,
    val end: OlderEnd,
    val left: Int = 0,
    val wait: Long = 0,
    val error: String? = null,
)

@Serializable
data class PlaceView(
    val key: String,
    val kind: String,
    val title: String,
    val with: List<String> = emptyList(),
    val withMe: Boolean = true,
    val task: Int? = null,
    val lastSeq: Int = 0,
    val last: MessageView? = null,
    val late: Boolean = false,
    val membersOnly: Boolean = false,
    val to: Aim? = null,
    val shut: Shut? = null,
)

@Serializable
data class IconView(
    val kind: String,
    val robot: String? = null,
    val emoji: String? = null,
    val mime: String? = null,
    val data: String? = null,
)

@Serializable
data class RoomView(
    val code: String,
    val title: String,
    val icon: IconView? = null,
    val me: String,
    val root: String? = null,
    val isOwner: Boolean = false,
    val connection: Connection = Connection.Connecting,
    val gone: String? = null,
    val error: String? = null,
    val head: Int = 0,
    val whole: Boolean = false,
    val hold: String? = null,
    val charter: String? = null,
    val lead: String? = null,
    val members: List<MemberView> = emptyList(),
    val messages: List<MessageView> = emptyList(),
    val side: List<MessageView>? = null,
    val sideKey: String? = null,
    val sideWhole: Boolean = false,
    val tasks: List<TaskView> = emptyList(),
    val asks: List<AskView> = emptyList(),
    val reviews: List<ReviewView> = emptyList(),
    val needs: List<NeedView> = emptyList(),
    val last: MessageView? = null,
    val latest: MessageView? = null,
    val latestIn: String = "main",
    val place: String = "main",
    val places: List<PlaceView> = emptyList(),
    val changed: List<ChangeView> = emptyList(),
) {
    fun placeView(key: String): PlaceView? = places.firstOrNull { it.key == key }

    fun other(place: PlaceView): String? = if (place.kind == "dm" && place.withMe) place.with.firstOrNull { it != (root ?: me) } else null

    fun member(name: String): MemberView? = members.firstOrNull { it.name == name }

    fun display(name: String): String = member(name)?.display ?: name

    val working: Int get() = members.count { it.isAgent && it.working }
}

@Serializable
data class EnrollStart(val url: String? = null, val code: String = "")

@Serializable
data class EnrollDigits(val digits: String)

@Serializable
data class EnrollPerson(val name: String, val fingerprint: String)

@Serializable
sealed interface Push {
    @Serializable
    @SerialName("saved")
    data class Saved(val saved: JsonElement) : Push

    @Serializable
    @SerialName("room")
    data class Room(val room: RoomView) : Push

    @Serializable
    @SerialName("gone")
    data class Gone(val code: String) : Push

    @Serializable
    @SerialName("left")
    data class Left(val code: String) : Push

    @Serializable
    @SerialName("log")
    data class Log(val line: String) : Push

    @Serializable
    @SerialName("removed")
    data class Removed(val by: String) : Push

    @Serializable
    @SerialName("late")
    data class Late(val code: String, val late: JsonElement) : Push

    @Serializable
    @SerialName("twoLists")
    data class TwoLists(val on: Boolean) : Push

    @Serializable
    @SerialName("fetch")
    data class Fetch(val id: Int, val url: String, val body: String) : Push
}
