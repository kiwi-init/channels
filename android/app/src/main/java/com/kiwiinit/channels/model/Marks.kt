package com.kiwiinit.channels.model

import com.kiwiinit.channels.engine.MessageView

const val MARKS_EVERY_MS = 45_000L

class Raised(val seen: Map<String, Int>, val placeSeen: Map<String, Int>) {
    val isEmpty: Boolean get() = seen.isEmpty() && placeSeen.isEmpty()
}

fun marksOf(code: String, keys: List<String>, seen: Map<String, Int>, placeSeen: Map<String, Int>): Map<String, Int> =
    keys.mapNotNull { key -> (if (key == "main") seen[code] else placeSeen["$code|$key"])?.let { key to it } }.toMap()

fun raisedMarks(code: String, keys: List<String>, merged: Map<String, Int>, seen: Map<String, Int>, placeSeen: Map<String, Int>): Raised {
    val main = mutableMapOf<String, Int>()
    val side = mutableMapOf<String, Int>()
    for ((key, mark) in merged) {
        if (key !in keys) continue
        if (key == "main") {
            if (mark > (seen[code] ?: 0)) main[code] = mark
        } else if (mark > (placeSeen["$code|$key"] ?: 0)) {
            side["$code|$key"] = mark
        }
    }
    return Raised(main, side)
}

private fun shownIn(id: String, key: String, sideKey: String?, side: List<MessageView>?, feeds: Map<String, Feed>): List<MessageView> =
    if (key == sideKey) side.orEmpty() else feeds[id]?.messages.orEmpty()

fun landedLines(code: String, sideKey: String?, side: List<MessageView>?, pending: Map<String, List<Pending>>, feeds: Map<String, Feed>): Map<Int, String> {
    val out = mutableMapOf<Int, String>()
    for ((id, list) in pending) {
        if (!id.startsWith("$code|") || list.isEmpty()) continue
        val waiting = list.map { it.id }.toSet()
        for (m in shownIn(id, id.removePrefix("$code|"), sideKey, side, feeds)) if (m.line != null && m.line in waiting) out[m.seq] = m.line
    }
    return out
}

fun settledPending(code: String, sideKey: String?, side: List<MessageView>?, pending: Map<String, List<Pending>>, feeds: Map<String, Feed>): Map<String, List<Pending>> {
    val out = mutableMapOf<String, List<Pending>>()
    for ((id, list) in pending) {
        if (!id.startsWith("$code|") || list.isEmpty()) continue
        val key = id.removePrefix("$code|")
        val shown = shownIn(id, key, sideKey, side, feeds)
        val have = shown.map { it.seq }.toSet()
        val lines = shown.mapNotNull { it.line }.toSet()
        val kept = list.filter { item -> item.id !in lines && (item.seq?.let { it !in have } ?: true) }
        if (kept.size != list.size) out[id] = kept
    }
    return out
}
