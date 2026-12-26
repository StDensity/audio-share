package dev.remoteaudio.control.ui

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ArrowBack
import androidx.compose.material.icons.rounded.QrCodeScanner
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material.icons.rounded.VisibilityOff
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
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
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import dev.remoteaudio.control.data.AppUiState
import dev.remoteaudio.control.data.ControlController
import dev.remoteaudio.control.ui.theme.AppColors

@Composable
fun PairingScreen(ui: AppUiState, controller: ControlController) {
    var manualMode by rememberSaveable { mutableStateOf(false) }
    var serverUrl by rememberSaveable(ui.serverUrl) { mutableStateOf(ui.serverUrl.ifBlank { "https://" }) }
    var pairingCode by rememberSaveable { mutableStateOf("") }
    var showCode by rememberSaveable { mutableStateOf(false) }
    var scanError by rememberSaveable { mutableStateOf<String?>(null) }

    val scanner = rememberLauncherForActivityResult(ScanContract()) { result ->
        val contents = result.contents
        if (!contents.isNullOrBlank()) {
            scanError = null
            controller.onPairingQrScanned(contents)
        }
    }

    val scanQr: () -> Unit = {
        scanError = null
        try {
            val options = ScanOptions()
                .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                .setPrompt("Scan the pairing QR code from Remote Audio setup")
                .setBeepEnabled(false)
                .setOrientationLocked(false)
            scanner.launch(options)
        } catch (_: Exception) {
            scanError = "The QR scanner is unavailable on this device. Use manual pairing below."
        }
    }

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
            PairingBrandMark()
            Spacer(Modifier.width(10.dp))
            Text(
                "Remote Audio",
                color = AppColors.TextPrimary,
                style = MaterialTheme.typography.titleLarge,
            )
        }
        Spacer(Modifier.height(34.dp))

        val candidate = ui.pairingCandidate
        Surface(
            color = AppColors.Surface,
            shape = RoundedCornerShape(22.dp),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(Modifier.padding(20.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    IconButton(
                        onClick = { controller.backFromPairing() },
                        enabled = !ui.pairingBusy,
                    ) {
                        Icon(
                            Icons.Rounded.ArrowBack,
                            contentDescription = if (candidate == null) "Back to sign in" else "Back to pairing options",
                            tint = AppColors.TextPrimary,
                        )
                    }
                    Spacer(Modifier.width(4.dp))
                    Column {
                        Text(
                            "PAIR ANDROID",
                            color = AppColors.Accent,
                            style = MaterialTheme.typography.labelSmall,
                        )
                        Text(
                            if (candidate == null) "Pair with QR code" else "Confirm server",
                            color = AppColors.TextPrimary,
                            style = MaterialTheme.typography.headlineMedium,
                        )
                    }
                }
                Spacer(Modifier.height(10.dp))

                if (candidate == null) {
                    Text(
                        "Pair this device from the Connect Android step in Remote Audio setup on your computer.",
                        color = AppColors.TextSecondary,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    if (!manualMode) {
                        Spacer(Modifier.height(18.dp))
                        Button(
                            onClick = scanQr,
                            enabled = !ui.pairingBusy,
                            shape = RoundedCornerShape(14.dp),
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 50.dp),
                        ) {
                            Icon(
                                Icons.Rounded.QrCodeScanner,
                                contentDescription = null,
                                modifier = Modifier.size(19.dp),
                            )
                            Spacer(Modifier.width(8.dp))
                            Text("Scan QR code")
                        }
                        Spacer(Modifier.height(10.dp))
                        OutlinedButton(
                            onClick = {
                                manualMode = true
                                scanError = null
                                controller.clearPairingError()
                            },
                            enabled = !ui.pairingBusy,
                            shape = RoundedCornerShape(14.dp),
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 50.dp),
                        ) {
                            Text("Enter pairing code manually")
                        }
                    } else {
                        Spacer(Modifier.height(16.dp))
                        OutlinedTextField(
                            value = serverUrl,
                            onValueChange = {
                                serverUrl = it
                                scanError = null
                                controller.clearPairingError()
                            },
                            label = { Text("Server URL (HTTPS)") },
                            placeholder = { Text("https://host.tailnet.ts.net:8444") },
                            singleLine = true,
                            enabled = !ui.pairingBusy,
                            keyboardOptions = KeyboardOptions(
                                keyboardType = KeyboardType.Uri,
                                imeAction = ImeAction.Next,
                            ),
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(14.dp),
                            supportingText = { Text("Use the HTTPS server origin shown on the web setup screen.") },
                        )
                        Spacer(Modifier.height(8.dp))
                        OutlinedTextField(
                            value = pairingCode,
                            onValueChange = {
                                pairingCode = it
                                scanError = null
                                controller.clearPairingError()
                            },
                            label = { Text("Pairing code") },
                            singleLine = true,
                            enabled = !ui.pairingBusy,
                            visualTransformation = if (showCode) VisualTransformation.None else PasswordVisualTransformation(),
                            keyboardOptions = KeyboardOptions(
                                keyboardType = KeyboardType.Ascii,
                                imeAction = ImeAction.Done,
                            ),
                            keyboardActions = KeyboardActions(
                                onDone = {
                                    if (!ui.pairingBusy && serverUrl.isNotBlank() && pairingCode.isNotBlank()) {
                                        controller.onManualPairing(serverUrl, pairingCode)
                                    }
                                },
                            ),
                            trailingIcon = {
                                IconButton(onClick = { showCode = !showCode }) {
                                    Icon(
                                        if (showCode) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                                        contentDescription = if (showCode) "Hide pairing code" else "Show pairing code",
                                    )
                                }
                            },
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(14.dp),
                            supportingText = {
                                Text("32 characters from the web setup screen. Spaces and dashes are ignored.")
                            },
                        )
                        Spacer(Modifier.height(8.dp))
                        Button(
                            onClick = { controller.onManualPairing(serverUrl, pairingCode) },
                            enabled = !ui.pairingBusy && serverUrl.isNotBlank() && pairingCode.isNotBlank(),
                            shape = RoundedCornerShape(14.dp),
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 50.dp),
                        ) {
                            Text("Continue")
                        }
                        Spacer(Modifier.height(4.dp))
                        TextButton(
                            onClick = {
                                manualMode = false
                                scanError = null
                                controller.clearPairingError()
                            },
                            enabled = !ui.pairingBusy,
                        ) {
                            Text("Use QR scanner instead", color = AppColors.Accent)
                        }
                    }
                    val error = scanError ?: ui.pairingError
                    if (!error.isNullOrBlank()) {
                        Spacer(Modifier.height(10.dp))
                        Text(
                            error,
                            color = AppColors.Error,
                            style = MaterialTheme.typography.bodyMedium,
                            modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                        )
                    }
                    Spacer(Modifier.height(14.dp))
                    Text(
                        "The pairing code works once and expires quickly. Pairing stores a separate revocable credential encrypted on this device.",
                        color = AppColors.TextSecondary,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                } else {
                    Text(
                        "Pair with this server? The app has not contacted it yet.",
                        color = AppColors.TextSecondary,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    Spacer(Modifier.height(14.dp))
                    Surface(
                        color = AppColors.SurfaceHigh,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(Modifier.padding(14.dp)) {
                            Text(
                                "HTTPS SERVER",
                                color = AppColors.Accent,
                                style = MaterialTheme.typography.labelSmall,
                            )
                            Spacer(Modifier.height(4.dp))
                            Text(
                                candidate.server.origin,
                                color = AppColors.TextPrimary,
                                style = MaterialTheme.typography.titleMedium,
                                fontFamily = FontFamily.Monospace,
                                fontWeight = FontWeight.Medium,
                            )
                        }
                    }
                    Spacer(Modifier.height(10.dp))
                    Text(
                        "Only continue if this address matches the HTTPS server shown in Remote Audio setup on your computer.",
                        color = AppColors.TextSecondary,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    val error = scanError ?: ui.pairingError
                    if (!error.isNullOrBlank()) {
                        Spacer(Modifier.height(10.dp))
                        Text(
                            error,
                            color = AppColors.Error,
                            style = MaterialTheme.typography.bodyMedium,
                            modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                        )
                    }
                    Spacer(Modifier.height(18.dp))
                    Button(
                        onClick = { controller.confirmPairing() },
                        enabled = !ui.pairingBusy,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 50.dp),
                    ) {
                        if (ui.pairingBusy) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(18.dp),
                                strokeWidth = 2.dp,
                                color = AppColors.OnAccent,
                            )
                            Spacer(Modifier.width(10.dp))
                            Text("Pairing\u2026")
                        } else {
                            Text("Confirm and pair")
                        }
                    }
                    Spacer(Modifier.height(8.dp))
                    OutlinedButton(
                        onClick = { controller.backFromPairing() },
                        enabled = !ui.pairingBusy,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 50.dp),
                    ) {
                        Text("Cancel")
                    }
                }
            }
        }
    }
}

@Composable
private fun PairingBrandMark() {
    Box(
        modifier = Modifier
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
