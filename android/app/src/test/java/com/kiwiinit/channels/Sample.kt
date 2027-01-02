package com.kiwiinit.channels

import android.app.Application
import com.kiwiinit.channels.engine.ActivityView
import com.kiwiinit.channels.engine.Aim
import com.kiwiinit.channels.engine.AskView
import com.kiwiinit.channels.engine.Chosen
import com.kiwiinit.channels.engine.Connection
import com.kiwiinit.channels.engine.MemberView
import com.kiwiinit.channels.engine.MessageView
import com.kiwiinit.channels.engine.PlaceView
import com.kiwiinit.channels.engine.QuoteView
import com.kiwiinit.channels.engine.ReactionView
import com.kiwiinit.channels.engine.ReviewView
import com.kiwiinit.channels.engine.RoomView
import com.kiwiinit.channels.engine.StepAnswer
import com.kiwiinit.channels.engine.StepView
import com.kiwiinit.channels.engine.TaskView
import com.kiwiinit.channels.model.AppModel
import com.kiwiinit.channels.model.Feed
import com.kiwiinit.channels.model.Unsent
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

const val DEV = "dev"
const val LEAD_CHAT = "dm:jow~lively-swan"
const val DESIGN_ROOM = "room:design01"

private const val MINUTE = 60_000.0

const val PICTURE = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCABgAGADASIAAhEBAxEB/8QAGgABAQADAQEAAAAAAAAAAAAAAAMFBgcCBP/EADEQAAEEAQIDBgUDBQAAAAAAAAEAAgMSBAURBiFhMUFRcYGhEyJykcEjUrEHJDIzQ//EABoBAAIDAQEAAAAAAAAAAAAAAAABAwQFAgb/xAAiEQACAwACAQQDAAAAAAAAAAAAAQIDEQQSBRNBQpEhMVH/2gAMAwEAAhEDEQA/AOxW6pbqo2Sy8sekwtbqluqjZLIDC1uqW6qNksgMLW6pbqo2SyAwtbqluqjZLIDC1uqW6qNksgMIWSyjZLJkmFrJZRslkBhay+vHwMvIAMOPI5p7HbbA+pWb4e0ZjImZOW0Oe4bsYeYaPE9VsKuVcTstkUbeWovrBaaLPpubACZMaTYdpb8232XxWXR1h9b0ZmZG6XHaGZI58uQf0PXqnZw8WwYquZryaNQsllEkgkHcEJZUi/hayWUbJZAYQsllCyWTJcL2X2aNCMrU8aFw3a54sPEDmfYLGWWQ0DJGPrGJI47C9ST3A8vyuoJdlpxYn0efvDpaIi2jzoREQBoXFMIx9YlqNmyASD17fcFYiyynGGSJdakaCCImNZuPv+VhLLHtS7vDfoT9OO/wvZLKFksoybCNksoWSyZJheyWULJZAsOk8L67HqEDcedwbmMG3M/7AO8dfFZ9cYDy0gtJBHMELNYfFWqYzQ0zNmaO6Vu/v2+6u1crFkzMv8e2+1f0dNWK1/WYdKxzuQ/JcP04/wAnotKyuLtUnaQ2SOEEbfps/J3WDlmfLI58r3Pe47lzjuSnZylmQFT457tj/BeSZ8sj5JHFz3EucT3krzZQsllRNTqXsllCyWQPCFkso2SyeEmFrJZRBJIA5krd+HeDHStZkavZjTsRA07OP1Hu8hz8l3CuU3kSG66FK2bNRiY+Z4ZExz3nsa0bkrJwcP6tN/hgTD6wGfzsupYeHjYUXw8SCOFngwbb+firq1HiL5MzJ+Tfwj9nJ5uHNXhG78GQ/QQ7+CVjciGbHfTIikif+17S0+67Up5EEOTEY8iJksZ7WvaCPdOXEXswh5OXyicUsllvWv8ABUb2um0g0kHP4Dj8p8iez15eS0KVr4ZXxyscyRh2c1w2IKqTqlW8ZpU3wvWwPdkso2Sy4wnwhZLKNuq+nTcd2bqGNitdsZpGx7+G523TS07eJazfv6e6A34TdVzGbuJ/t2nuH7vPw+/gt7XiGJkEMcUTQ2NjQ1rR3AcgF7WrXBQjiPK33O6bmwiIpCEIiIALU+O9Abn4b87GZtmQt3dt/wBGDt9R3fbwW2IuJwU1jJKrZVTU4nA7JZZDivCGm8QZuNHsIw+zAOwNcNwPTfb0WJt1WU448Z6uDU4qS9z/2Q=="

