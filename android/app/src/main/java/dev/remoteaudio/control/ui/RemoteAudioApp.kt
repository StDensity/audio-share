package dev.remoteaudio.control.ui

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.BoundsTransform
import androidx.compose.animation.ExperimentalSharedTransitionApi
import androidx.compose.animation.SharedTransitionLayout
import androidx.compose.animation.SharedTransitionScope
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.LibraryMusic
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.QrCodeScanner
import androidx.compose.material.icons.rounded.QueueMusic
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.launch
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.SkipNext
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material.icons.rounded.VisibilityOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.remoteaudio.control.data.AppUiState
import dev.remoteaudio.control.data.AudioTone
import dev.remoteaudio.control.data.AuthState
import dev.remoteaudio.control.data.ControlController
import dev.remoteaudio.control.data.MainTab
import dev.remoteaudio.control.data.PlaylistState
import dev.remoteaudio.control.data.TakeoverPrompt
import dev.remoteaudio.control.data.Track
import dev.remoteaudio.control.data.artistNamesOf
import dev.remoteaudio.control.data.durationOf
import dev.remoteaudio.control.data.playbackShowsTrack
import dev.remoteaudio.control.data.trackDisplay
import dev.remoteaudio.control.ui.theme.AppColors
import dev.remoteaudio.control.util.formatTime
import kotlinx.coroutines.delay

