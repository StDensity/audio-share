package dev.remoteaudio.control.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Logout
import androidx.compose.material.icons.rounded.Monitor
import androidx.compose.material.icons.rounded.OpenInNew
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.remoteaudio.control.BuildConfig
import dev.remoteaudio.control.DesktopActivity
import dev.remoteaudio.control.data.AppUiState
import dev.remoteaudio.control.data.AppUpdateState
import dev.remoteaudio.control.data.AuthState
import dev.remoteaudio.control.data.ControlController
import dev.remoteaudio.control.data.GitHubReleaseChecker
import dev.remoteaudio.control.data.PlaybackTransport
import dev.remoteaudio.control.data.PlaybackTransportPreference
import dev.remoteaudio.control.data.SessionRole
import dev.remoteaudio.control.data.chipLabel
import dev.remoteaudio.control.data.displayLabel
import dev.remoteaudio.control.data.lifecycleLabel
import dev.remoteaudio.control.ui.theme.AppColors
import dev.remoteaudio.control.util.formatChannels
import dev.remoteaudio.control.util.formatSampleRateHz
import dev.remoteaudio.control.util.formatUptimeSeconds
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.Date

private val Warning = Color(0xFFFFC266)

@Composable
fun SettingsScreen(ui: AppUiState, controller: ControlController) {
    val context = LocalContext.current
    var showSignOut by rememberSaveable { mutableStateOf(false) }
    var showSpotifyMissing by rememberSaveable { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(AppColors.Background)
            .windowInsetsPadding(WindowInsets.safeDrawing),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 4.dp),
        ) {
            IconButton(onClick = { controller.closeSettings() }) {
                Icon(
                    Icons.Rounded.ArrowBack,
                    contentDescription = "Close settings",
                    tint = AppColors.TextPrimary,
                )
            }
            Text(
                "Settings",
                color = AppColors.TextPrimary,
                style = MaterialTheme.typography.titleLarge,
                modifier = Modifier.weight(1f),
            )
        }

        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp)
                .padding(bottom = 28.dp),
        ) {
            PlaybackSettings(ui, controller, context) { showSpotifyMissing = true }
            DesktopSettings(ui, controller, context)
            ServerSettings(ui, controller)
            AccountSettings(ui, controller) { showSignOut = true }
            AboutSettings(ui)
            Spacer(Modifier.height(12.dp))
        }
    }

    if (showSignOut) {
        AlertDialog(
            onDismissRequest = { showSignOut = false },
            containerColor = AppColors.SurfaceHigh,
            titleContentColor = AppColors.TextPrimary,
            textContentColor = AppColors.TextSecondary,
            title = { Text("Sign out?", style = MaterialTheme.typography.titleLarge) },
            text = {
                Text(
                    "This stops playback on this device and clears the saved session. Your server control token is never stored.",
                    style = MaterialTheme.typography.bodyMedium,
                )
            },
            confirmButton = {
                Button(onClick = {
                    showSignOut = false
                    controller.signOut()
                }) {
                    Text("Sign out")
                }
            },
            dismissButton = {
                TextButton(onClick = { showSignOut = false }) {
                    Text("Cancel")
                }
            },
        )
    }
    if (showSpotifyMissing) {
        SpotifyNotInstalledDialog { showSpotifyMissing = false }
    }
}

@Composable
private fun SettingsSection(title: String, content: @Composable ColumnScope.() -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 18.dp),
    ) {
        Text(
            title.uppercase(),
            color = AppColors.Accent,
            style = MaterialTheme.typography.labelSmall,
            modifier = Modifier.padding(start = 4.dp, bottom = 8.dp),
        )
        content()
    }
}

@Composable
private fun SettingsCard(content: @Composable ColumnScope.() -> Unit) {
    Surface(
        color = AppColors.Surface,
        shape = RoundedCornerShape(18.dp),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            content = content,
        )
    }
}