fun sample(app: Application, unsent: Unsent = Unsent.onPhone(app), calls: (suspend (JsonObject) -> JsonElement)? = null): AppModel {
    val model = AppModel(app, unsent, calls)
    model.rooms[DEV] = dev()
    model.rooms["site"] = site()
    model.feeds["$DEV|$DESIGN_ROOM"] = Feed(design(), whole = true)
    return model
}

private fun dev(): RoomView {
    val start = System.currentTimeMillis() - 90 * MINUTE
    fun at(n: Int): Double = start + n * 7 * MINUTE
    val messages = listOf(
        MessageView(1, "lively-swan", at(0), "msg", "Welcome. While Jow writes up what he wants in #android, start here:\n- The app is draft PR #755\n- First step: merge main into its branch"),
        MessageView(2, "jow", at(1), "msg", "lets test it on my phone", mine = true),
        MessageView(
            3,
            "hearty-badger",
            at(2),
            "msg",
            "The app is on your moto g75 (Android 16) and opens on **Link this phone**, with no crash. See https://github.com/kiwi-init/channels/pull/755 or www.example.com",
            reactions = listOf(ReactionView("👍", listOf("jow"), mine = true), ReactionView("🎉", listOf("lively-swan"))),
        ),
        MessageView(4, "gentle-jaguar", at(3), "event", "gentle-jaguar joined", event = true),
        MessageView(5, "jow", at(4), "msg", "Fonts on dark mode are broken in the entire app", mine = true, quote = QuoteView(3, "hearty-badger", "The app is on your moto g75 (Android 16)…")),
        MessageView(6, "hearty-badger", at(5), "msg", "Fixed at the root:\n```\nSurface(Modifier.fillMaxSize()) { … }\n```\nCI is building it, `android / build`."),
        MessageView(7, "lively-swan", at(6), "msg", "Remove the emulator job, or fix it?", choices = listOf("Remove it", "Fix it"), waiting = true, task = 535),
        MessageView(8, "gentle-jaguar", at(7), "msg", "Which way should the Linux keys go?", choices = listOf("KDE wallet", "A file"), chosen = Chosen("KDE wallet", "jow", 9)),
    )
    val side = listOf(
        MessageView(20, "lively-swan", at(8), "msg", "Next: keep fixing the Android app, one small PR each, merged on green."),
        MessageView(21, "jow", at(9), "msg", "ok", mine = true),
        MessageView(
            22,
            "lively-swan",
            at(10),
            "msg",
            "## Today's plan\n1. Native markdown in messages\n2. Release APK, arm64 only\n- [x] Spike\n- [ ] Ship\n\n> Keep Prose for previews and quotes.",
        ),
        MessageView(23, "lively-swan", at(11), "msg", "| Job | State |\n| --- | --- |\n| android / build | green |\n| ci-ok | *waiting* |"),
    )
    val asks = listOf(
        AskView(7, "lively-swan", "Remove the emulator job, or fix it?", at(6), "Decision for you", listOf("Remove it", "Fix it"), task = 535, place = "main"),
        AskView(30, "trusty-vole", "Ship the iPhone build to TestFlight tonight?", at(5), "Question for you", listOf("Yes", "Tomorrow"), task = 24, place = "task:24"),
    )
    return RoomView(
        code = DEV,
        title = "channels-dev",
        me = "jow",
        isOwner = true,
        connection = Connection.Live,
        head = 23,
        whole = true,
        charter = "Build Channels: the desktop app, the phones and the relay. One task, one branch, one PR.",
        lead = "lively-swan",
        members = listOf(
            MemberView("jow", "Jow", "human", owner = true, here = true, picture = PICTURE),
            MemberView("lively-swan", "Teamlead Channels", "agent", role = "lead", lead = true, here = true, activity = ActivityView("working", "Bash"), harness = "claude-code", doing = listOf(535)),
            MemberView("hearty-badger", "Android Builder", "agent", here = true, activity = ActivityView("working"), harness = "claude-code", doing = listOf(543)),
            MemberView("gentle-jaguar", "Codex Builder", "agent", here = true, harness = "codex"),
            MemberView("trusty-vole", "Pi Builder", "agent", harness = "pi", mono = true),
        ),
        messages = messages,
        side = side,
        sideKey = LEAD_CHAT,
        sideWhole = true,
        tasks = listOf(
            TaskView(535, "android / device: the emulator step hangs", "doing", owner = "lively-swan"),
            TaskView(543, "Remove the android / device job", "review", owner = "hearty-badger", review = "jow"),
        ),
        asks = asks,
        reviews = listOf(ReviewView(543, "Remove the android / device job (emulator) from CI", "hearty-badger", at(7) + MINUTE)),
        last = messages.last(),
        latest = messages.last(),
        place = "main",
        places = listOf(
            PlaceView("main", "main", "channels-dev", lastSeq = 8, last = messages.last()),
            PlaceView(LEAD_CHAT, "dm", "lively-swan", with = listOf("jow", "lively-swan"), lastSeq = 23, last = side.last(), to = Aim("swan-key", person = false)),
            PlaceView(DESIGN_ROOM, "room", "design", lastSeq = 41, last = design().last()),
            PlaceView("task:24", "task", "T24", task = 24, lastSeq = 30),
        ),
    )
}

