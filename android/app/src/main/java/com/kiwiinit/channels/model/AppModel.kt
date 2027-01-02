package com.kiwiinit.channels.model

import android.app.Application
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import android.util.Base64
import android.util.LruCache
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.core.content.edit
import androidx.core.net.toUri
import android.net.Uri
import com.kiwiinit.channels.R
import com.kiwiinit.channels.engine.Aim
import com.kiwiinit.channels.engine.AskView
import com.kiwiinit.channels.engine.ChangedException
import com.kiwiinit.channels.engine.ChangeView
import com.kiwiinit.channels.engine.Connection
import com.kiwiinit.channels.engine.Engine
import com.kiwiinit.channels.engine.EngineException
import com.kiwiinit.channels.engine.EnrollDigits
import com.kiwiinit.channels.engine.EnrollPerson
import com.kiwiinit.channels.engine.EnrollStart
import com.kiwiinit.channels.engine.MessageView
import com.kiwiinit.channels.engine.OlderEnd
import com.kiwiinit.channels.engine.OlderView
import com.kiwiinit.channels.engine.PressView
import com.kiwiinit.channels.engine.Push
import com.kiwiinit.channels.engine.ReviewView
import com.kiwiinit.channels.engine.RoomView
import com.kiwiinit.channels.engine.ShownView
import com.kiwiinit.channels.engine.StepOutcome
import com.kiwiinit.channels.engine.wire
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

sealed interface Phase {
    data object Starting : Phase

    data object Unlinked : Phase

    data object Ready : Phase

    data class Broken(val why: String) : Phase
}

sealed interface Linking {
    data object Idle : Linking

    data class SigningIn(val url: String?, val code: String) : Linking

    data object Asking : Linking

    data class Approve(val digits: String) : Linking

    data class Check(val name: String, val fingerprint: String) : Linking

    data class Failed(val why: String) : Linking
}

const val DEFAULT_RELAY = "https://channels.kiwiinit.com"

enum class Buzz { Tap, Warn, Fail, Done }

class Attached(val id: String, val image: ImageBitmap, val data: ByteArray, val mime: String)

data class Draft(val text: String = "", val attached: List<Attached> = emptyList()) {
    val isEmpty: Boolean get() = text.isBlank() && attached.isEmpty()

    val mark: String
        get() {
            val hash = MessageDigest.getInstance("SHA-256")
            hash.update(text.trim().encodeToByteArray())
            for (photo in attached) hash.update(MessageDigest.getInstance("SHA-256").digest(photo.data))
            return Base64.encodeToString(hash.digest(), Base64.NO_WRAP)
        }

    fun without(sent: String): Draft = copy(text = text.trimStart().let { if (it.startsWith(sent)) it.drop(sent.length).trimStart() else text })
}

@Serializable
data class Answering(val ask: AskView, val id: String, val mark: String)

data class Reason(val text: String, val on: ShownView)

fun reasonKey(code: String, task: Int): String = "$code/$task"

data class Pending(
    val id: String,
    val body: String,
    val re: Int?,
    val at: Long,
    val seq: Int? = null,
    val failed: Boolean = false,
    val why: String? = null,
    val attached: List<Attached> = emptyList(),
    val to: Aim? = null,
    val answer: Answering? = null,
) {
    val given: Draft get() = Draft(body, attached)
}

class Replying(val code: String) {
    var to by mutableStateOf<MessageView?>(null)

    fun hears(changed: List<ChangeView>) {
        to = to?.let { held -> held.with(changed.firstOrNull { it.seq == held.seq }) }
    }
}

data class Feed(val messages: List<MessageView>, val whole: Boolean) {
    fun with(changed: List<ChangeView>): Feed {
        val now = changed.associateBy { it.seq }
        return copy(
            messages = messages.map { m ->
                val quote = m.quote?.let { q -> now[q.seq]?.let { q.copy(words = it.plain, deleted = it.deleted) } ?: q }
                m.with(now[m.seq]).copy(quote = quote)
            },
        )
    }
}

class AppModel(private val app: Application, private val unsent: Unsent = Unsent.onPhone(app), private val calls: (suspend (JsonObject) -> JsonElement)? = null) {
    private val scope = MainScope()
    private val prefs = app.getSharedPreferences("channels", Context.MODE_PRIVATE)
    private val pictures = object : LruCache<String, ImageBitmap>((Runtime.getRuntime().maxMemory() / 8).toInt()) {
        override fun sizeOf(key: String, value: ImageBitmap): Int = value.width * value.height * 4
    }
    private var booted = false

    var words = Words(app.resources)
    val vault = Vault(app)
    private val signingOut = File(app.noBackupFilesDir, "signing-out")

    init {
        if (signingOut.exists()) wipeStored()
    }

    val lock = Lock(app, vault.exists(), { phase != Phase.Unlinked }) { words }
    val buzz = MutableSharedFlow<Buzz>(extraBufferCapacity = 8)

