package com.kiwiinit.channels.model

import android.net.Uri
import java.util.UUID
import kotlinx.coroutines.CancellationException

enum class PickState { Open, Loading, Failed }

data class Pick(val spot: Spot, val seq: Int?, val row: String?, val state: PickState, val id: String = UUID.randomUUID().toString())

fun AppModel.picksIn(spot: Spot, seq: Int?, row: String?): List<Pick> = picks.filter { it.spot == spot && it.seq == seq && it.row == row }

fun AppModel.openPicker(spot: Spot, seq: Int?, row: String?) {
    val said = picksIn(spot, seq, row)
    picks.removeAll { it.state == PickState.Open || (it.state == PickState.Failed && it in said) }
    picks += Pick(spot, seq, row, PickState.Open)
}

fun AppModel.chosen(uris: List<Uri>) {
    val opened = picks.find { it.state == PickState.Open } ?: return
    picks.remove(opened)
    val chosen = uris.map { it to Pick(opened.spot, opened.seq, opened.row, PickState.Loading) }
    picks += chosen.map { it.second }
    later { for ((uri, pick) in chosen) if (pick in picks) land(pick, read(uri)) }
}

fun AppModel.endPicks(spot: Spot, row: String?) {
    picks.removeAll { it.spot == spot && it.row == row }
}

fun AppModel.endPicks(code: String, over: (Int) -> Boolean) {
    picks.removeAll { it.spot.code == code && it.row == null && it.seq != null && over(it.seq) }
}

fun AppModel.leaveBox(spot: Spot) {
    for (item in answers[spot.id].orEmpty()) if (item.failed && item.given.isEmpty) throwAway(item, spot)
    endPicks(spot, null)
}

private suspend fun AppModel.read(uri: Uri): Attached? =
    try {
        prepare(uri)
    } catch (e: CancellationException) {
        // The app is closing, which says nothing about the picture.
        throw e
    } catch (e: RuntimeException) {
        // The app a picture comes from can deny reading it or fail in its own way: that picture isn't attached, the others still are.
        null
    }

private fun AppModel.land(pick: Pick, photo: Attached?) {
    val at = picks.indexOf(pick)
    if (at < 0) return
    if (photo == null) {
        picks[at] = pick.copy(state = PickState.Failed)
        return
    }
    picks.removeAt(at)
    if (pick.row == null) {
        val draft = draft(pick.spot)
        keep(draft.copy(attached = draft.attached + photo), pick.spot)
        return
    }
    val kept = answers[pick.spot.id].orEmpty().find { it.id == pick.row } ?: return
    rewrite(kept, pick.spot) { it.copy(attached = it.attached + photo) }
}