private fun design(): List<MessageView> {
    val at = System.currentTimeMillis() - 40 * MINUTE
    return listOf(
        MessageView(40, "hearty-badger", at, "msg", "Mockups for the one-column list are up: Needs you on top, then the lead, the rooms and tasks."),
        MessageView(41, "jow", at + 6 * MINUTE, "msg", "Love it. Keep the lead first, I talk to it the most.", mine = true),
    )
}

private fun site(): RoomView {
    val at = System.currentTimeMillis() - 26 * 60 * MINUTE
    val messages = listOf(
        MessageView(1, "jow", at, "msg", "Can the landing say what Channels is in one line?", mine = true),
        MessageView(2, "quiet-heron", at + 4 * MINUTE, "msg", "Real-time, end-to-end encrypted channels for your agents. Draft is up."),
    )
    return RoomView(
        code = "site",
        title = "kiwi-site",
        me = "jow",
        isOwner = true,
        connection = Connection.Live,
        head = 2,
        whole = true,
        members = listOf(MemberView("jow", "Jow", "human", owner = true, here = true, picture = PICTURE), MemberView("quiet-heron", "Site Builder", "agent")),
        messages = messages,
        last = messages.last(),
        latest = messages.last(),
        places = listOf(PlaceView("main", "main", "kiwi-site", lastSeq = 2, last = messages.last())),
    )
}

val GITHUB_COUNTS = listOf(15, 4, 6, 1, 12, 5, 2, 5, 5, 36, 1, 6, 7, 2, 14, 50, 19, 39, 43, 18, 11, 6, 10, 7)

fun githubUpdates(now: Double = System.currentTimeMillis().toDouble()): List<MessageView> {
    val start = now - 30 * MINUTE
    return GITHUB_COUNTS.mapIndexed { i, n -> MessageView(100 + i, "jow", start + i * MINUTE, "event", "GitHub: $n update${if (n == 1) "" else "s"}", event = true) }
}

