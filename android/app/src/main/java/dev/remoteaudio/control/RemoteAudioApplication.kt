package dev.remoteaudio.control

import android.app.Application
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.net.ConnectivityManager
import android.net.Network
import android.os.IBinder
import dev.remoteaudio.control.data.AndroidPlainStore
import dev.remoteaudio.control.data.AndroidSecureStore
import dev.remoteaudio.control.data.ControlController
import dev.remoteaudio.control.data.widgetSnapshotOf
import dev.remoteaudio.control.playback.PlaybackService
import dev.remoteaudio.control.widget.MediaWidgetProvider
import dev.remoteaudio.control.widget.WidgetSnapshotStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

class RemoteAudioApplication : Application() {
    lateinit var controller: ControlController
        private set

    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var serviceConnection: ServiceConnection? = null
    private var lastNetworkAvailable: Boolean? = null
    private var widgetObserverJob: Job? = null

    override fun onCreate() {
        super.onCreate()
        controller = ControlController(
            store = AndroidSecureStore(this),
            plainStore = AndroidPlainStore(this),
            scope = appScope,
        )
        bindPlaybackService()
        registerNetworkCallback()
        observeWidgetState()
    }

    private fun observeWidgetState() {
        widgetObserverJob = appScope.launch {
            launch {
                controller.ui.collect {
                    controller.ensureCurrentLikeKnown()
                }
            }
            controller.ui
                .map { widgetSnapshotOf(it) }
                .distinctUntilChanged()
                .collect { snapshot ->
                    if (MediaWidgetProvider.hasWidgets(applicationContext)) {
                        WidgetSnapshotStore.save(applicationContext, snapshot)
                        MediaWidgetProvider.refresh(applicationContext)
                    }
                }
        }
    }

    private fun bindPlaybackService() {
        try {
            val intent = Intent(this, PlaybackService::class.java)
            val connection = object : ServiceConnection {
                override fun onServiceConnected(name: ComponentName?, service: IBinder?) = Unit
                override fun onServiceDisconnected(name: ComponentName?) = Unit
            }
            serviceConnection = connection
            bindService(intent, connection, Context.BIND_AUTO_CREATE)
        } catch (_: Exception) {
            // Playback remains unavailable if the service cannot be bound; the
            // control UI still works and reports audio errors.
        }
    }

    private fun registerNetworkCallback() {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return
        try {
            val callback = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    val wasAvailable = lastNetworkAvailable
                    lastNetworkAvailable = true
                    if (wasAvailable == false) controller.onNetworkAvailable()
                }

                override fun onLost(network: Network) {
                    val active = try {
                        cm.activeNetwork
                    } catch (_: Exception) {
                        null
                    }
                    if (active == null) {
                        val wasAvailable = lastNetworkAvailable
                        lastNetworkAvailable = false
                        if (wasAvailable != false) controller.onNetworkLost()
                    }
                }
            }
            cm.registerDefaultNetworkCallback(callback)
            networkCallback = callback
        } catch (_: Exception) {
            // ACCESS_NETWORK_STATE should make this available; degrade safely.
        }
    }

    override fun onTerminate() {
        widgetObserverJob?.cancel()
        widgetObserverJob = null
        networkCallback?.let { callback ->
            runCatching {
                getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(callback)
            }
        }
        networkCallback = null
        serviceConnection?.let { connection ->
            runCatching { unbindService(connection) }
        }
        serviceConnection = null
        super.onTerminate()
    }
}