@Composable
private fun InfoRow(
    label: String,
    value: String,
    valueColor: Color = AppColors.TextPrimary,
) {
    Row(
        verticalAlignment = Alignment.Top,
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp),
    ) {
        Text(
            label,
            color = AppColors.TextSecondary,
            style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.weight(1f),
        )
        Spacer(Modifier.width(12.dp))
        Text(
            value,
            color = valueColor,
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = FontWeight.Medium,
            textAlign = TextAlign.End,
            modifier = Modifier.weight(1.25f),
        )
    }
}

@Composable
private fun HintText(text: String, color: Color = AppColors.TextSecondary) {
    Text(
        text,
        color = color,
        style = MaterialTheme.typography.bodyMedium,
        modifier = Modifier.padding(start = 4.dp, end = 4.dp, top = 8.dp),
    )
}

@Composable
private fun PlaybackSettings(
    ui: AppUiState,
    controller: ControlController,
    context: android.content.Context,
    onSpotifyMissing: () -> Unit,
) {
    val stream = ui.state?.stream
    val missing = if (ui.state == null) "Waiting for state" else "Not reported"
    SettingsSection("Playback") {
        SettingsCard {
            Text(
                "Current audio stream",
                color = AppColors.TextPrimary,
                style = MaterialTheme.typography.titleMedium,
            )
            Spacer(Modifier.height(6.dp))
            InfoRow(
                "Container",
                stream?.container?.takeIf { it.isNotBlank() }?.uppercase() ?: missing,
            )
            InfoRow(
                "Codec",
                stream?.codec?.takeIf { it.isNotBlank() }?.replaceFirstChar { it.uppercase() } ?: missing,
            )
            InfoRow(
                "Bitrate",
                stream?.bitrateKbps?.let { "$it kbps" } ?: missing,
            )
            InfoRow(
                "Sample rate",
                formatSampleRateHz(stream?.sampleRate) ?: missing,
            )
            InfoRow(
                "Channels",
                formatChannels(stream?.channels) ?: missing,
            )
            InfoRow(
                "Saved preference",
                ui.transportPreference.displayLabel(),
            )
            InfoRow(
                "Active transport",
                ui.activeTransportLabel,
                valueColor = if (ui.activeTransport == PlaybackTransport.WebRtc) AppColors.Live else AppColors.TextPrimary,
            )
            HintText(
                "These are the live values reported by the server. Stream quality is configured on the server and cannot be changed in this app.",
            )
        }

        Spacer(Modifier.height(10.dp))
        SettingsCard {
            Text(
                "Preferences",
                color = AppColors.TextPrimary,
                style = MaterialTheme.typography.titleMedium,
            )
            Spacer(Modifier.height(8.dp))
            Text(
                "Playback transport",
                color = AppColors.TextSecondary,
                style = MaterialTheme.typography.bodyMedium,
            )
            Spacer(Modifier.height(6.dp))
            val transportChoice = ui.transportPreference
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                TransportChoice(
                    PlaybackTransportPreference.Auto.chipLabel(),
                    PlaybackTransportPreference.Auto.name,
                    transportChoice.name,
                    true,
                    Modifier.weight(1f),
                ) {
                    controller.setPlaybackTransportPreference(PlaybackTransportPreference.Auto)
                }
                TransportChoice(
                    PlaybackTransportPreference.Http.chipLabel(),
                    PlaybackTransportPreference.Http.name,
                    transportChoice.name,
                    true,
                    Modifier.weight(1f),
                ) {
                    controller.setPlaybackTransportPreference(PlaybackTransportPreference.Http)
                }
                TransportChoice(
                    PlaybackTransportPreference.WebRtc.chipLabel(),
                    PlaybackTransportPreference.WebRtc.name,
                    transportChoice.name,
                    true,
                    Modifier.weight(1f),
                ) {
                    controller.setPlaybackTransportPreference(PlaybackTransportPreference.WebRtc)
                }
            }
            HintText(
                "Auto (default) tries WebRTC first and switches to HTTP during sustained WebRTC trouble, then retries WebRTC after a cooldown at a safe point. HTTP only never uses WebRTC. WebRTC stays selected and offers Switch to HTTP if playback has sustained trouble or fails. The preference applies on the next playback start.",
            )
            Spacer(Modifier.height(8.dp))
            InfoRow("Local output volume", "Device buttons")
            HintText(
                "Local playback volume follows your device's media volume. Adjust Spotify volume, transport, seek and Start/Stop in Now Playing.",
            )
        }

        Spacer(Modifier.height(10.dp))
        SettingsCard {
            Text(
                "Spotify app on this device",
                color = AppColors.TextPrimary,
                style = MaterialTheme.typography.titleMedium,
            )
            Spacer(Modifier.height(6.dp))
            HintText(
                "Open the Spotify Android app without moving playback away from the connected self-hosted Spotify session.",
            )
            Spacer(Modifier.height(10.dp))
            OutlinedButton(
                onClick = {
                    if (!openSpotifyAndroidApp(context)) onSpotifyMissing()
                },
                shape = RoundedCornerShape(14.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp),
            ) {
                Icon(Icons.Rounded.OpenInNew, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text("Open in Spotify")
            }
        }
    }
}

