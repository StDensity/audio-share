package dev.remoteaudio.control

import android.annotation.SuppressLint
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.net.http.SslError
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import dev.remoteaudio.control.data.AuthState
import dev.remoteaudio.control.data.ControlController
import dev.remoteaudio.control.util.ControlCookieNames
import dev.remoteaudio.control.util.DesktopBridgeSeed
import dev.remoteaudio.control.util.DesktopNavigationAction
import dev.remoteaudio.control.util.DesktopWebPolicy
import dev.remoteaudio.control.util.NormalizedBaseUrl
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch
import java.io.ByteArrayInputStream

/**
 * Embedded, full-screen temporary Spotify Desktop / noVNC viewer.
 *
 * It loads the real authenticated web page `/desktop#viewer` from the same
 * configured HTTPS origin. Session and CSRF cookies are bridged through the
 * WebView CookieManager for this activity only (never through JS or URLs), no
 * JavaScript interface is installed, non-allowlisted navigation/subresources
 * are blocked, TLS errors are cancelled, and the activity closes and clears
 * WebView cookies when the control session ends or the server changes.
 */
class DesktopActivity : ComponentActivity() {
    private lateinit var controller: ControlController
    private var root: FrameLayout? = null
    private var webView: WebView? = null
    private var errorView: View? = null

    @Volatile
    private var boundBase: NormalizedBaseUrl? = null

