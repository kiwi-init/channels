package com.kiwiinit.channels.ui

import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SmallFloatingActionButton
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.currentStateAsState
import com.kiwiinit.channels.engine.AskView
import com.kiwiinit.channels.engine.Connection
import com.kiwiinit.channels.engine.MemberView
import com.kiwiinit.channels.engine.PlaceView
import com.kiwiinit.channels.engine.ReviewView
import com.kiwiinit.channels.engine.RoomView
import com.kiwiinit.channels.engine.Shut
import com.kiwiinit.channels.model.AppModel
import com.kiwiinit.channels.model.Replying
import com.kiwiinit.channels.model.PickState
import com.kiwiinit.channels.model.leaveBox
import com.kiwiinit.channels.model.Buzz
import com.kiwiinit.channels.model.Filter
import com.kiwiinit.channels.model.Row as ConversationRow
import com.kiwiinit.channels.model.Spot
import com.kiwiinit.channels.model.asksIn
import com.kiwiinit.channels.model.elsewhere
import com.kiwiinit.channels.model.other
import com.kiwiinit.channels.model.needsIn
import com.kiwiinit.channels.model.reviewsIn
import com.kiwiinit.channels.model.row
import com.kiwiinit.channels.model.rows
import com.kiwiinit.channels.model.spotTitle
import com.kiwiinit.channels.model.taskLabel
import com.kiwiinit.channels.theme.Tone
import kotlinx.coroutines.launch
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.res.pluralStringResource
import com.kiwiinit.channels.R

@Composable
fun ConversationScreen(
    model: AppModel,
    start: Spot,
    back: () -> Unit,
) {
    var spot by rememberSaveable(stateSaver = Spot.saver) { mutableStateOf(start) }
    var previous by remember { mutableStateOf<Spot?>(null) }
    var toLead by remember { mutableStateOf(true) }
    val reply = remember { Replying(start.code) }
    var replyTo by reply::to
    DisposableEffect(reply) {
        model.replies += reply
        onDispose { model.replies -= reply }
    }
    var answering by remember { mutableStateOf<AskView?>(null) }
    var updates by rememberSaveable { mutableStateOf(false) }
    var composing by remember { mutableStateOf(false) }
    val focus = remember { FocusRequester() }
    val keyboard = LocalSoftwareKeyboardController.current
    val view = LocalView.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val resumed by lifecycle.currentStateAsState()

    fun ask(next: AskView?) {
        if (next?.seq != answering?.seq) model.leaveBox(spot)
        answering = next
    }

    fun switchTo(next: Spot) {
        if (next == spot) return
        view.buzz(Buzz.Tap)
        previous = spot
        replyTo = null
        ask(null)
        model.leaveBox(spot)
        toLead = !next.general
        spot = next
    }

    fun type() {
        try {
            focus.requestFocus()
            keyboard?.show()
        } catch (e: IllegalStateException) {
            // The field isn't laid out yet (the dock is still animating in); the person taps it instead.
        }
    }

    LaunchedEffect(spot) {
        model.visit(spot)
        model.open(spot)
    }
    DisposableEffect(Unit) { onDispose { if (!model.lock.locked) model.leaves(spot) } }

    LaunchedEffect(spot) {
        if (answering == null && spot !in model.sendingBack) ask(model.refused(spot).firstOrNull()?.answer?.ask)
    }
    val picking = model.picks.any { it.spot == spot && it.row == null && it.state != PickState.Failed }
    val comesBack = if (answering == null && replyTo == null && !composing && !picking && spot !in model.sendingBack) model.refused(spot).firstOrNull() else null
    LaunchedEffect(comesBack?.id) {
        comesBack?.answer?.let { ask(it.ask) }
    }

    val room = model.shown(spot)
    if (room == null) {
        Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface)) {
            Header(model, null, spot, previous, back = back, switchTo = ::switchTo, updates = null)
            Centered(stringResource(R.string.channel_gone), stringResource(R.string.channel_gone_lead))
        }
        return
    }
    val place = room.placeView(spot.place)
    val covered = updates || model.viewing || model.relinking
    LaunchedEffect(spot, place?.lastSeq, place?.late, resumed, covered) {
        if (resumed.isAtLeast(Lifecycle.State.RESUMED) && !covered) model.markRead(spot)
    }

    Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface).navigationBarsPadding().imePadding()) {
        Header(model, room, spot, previous, back = back, switchTo = ::switchTo, updates = if (room.messages.any { it.event }) ({ updates = true }) else null)
        Box(Modifier.weight(1f)) {
            AnimatedContent(
                targetState = spot,
                transitionSpec = {
                    val sign = if (toLead) 1 else -1
                    (slideInHorizontally(tween(300)) { it * sign } + fadeIn(tween(200))) togetherWith
                        (slideOutHorizontally(tween(300)) { -it * sign } + fadeOut(tween(200)))
                },
                label = "spot",
            ) { at ->
                val shown = model.shown(at)
                if (shown != null) {
                    val state = rememberLazyListState()
                    val follow = remember { Follow() }
                    val scope = rememberCoroutineScope()
                    Box(Modifier.fillMaxSize()) {
                        Conversation(
                            model = model,
                            room = shown,
                            spot = at,
                            state = state,
                            follow = follow,
                            elsewhere = if (at.general) shown.elsewhere() else emptyList(),
                            reviews = shown.reviewsIn(at.place),
                            needs = shown.needsIn(at.place),
                            composing = composing,
                            reply = { m ->
                                ask(null)
                                model.sendingBack.remove(spot)
                                replyTo = m
                                type()
                            },
                            answer = { question ->
                                replyTo = null
                                model.sendingBack.remove(spot)
                                ask(question)
                                type()
                            },
                            sendBack = { review ->
                                replyTo = null
                                ask(null)
                                model.startSendBack(spot, review)
                                type()
                            },
                        )
                        Jump(!follow.atBottom, follow.unseen, Modifier.align(Alignment.BottomEnd).padding(end = 14.dp, bottom = 8.dp)) {
                            scope.launch { state.animateScrollToItem(0) }
                        }
                    }
                }
            }
        }
        val place = room.placeView(spot.place)
        val shut = place?.shut
        if (shut == null || answering != null || spot in model.sendingBack) {
            Dock(
                model = model,
                room = room,
                spot = spot,
                replyTo = replyTo,
                answering = answering,
                focus = focus,
                clearReply = { replyTo = null },
                clearAnswer = { ask(null) },
                modifier = Modifier.onFocusChanged { composing = it.hasFocus },
                takeUp = { question ->
                    replyTo = null
                    model.sendingBack.remove(spot)
                    ask(question)
                },
            )
        } else {
            LaunchedEffect(Unit) { composing = false }
            Text(
                when (shut) {
                    Shut.Left -> stringResource(R.string.shut_left, place.title)
                    Shut.Others -> stringResource(R.string.shut_others)
                },
                style = MaterialTheme.typography.bodySmall,
                color = Tone.current.ink2,
                textAlign = TextAlign.Center,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 14.dp),
            )
        }
    }
    if (updates) UpdatesSheet(room) { updates = false }
}