@OptIn(ExperimentalSharedTransitionApi::class)
@Composable
fun RemoteAudioRoot(controller: ControlController) {
    val ui by controller.ui.collectAsStateWithLifecycle()
    val paletteTrack = ui.displayedTrack ?: ui.state?.track ?: Track()
    val artworkUrl = if (playbackShowsTrack(ui.playback, paletteTrack)) paletteTrack.artworkUrl else null
    val artworkPalette = rememberArtworkPalette(artworkUrl)
    val artworkAccent by animateColorAsState(
        targetValue = artworkPalette.accent,
        animationSpec = tween(durationMillis = 420, easing = FastOutSlowInEasing),
        label = "app-artwork-accent",
    )
    val onArtworkAccent by animateColorAsState(
        targetValue = artworkPalette.onAccent,
        animationSpec = tween(durationMillis = 420, easing = FastOutSlowInEasing),
        label = "app-artwork-on-accent",
    )
    val accentContainer = artworkAccent
        .copy(alpha = 0.18f)
        .compositeOver(AppColors.SurfaceHigh)
    val artworkColorScheme = MaterialTheme.colorScheme.copy(
        primary = artworkAccent,
        onPrimary = onArtworkAccent,
        primaryContainer = accentContainer,
        onPrimaryContainer = artworkAccent,
        secondary = artworkAccent,
        onSecondary = onArtworkAccent,
        secondaryContainer = accentContainer,
        onSecondaryContainer = artworkAccent,
        tertiary = artworkAccent,
        onTertiary = onArtworkAccent,
        tertiaryContainer = accentContainer,
        onTertiaryContainer = artworkAccent,
    )
    val focusManager = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val overlayOpen = ui.auth == AuthState.Main && (ui.playlist != null || ui.detailOpen || ui.playerOpen || ui.settingsOpen)
    val backgroundHidden = overlayOpen

    LaunchedEffect(ui.auth) {
        if (ui.auth == AuthState.Main) controller.onAppForeground()
    }

    LaunchedEffect(overlayOpen) {
        if (overlayOpen) {
            focusManager.clearFocus(force = true)
            keyboard?.hide()
        }
    }

    val mainBackEnabled = ui.auth == AuthState.Main && (ui.playlist != null || ui.detailOpen || ui.playerOpen || ui.lyricsOpen || ui.settingsOpen || ui.activeTab != MainTab.Home)
    val pairingBackEnabled = ui.auth == AuthState.Login && ui.pairingOpen
    BackHandler(enabled = mainBackEnabled || pairingBackEnabled) {
        if (pairingBackEnabled) {
            controller.backFromPairing()
            return@BackHandler
        }
        when {
            ui.detailOpen -> controller.closeDetail()
            ui.lyricsOpen -> controller.closeLyrics()
            ui.settingsOpen -> controller.closeSettings()
            ui.playlist != null -> controller.closePlaylist()
            ui.playerOpen -> controller.closePlayer()
            ui.activeTab != MainTab.Home -> controller.showTab(MainTab.Home)
        }
    }

    MaterialTheme(colorScheme = artworkColorScheme) {
        SharedTransitionLayout(modifier = Modifier.fillMaxSize()) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(AppColors.Background),
            ) {
                if (ui.auth == AuthState.Login) {
                    if (ui.pairingOpen) {
                        PairingScreen(ui = ui, controller = controller)
                    } else {
                        LoginScreen(ui = ui, controller = controller)
                    }
                } else {
                    MainShell(
                        ui = ui,
                        controller = controller,
                        backgroundSemanticsHidden = backgroundHidden,
                        sharedTransitionScope = this@SharedTransitionLayout,
                    )
                }

                // Keep the player composed under lyrics so closing lyrics never replays
                // its entrance transition; hide its semantics while lyrics are on top.
                AnimatedVisibility(
                    visible = ui.auth == AuthState.Main && ui.playerOpen,
                    enter = fadeIn(tween(durationMillis = 200)) +
                        slideInVertically(
                            animationSpec = tween(durationMillis = 260, easing = FastOutSlowInEasing),
                        ) { height -> height / 12 },
                    exit = fadeOut(tween(durationMillis = 160)) +
                        slideOutVertically(
                            animationSpec = tween(durationMillis = 220, easing = FastOutSlowInEasing),
                        ) { height -> height / 14 },
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .background(AppColors.Background)
                            .then(if (ui.lyricsOpen) Modifier.clearAndSetSemantics { } else Modifier)
                            .windowInsetsPadding(WindowInsets.safeDrawing),
                    ) {
                        NowPlayingScreen(
                            ui = ui,
                            controller = controller,
                            sharedTransitionScope = this@SharedTransitionLayout,
                            sharedElementVisible = playerArtworkSharedElementVisible(
                                playerOpen = ui.playerOpen,
                                detailOpen = ui.detailOpen,
                                expandedPlayer = true,
                            ),
                        )
                    }
                }

                if (ui.auth == AuthState.Main && ui.settingsOpen) {
                    SettingsScreen(ui = ui, controller = controller)
                }

                ui.playlist?.let { playlist ->
                    PlaylistOverlay(playlist = playlist, ui = ui, controller = controller)
                }

                if (ui.auth == AuthState.Main && ui.detailOpen) {
                    DetailOverlay(ui = ui, controller = controller)
                }

                if (ui.auth == AuthState.Main && ui.lyricsOpen) {
                    val overlayModifier = with(this@SharedTransitionLayout) {
                        Modifier.renderInSharedTransitionScopeOverlay(
                            renderInOverlay = { true },
                            zIndexInOverlay = LYRICS_SHARED_OVERLAY_Z_INDEX,
                        )
                    }
                    LyricsScreen(ui = ui, controller = controller, modifier = overlayModifier)
                }

                ui.takeover?.let { prompt ->
                    TakeoverDialog(prompt = prompt, controller = controller)
                }
            }
        }
    }
}

internal fun playerArtworkSharedElementVisible(
    playerOpen: Boolean,
    detailOpen: Boolean,
    expandedPlayer: Boolean,
): Boolean = !detailOpen && (if (expandedPlayer) playerOpen else !playerOpen)

@Composable
private fun BrandMark(modifier: Modifier = Modifier) {
    Box(
        modifier = modifier
            .size(34.dp)
            .clip(CircleShape)
            .background(AppColors.Accent),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            horizontalArrangement = Arrangement.spacedBy(2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            repeat(4) { index ->
                Box(
                    modifier = Modifier
                        .width(2.5.dp)
                        .height((8 + (index % 2) * 6).dp)
                        .clip(RoundedCornerShape(2.dp))
                        .background(AppColors.OnAccent),
                )
            }
        }
    }
}