    @Volatile
    private var closing: Boolean = false
    private var lastReportedDesktopCookie: String? = null
    private val handler = Handler(Looper.getMainLooper())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        controller = (application as RemoteAudioApplication).controller
        val ui = controller.ui.value
        if (ui.auth != AuthState.Main || !ui.desktopOpen) {
            finish()
            return
        }
        val seed = controller.desktopBridgeSeed()
        if (seed == null) {
            controller.closeDesktop()
            finish()
            return
        }
        boundBase = seed.base
        WebView.setWebContentsDebuggingEnabled(false)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
        )

        val container = FrameLayout(this).apply { setBackgroundColor(BG) }
        root = container
        ViewCompat.setOnApplyWindowInsetsListener(container) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime(),
            )
            view.updatePadding(left = bars.left, top = bars.top, right = bars.right, bottom = bars.bottom)
            insets
        }
        setContentView(container)

        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    closeDesktopAndFinish()
                }
            },
        )

        val web = WebView(this).apply {
            setBackgroundColor(BG)
            isFocusable = true
            isFocusableInTouchMode = true
            configureSecureSettings(this)
            webViewClient = DesktopClient()
            webChromeClient = DesktopChromeClient()
        }
        webView = web
        container.addView(
            web,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )

        seedCookiesAndLoad(seed, web)
        startCookieSync(seed.base)

        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                controller.ui.collect { current ->
                    val base = boundBase ?: return@collect
                    if (current.auth != AuthState.Main || !current.desktopOpen || current.serverUrl != base.baseUrl) {
                        closeForSessionEnd()
                    }
                }
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Suppress("DEPRECATION")
    private fun configureSecureSettings(web: WebView) {
        val settings = web.settings
        // JavaScript is required by the existing desktop page and noVNC
        // viewer. No native JavaScript interface is ever added.
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.allowFileAccessFromFileURLs = false
        settings.allowUniversalAccessFromFileURLs = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.javaScriptCanOpenWindowsAutomatically = false
        settings.setSupportMultipleWindows(false)
        settings.setSupportZoom(true)
        settings.builtInZoomControls = true
        settings.displayZoomControls = false
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.cacheMode = WebSettings.LOAD_NO_CACHE
        settings.setGeolocationEnabled(false)
        settings.setSafeBrowsingEnabled(true)
        settings.mediaPlaybackRequiresUserGesture = true
        settings.setNeedInitialFocus(true)
    }

    private fun seedCookiesAndLoad(seed: DesktopBridgeSeed, web: WebView) {
        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(web, false)
        val url = DesktopWebPolicy.originCookieUrl(seed.base)
        val steps: List<(ValueCallback<Boolean>) -> Unit> = listOf(
            { next ->
                cookieManager.setCookie(
                    url,
                    DesktopWebPolicy.expiredCookieValue(ControlCookieNames.SESSION, httpOnly = true),
                    next,
                )
            },
            { next ->
                cookieManager.setCookie(
                    url,
                    DesktopWebPolicy.expiredCookieValue(ControlCookieNames.CSRF, httpOnly = false),
                    next,
                )
            },
            { next ->
                cookieManager.setCookie(
                    url,
                    DesktopWebPolicy.expiredCookieValue(ControlCookieNames.DESKTOP, httpOnly = true),
                    next,
                )
            },
            { next ->
                cookieManager.setCookie(
                    url,
                    DesktopWebPolicy.cookieSetValue(
                        ControlCookieNames.SESSION,
                        seed.sessionCookie,
                        httpOnly = true,
                    ),
                    next,
                )
            },
            { next ->
                cookieManager.setCookie(
                    url,
                    DesktopWebPolicy.cookieSetValue(
                        ControlCookieNames.CSRF,
                        seed.csrfCookie,
                        httpOnly = false,
                    ),
                    next,
                )
            },
        )
        runCookieSteps(steps, 0) {
            if (closing) return@runCookieSteps
            val current = webView ?: return@runCookieSteps
            current.requestFocus()
            current.loadUrl(seed.desktopUrl)
        }
    }

    private fun runCookieSteps(
        steps: List<(ValueCallback<Boolean>) -> Unit>,
        index: Int,
        onDone: () -> Unit,
    ) {
        if (closing) return
        if (index >= steps.size) {
            onDone()
            return
        }
        var advanced = false
        val advance = {
            if (!advanced) {
                advanced = true
                handler.post { runCookieSteps(steps, index + 1, onDone) }
            }
        }
        runCatching {
            steps[index](ValueCallback<Boolean> { advance() })
        }.onFailure { advance() }
    }

    private fun startCookieSync(base: NormalizedBaseUrl) {
        val cookieManager = CookieManager.getInstance()
        val originUrl = DesktopWebPolicy.originCookieUrl(base)
        val sync = object : Runnable {
            override fun run() {
                if (closing) return
                val header = runCatching { cookieManager.getCookie(originUrl) }.getOrNull()
                val value = DesktopWebPolicy.parseCookieHeader(header, ControlCookieNames.DESKTOP)
                if (value != null && value != lastReportedDesktopCookie) {
                    lastReportedDesktopCookie = value
                    controller.rememberDesktopCookie(value)
                }
                handler.postDelayed(this, 750L)
            }
        }
        handler.postDelayed(sync, 750L)
    }

    private inner class DesktopClient : WebViewClient() {
        override fun shouldInterceptRequest(
            view: WebView?,
            request: WebResourceRequest?,
        ): WebResourceResponse? {
            val base = boundBase ?: return blockedResponse()
            val url = request?.url?.toString() ?: return blockedResponse()
            if (!DesktopWebPolicy.allowSubresource(url, base)) {
                return blockedResponse()
            }
            return null
        }

        override fun shouldOverrideUrlLoading(
            view: WebView?,
            request: WebResourceRequest?,
        ): Boolean {
            if (request == null) return true
            if (!request.isForMainFrame) return true
            return handleNavigation(request.url?.toString().orEmpty())
        }

        @Deprecated("Deprecated in Java")
        override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean {
            return handleNavigation(url.orEmpty())
        }

        override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
            val target = url ?: return
            if (target == "about:blank") return
            val base = boundBase ?: return
            when (DesktopWebPolicy.classifyNavigation(target, base)) {
                DesktopNavigationAction.ALLOW -> Unit
                DesktopNavigationAction.CLOSE -> closeDesktopAndFinish()
                DesktopNavigationAction.BLOCK -> {
                    view?.stopLoading()
                    closeDesktopAndFinish()
                }
            }
        }

        override fun onReceivedSslError(view: WebView?, handler: SslErrorHandler?, error: SslError?) {
            // Never bypass certificate errors; no user prompt to proceed.
            handler?.cancel()
            showLoadError("Secure connection failed. The server certificate could not be verified.")
        }

        override fun onReceivedError(
            view: WebView?,
            request: WebResourceRequest?,
            error: WebResourceError?,
        ) {
            if (request?.isForMainFrame == true) {
                showLoadError("Could not load Spotify Desktop. Check the server connection and try again.")
            }
        }

        override fun onReceivedHttpError(
            view: WebView?,
            request: WebResourceRequest?,
            errorResponse: WebResourceResponse?,
        ) {
            if (request?.isForMainFrame == true) {
                val code = errorResponse?.statusCode ?: 0
                showLoadError("The server could not open Spotify Desktop (HTTP $code).")
            }
        }

        override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
            handler.post { closeDesktopAndFinish() }
            return true
        }
    }

    private inner class DesktopChromeClient : WebChromeClient() {
        override fun onCreateWindow(
            view: WebView?,
            isDialog: Boolean,
            isUserGesture: Boolean,
            resultMsg: Message?,
        ): Boolean = false

        override fun onCloseWindow(window: WebView?) {
            closeDesktopAndFinish()
        }

        override fun onPermissionRequest(request: PermissionRequest?) {
            request?.deny()
        }

        override fun onGeolocationPermissionsShowPrompt(
            origin: String?,
            callback: GeolocationPermissions.Callback?,
        ) {
            callback?.invoke(origin, false, false)
        }

        override fun onShowFileChooser(
            webView: WebView?,
            filePathCallback: ValueCallback<Array<Uri>>?,
            fileChooserParams: WebChromeClient.FileChooserParams?,
        ): Boolean {
            filePathCallback?.onReceiveValue(null)
            return true
        }

        override fun onConsoleMessage(consoleMessage: android.webkit.ConsoleMessage?): Boolean = true
    }

    private fun handleNavigation(url: String): Boolean {
        val base = boundBase ?: return true
        return when (DesktopWebPolicy.classifyNavigation(url, base)) {
            DesktopNavigationAction.ALLOW -> false
            DesktopNavigationAction.CLOSE -> {
                closeDesktopAndFinish()
                true
            }
            DesktopNavigationAction.BLOCK -> true
        }
    }

    private fun blockedResponse(): WebResourceResponse =
        WebResourceResponse(
            "text/plain",
            "utf-8",
            403,
            "Forbidden",
            mapOf("Cache-Control" to "no-store"),
            ByteArrayInputStream(ByteArray(0)),
        )

    private fun showLoadError(message: String) {
        if (closing) return
        val container = root ?: return
        errorView?.let { container.removeView(it) }
        val overlay = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(24), dp(24), dp(24), dp(24))
            setBackgroundColor(BG)
            isClickable = true
        }
        val title = TextView(this).apply {
            text = "Spotify Desktop"
            textSize = 20f
            setTextColor(TEXT_PRIMARY)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
        }
        val body = TextView(this).apply {
            text = message
            textSize = 14f
            setTextColor(TEXT_SECONDARY)
            gravity = Gravity.CENTER
            setPadding(0, dp(10), 0, dp(20))
        }
        val actions = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
        }
        val retry = actionButton("Try again", primary = true) {
            hideLoadError()
            val seed = controller.desktopBridgeSeed()
            val current = webView
            if (seed == null || current == null) {
                showLoadError("The control session is no longer available.")
                return@actionButton
            }
            boundBase = seed.base
            seedCookiesAndLoad(seed, current)
        }
        val close = actionButton("Close", primary = false) {
            closeDesktopAndFinish()
        }
        actions.addView(retry)
        actions.addView(close, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { marginStart = dp(10) })
        overlay.addView(title)
        overlay.addView(body)
        overlay.addView(actions)
        container.addView(
            overlay,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
        errorView = overlay
    }

    private fun hideLoadError() {
        val container = root ?: return
        errorView?.let { container.removeView(it) }
        errorView = null
    }

    private fun actionButton(label: String, primary: Boolean, onClick: () -> Unit): Button {
        return Button(this).apply {
            text = label
            isAllCaps = false
            textSize = 14f
            setTextColor(if (primary) ON_ACCENT else TEXT_PRIMARY)
            backgroundTintList = ColorStateList.valueOf(if (primary) ACCENT else SURFACE_HIGH)
            minHeight = dp(48)
            minimumHeight = dp(48)
            setPadding(dp(18), 0, dp(18), 0)
            setOnClickListener { onClick() }
        }
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    private fun closeDesktopAndFinish() {
        if (closing) return
        cleanup(sendStop = true)
        if (!isFinishing) finish()
    }

    private fun closeForSessionEnd() {
        if (closing) return
        cleanup(sendStop = false)
        if (!isFinishing) finish()
    }

    private fun cleanup(sendStop: Boolean) {
        if (closing) return
        closing = true
        handler.removeCallbacksAndMessages(null)
        val base = boundBase
        val cookieManager = runCatching { CookieManager.getInstance() }.getOrNull()
        val originUrl = base?.let { DesktopWebPolicy.originCookieUrl(it) }
        val desktopCookie = if (originUrl != null && cookieManager != null) {
            val header = runCatching { cookieManager.getCookie(originUrl) }.getOrNull()
            DesktopWebPolicy.parseCookieHeader(header, ControlCookieNames.DESKTOP)
        } else {
            null
        }

        val web = webView
        webView = null
        if (web != null) {
            runCatching { web.stopLoading() }
            runCatching { web.webChromeClient = object : WebChromeClient() {} }
            runCatching { web.webViewClient = WebViewClient() }
            runCatching { (web.parent as? ViewGroup)?.removeView(web) }
            runCatching { web.removeAllViews() }
            runCatching { web.destroy() }
        }
        root?.removeAllViews()
        errorView = null

        if (base != null && originUrl != null && cookieManager != null) {
            clearControlCookies(cookieManager, originUrl)
            runCatching { WebStorage.getInstance().deleteAllData() }
            runCatching { cookieManager.flush() }
        }
        boundBase = null
        lastReportedDesktopCookie = null

        if (sendStop) {
            // Clears the controller's desktopOpen flag and explicitly posts
            // /api/desktop/stop using the temporary cookie when available.
            controller.closeDesktop(desktopCookie)
        }
    }

    private fun clearControlCookies(cookieManager: CookieManager, originUrl: String) {
        runCatching {
            cookieManager.setCookie(
                originUrl,
                DesktopWebPolicy.expiredCookieValue(ControlCookieNames.SESSION, httpOnly = true),
            )
            cookieManager.setCookie(
                originUrl,
                DesktopWebPolicy.expiredCookieValue(ControlCookieNames.CSRF, httpOnly = false),
            )
            cookieManager.setCookie(
                originUrl,
                DesktopWebPolicy.expiredCookieValue(ControlCookieNames.DESKTOP, httpOnly = true),
            )
        }
    }

    override fun onDestroy() {
        if (!closing) {
            cleanup(sendStop = controller.ui.value.desktopOpen && controller.ui.value.auth == AuthState.Main)
        }
        super.onDestroy()
    }

    private companion object {
        const val BG = 0xFF121314.toInt()
        const val SURFACE_HIGH = 0xFF242728.toInt()
        const val ACCENT = 0xFFD8F36A.toInt()
        const val ON_ACCENT = 0xFF171A06.toInt()
        const val TEXT_PRIMARY = 0xFFF4F5EF.toInt()
        const val TEXT_SECONDARY = 0xFFA5A8A3.toInt()
    }
}