    var engine by mutableStateOf<Engine?>(null)
        private set
    var phase by mutableStateOf<Phase>(Phase.Starting)
        private set
    var person by mutableStateOf("")
        private set
    var relay by mutableStateOf("")
        private set
    var enrolled by mutableStateOf(false)
        private set
    var waiting by mutableStateOf(0)
        private set
    var linking by mutableStateOf<Linking>(Linking.Idle)
        private set
    var relinkAsked by mutableStateOf(false)
    var unsaved by mutableStateOf<String?>(null)
        private set
    var twoLists by mutableStateOf(false)
    private var keeping: ByteArray? = null
    private val wroteMarks = mutableMapOf<String, Map<String, Int>>()
    private val pulledMarks = mutableSetOf<String>()
    private var front = true

    val rooms = mutableStateMapOf<String, RoomView>()
    val seen = mutableStateMapOf<String, Int>().apply { putAll(counts("seen")) }
    val placeSeen = mutableStateMapOf<String, Int>().apply { putAll(counts("placeSeen")) }
    private val heldUnread = mutableStateListOf<String>().apply { addAll(names("heldUnread")) }
    private val late = records().toMutableMap()
    var viewing by mutableStateOf(false)
    val drafts = mutableStateMapOf<String, Draft>()
    val answers = mutableStateMapOf<String, List<Pending>>()
    val picks = mutableStateListOf<Pick>()
    private var resting: Job? = null
    var prepare: suspend (Uri) -> Attached? = { shrink(app, it) }
    val sendingBack = mutableStateMapOf<Spot, ReviewView>()
    val reasons = mutableStateMapOf<String, Reason>()
    val feeds = mutableStateMapOf<String, Feed>()
    val older = mutableStateMapOf<String, Older>()
    private var loads = 0
    val replies = mutableSetOf<Replying>()
    val pending = mutableStateMapOf<String, List<Pending>>()
    val sentAs = mutableStateMapOf<String, Map<Int, String>>()
    val visited = mutableStateListOf<Spot>()

    val relinking: Boolean
        get() = phase == Phase.Ready && (relinkAsked || linking != Linking.Idle)

    val channels: List<RoomView>
        get() = rooms.values.filter { it.gone == null }.sortedByDescending { (it.latest ?: it.last)?.at ?: 0.0 }

    fun boot() {
        if (booted) return
        booted = true
        scope.launch {
            if (!startEngine()) return@launch
            val saved = opened() ?: return@launch
            if (saved.isEmpty()) {
                phase = Phase.Unlinked
            } else {
                begin(saved)
            }
        }
        scope.launch {
            while (true) {
                delay(MARKS_EVERY_MS)
                if (front) syncMarks(write = true)
            }
        }
    }

    fun claim(account: String?) {
        val kept = unsent.claim(account) ?: return
        pending.clear()
        answers.clear()
        picks.clear()
        for ((id, items) in kept) {
            val (given, lines) = items.partition { it.answer != null }
            if (lines.isNotEmpty()) pending[id] = lines
            if (given.isNotEmpty()) answers[id] = given
        }
        sentAs.clear()
    }

    private suspend fun startEngine(): Boolean {
        val next = Engine(app, { words }, ::take, ::lost)
        engine = next
        return try {
            next.load()
            true
        } catch (e: EngineException) {
            phase = Phase.Broken(e.message ?: words(R.string.engine_didnt_start))
            false
        }
    }

    private fun lost() {
        val old = engine ?: return
        engine = null
        old.destroy()
        for ((code, room) in rooms.toMap()) if (room.connection == Connection.Live) rooms[code] = room.copy(connection = Connection.Reconnecting)
        scope.launch {
            if (!startEngine()) return@launch
            val saved = keeping ?: opened() ?: return@launch
            if (saved.isNotEmpty()) begin(saved)
        }
    }

    private fun opened(): ByteArray? =
        try {
            vault.load() ?: ByteArray(0)
        } catch (e: VaultException) {
            // The keys are still on the phone but the keystore didn't open them this time: say so rather than link again over them.
            phase = Phase.Broken(words(R.string.cant_open_sign_in, e.message.orEmpty()))
            null
        }

    private suspend fun begin(saved: ByteArray) {
        val obj = try {
            wire.parseToJsonElement(saved.decodeToString()).jsonObject
        } catch (e: IllegalArgumentException) {
            // Keys this build can't read are as good as none: this phone links again.
            phase = Phase.Unlinked
            return
        }
        relay = (obj["relay"] as? JsonPrimitive)?.contentOrNull ?: ""
        held(obj)
        try {
            ask(starting(obj))
            phase = Phase.Ready
            tellFront()
        } catch (e: EngineException) {
            phase = Phase.Broken(e.message ?: words(R.string.engine_didnt_start))
        }
    }

    fun starting(saved: JsonObject): JsonObject =
        buildJsonObject {
            put("op", "start")
            put("saved", saved)
            put("late", JsonObject(late.toMap()))
        }

    fun keepLate(code: String, record: JsonElement) {
        if (phase == Phase.Unlinked) return
        late[code] = record
        saveLate()
    }

    private fun saveLate() {
        prefs.edit { putString("late", JsonObject(late).toString()) }
    }