@Composable
private fun LoginScreen(ui: AppUiState, controller: ControlController) {
    var serverUrl by rememberSaveable { mutableStateOf(ui.serverUrl) }
    var token by remember { mutableStateOf("") }
    var showToken by remember { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(AppColors.Background)
            .windowInsetsPadding(WindowInsets.safeDrawing)
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 22.dp, vertical = 26.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.fillMaxWidth(),
        ) {
            BrandMark()
            Spacer(Modifier.width(10.dp))
            Text(
                "Audio Share",
                color = AppColors.TextPrimary,
                style = MaterialTheme.typography.titleLarge,
            )
        }
        Spacer(Modifier.height(42.dp))
        Surface(
            color = AppColors.Surface,
            shape = RoundedCornerShape(22.dp),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(Modifier.padding(20.dp)) {
                Text(
                    "PRIVATE LISTENING",
                    color = AppColors.Accent,
                    style = MaterialTheme.typography.labelSmall,
                )
                Spacer(Modifier.height(6.dp))
                Text(
                    "Control access",
                    color = AppColors.TextPrimary,
                    style = MaterialTheme.typography.headlineMedium,
                )
                Spacer(Modifier.height(8.dp))
                Text(
                    "Sign in with your server's control token, or pair this device from the web setup screen.",
                    color = AppColors.TextSecondary,
                    style = MaterialTheme.typography.bodyMedium,
                )
                Spacer(Modifier.height(16.dp))
                OutlinedButton(
                    onClick = { controller.openPairing() },
                    enabled = !ui.loginBusy,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 50.dp),
                ) {
                    Icon(Icons.Rounded.QrCodeScanner, contentDescription = null, modifier = Modifier.size(19.dp))
                    Spacer(Modifier.width(8.dp))
                    Text("Pair with QR code")
                }
                Spacer(Modifier.height(14.dp))
                Text(
                    "OR SIGN IN WITH THE CONTROL TOKEN",
                    color = AppColors.TextSecondary,
                    style = MaterialTheme.typography.labelSmall,
                )
                Spacer(Modifier.height(10.dp))
                OutlinedTextField(
                    value = serverUrl,
                    onValueChange = { serverUrl = it },
                    label = { Text("Server URL") },
                    placeholder = { Text("https://host.tailnet.ts.net:8444") },
                    singleLine = true,
                    enabled = !ui.loginBusy,
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Uri,
                        imeAction = ImeAction.Next,
                    ),
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(14.dp),
                    supportingText = { Text("HTTPS only. Use the control service origin.") },
                )
                Spacer(Modifier.height(8.dp))
                OutlinedTextField(
                    value = token,
                    onValueChange = { token = it },
                    label = { Text("Control token") },
                    singleLine = true,
                    enabled = !ui.loginBusy,
                    visualTransformation = if (showToken) VisualTransformation.None else PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Password,
                        imeAction = ImeAction.Done,
                    ),
                    keyboardActions = KeyboardActions(
                        onDone = { if (!ui.loginBusy) controller.login(serverUrl, token) },
                    ),
                    trailingIcon = {
                        IconButton(onClick = { showToken = !showToken }) {
                            Icon(
                                if (showToken) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                                contentDescription = if (showToken) "Hide token" else "Show token",
                            )
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(14.dp),
                )
                if (!ui.loginError.isNullOrBlank()) {
                    Spacer(Modifier.height(10.dp))
                    Text(
                        ui.loginError,
                        color = AppColors.Error,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
                Spacer(Modifier.height(18.dp))
                Button(
                    onClick = { controller.login(serverUrl, token) },
                    enabled = !ui.loginBusy,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 50.dp),
                ) {
                    if (ui.loginBusy) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(18.dp),
                            strokeWidth = 2.dp,
                            color = AppColors.OnAccent,
                        )
                        Spacer(Modifier.width(10.dp))
                        Text("Signing in\u2026")
                    } else {
                        Text("Sign in")
                    }
                }
            }
        }
        Spacer(Modifier.height(18.dp))
        Text(
            "Your streaming token and Spotify password won't work here. The session cookie is stored encrypted on this device and is sent only over HTTPS.",
            color = AppColors.TextSecondary,
            style = MaterialTheme.typography.bodyMedium,
            textAlign = TextAlign.Center,
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalSharedTransitionApi::class)
@Composable
private fun MainShell(
    ui: AppUiState,
    controller: ControlController,
    backgroundSemanticsHidden: Boolean = false,
    sharedTransitionScope: SharedTransitionScope? = null,
) {
    BoxWithConstraints(
        modifier = Modifier
            .fillMaxSize()
            .background(AppColors.Background)
            .then(
                if (backgroundSemanticsHidden) Modifier.clearAndSetSemantics { } else Modifier,
            ),
    ) {
        val compact = maxHeight < 480.dp
        val imeVisible = WindowInsets.ime.getBottom(LocalDensity.current) > 0
        Column(
            modifier = Modifier
                .fillMaxSize()
                .windowInsetsPadding(
                    WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal),
                ),
        ) {
            TopBar(ui, controller, compact)
            SpotifyStartupNotice(ui.spotifyStartup) { controller.retrySpotifyStartup() }
            BannerView(ui.banner) { controller.dismissBanner() }
            ListenerNoticeView(ui.listenerNotice) { controller.onListenerNoticeAction() }
            if (ui.liveUpdatesReconnecting && !ui.superseded) {
                Text(
                    "Live updates reconnecting\u2026",
                    color = AppColors.TextMuted,
                    style = MaterialTheme.typography.labelSmall,
                    modifier = Modifier.padding(horizontal = 18.dp, vertical = 2.dp),
                )
            }
            val scope = rememberCoroutineScope()
            var refreshing by remember(ui.activeTab, ui.libraryTab, ui.searchQuery) { mutableStateOf(false) }
            val refresh: () -> Unit = {
                if (!refreshing) {
                    refreshing = true
                    scope.launch {
                        try {
                            controller.refreshCurrent().join()
                        } finally {
                            refreshing = false
                        }
                    }
                }
            }
            val refreshState = rememberPullToRefreshState()
            PullToRefreshBox(
                isRefreshing = refreshing,
                onRefresh = refresh,
                state = refreshState,
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .then(if (imeVisible) Modifier.imePadding() else Modifier)
                    .semantics {
                        customActions = listOf(CustomAccessibilityAction("Refresh") { refresh(); true })
                    },
                indicator = {
                    AppPullToRefreshIndicator(
                        state = refreshState,
                        isRefreshing = refreshing,
                        modifier = Modifier.align(Alignment.TopCenter),
                    )
                },
            ) {
                AnimatedContent(
                    targetState = ui.activeTab,
                    transitionSpec = {
                        tabContentTransform(forward = targetState.ordinal > initialState.ordinal)
                    },
                    label = "main-tab-content",
                    modifier = Modifier.fillMaxSize(),
                ) { tab ->
                    when (tab) {
                        MainTab.Home -> HomeScreen(ui, controller, refreshing)
                        MainTab.Search -> SearchScreen(ui, controller, refreshing)
                        MainTab.Library -> LibraryScreen(ui, controller, refreshing)
                        MainTab.Queue -> QueueScreen(ui, controller, compact, refreshing)
                    }
                }
            }
            if (!imeVisible) {
                if (!ui.loginRequired && ui.state != null) {
                    MiniPlayer(ui, controller, compact, sharedTransitionScope)
                }
                BottomTabs(ui, controller, compact)
            }
        }
    }
}

