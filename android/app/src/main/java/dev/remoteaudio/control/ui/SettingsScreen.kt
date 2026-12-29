package dev.remoteaudio.control.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.remoteaudio.control.BuildConfig
import dev.remoteaudio.control.DesktopActivity
import dev.remoteaudio.control.data.AppUiState
import dev.remoteaudio.control.data.AuthState
import dev.remoteaudio.control.data.ControlController
import dev.remoteaudio.control.data.PlaybackTransport
import dev.remoteaudio.control.data.PlaybackTransportPreference
import dev.remoteaudio.control.data.SessionRole
import dev.remoteaudio.control.data.appUpdateAvailable
import dev.remoteaudio.control.data.chipLabel
import dev.remoteaudio.control.data.displayLabel
import dev.remoteaudio.control.data.expectedApkName
import dev.remoteaudio.control.data.expectedApkUrl
import dev.remoteaudio.control.data.expectedReleaseNotesUrl
import dev.remoteaudio.control.data.isTrustedReleaseUrl
import dev.remoteaudio.control.data.lifecycleLabel
import dev.remoteaudio.control.data.parseReleaseTag
import dev.remoteaudio.control.data.serverUpdateStatusSummary
import dev.remoteaudio.control.data.updateInstallGuidance
import dev.remoteaudio.control.data.updateInstallMethodLabel
import dev.remoteaudio.control.data.updateStatusSummary
import dev.remoteaudio.control.data.updateVersionLabel
import dev.remoteaudio.control.ui.theme.AppColors
import dev.remoteaudio.control.util.formatChannels
import dev.remoteaudio.control.util.formatSampleRateHz
import dev.remoteaudio.control.util.formatUptimeSeconds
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
            UpdatesSettings(ui, controller)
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
private fun UpdatesSettings(ui: AppUiState, controller: ControlController) {
    val update = ui.update
    val context = LocalContext.current
    var copiedCommand by rememberSaveable { mutableStateOf(false) }
    val serverVersion = ui.health?.version?.takeIf { it.isNotBlank() } ?: update.serverVersion
    val guidance = updateInstallGuidance(update.serverVersion ?: serverVersion)
    val latestLabel = updateVersionLabel(update.latestVersion)
    val safeTag = update.latestVersion?.takeIf { parseReleaseTag(it) != null }
    val releaseUrl = safeTag?.let { tag ->
        expectedReleaseNotesUrl(tag).takeIf { update.releaseUrl == it }
    }
    val apkUrl = safeTag?.let { tag ->
        expectedApkUrl(tag).takeIf {
            update.apkName == expectedApkName(tag) && update.apkUrl == it
        }
    }
    val appStatusColor = when (update.state) {
        "update_available" -> AppColors.Accent
        "error" -> AppColors.Error
        else -> AppColors.TextSecondary
    }
    val serverStatusColor = when (update.serverState) {
        "update_available" -> AppColors.Accent
        "error" -> AppColors.Error
        else -> AppColors.TextSecondary
    }

    SettingsSection("Updates") {
        SettingsCard {
            Text(
                "Android app update",
                color = AppColors.TextPrimary,
                style = MaterialTheme.typography.titleMedium,
            )
            Spacer(Modifier.height(6.dp))
            InfoRow("Installed app", "${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})")
            if (latestLabel != null) {
                InfoRow("Latest release", latestLabel)
            }
            Spacer(Modifier.height(4.dp))
            Text(
                updateStatusSummary(update),
                color = appStatusColor,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Medium,
            )
            update.notice?.takeIf { it.isNotBlank() }?.let { notice ->
                Spacer(Modifier.height(4.dp))
                Text(
                    notice,
                    color = AppColors.TextSecondary,
                    style = MaterialTheme.typography.bodyMedium,
                )
            }
            if (update.checkedAt != null) {
                Text(
                    "Last checked ${Date(update.checkedAt)}",
                    color = AppColors.TextMuted,
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.padding(top = 4.dp),
                )
            }
            Spacer(Modifier.height(10.dp))
            Button(
                onClick = { controller.checkForUpdates() },
                enabled = !update.busy,
                shape = RoundedCornerShape(14.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp),
            ) {
                Icon(Icons.Rounded.Refresh, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text(if (update.busy) "Checking\u2026" else "Check for updates")
            }
            if (update.appUpdateAvailable && apkUrl != null) {
                Button(
                    onClick = {
                        if (isTrustedReleaseUrl(apkUrl)) openTrustedReleaseUrl(context, apkUrl)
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
            if (update.appUpdateAvailable && releaseUrl != null) {
                TextButton(
                    onClick = {
                        if (isTrustedReleaseUrl(releaseUrl)) openTrustedReleaseUrl(context, releaseUrl)
                    },
                    modifier = Modifier.align(Alignment.CenterHorizontally),
                ) {
                    Text("View release notes")
                }
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 8.dp),
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        "Check automatically",
                        color = AppColors.TextPrimary,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    Text(
                        "Checks GitHub at most once every 24 hours. No server credentials or account data are sent.",
                        color = AppColors.TextSecondary,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
                Spacer(Modifier.width(12.dp))
                Switch(
                    checked = update.enabled,
                    onCheckedChange = { enabled -> controller.setUpdateChecksEnabled(enabled) },
                )
            }
            HintText(
                "The app checks public GitHub release metadata independently, even when your server is offline. Updates are never installed automatically; review and install the signed APK yourself.",
            )
        }

        Spacer(Modifier.height(10.dp))
        SettingsCard {
            Text(
                "Server update",
                color = AppColors.TextPrimary,
                style = MaterialTheme.typography.titleMedium,
            )
            Spacer(Modifier.height(6.dp))
            val serverVersionText = when {
                serverVersion != null -> serverVersion
                ui.healthBusy -> "Checking\u2026"
                ui.healthError != null -> "Unavailable"
                else -> "Not checked"
            }
            InfoRow("Connected server", serverVersionText)
            if (latestLabel != null) {
                InfoRow("Latest release", latestLabel)
            }
            Spacer(Modifier.height(4.dp))
            Text(
                serverUpdateStatusSummary(update, ui.healthBusy, ui.healthError),
                color = serverStatusColor,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Medium,
            )
            Spacer(Modifier.height(10.dp))
            Text(
                "Update instructions (${updateInstallMethodLabel(guidance.method)})",
                color = AppColors.TextSecondary,
                style = MaterialTheme.typography.labelMedium,
            )
            Spacer(Modifier.height(6.dp))
            Surface(
                color = AppColors.SurfaceHigh,
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(
                    guidance.command,
                    color = AppColors.TextPrimary,
                    style = MaterialTheme.typography.bodyMedium,
                    fontFamily = FontFamily.Monospace,
                    modifier = Modifier.padding(12.dp),
                )
            }
            Spacer(Modifier.height(8.dp))
            OutlinedButton(
                onClick = {
                    if (copyToClipboard(context, guidance.command)) copiedCommand = true
                },
                shape = RoundedCornerShape(14.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp),
            ) {
                Text(if (copiedCommand) "Copied" else "Copy command")
            }
            HintText(guidance.hint)
            HintText(
                "Server updates are installed manually on the host. This app never accesses Docker or changes server files.",
            )
        }
    }
}

private fun copyToClipboard(context: Context, text: String): Boolean {
    return try {
        val clipboard = context.getSystemService(ClipboardManager::class.java) ?: return false
        clipboard.setPrimaryClip(ClipData.newPlainText("Server update command", text))
        true
    } catch (_: Exception) {
        false
    }
}

private fun openTrustedReleaseUrl(context: Context, url: String) {
    if (!isTrustedReleaseUrl(url)) return
    try {
        context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
    } catch (_: Exception) {
        // Opening a browser is best effort; nothing is installed automatically.
    }
}

@Composable
private fun AboutSettings(ui: AppUiState) {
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
            HintText(
                "This app has no silent updater. Update checks only read public GitHub release metadata; install a new APK yourself from the trusted release link.",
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
