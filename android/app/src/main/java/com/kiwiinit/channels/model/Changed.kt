package com.kiwiinit.channels.model

import com.kiwiinit.channels.R
import com.kiwiinit.channels.engine.ChangedView
import com.kiwiinit.channels.engine.NewsView
import com.kiwiinit.channels.engine.ReviewView
import com.kiwiinit.channels.engine.RoomView

private val COMMIT = Regex("[0-9a-f]{40}")

private fun commitWords(words: Words, at: String?): String = when {
    at == null -> words(R.string.no_commit)
    COMMIT.matches(at) -> at.take(9)
    else -> at
}

private fun newsWords(words: Words, task: String, news: NewsView): String {
    val round = news.round
    return when {
        news.kind == "new" -> words(R.string.changed_new, task)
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

fun shownWords(words: Words, room: RoomView, review: ReviewView): String? {
    val on = review.on ?: return null
    val round = on.round?.let { words(R.string.round_at, it, commitWords(words, on.at)) }
    return listOfNotNull(review.owner?.let { room.display(it) }, round).joinToString(" · ").ifEmpty { null }
}
