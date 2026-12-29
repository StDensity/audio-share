package dev.remoteaudio.control

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import dev.remoteaudio.control.ui.RemoteAudioRoot
import dev.remoteaudio.control.ui.theme.RemoteAudioTheme

class MainActivity : ComponentActivity() {
    private val notificationPermission = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { /* Playback works regardless; this only controls notification visibility. */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT),
        )
        requestNotificationPermissionIfNeeded()
        val controller = (application as RemoteAudioApplication).controller
        handleWidgetIntent(intent, controller)
        setContent {
            RemoteAudioTheme {
                RemoteAudioRoot(controller = controller)
            }
        }
    }

    override fun onStart() {
        super.onStart()
        (application as RemoteAudioApplication).controller.onAppForeground()
    }

    override fun onUserInteraction() {
        super.onUserInteraction()
        (application as RemoteAudioApplication).controller.noteUserActivity()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleWidgetIntent(intent, (application as RemoteAudioApplication).controller)
    }

    private fun handleWidgetIntent(intent: Intent?, controller: dev.remoteaudio.control.data.ControlController) {
        if (intent?.action == dev.remoteaudio.control.data.WidgetAction.OPEN_NOW_PLAYING) {
            // Consume the action so activity recreation does not reopen the player.
            intent.action = null
            controller.openPlayer()
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }
}