    private fun records(): Map<String, JsonElement> {
        val text = prefs.getString("late", null) ?: return emptyMap()
        return try {
            wire.parseToJsonElement(text).jsonObject
        } catch (e: IllegalArgumentException) {
            // Without a record the engine starts a new one, as on a phone that loads its channels for the first time.
            emptyMap()
        }
    }

    private fun held(saved: JsonObject) {
        val device = saved["device"] as? JsonObject
        val owner = (saved["person"] as? JsonObject) ?: (device?.get("person") as? JsonObject)
        person = (owner?.get("name") as? JsonPrimitive)?.contentOrNull ?: ""
        claim((owner?.get("pk") as? JsonPrimitive)?.contentOrNull)
        enrolled = device != null
        waiting = (saved["seats"] as? JsonArray).orEmpty().count { seat ->
            val o = seat as? JsonObject
            o != null && o["requestId"] != null && (o["access"] == null || o["access"] is JsonNull)
        }
    }

    private suspend fun ask(request: JsonObject): JsonElement = calls?.invoke(request) ?: (engine ?: throw EngineException(words(R.string.still_starting))).ask(request)

    fun take(push: Push) {
        when (push) {
            is Push.Saved -> {
                store(push.saved.toString().toByteArray())
                (push.saved as? JsonObject)?.let(::held)
            }
            is Push.Room -> {
                val room = push.room
                val before = rooms[room.code]
                if (before != null && before.connection == Connection.Live) {
                    val known = before.asks.map { it.seq }.toSet()
                    val reviewed = before.reviews.map { it.task }.toSet()
                    if (room.asks.any { it.seq !in known } || room.reviews.any { it.task !in reviewed }) buzz.tryEmit(Buzz.Warn)
                }
                if (room.changed.isNotEmpty()) {
                    for (id in feeds.keys.filter { it.startsWith("${room.code}|") }) feeds[id] = feeds.getValue(id).with(room.changed)
                    for (id in olderIn(room.code)) older[id] = older.getValue(id).with(room.changed)
                    for (reply in replies) if (reply.code == room.code) reply.hears(room.changed)
                    if (room.changed.any { it.deleted }) {
                        pictures.evictAll()
                        File(app.cacheDir, "shared").deleteRecursively()
                    }
                }
                val at = "${room.code}|${room.place}"
                follow(at, feeds[at]?.messages.orEmpty(), room.messages)
                if (before?.sideKey != room.sideKey) {
                    for (key in listOfNotNull(before?.sideKey, room.sideKey)) older.remove("${room.code}|$key")
                } else if (room.sideKey != null) {
                    follow("${room.code}|${room.sideKey}", Feed(before?.side.orEmpty(), false).with(room.changed).messages, room.side.orEmpty())
                }
                for (id in olderIn(room.code)) if (isRoomKey(id.substringAfter('|')) && room.placeView(id.substringAfter('|')) == null) older.remove(id)
                feeds[at] = Feed(room.messages, room.whole)
                rooms[room.code] = room
                settle(room.code)
                if (room.connection == Connection.Live) pullOnce(room.code)
            }
            is Push.Gone -> gone(push.code)
            is Push.Late -> keepLate(push.code, push.late)
            is Push.Left -> left(push.code)
            is Push.Log, is Push.Fetch -> Unit
            is Push.TwoLists -> twoLists = push.on
            is Push.Removed -> {
                unlink()
                linking = Linking.Failed(words(R.string.removed_by, push.by))
            }
        }
    }

    private fun olderIn(code: String): List<String> = older.keys.filter { it.startsWith("$code|") }

    private fun follow(id: String, was: List<MessageView>, now: List<MessageView>) {
        val held = older[id] ?: return
        val next = held.follows(was, now)
        if (next == null) older.remove(id) else older[id] = next
    }

    fun gone(code: String) {
        rooms.remove(code)
        for (id in olderIn(code)) older.remove(id)
        picks.removeAll { it.spot.code == code }
        if (late.remove(code) != null) saveLate()
    }

    fun left(code: String) {
        unsent.leave(code)
        for (id in pending.keys.toList()) if (id.startsWith("$code|")) pending.remove(id)
        for (id in answers.keys.toList()) if (id.startsWith("$code|")) answers.remove(id)
        picks.removeAll { it.spot.code == code }
    }

    fun fresh(room: RoomView, key: String): Boolean {
        val place = room.placeView(key) ?: return false
        if (place.late) return true
        val last = place.last ?: return false
        if ("${room.code}|$key" in heldUnread) return true
        if (last.mine) return false
        val mark = if (key == "main") seen[room.code] ?: 0 else placeSeen["${room.code}|$key"] ?: 0
        return place.lastSeq > mark
    }

    fun draft(spot: Spot): Draft = drafts[spot.id] ?: Draft()

    fun keep(draft: Draft, spot: Spot) {
        if (draft.isEmpty) drafts.remove(spot.id) else drafts[spot.id] = draft
    }

    fun about(review: ReviewView, code: String): ReviewView {
        val then = review.copy(on = reasons[reasonKey(code, review.task)]?.on ?: review.on)
        return rooms[code]?.reviews?.firstOrNull { it.task == then.task && it.on == then.on } ?: then
    }