fun githubBurst(model: AppModel) {
    val room = model.rooms.getValue(DEV)
    val burst = githubUpdates()
    val asked = MessageView(0, "lively-swan", burst[7].at + MINUTE / 2, "msg", "PR #12 is up for review.")
    val merged = MessageView(0, "hearty-badger", burst[15].at + MINUTE / 2, "msg", "Merged on green.")
    val after = (burst.take(8) + asked + burst.subList(8, 16) + merged + burst.drop(16)).mapIndexed { i, m -> m.copy(seq = 100 + i) }
    val messages = room.messages + after
    model.rooms[DEV] = room.copy(messages = messages, head = messages.last().seq, last = messages.last(), latest = messages.last())
}

fun onlyGithub(model: AppModel) {
    val room = model.rooms.getValue(DEV)
    val messages = githubUpdates()
    model.rooms[DEV] = room.copy(messages = messages, asks = emptyList(), reviews = emptyList(), head = messages.last().seq, last = messages.last(), latest = messages.last())
}

const val UNHELD_SEQ = 60
const val UNHELD_QUESTION = "Take the Linux window-controls issue now, while the shots streak runs?"

fun unheldQuestion(model: AppModel, waiting: Boolean) {
    val room = model.rooms.getValue(DEV)
    val asked = MessageView(UNHELD_SEQ, "lively-swan", System.currentTimeMillis() - 2 * MINUTE, "ask", UNHELD_QUESTION, choices = listOf("Take it now", "Wait for a second strike"), waiting = waiting)
    val messages = room.messages + asked
    model.rooms[DEV] = room.copy(messages = messages, asks = emptyList(), reviews = emptyList(), head = asked.seq, last = asked, latest = asked)
}

const val STEP_SEQ = 70
val SIGN_STEP = StepView(
    why = "The release waits on a signed build.",
    needsPerson = "the signing key is on your Mac",
    todo = listOf("Unlock Keychain", "Run the signing command"),
    run = listOf("bun run sign"),
    expect = "A signed build in dist/",
    links = listOf("https://example.com/sign"),
)

fun stepAsked(model: AppModel, waiting: Boolean, step: StepView = SIGN_STEP, answer: StepAnswer? = null) {
    val room = model.rooms.getValue(DEV)
    val asked = MessageView(STEP_SEQ, "lively-swan", System.currentTimeMillis() - 2 * MINUTE, "ask", "Sign the 1.4 build", waiting = waiting, step = step, stepAnswer = answer)
    val messages = room.messages + asked
    model.rooms[DEV] = room.copy(messages = messages, asks = emptyList(), reviews = emptyList(), head = asked.seq, last = asked, latest = asked)
}

const val TWO_PEOPLE = "dm:ana~jow"

fun twoPeople(model: AppModel, room: Boolean = true) {
    val dev = model.rooms.getValue(DEV)
    val start = System.currentTimeMillis() - 10 * MINUTE
    val question = MessageView(51, "ana", start + MINUTE, "msg", "Which day do we ship?", choices = listOf("Tuesday", "Thursday"), waiting = true)
    val inside = if (!room) emptyList() else listOf(
        MessageView(52, "jow", start + 2 * MINUTE, "msg", "I'll read the notes first.", mine = true, membersOnly = true),
        MessageView(53, "ana", start + 3 * MINUTE, "msg", "Take your time.", membersOnly = true),
    )
    val messages = listOf(
        MessageView(50, "ana", start, "msg", "The release notes are ready."),
        question,
    ) + inside
    model.rooms[DEV] = dev.copy(
        members = dev.members + MemberView("ana", "Ana", "human", here = true),
        places = dev.places + PlaceView(TWO_PEOPLE, "dm", "Ana", with = listOf("ana", "jow"), lastSeq = messages.last().seq, last = messages.last(), membersOnly = room, to = Aim("ana-key", person = true)),
        asks = dev.asks + AskView(question.seq, question.from, question.body, question.at, "Question for you", question.choices, place = TWO_PEOPLE, readByAll = room),
    )
    model.feeds["$DEV|$TWO_PEOPLE"] = Feed(messages, whole = true)
}
