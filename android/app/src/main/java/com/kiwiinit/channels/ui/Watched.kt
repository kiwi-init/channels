package com.kiwiinit.channels.ui

import android.os.SystemClock
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalWindowInfo
import com.kiwiinit.channels.engine.PressView
import com.kiwiinit.channels.engine.ShownView
import com.kiwiinit.channels.model.AppModel

class Watched internal constructor(private val card: String, private val on: () -> ShownView) {
    internal var whole by mutableStateOf(false)
    internal var tell: (() -> Unit)? = null
    private var down: PressView? = null
    private val view = BringIntoViewRequester()

    val shows = Modifier.bringIntoViewRequester(view).onGloballyPositioned { it ->
        whole = it.size.height > 0 && it.boundsInWindow().height >= it.size.height - 1
    }

    val finger = Modifier.pointerInput(this) {
        awaitEachGesture {
            awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            down = now()
        }
    }

    suspend fun refused(shown: ShownView?) {
        if (!whole) view.bringIntoView() else if (on() == shown) tell?.invoke()
    }

    fun press(): PressView = (down ?: now()).also { down = null }

    private fun now() = PressView(card, on(), SystemClock.uptimeMillis())
}

@Composable
fun watched(model: AppModel, code: String, task: Int, card: String, on: ShownView): Watched {
    val latest by rememberUpdatedState(on)
    val watched = remember(code, task, card) { Watched(card) { latest } }
    val visible = watched.whole && LocalWindowInfo.current.isWindowFocused
    DisposableEffect(watched, on, visible) {
        if (visible) watched.tell = { model.card(code, card, task, on, visible = true) }
        watched.tell?.invoke()
        onDispose {
            watched.tell = null
            if (visible) model.card(code, card, task, on, visible = false)
        }
    }
    return watched
}