    fun startSendBack(spot: Spot, review: ReviewView) {
        val key = reasonKey(spot.code, review.task)
        if (reasons[key]?.text.isNullOrEmpty()) reasons.remove(key)
        sendingBack[spot] = review
    }

    suspend fun earlier(spot: Spot) {
        val id = spot.id
        val room = shown(spot) ?: return
        val held = older[id] ?: Older(room.messages.minOfOrNull { it.seq } ?: (room.head + 1))
        if (held.loading || room.whole || held.end == OlderEnd.Gone) return
        val load = ++loads
        fun mine() = older[id]?.takeIf { it.isIn(load) }
        older[id] = held.starts(load)
        try {
            while (true) {
                val before = mine()?.before ?: return
                val got = read(
                    OlderView.serializer(),
                    ask(
                        buildJsonObject {
                            put("op", "older")
                            put("code", spot.code)
                            put("place", spot.place)
                            put("before", before)
                        },
                    ),
                )
                val now = mine()?.adding(got) ?: return
                older[id] = now
                if (got.messages.isNotEmpty() || got.end != OlderEnd.More || got.error != null) return
                delay(got.wait)
            }
        } catch (e: EngineException) {
            mine()?.let { older[id] = it.ends(e.message.orEmpty()) }
        } finally {
            mine()?.let { older[id] = it.ends() }
        }
    }

    fun leaves(spot: Spot) {
        older.remove(spot.id)
    }

    fun open(spot: Spot) {
        for (id in older.keys.filter { it != spot.id }) older.remove(id)
        scope.launch {
            try {
                ask(
                    buildJsonObject {
                        put("op", "open")
                        put("code", spot.code)
                        put("place", if (spot.place == rooms[spot.code]?.sideKey) "main" else spot.place)
                    },
                )
            } catch (e: EngineException) {
                // A channel that isn't on this phone has nothing to open; its screen says so.
            }
        }
    }

    fun signIn() {
        scope.launch {
            linking = Linking.SigningIn(null, "")
            try {
                val started = read(
                    EnrollStart.serializer(),
                    ask(
                        buildJsonObject {
                            put("op", "enrollBegin")
                            put("relay", relay.ifEmpty { DEFAULT_RELAY })
                            put("label", deviceName())
                            put("os", "Android ${Build.VERSION.RELEASE}")
                        },
                    ),
                )
                linking = Linking.SigningIn(started.url, started.code)
                started.url?.let(::browse)
                ask(buildJsonObject { put("op", "enrollAsk") })
                linking = Linking.Asking
                val shown = read(EnrollDigits.serializer(), ask(buildJsonObject { put("op", "enrollWait") }))
                linking = Linking.Approve(shown.digits)
                val person = read(EnrollPerson.serializer(), ask(buildJsonObject { put("op", "enrollCheck") }))
                linking = Linking.Check(person.name, person.fingerprint)
            } catch (e: EngineException) {
                if (linking != Linking.Idle) linking = Linking.Failed(e.message ?: words(R.string.sign_in_failed))
            }
        }
    }

    fun keepLink() {
        scope.launch {
            try {
                val data = ask(buildJsonObject { put("op", "enrollFinish") }).toString().toByteArray()
                signingOut.delete()
                store(data)
                linking = Linking.Idle
                relinkAsked = false
                rooms.clear()
                begin(data)
            } catch (e: EngineException) {
                if (linking != Linking.Idle) linking = Linking.Failed(e.message ?: words(R.string.sign_in_failed))
            }
        }
    }

    fun refuseLink(fingerprint: String) {
        linking = Linking.Failed(
            words(R.string.kept_nothing, fingerprint),
        )
        scope.launch {
            try {
                ask(buildJsonObject { put("op", "enrollCancel") })
            } catch (e: EngineException) {
                // The ask already ran out on the relay: there's nothing left to drop.
            }
        }
    }