@Composable
private fun Jump(visible: Boolean, unseen: Int, modifier: Modifier, go: () -> Unit) {
    AnimatedVisibility(visible = visible, enter = scaleIn() + fadeIn(), exit = scaleOut() + fadeOut(), modifier = modifier) {
        BadgedBox(badge = { if (unseen > 0) Badge { Text("$unseen") } }) {
            SmallFloatingActionButton(onClick = go, containerColor = MaterialTheme.colorScheme.surfaceContainerHigh) {
                Icon(Icons.Filled.KeyboardArrowDown, contentDescription = if (unseen > 0) pluralStringResource(R.plurals.n_new_jump, unseen, unseen) else stringResource(R.string.jump_latest))
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun Header(
    model: AppModel,
    room: RoomView?,
    spot: Spot,
    previous: Spot?,
    back: () -> Unit,
    switchTo: (Spot) -> Unit,
    updates: (() -> Unit)?,
) {
    val tone = Tone.current
    val view = LocalView.current
    val backLabel = stringResource(R.string.back_hold)
    var menu by remember { mutableStateOf(false) }
    val other = room?.other(spot)
    val elsewhere = model.rows(Filter.Unread).any { it.spot != spot && it.spot != other }
    Row(
        Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surface).statusBarsPadding().height(64.dp).padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box {
            Box(
                Modifier.size(48.dp)
                    .clip(CircleShape)
                    .combinedClickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = ripple(bounded = false),
                        onClick = back,
                        onLongClick = {
                            view.buzz(Buzz.Tap)
                            menu = true
                        },
                    )
                    .semantics { contentDescription = backLabel },
                contentAlignment = Alignment.Center,
            ) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = null)
                if (elsewhere) {
                    Dot(
                        MaterialTheme.colorScheme.primary,
                        10.dp,
                        Modifier.align(Alignment.TopEnd).offset(x = (-8).dp, y = 8.dp).border(2.dp, MaterialTheme.colorScheme.surface, CircleShape),
                    )
                }
            }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                BackMenu(model, spot, previous) {
                    menu = false
                    switchTo(it)
                }
            }
        }
        if (room != null) {
            val place = room.placeView(spot.place)
            Row(
                Modifier.weight(1f).padding(horizontal = 6.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                val dm = place?.let { room.other(it) }
                if (dm != null) Face(dm, room.member(dm), 40.dp) else ChannelAvatar(room, 40.dp)
                Column(Modifier.weight(1f)) {
                    Text(room.spotTitle(spot.place), style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Status(room, place)
                }
            }
            if (updates != null) UpdatesButton(updates)
            if (other != null) Flip(model, room, other) { switchTo(other) }
        } else {
            Box(Modifier.weight(1f))
        }
    }
    HorizontalDivider(color = tone.line)
}

@Composable
private fun Status(room: RoomView, place: PlaceView?) {
    val tone = Tone.current
    val dmName = place?.let { room.other(it) }
    val dm: MemberView? = dmName?.let { room.member(it) }
    val busy = if (dm != null && dm.working) dm.doing.firstOrNull()?.let { stringResource(R.string.working_on, taskLabel(it)) } ?: stringResource(R.string.working) else null
    val main = place?.kind == "main"
    val needs = if (main) room.asks.size + room.reviews.size + room.needs.size else 0
    val parts = listOfNotNull(
        if (place?.kind == "dm") (busy ?: (if (dm?.here == true) stringResource(R.string.here) else stringResource(R.string.away))) else null,
        if (room.connection == Connection.Connecting) stringResource(R.string.connecting) else null,
        if (room.connection == Connection.Reconnecting) stringResource(R.string.reconnecting) else null,
        if (main && room.working > 0) pluralStringResource(R.plurals.n_working, room.working, room.working) else null,
        if (needs > 0) pluralStringResource(R.plurals.n_need_you, needs, needs) else null,
    )
    if (parts.isEmpty()) return
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        if ((main && room.working > 0) || busy != null) Dot(tone.doing, 6.dp)
        Text(
            parts.joinToString(" · "),
            style = MaterialTheme.typography.labelMedium,
            fontWeight = FontWeight.Medium,
            color = if (needs > 0) tone.decide else tone.ink3,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun Flip(model: AppModel, room: RoomView, other: Spot, go: () -> Unit) {
    val tone = Tone.current
    val asks = room.asksIn(other.place).isNotEmpty() || (other.general && room.reviews.isNotEmpty())
    val fresh = model.unread(other)
    val lead = room.lead
    val label = if (other.general) stringResource(R.string.open_general) else stringResource(R.string.open_chat_with, room.spotTitle(other.place))
    Box(
        Modifier.size(48.dp)
            .clip(CircleShape)
            .clickable(onClick = go)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        if (other.general) {
            ChannelAvatar(room, 34.dp)
        } else if (lead != null) {
            Face(lead, room.member(lead), 34.dp)
        }
        if (asks || fresh) {
            Dot(
                if (asks) tone.decide else MaterialTheme.colorScheme.primary,
                11.dp,
                Modifier.align(Alignment.TopEnd).offset(x = (-6).dp, y = 6.dp).border(2.dp, MaterialTheme.colorScheme.surface, CircleShape),
            )
        }
    }
}

@Composable
private fun BackMenu(model: AppModel, spot: Spot, previous: Spot?, pick: (Spot) -> Unit) {
    val used = mutableSetOf(spot)
    val tone = Tone.current
    val w = words()

    @Composable
    fun item(row: ConversationRow, prefix: String? = null) {
        DropdownMenuItem(
            text = {
                Column(Modifier.widthIn(max = 260.dp)) {
                    Text(row.fullTitle, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(
                        row.line(w).let { line -> prefix?.let { "$it · $line" } ?: line },
                        style = MaterialTheme.typography.bodySmall,
                        color = tone.ink3,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            },
            leadingIcon = { RowAvatar(row, 32.dp) },
            onClick = { pick(row.spot) },
        )
    }

    @Composable
    fun section(title: String, rows: List<ConversationRow>, count: Int) {
        val picked = rows.filter { it.spot !in used }.take(count)
        if (picked.isEmpty()) return
        used += picked.map { it.spot }
        Text(title, style = MaterialTheme.typography.labelMedium, color = tone.ink3, modifier = Modifier.padding(start = 16.dp, top = 8.dp, bottom = 2.dp))
        for (row in picked) item(row)
    }

    val last = previous ?: model.visited.firstOrNull { it != spot }
    val lastRow = last?.let { model.row(it) }
    if (last != null && lastRow != null) {
        used += last
        item(lastRow, stringResource(R.string.previous))
    }
    section(stringResource(R.string.needs_you), model.rows(Filter.Needs), 3)
    section(stringResource(R.string.unread), model.rows(Filter.Unread), 3)
    section(stringResource(R.string.recent), model.rows(Filter.All), 6)
}