@Composable
private fun TransportChoice(
    label: String,
    mode: String,
    current: String,
    enabled: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val selected = current == mode
    Surface(
        color = when {
            selected && enabled -> AppColors.Accent
            selected -> AppColors.AccentDim
            else -> AppColors.SurfaceHigh
        },
        contentColor = if (selected) AppColors.OnAccent else AppColors.TextPrimary,
        shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.dp, if (selected) AppColors.Accent else AppColors.Border),
        modifier = modifier
            .clip(RoundedCornerShape(12.dp))
            .clickable(enabled = enabled, onClick = onClick),
    ) {
        Text(
            label,
            color = when {
                !enabled && !selected -> AppColors.TextMuted
                !enabled -> AppColors.OnAccent.copy(alpha = 0.75f)
                selected -> AppColors.OnAccent
                else -> AppColors.TextPrimary
            },
            style = MaterialTheme.typography.labelMedium,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            textAlign = TextAlign.Center,
            maxLines = 2,
            modifier = Modifier.padding(horizontal = 4.dp, vertical = 9.dp),
        )
    }
}

@Composable
private fun DesktopSettings(ui: AppUiState, controller: ControlController, context: android.content.Context) {
    val paired = ui.sessionRole != SessionRole.Primary
    val buttonEnabled = ui.auth == AuthState.Main && !paired && !ui.desktopBlocked && !ui.desktopOpen
    SettingsSection("Spotify Desktop") {
        HintText(
            if (paired) {
                "Temporary Spotify Desktop and Marketplace are available only in the primary control-token session."
            } else {
                "Open the signed-in Spotify Desktop in a temporary embedded viewer. Use Marketplace inside Spotify Desktop to manage extensions."
            },
        )
        Spacer(Modifier.height(10.dp))
        SettingsCard {
            if (paired) {
                Text(
                    "This is a paired playback device. Desktop access, Spotify login QR and pairing controls stay on the primary control-token session.",
                    color = AppColors.TextPrimary,
                    style = MaterialTheme.typography.bodyMedium,
                )
                Spacer(Modifier.height(8.dp))
                Text(
                    "You can still control playback and listen on this device. Sign out and use the control token if you need desktop access.",
                    color = AppColors.TextSecondary,
                    style = MaterialTheme.typography.bodyMedium,
                )
            } else {
                Text(
                    "Only install extensions you trust. Extensions run inside Spotify, can access your Spotify session, and may interrupt playback. Marketplace is a third-party Spicetify app; nothing is installed automatically.",
                    color = AppColors.TextPrimary,
                    style = MaterialTheme.typography.bodyMedium,
                )
                Spacer(Modifier.height(14.dp))
                Button(
                    onClick = {
                        if (controller.openDesktop()) {
                            try {
                                context.startActivity(Intent(context, DesktopActivity::class.java))
                            } catch (_: Exception) {
                                controller.closeDesktop()
                            }
                        }
                    },
                    enabled = buttonEnabled,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp),
                ) {
                    Icon(Icons.Rounded.Monitor, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text("Manage Extensions")
                }
                if (ui.desktopBlocked) {
                    Spacer(Modifier.height(8.dp))
                    Text(
                        "Start Spotify from the player first; the desktop view needs the running client.",
                        color = Warning,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                } else {
                    Spacer(Modifier.height(8.dp))
                    Text(
                        "The temporary desktop session ends when you close the viewer, sign out, or when it expires.",
                        color = AppColors.TextSecondary,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            }
        }
    }
}

@Composable
private fun ServerSettings(ui: AppUiState, controller: ControlController) {
    val health = ui.health
    val healthStatus = health?.status?.takeIf { it.isNotBlank() }
    val healthColor = when (healthStatus?.lowercase()) {
        "ok" -> AppColors.Live
        "degraded" -> Warning
        else -> AppColors.TextPrimary
    }
    val liveUpdates = when {
        ui.liveUpdatesReconnecting -> "Reconnecting\u2026"
        ui.sseConnected -> "Connected"
        else -> "Not connected"
    }
    val lifecycleError = ui.state?.lifecycle?.error?.takeIf { it.isNotBlank() }
    val listener = ui.listenerState

    SettingsSection("Server & connection") {
        SettingsCard {
            InfoRow("Server address", ui.serverUrl.ifBlank { "Not configured" })
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 4.dp),
            ) {
                Text(
                    "Connection",
                    color = AppColors.TextSecondary,
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.weight(1f),
                )
                Spacer(Modifier.width(12.dp))
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.End,
                    modifier = Modifier.weight(1.25f),
                ) {
                    Box(
                        modifier = Modifier
                            .size(9.dp)
                            .clip(CircleShape)
                            .background(connectionColor(ui.connectionKind)),
                    )
                    Spacer(Modifier.width(6.dp))
                    Text(
                        ui.connectionText,
                        color = AppColors.TextPrimary,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Medium,
                        textAlign = TextAlign.End,
                    )
                }
            }
            InfoRow("Live updates", liveUpdates)
            InfoRow(
                "Playback status",
                if (ui.state == null) "Waiting for state" else lifecycleLabel(ui.playback),
            )
            if (listener.isNotBlank() && listener != "none") {
                InfoRow("Listener lease", listener.replaceFirstChar { it.uppercase() })
            }
            if (lifecycleError != null) {
                Spacer(Modifier.height(4.dp))
                Text(
                    lifecycleError,
                    color = AppColors.Error,
                    style = MaterialTheme.typography.bodyMedium,
                )
            }
        }

        Spacer(Modifier.height(10.dp))
        SettingsCard {
            Text(
                "Server diagnostics",
                color = AppColors.TextPrimary,
                style = MaterialTheme.typography.titleMedium,
            )
            Spacer(Modifier.height(6.dp))
            when {
                ui.healthBusy -> InfoRow("Health check", "Checking\u2026")
                health != null -> {
                    InfoRow(
                        "Server health",
                        healthStatus?.uppercase() ?: "Reported",
                        healthColor,
                    )
                    InfoRow("Server version", health.version?.takeIf { it.isNotBlank() } ?: "Not reported")
                    InfoRow("FFmpeg", health.ffmpeg?.takeIf { it.isNotBlank() } ?: "Not reported")
                    formatUptimeSeconds(health.uptimeSeconds)?.let { InfoRow("Server uptime", it) }
                }
                ui.healthError != null -> Text(
                    ui.healthError,
                    color = AppColors.Error,
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.padding(vertical = 4.dp),
                )
                else -> Text(
                    "Run a connection check to read server health and version.",
                    color = AppColors.TextSecondary,
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.padding(vertical = 4.dp),
                )
            }
            Spacer(Modifier.height(10.dp))
            OutlinedButton(
                onClick = { controller.refreshServerHealth() },
                enabled = !ui.healthBusy,
                shape = RoundedCornerShape(14.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp),
            ) {
                Icon(Icons.Rounded.Refresh, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text(if (ui.healthBusy) "Checking\u2026" else "Run connection check")
            }
            HintText(
                "Checks the configured server's health endpoint. State and playback updates continue automatically.",
            )
        }
    }
}

@Composable
private fun AccountSettings(ui: AppUiState, controller: ControlController, onSignOut: () -> Unit) {
    val paired = ui.sessionRole == SessionRole.Paired
    SettingsSection("Account") {
        SettingsCard {
            InfoRow(
                "Control session",
                if (paired) "Paired device (playback only)" else "Signed in (primary)",
            )
            InfoRow("Server", ui.serverUrl.ifBlank { "Not configured" })
            HintText(
                if (paired) {
                    "This device has a separate revocable playback credential stored encrypted on this device. Desktop, pairing and Spotify login QR require the control token."
                } else {
                    "Spotify account sign-in is managed on the server. This app stores only an encrypted control session; your control token is never stored."
                },
            )
            Spacer(Modifier.height(12.dp))
            OutlinedButton(
                onClick = onSignOut,
                shape = RoundedCornerShape(14.dp),
                border = BorderStroke(1.dp, AppColors.Error.copy(alpha = 0.55f)),
                colors = ButtonDefaults.outlinedButtonColors(contentColor = AppColors.Error),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp),
            ) {
                Icon(Icons.Rounded.Logout, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text("Sign out")
            }
        }
    }
}

@Composable
private fun AboutSettings(ui: AppUiState) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val preferences = remember(context) {
        context.getSharedPreferences("remote_audio_updates", android.content.Context.MODE_PRIVATE)
    }
    val currentVersion = BuildConfig.VERSION_NAME
    var updateState by rememberSaveable {
        mutableStateOf(
            runCatching {
                AppUpdateState.valueOf(
                    preferences.getString("state", AppUpdateState.Unknown.name) ?: AppUpdateState.Unknown.name,
                )
            }.getOrDefault(AppUpdateState.Unknown),
        )
    }
    var latestVersion by rememberSaveable { mutableStateOf(preferences.getString("latest_version", null)) }
    var hasApk by rememberSaveable { mutableStateOf(preferences.getBoolean("has_apk", false)) }
    var checkedAt by rememberSaveable { mutableStateOf(preferences.getLong("checked_at", 0L)) }
    var updateError by rememberSaveable { mutableStateOf<String?>(null) }
    var updateBusy by rememberSaveable { mutableStateOf(false) }
    var automaticChecks by rememberSaveable {
        mutableStateOf(preferences.getBoolean("automatic_checks", true))
    }

    val checkForUpdates: (Boolean) -> Unit = { manual ->
        val now = System.currentTimeMillis()
        val dayMillis = 24 * 60 * 60 * 1000L
        val manualThrottleMillis = 60 * 1000L
        val lastManual = preferences.getLong("last_manual_check", 0L)
        if (updateBusy) {
            Unit
        } else if (manual && lastManual > 0L && now - lastManual in 0 until manualThrottleMillis) {
            updateError = "Please wait a minute before checking again."
        } else if (!manual && checkedAt > 0L && now - checkedAt in 0 until dayMillis) {
            Unit
        } else {
            if (manual) preferences.edit().putLong("last_manual_check", now).apply()
            updateBusy = true
            updateError = null
            scope.launch {
                val result = withContext(Dispatchers.IO) {
                    GitHubReleaseChecker().check(currentVersion, System.currentTimeMillis())
                }
                updateState = result.state
                latestVersion = result.latestVersion
                hasApk = result.apkUrl != null
                checkedAt = result.checkedAtMs
                updateError = result.error
                updateBusy = false
                preferences.edit()
                    .putString("state", result.state.name)
                    .putString("latest_version", result.latestVersion)
                    .putBoolean("has_apk", result.apkUrl != null)
                    .putLong("checked_at", result.checkedAtMs)
                    .apply()
            }
        }
    }
    LaunchedEffect(automaticChecks) {
        if (automaticChecks) checkForUpdates(false)
    }

    val serverVersion = ui.health?.version?.takeIf { it.isNotBlank() }
    val serverVersionText = when {
        serverVersion != null -> serverVersion
        ui.healthBusy -> "Checking\u2026"
        ui.healthError != null -> "Unavailable"
        else -> "Run connection check"
    }
    SettingsSection("About") {
        SettingsCard {
            InfoRow("App", "Audio Share")
            InfoRow("Android app version", "${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})")
            InfoRow("Server version", serverVersionText)
            Spacer(Modifier.height(8.dp))
            val statusText = when {
                updateBusy -> "Checking GitHub for updates\u2026"
                updateError != null -> updateError!!
                updateState == AppUpdateState.UpdateAvailable ->
                    "Android update available: ${latestVersion.orEmpty()}"
                updateState == AppUpdateState.UpToDate ->
                    "Android app is up to date."
                updateState == AppUpdateState.NoRelease ->
                    "No published Android release was found."
                updateState == AppUpdateState.Unknown ->
                    "This build does not have a stable release version."
                else -> "Android update status is unavailable."
            }
            Text(
                statusText,
                color = if (updateState == AppUpdateState.UpdateAvailable) AppColors.Accent else AppColors.TextSecondary,
                style = MaterialTheme.typography.bodyMedium,
            )
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 8.dp),
            ) {
                Text(
                    "Check automatically",
                    color = AppColors.TextPrimary,
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.weight(1f),
                )
                Switch(
                    checked = automaticChecks,
                    onCheckedChange = { enabled ->
                        automaticChecks = enabled
                        preferences.edit().putBoolean("automatic_checks", enabled).apply()
                    },
                )
            }
            if (checkedAt > 0L) {
                Text(
                    "Last checked ${Date(checkedAt)}",
                    color = AppColors.TextMuted,
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.padding(top = 4.dp),
                )
            }
            Spacer(Modifier.height(10.dp))
            OutlinedButton(
                onClick = { checkForUpdates(true) },
                enabled = !updateBusy,
                shape = RoundedCornerShape(14.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp),
            ) {
                Icon(Icons.Rounded.Refresh, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text(if (updateBusy) "Checking\u2026" else "Check for updates")
            }
            val safeTag = latestVersion?.takeIf { Regex("""^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$""").matches(it) }
            val releaseUrl = safeTag?.let { "https://github.com/StDensity/audio-share/releases/tag/$it" }
            val apkUrl = safeTag?.takeIf { hasApk }?.let {
                "https://github.com/StDensity/audio-share/releases/download/$it/Audio-Share-$it.apk"
            }
            if (updateState == AppUpdateState.UpdateAvailable && apkUrl != null) {
                Button(
                    onClick = {
                        context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(apkUrl)))
                    },
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 8.dp)
                        .heightIn(min = 48.dp),
                ) {
                    Icon(Icons.Rounded.OpenInNew, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text("Download Android update")
                }
            }
            if (releaseUrl != null && updateState == AppUpdateState.UpdateAvailable) {
                TextButton(
                    onClick = {
                        context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(releaseUrl)))
                    },
                    modifier = Modifier.align(Alignment.CenterHorizontally),
                ) {
                    Text("View release notes")
                }
            }
            HintText(
                "Checks read public GitHub release metadata only. Updates are never installed automatically; review and install the signed APK yourself.",
            )
        }
    }
}

private fun connectionColor(kind: String): Color = when (kind) {
    "connected" -> AppColors.Live
    "stale" -> Warning
    "starting", "stopping" -> Warning
    else -> AppColors.TextMuted
}