    fun browse(url: String) {
        try {
            app.startActivity(Intent(Intent.ACTION_VIEW, url.toUri()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: ActivityNotFoundException) {
            // No browser on this phone: the screen still shows the address and its code to type elsewhere.
        }
    }

    fun cancelLink() {
        linking = Linking.Idle
        relinkAsked = false
        scope.launch {
            try {
                ask(buildJsonObject { put("op", "enrollCancel") })
            } catch (e: EngineException) {
                // Nothing was waiting: there's nothing to cancel.
            }
        }
    }

    private suspend fun send(spot: Spot, item: Pending): Int {
        val value = ask(
            buildJsonObject {
                put("op", "send")
                put("code", spot.code)
                put("place", spot.place)
                put("body", item.body)
                put("re", item.re?.let { JsonPrimitive(it) } ?: JsonNull)
                put("imgs", outgoing(item.attached))
                put("line", line(item, item.id))
            },
        )
        return (value as? JsonPrimitive)?.intOrNull ?: 0
    }

    private fun line(item: Pending, id: String) = buildJsonObject {
        put("id", id)
        put("at", item.at)
        put("to", item.to?.let { wire.encodeToJsonElement(Aim.serializer(), it) } ?: JsonNull)
    }

    private fun outgoing(attached: List<Attached>) = buildJsonArray {
        attached.forEachIndexed { i, a ->
            addJsonObject {
                put("name", "photo-${i + 1}.${if (a.mime == "image/webp") "webp" else "jpg"}")
                put("mime", a.mime)
                put("data", Base64.encodeToString(a.data, Base64.NO_WRAP))
            }
        }
    }

    suspend fun image(code: String, seq: Int, index: Int): ImageBitmap? {
        val key = "$code/$seq/$index"
        pictures.get(key)?.let { return it }
        val value = try {
            ask(
                buildJsonObject {
                    put("op", "image")
                    put("code", code)
                    put("seq", seq)
                    put("index", index)
                },
            )
        } catch (e: EngineException) {
            // The picture shows as unavailable; opening the conversation again asks once more.
            return null
        }
        val text = (value as? JsonPrimitive)?.contentOrNull ?: return null
        val image = withContext(Dispatchers.Default) { decodePicture(text) } ?: return null
        pictures.put(key, image)
        return image
    }

    suspend fun react(code: String, seq: Int, emoji: String?) {
        ask(
            buildJsonObject {
                put("op", "react")
                put("code", code)
                put("seq", seq)
                put("emoji", emoji?.let { JsonPrimitive(it) } ?: JsonNull)
            },
        )
    }

    fun answer(spot: Spot, ask: AskView, given: Draft, saidOpen: Boolean) {
        val account = unsent.owner
        val before = answers[spot.id].orEmpty().find { it.answer?.ask?.seq == ask.seq }
        val mark = given.mark
        val same = before?.takeIf { it.answer?.mark == mark }
        val item = Pending(
            id = before?.id ?: UUID.randomUUID().toString(),
            body = given.text,
            re = null,
            at = same?.at ?: System.currentTimeMillis(),
            attached = given.attached,
            to = if (before != null) before.to else rooms[spot.code]?.placeView(ask.place ?: spot.place)?.to,
            answer = Answering(ask, same?.answer?.id ?: UUID.randomUUID().toString(), mark),
        )
        answers[spot.id] = answers[spot.id].orEmpty().filter { it.id != item.id } + item
        unsent.save(item, spot)
        scope.launch {
            try {
                answer(spot.code, ask.seq, given.text.trim(), saidOpen, item)
            } catch (e: EngineException) {
                if (unsent.owner == account) settle(spot.code)
                if (unsent.owner == account && answers[spot.id].orEmpty().any { it.id == item.id }) {
                    val back = item.copy(failed = true, why = e.message.orEmpty())
                    answers[spot.id] = answers[spot.id].orEmpty().map { if (it.id == item.id) back else it }
                    unsent.save(back, spot)
                    buzz.tryEmit(Buzz.Fail)
                }
                return@launch
            }
            if (unsent.owner == account) throwAway(item, spot)
        }
    }

    fun refused(spot: Spot): List<Pending> = answers[spot.id].orEmpty().filter { it.failed && !it.given.isEmpty }

    fun rewrite(item: Pending, spot: Spot, change: (Pending) -> Pending) {
        val before = answers[spot.id].orEmpty().find { it.id == item.id && it.failed } ?: return
        val changed = change(before)
        val cleared = changed.given.isEmpty && !before.given.isEmpty
        val now = if (cleared) changed.copy(id = UUID.randomUUID().toString()) else changed
        answers[spot.id] = answers[spot.id].orEmpty().map { if (it.id == item.id) now else it }
        when {
            cleared -> {
                unsent.drop(before.id, spot.code)
                endPicks(spot, before.id)
            }
            now.given.isEmpty -> Unit
            before.given.isEmpty || now.attached != before.attached -> unsent.save(now, spot)
            else -> {
                resting?.cancel()
                resting = scope.launch {
                    delay(TYPING_REST_MS)
                    saveRefused(spot)
                }
            }
        }
    }

    fun saveRefused(spot: Spot) {
        for (item in refused(spot)) unsent.save(item, spot)
    }

    fun throwAway(item: Pending, spot: Spot) {
        endPicks(spot, item.id)
        unsent.drop(item.id, spot.code)
        val left = answers[spot.id].orEmpty().filter { it.id != item.id }
        if (left.isEmpty()) answers.remove(spot.id) else answers[spot.id] = left
    }

    suspend fun answer(code: String, seq: Int, text: String, saidOpen: Boolean, item: Pending? = null) {
        endPicks(code) { it == seq }
        ask(
            buildJsonObject {
                put("op", "answer")
                put("code", code)
                put("seq", seq)
                put("text", text)
                put("saidOpen", saidOpen)
                item?.answer?.let {
                    put("imgs", outgoing(item.attached))
                    put("line", line(item, it.id))
                }
            },
        )
    }

    suspend fun answerStep(code: String, seq: Int, outcome: StepOutcome, note: String) {
        val said = note.trim()
        if (outcome != StepOutcome.Done && said.isEmpty()) throw EngineException(words(R.string.step_needs_reason))
        ask(
            buildJsonObject {
                put("op", "answerStep")
                put("code", code)
                put("seq", seq)
                putJsonObject("reply") {
                    put("outcome", wire.encodeToJsonElement(StepOutcome.serializer(), outcome))
                    if (said.isNotEmpty()) put(if (outcome == StepOutcome.Done) "output" else "reason", said)
                }
            },
        )
    }

    fun card(code: String, card: String, task: Int, on: ShownView, visible: Boolean) {
        val request = buildJsonObject {
            put("op", "card")
            put("code", code)
            put("card", card)
            put("task", task)
            put("on", wire.encodeToJsonElement(on))
            put("visible", visible)
            put("at", SystemClock.uptimeMillis())
        }
        scope.launch {
            try {
                ask(request)
            } catch (e: EngineException) {
                // An engine that missed what a card showed asks the person to look once more.
            }
        }
    }

    suspend fun approve(code: String, task: Int, press: PressView) {
        ask(
            buildJsonObject {
                put("op", "approve")
                put("code", code)
                put("task", task)
                put("press", wire.encodeToJsonElement(press))
            },
        )
    }

    suspend fun sendBack(code: String, task: Int, why: String, press: PressView) {
        ask(
            buildJsonObject {
                put("op", "sendBack")
                put("code", code)
                put("task", task)
                put("why", why)
                put("press", wire.encodeToJsonElement(press))
            },
        )
    }

    suspend fun sendReason(spot: Spot, review: ReviewView, press: PressView) =
        withContext(NonCancellable) {
            sendReason(spot.code, review, press)
            if (sendingBack[spot]?.task == review.task && reasonKey(spot.code, review.task) !in reasons) sendingBack.remove(spot)
        }

    suspend fun sendReason(code: String, review: ReviewView, press: PressView) =
        withContext(NonCancellable) {
            val key = reasonKey(code, review.task)
            val reason = reasons[key] ?: return@withContext
            try {
                val sent = reason.text.trim()
                sendBack(code, review.task, sent, press)
                reasons[key]?.let {
                    val left = Draft(it.text).without(sent).text
                    if (left.isBlank()) reasons.remove(key) else reasons[key] = it.copy(text = left)
                }
            } catch (e: ChangedException) {
                val shown = e.changed.shown
                if (shown != null) {
                    reasons[key]?.let { reasons[key] = it.copy(on = shown) }
                    sendingBack.filter { (spot, about) -> spot.code == code && about.task == review.task }.forEach { (spot, about) -> sendingBack[spot] = about.copy(on = shown) }
                }
                throw e
            }
        }

    suspend fun allow(code: String, id: String, allow: Boolean) {
        ask(
            buildJsonObject {
                put("op", "allow")
                put("code", code)
                put("id", id)
                put("allow", allow)
            },
        )
    }

    suspend fun letIn(code: String, id: String) {
        ask(
            buildJsonObject {
                put("op", "letIn")
                put("code", code)
                put("id", id)
            },
        )
    }

    suspend fun turnAway(code: String, id: String) {
        ask(
            buildJsonObject {
                put("op", "turnAway")
                put("code", code)
                put("id", id)
            },
        )
    }

    suspend fun approveSpec(code: String, ask: Int, v: Int) {
        ask(
            buildJsonObject {
                put("op", "approveSpec")
                put("code", code)
                put("ask", ask)
                put("v", v)
            },
        )
    }

    private fun <T> read(serializer: KSerializer<T>, value: JsonElement): T =
        try {
            wire.decodeFromJsonElement(serializer, value)
        } catch (e: IllegalArgumentException) {
            // An answer in a shape this build doesn't know reads as a failed ask, so the screen offers to try again.
            throw EngineException(words(R.string.update_phone))
        }

    fun later(block: suspend () -> Unit) {
        scope.launch {
            try {
                block()
            } catch (e: EngineException) {
                // Reactions and quick answers are best effort: the conversation shows what really landed.
                buzz.tryEmit(Buzz.Fail)
            }
        }
    }

    private fun store(data: ByteArray) {
        try {
            vault.save(data)
            keeping = null
            unsaved = null
        } catch (e: VaultException) {
            // The session runs from memory: the notice says so, and the next start or push saves again.
            keeping = data
            unsaved = words(R.string.cant_save_sign_in, e.message.orEmpty())
        }
    }

    fun cameToFront() {
        front = true
        tellFront()
        pulledMarks.clear()
        for ((code, room) in rooms) if (room.connection == Connection.Live) pullOnce(code)
    }

    fun wentToBack() {
        front = false
        for (id in answers.keys.toList()) saveRefused(Spot(id.substringBefore('|'), id.substringAfter('|')))
        scope.launch { syncMarks(write = true) }
        tellFront()
    }

    private fun pullOnce(code: String) {
        if (!front || !pulledMarks.add(code)) return
        scope.launch { syncMarks(code, write = false) }
    }

    private suspend fun syncMarks(write: Boolean) {
        for (code in rooms.keys.sorted()) syncMarks(code, write)
    }

    private suspend fun syncMarks(code: String, write: Boolean) {
        val room = rooms[code] ?: return
        if (room.gone != null) return
        val keys = listOf("main") + listOfNotNull(room.sideKey) + room.listed.map { it.key }
        val local = marksOf(code, keys, seen, placeSeen)
        if (write && (local.isEmpty() || wroteMarks[code] == local)) return
        val merged = try {
            ask(
                buildJsonObject {
                    put("op", "marks")
                    put("code", code)
                    put("write", write)
                    put("marks", buildJsonObject { for ((key, mark) in local) put(key, mark) })
                },
            )
        } catch (e: EngineException) {
            // Read marks are a nicety: a sync that fails keeps this phone's own and tries again at the next tick.
            return
        }
        val got = (merged as? JsonObject)?.mapNotNull { (key, mark) -> (mark as? JsonPrimitive)?.intOrNull?.let { key to it } }?.toMap() ?: return
        val raised = raisedMarks(code, keys, got, seen, placeSeen)
        if (raised.seen.isNotEmpty()) {
            seen.putAll(raised.seen)
            saveCounts("seen", seen)
        }
        if (raised.placeSeen.isNotEmpty()) {
            placeSeen.putAll(raised.placeSeen)
            saveCounts("placeSeen", placeSeen)
        }
        if (write) wroteMarks[code] = marksOf(code, keys, seen, placeSeen)
    }

    fun nudge() {
        keeping?.let(::store)
        tell(buildJsonObject { put("op", "nudge") })
    }

    private fun tellFront() = tell(
        buildJsonObject {
            put("op", "front")
            put("on", front)
        },
    )

    private fun tell(request: JsonObject) {
        if (phase != Phase.Ready) return
        scope.launch {
            try {
                ask(request)
            } catch (e: EngineException) {
                // The engine keeps up on its own; this only tells it when the app opens or closes.
            }
        }
    }

    private fun wipeStored() {
        try {
            signingOut.createNewFile()
        } catch (e: IOException) {
            // Without the mark the wipe still runs now; only a wipe cut short wouldn't be finished at the next start.
        }
        unsent.wipe()
        prefs.edit(commit = true) { clear() }
        File(app.cacheDir, "shared").deleteRecursively()
        vault.wipe()
        if (!vault.exists()) signingOut.delete()
    }

    fun unlink() {
        wipeStored()
        keeping = null
        unsaved = null
        rooms.clear()
        feeds.clear()
        older.clear()
        drafts.clear()
        answers.clear()
        picks.clear()
        sendingBack.clear()
        reasons.clear()
        pending.clear()
        sentAs.clear()
        visited.clear()
        pictures.evictAll()
        seen.clear()
        placeSeen.clear()
        heldUnread.clear()
        late.clear()
        wroteMarks.clear()
        pulledMarks.clear()
        person = ""
        enrolled = false
        waiting = 0
        phase = Phase.Unlinked
        val keep = relay
        scope.launch {
            try {
                ask(
                    buildJsonObject {
                        put("op", "start")
                        put(
                            "saved",
                            buildJsonObject {
                                put("relay", keep)
                                put("person", JsonNull)
                                put("seats", buildJsonArray {})
                            },
                        )
                    },
                )
            } catch (e: EngineException) {
                // The keys are gone from this phone already; the engine stops with the app.
            }
        }
    }

    fun unread(spot: Spot): Boolean {
        val room = rooms[spot.code] ?: return false
        return fresh(room, spot.place)
    }

    fun markRead(spot: Spot) {
        if (heldUnread.remove(spot.id)) saveHeldUnread()
        val room = rooms[spot.code] ?: return
        val place = room.placeView(spot.place) ?: return
        if (place.late) readLate(spot, room)
        val top = place.lastSeq
        if (spot.general) {
            if (top <= (seen[spot.code] ?: 0)) return
            seen[spot.code] = top
            saveCounts("seen", seen)
        } else {
            if (top <= (placeSeen[spot.id] ?: 0)) return
            placeSeen[spot.id] = top
            saveCounts("placeSeen", placeSeen)
        }
    }

    private fun readLate(spot: Spot, room: RoomView) {
        rooms[spot.code] = room.copy(places = room.places.map { if (it.key == spot.place) it.copy(late = false) else it })
        scope.launch {
            try {
                ask(
                    buildJsonObject {
                        put("op", "read")
                        put("code", spot.code)
                        put("place", spot.place)
                    },
                )
            } catch (e: EngineException) {
                // The engine still holds these as unread, so its next view shows the dot again.
            }
        }
    }

    fun markUnread(spot: Spot) {
        val room = rooms[spot.code] ?: return
        val last = room.placeView(spot.place)?.last ?: return
        if (last.mine || spot.id in heldUnread) return
        heldUnread += spot.id
        saveHeldUnread()
    }

    private fun saveHeldUnread() {
        prefs.edit { putString("heldUnread", wire.encodeToString(ListSerializer(String.serializer()), heldUnread.toList())) }
    }

    fun markAllRead() {
        for (row in rows(Filter.Unread)) markRead(row.spot)
    }

    fun shown(spot: Spot): RoomView? {
        val room = rooms[spot.code] ?: return null
        val held = when (spot.place) {
            room.sideKey -> room.showing(spot.place, Feed(room.side ?: emptyList(), room.sideWhole))
            room.place -> room
            else -> room.showing(spot.place, feeds[spot.id])
        }
        return held.with(older[spot.id])
    }

    fun visit(spot: Spot) {
        visited.remove(spot)
        visited.add(0, spot)
        while (visited.size > 12) visited.removeAt(visited.size - 1)
    }

    fun post(spot: Spot, body: String, re: Int?, attached: List<Attached> = emptyList()) = post(spot, kept(spot, body, re, attached))

    fun kept(spot: Spot, body: String, re: Int?, attached: List<Attached>): Pending {
        val to = rooms[spot.code]?.placeView(spot.place)?.to
        val item = Pending(id = UUID.randomUUID().toString(), body = body, re = re, at = System.currentTimeMillis(), attached = attached, to = to)
        unsent.save(item, spot)
        return item
    }

    fun post(spot: Spot, item: Pending) {
        pending[spot.id] = (pending[spot.id] ?: emptyList()) + item
        deliver(item, spot)
    }

    fun retry(item: Pending, spot: Spot) {
        val list = pending[spot.id] ?: return
        if (list.none { it.id == item.id && it.failed }) return
        pending[spot.id] = list.map { if (it.id == item.id) it.copy(failed = false, why = null) else it }
        deliver(item, spot)
    }

    fun drop(item: Pending, spot: Spot) {
        unsent.drop(item.id, spot.code)
        pending[spot.id] = (pending[spot.id] ?: emptyList()).filter { it.id != item.id }
    }

    private fun deliver(item: Pending, spot: Spot) {
        scope.launch {
            try {
                val seq = send(spot, item)
                unsent.drop(item.id, spot.code)
                sentAs[spot.code] = (sentAs[spot.code] ?: emptyMap()) + (seq to item.id)
                pending[spot.id] = (pending[spot.id] ?: emptyList()).map { if (it.id == item.id) it.copy(seq = seq) else it }
                settle(spot.code)
            } catch (e: EngineException) {
                val list = pending[spot.id] ?: return@launch
                if (list.none { it.id == item.id }) return@launch
                pending[spot.id] = list.map { if (it.id == item.id) it.copy(failed = true, why = e.message) else it }
                buzz.tryEmit(Buzz.Fail)
            }
        }
    }

    fun settle(code: String) {
        val room = rooms[code] ?: return
        val landed = landedLines(code, room.sideKey, room.side, pending.toMap(), feeds.toMap())
        for (id in landed.values) unsent.drop(id, code)
        if (landed.isNotEmpty()) sentAs[code] = (sentAs[code] ?: emptyMap()) + landed
        pending.putAll(settledPending(code, room.sideKey, room.side, pending.toMap(), feeds.toMap()))
        dropLandedAnswers(code, room)
        if (room.connection != Connection.Live) return
        val open = room.asks.map { it.seq }.toSet()
        endPicks(code) { it !in open }
    }

    private fun dropLandedAnswers(code: String, room: RoomView) {
        val waiting = answers.filterKeys { it.startsWith("$code|") }
        if (waiting.isEmpty()) return
        val messages = feeds.filterKeys { it.startsWith("$code|") }.values.flatMap { it.messages } + room.side.orEmpty()
        val shown = messages.mapNotNull { it.line }.toSet()
        for ((id, items) in waiting) {
            for (item in items) if (item.answer?.id in shown && item.answer?.mark == item.given.mark) throwAway(item, Spot(code, id.substringAfter('|')))
        }
    }

    private fun deviceName(): String =
        Settings.Global.getString(app.contentResolver, Settings.Global.DEVICE_NAME)?.takeIf { it.isNotBlank() } ?: "${Build.MANUFACTURER} ${Build.MODEL}"

    private fun counts(key: String): Map<String, Int> {
        val text = prefs.getString(key, null) ?: return emptyMap()
        return try {
            wire.decodeFromString(MapSerializer(String.serializer(), Int.serializer()), text)
        } catch (e: IllegalArgumentException) {
            // Read marks are a convenience: a garbled set starts over.
            emptyMap()
        }
    }

    private fun names(key: String): List<String> {
        val text = prefs.getString(key, null) ?: return emptyList()
        return try {
            wire.decodeFromString(ListSerializer(String.serializer()), text)
        } catch (e: IllegalArgumentException) {
            // Pins are a convenience: a garbled list starts over.
            emptyList()
        }
    }

    private fun saveCounts(key: String, map: Map<String, Int>) {
        prefs.edit { putString(key, wire.encodeToString(MapSerializer(String.serializer(), Int.serializer()), map.toMap())) }
    }

    private fun decodePicture(text: String): ImageBitmap? {
        val raw = try {
            Base64.decode(text, Base64.DEFAULT)
        } catch (e: IllegalArgumentException) {
            // Not a picture the engine could have sent: it shows as unavailable.
            return null
        }
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(raw, 0, raw.size, bounds)
        var sample = 1
        while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= PICTURE_SIDE) sample *= 2
        return BitmapFactory.decodeByteArray(raw, 0, raw.size, BitmapFactory.Options().apply { inSampleSize = sample })?.asImageBitmap()
    }

    private companion object {
        const val PICTURE_SIDE = 2048
        const val TYPING_REST_MS = 500L
    }
}