@Composable
private fun TopBar(ui: AppUiState, controller: ControlController, compact: Boolean) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .padding(
                horizontal = if (compact) 12.dp else 16.dp,
                vertical = if (compact) 0.dp else 6.dp,
            ),
    ) {
        BrandMark(modifier = Modifier.size(if (compact) 24.dp else 30.dp))
        Spacer(Modifier.width(if (compact) 8.dp else 10.dp))
        Column(Modifier.weight(1f)) {
            Text(
                when (ui.activeTab) {
                    MainTab.Home -> "Audio Share"
                    MainTab.Search -> "Search"
                    MainTab.Library -> "Your library"
                    MainTab.Queue -> "Queue"
                },
                color = AppColors.TextPrimary,
                style = if (compact) MaterialTheme.typography.titleMedium else MaterialTheme.typography.titleLarge,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (!compact && (ui.superseded || ui.connectionKind != "connected")) {
                Text(
                    if (ui.superseded) "Audio moved to another device" else ui.connectionText,
                    color = AppColors.TextSecondary,
                    style = MaterialTheme.typography.labelSmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Box {
            IconButton(onClick = { controller.openSettings() }) {
                Icon(
                    Icons.Rounded.Settings,
                    contentDescription = "Settings",
                    tint = AppColors.TextSecondary,
                    modifier = Modifier.size(if (compact) 20.dp else 24.dp),
                )
            }
            if (ui.updateAvailable) {
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(top = if (compact) 6.dp else 8.dp, end = if (compact) 6.dp else 8.dp)
                        .size(9.dp)
                        .clip(CircleShape)
                        .background(AppColors.Accent)
                        .semantics { contentDescription = "Update available" },
                )
            }
        }
    }
}

@OptIn(ExperimentalSharedTransitionApi::class)
@Composable
private fun MiniPlayer(
    ui: AppUiState,
    controller: ControlController,
    compact: Boolean,
    sharedTransitionScope: SharedTransitionScope? = null,
) {
    val playback = ui.playback
    val track: Track = ui.displayedTrack ?: ui.state?.track ?: Track()
    val playing = ui.isPlaying
    val showTrack = playbackShowsTrack(playback, track)
    val canStart = ui.canStartLifecycle
    val haptics = rememberAppHaptics()
    val palette = rememberArtworkPalette(if (showTrack) track.artworkUrl else null)
    val accent by animateColorAsState(
        targetValue = palette.accent,
        animationSpec = tween(durationMillis = 360, easing = FastOutSlowInEasing),
        label = "mini-player-accent",
    )
    val title = if (showTrack) track.title ?: "Nothing playing" else when (playback) {
        "stopped" -> "Spotify stopped"
        "starting" -> "Spotify starting\u2026"
        "stopping" -> "Spotify stopping\u2026"
        "ready" -> "Nothing playing"
        "failed" -> "Spotify failed"
        else -> "Spotify unavailable"
    }
    val artist = if (showTrack) {
        track.artist ?: track.album ?: "Spotify"
    } else if (canStart) "Tap play to start" else "Open the player for details"
    val duration = durationOf(ui.state)
    val progress by produceState(
        initialValue = controller.currentPositionMs(),
        ui.isPlaying,
        ui.trackKey,
        duration,
    ) {
        while (true) {
            value = controller.currentPositionMs()
            delay(500)
        }
    }
    val fraction = if (duration > 0) (progress.toFloat() / duration.toFloat()).coerceIn(0f, 1f) else 0f
    val lightColor = when (ui.audioTone) {
        AudioTone.Live -> AppColors.Live
        AudioTone.Error -> AppColors.Error
        AudioTone.Idle -> Color.Transparent
    }
    val artworkSize = if (compact) 34.dp else 44.dp
    val sharedArtworkModifier = if (sharedTransitionScope != null) {
        with(sharedTransitionScope) {
            Modifier.sharedElementWithCallerManagedVisibility(
                sharedContentState = rememberSharedContentState(key = "player-artwork"),
                visible = playerArtworkSharedElementVisible(
                    playerOpen = ui.playerOpen,
                    detailOpen = ui.detailOpen,
                    expandedPlayer = false,
                ),
                boundsTransform = BoundsTransform { _, _ ->
                    tween(durationMillis = 280, easing = FastOutSlowInEasing)
                },
            )
        }
    } else {
        Modifier
    }

    Surface(
        color = AppColors.Surface,
        shape = RoundedCornerShape(topStart = if (compact) 12.dp else 18.dp, topEnd = if (compact) 12.dp else 18.dp),
        modifier = Modifier
            .fillMaxWidth()
            .swipeUpToExpand {
                haptics.expandCollapse()
                controller.openPlayer()
            },
    ) {
        Column {
            LinearProgressIndicator(
                progress = { fraction },
                color = accent,
                trackColor = AppColors.SurfaceHigh,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(2.dp),
            )
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(
                        horizontal = if (compact) 10.dp else 12.dp,
                        vertical = if (compact) 3.dp else 8.dp,
                    ),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .weight(1f)
                        .clip(RoundedCornerShape(12.dp))
                        .clickable { controller.openPlayer() }
                        .padding(end = 6.dp),
                ) {
                    Box {
                        Artwork(
                            url = if (showTrack) track.artworkUrl else null,
                            modifier = Modifier
                                .size(artworkSize)
                                .then(sharedArtworkModifier),
                            iconSize = if (compact) 16.dp else 20.dp,
                        )
                        if (lightColor != Color.Transparent) {
                            Box(
                                modifier = Modifier
                                    .align(Alignment.BottomEnd)
                                    .padding(3.dp)
                                    .size(if (compact) 7.dp else 8.dp)
                                    .clip(CircleShape)
                                    .background(lightColor),
                            )
                        }
                    }
                    Spacer(Modifier.width(if (compact) 8.dp else 10.dp))
                    Column(Modifier.weight(1f)) {
                        Text(
                            title,
                            color = AppColors.TextPrimary,
                            style = if (compact) MaterialTheme.typography.bodyMedium else MaterialTheme.typography.bodyLarge,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (!compact) {
                            if (showTrack && !track.artist.isNullOrBlank()) {
                                ArtistLinks(
                                    names = artistNamesOf(track.artist),
                                    color = AppColors.TextSecondary,
                                    style = MaterialTheme.typography.bodyMedium,
                                    linkColor = AppColors.TextSecondary,
                                    onOpenArtist = { name -> controller.openArtistByName(name) },
                                )
                            } else {
                                Text(
                                    artist,
                                    color = AppColors.TextSecondary,
                                    style = MaterialTheme.typography.bodyMedium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
                IconButton(
                    onClick = {
                        if (canStart) controller.startSpotify() else controller.togglePlay()
                    },
                    enabled = !ui.miniPlayDisabled,
                    modifier = Modifier.size(if (compact) 40.dp else 44.dp),
                ) {
                    Icon(
                        if (playing) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
                        contentDescription = if (playing) "Pause" else if (canStart) "Start Spotify" else "Play",
                        tint = if (!ui.miniPlayDisabled) accent else AppColors.TextMuted,
                        modifier = Modifier.size(if (compact) 24.dp else 28.dp),
                    )
                }
                IconButton(
                    onClick = { controller.nextTrack() },
                    enabled = !ui.transportDisabled && ui.capabilities.next == true,
                    modifier = Modifier.size(if (compact) 38.dp else 42.dp),
                ) {
                    Icon(
                        Icons.Rounded.SkipNext,
                        contentDescription = "Next track",
                        tint = if (!ui.transportDisabled && ui.capabilities.next == true) AppColors.TextPrimary else AppColors.TextMuted,
                        modifier = Modifier.size(if (compact) 20.dp else 24.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun BottomTabs(ui: AppUiState, controller: ControlController, compact: Boolean) {
    Surface(color = AppColors.Surface, modifier = Modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(
                    horizontal = if (compact) 4.dp else 8.dp,
                    vertical = if (compact) 1.dp else 4.dp,
                ),
        ) {
            MainTab.entries.forEach { tab ->
                val label = when (tab) {
                    MainTab.Home -> "Home"
                    MainTab.Search -> "Search"
                    MainTab.Library -> "Library"
                    MainTab.Queue -> "Queue"
                }
                val icon = when (tab) {
                    MainTab.Home -> Icons.Rounded.Home
                    MainTab.Search -> Icons.Rounded.Search
                    MainTab.Library -> Icons.Rounded.LibraryMusic
                    MainTab.Queue -> Icons.Rounded.QueueMusic
                }
                val selected = ui.activeTab == tab && !ui.playerOpen
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    modifier = Modifier
                        .weight(1f)
                        .clip(RoundedCornerShape(12.dp))
                        .clickable { controller.showTab(tab) }
                        .padding(
                            horizontal = 2.dp,
                            vertical = if (compact) 3.dp else 6.dp,
                        ),
                ) {
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(if (selected) AppColors.Accent else Color.Transparent)
                            .padding(horizontal = 12.dp, vertical = 3.dp),
                    ) {
                        Icon(
                            icon,
                            contentDescription = label,
                            tint = if (selected) AppColors.OnAccent else AppColors.TextSecondary,
                            modifier = Modifier.size(if (compact) 20.dp else 22.dp),
                        )
                    }
                    Spacer(Modifier.height(2.dp))
                    Text(
                        label,
                        color = if (selected) AppColors.Accent else AppColors.TextSecondary,
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                        textAlign = TextAlign.Center,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

@Composable
private fun PlaylistOverlay(playlist: PlaylistState, ui: AppUiState, controller: ControlController) {
    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .background(AppColors.Background)
            .windowInsetsPadding(WindowInsets.safeDrawing),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        item {
            Column {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    IconButton(onClick = { controller.closePlaylist() }) {
                        Icon(Icons.Rounded.ArrowBack, contentDescription = "Close playlist", tint = AppColors.TextPrimary)
                    }
                    Column(Modifier.weight(1f)) {
                        Text(
                            playlist.item.name ?: "Playlist",
                            color = AppColors.TextPrimary,
                            style = MaterialTheme.typography.titleLarge,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        val owner = playlist.item.owner?.takeIf { it.isNotBlank() } ?: "Playlist"
                        val count = if (playlist.total > 0) playlist.total else playlist.item.tracks ?: 0
                        Text(
                            if (count > 0) "$owner \u00b7 $count track${if (count == 1) "" else "s"}" else owner,
                            color = AppColors.TextSecondary,
                            style = MaterialTheme.typography.bodyMedium,
                        )
                    }
                    OutlinedButton(
                        onClick = { playlist.item.uri?.let(controller::playUri) },
                        shape = RoundedCornerShape(12.dp),
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                    ) {
                        Icon(Icons.Rounded.PlayArrow, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(2.dp))
                        Text("Play", maxLines = 1)
                    }
                }
                if (playlist.error != null) {
                    Text(
                        playlist.error,
                        color = AppColors.Error,
                        style = MaterialTheme.typography.bodyMedium,
                        modifier = Modifier.padding(vertical = 6.dp),
                    )
                }
            }
        }
        itemsIndexed(playlist.items, key = { index, item -> "pl-${item.uri ?: index}-$index" }) { index, item ->
            TrackRow(
                track = item,
                active = item.uri != null && item.uri == ui.state?.track?.trackId,
                number = index + 1,
                showQueueAdd = true,
                onPlay = { item.uri?.let(controller::playUri) },
                onAddToQueue = { item.uri?.let(controller::addToQueue) },
                onOpenArtistName = { name -> controller.openArtistByName(name) },
            )
        }
        if (playlist.loading && playlist.items.isEmpty()) {
            item { SkeletonTrackList(count = 6, label = "Loading playlist") }
        } else if (playlist.loading || playlist.loadingMore) {
            item {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.padding(vertical = 10.dp),
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = AppColors.Accent,
                    )
                    Spacer(Modifier.width(8.dp))
                    Text(
                        if (playlist.loadingMore) "Loading more\u2026" else "Loading playlist\u2026",
                        color = AppColors.TextSecondary,
                    )
                }
            }
        } else if (playlist.loaded && playlist.items.isEmpty()) {
            item {
                Text(
                    "This playlist is empty.",
                    color = AppColors.TextSecondary,
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.padding(vertical = 10.dp),
                )
            }
        }
        if (playlist.hasMore && !playlist.loading && !playlist.loadingMore) {
            item {
                Row(
                    horizontalArrangement = Arrangement.Center,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 10.dp),
                ) {
                    OutlinedButton(onClick = { controller.loadMorePlaylist() }) {
                        Text("Load more")
                    }
                }
            }
        }
        if (playlist.error != null && playlist.items.isNotEmpty() && !playlist.loading && !playlist.loadingMore) {
            item {
                Row(
                    horizontalArrangement = Arrangement.Center,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 8.dp),
                ) {
                    TextButton(onClick = {
                        if (playlist.hasMore) controller.loadMorePlaylist() else {
                            controller.closePlaylist()
                            controller.openPlaylist(playlist.item)
                        }
                    }) {
                        Text("Retry", color = AppColors.Accent)
                    }
                }
            }
        }
        item { Spacer(Modifier.height(18.dp)) }
    }
}

@Composable
private fun TakeoverDialog(prompt: TakeoverPrompt, controller: ControlController) {
    AlertDialog(
        onDismissRequest = { controller.dismissTakeover() },
        containerColor = AppColors.SurfaceHigh,
        titleContentColor = AppColors.TextPrimary,
        textContentColor = AppColors.TextSecondary,
        title = { Text(prompt.title, style = MaterialTheme.typography.titleLarge) },
        text = { Text(prompt.text, style = MaterialTheme.typography.bodyMedium) },
        confirmButton = {
            Button(onClick = { controller.confirmTakeover() }) {
                Text("Take over")
            }
        },
        dismissButton = {
            TextButton(onClick = { controller.dismissTakeover() }) {
                Text("Cancel")
            }
        },
    )
}
