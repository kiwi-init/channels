package com.kiwiinit.channels.model

import com.kiwiinit.channels.R
import com.kiwiinit.channels.engine.ChangedView
import com.kiwiinit.channels.engine.LaterView
import com.kiwiinit.channels.engine.NewsView
import com.kiwiinit.channels.engine.ReviewView
import com.kiwiinit.channels.engine.RoomView
import com.kiwiinit.channels.engine.UnsureView

private val COMMIT = Regex("[0-9a-f]{40}")

private fun commitWords(words: Words, at: String?): String = when {
    at == null -> words(R.string.no_commit)
    COMMIT.matches(at) -> at.take(9)
    else -> at
}

private fun newsWords(words: Words, task: String, news: NewsView): String {
    val round = news.round
    return when {
        news.kind == "new" -> words(R.string.changed_new, task, listOfNotNull(news.name ?: words(R.string.nobody), round?.let { words(R.string.round_at, it, commitWords(words, news.at)) }).joinToString(" · "))
        news.kind == "owner" -> words(R.string.changed_owner, task, news.name ?: words(R.string.nobody))
        round != null -> words(R.string.changed_round, task, round, commitWords(words, news.at))
        else -> words(R.string.changed_no_round, task)
    }
}

fun changedWords(words: Words, changed: ChangedView): String = buildList {
    add(words(if (changed.sent) R.string.changed_refused else R.string.changed_unsent))
    changed.news.forEach { add(newsWords(words, taskLabel(changed.task), it)) }
    add(words(R.string.changed_again))
}.joinToString(" ")

fun unsureWords(words: Words, unsure: UnsureView): String {
    val approved = unsure.verdict == "approved"
    val said = when (unsure.outcome) {
        "late" -> if (approved) R.string.approval_late else R.string.rejection_late
        else -> if (approved) R.string.approval_refused else R.string.rejection_refused
    }
    return words(said, taskLabel(unsure.task))
}

fun laterWords(words: Words, later: LaterView): String {
    val said = when (later.waits) {
        "left" -> R.string.two_left
        "old" -> R.string.two_old
        "other", "unclear" -> R.string.two_unclear
        "unmade" -> R.string.two_unmade
        else -> R.string.not_known_yet
    }
    return if (later.why.isEmpty()) words(said, later.who) else "${words(said, later.who)} (${later.why})"
}

fun shownWords(words: Words, room: RoomView, review: ReviewView): String? {
    val on = review.on
    val round = on.round?.let { words(R.string.round_at, it, commitWords(words, on.at)) }
    return listOfNotNull(review.owner?.let { room.display(it) }, round).joinToString(" · ").ifEmpty { null }
}
