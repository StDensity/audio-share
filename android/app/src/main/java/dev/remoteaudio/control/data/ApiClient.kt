package dev.remoteaudio.control.data

import dev.remoteaudio.control.util.originOf
import dev.remoteaudio.control.util.resolveUrl
import kotlinx.serialization.SerializationException
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.FormBody
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

data class LeaseHeader(val leaseId: String, val generation: Long)

/** HTTP failure carrying the control server's structured error details. */
class ApiException(
    val status: Int,
    message: String,
    val code: String? = null,
    val state: StatePayload? = null,
    val lifecycle: LifecycleStatus? = null,
    val listener: ListenerInfo? = null,
    val intentVersion: Long? = null,
    val retryAfterSeconds: Long? = null,
) : Exception(message)

class ApiClient(
    val baseUrl: String,
    val cookieJar: PersistentCookieJar,
    private val onUnauthorized: () -> Unit = {},
) {
    private val origin: String = originOf(baseUrl)
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()
    private val strictJson = Json {
        ignoreUnknownKeys = false
        isLenient = false
    }

    @Volatile
    var leaseHeader: LeaseHeader? = null

    private val client: OkHttpClient = OkHttpClient.Builder()
        .cookieJar(cookieJar)
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    private val sseClient: OkHttpClient = OkHttpClient.Builder()
        .cookieJar(cookieJar)
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .writeTimeout(10, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    private val streamClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .cookieJar(cookieJar)
            .followRedirects(true)
            .followSslRedirects(true)
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .writeTimeout(0, TimeUnit.MILLISECONDS)
            .callTimeout(0, TimeUnit.MILLISECONDS)
            .retryOnConnectionFailure(true)
            .addNetworkInterceptor { chain ->
                val request = chain.request().newBuilder()
                    .header("Origin", origin)
                    .header("Cache-Control", "no-store")
                    .build()
                chain.proceed(request)
            }
            .build()
    }

    /** OkHttp client used by Media3's OkHttpDataSource for /stream. */
    fun streamingClient(): OkHttpClient = streamClient

    private fun url(path: String): String = resolveUrl(baseUrl, path)

    private fun Request.Builder.commonHeaders(mutation: Boolean): Request.Builder {
        header("Origin", origin)
        header("Accept", "application/json")
        header("Cache-Control", "no-store")
        leaseHeader?.let { lease ->
            header("X-Listener-Lease", lease.leaseId)
            header("X-Listener-Generation", lease.generation.toString())
        }
        if (mutation) {
            val csrf = cookieJar.csrfToken()
            if (csrf.isNotEmpty()) header("X-Control-CSRF", csrf)
        }
        return this
    }

    private fun executeRaw(request: Request): String {
        val response = try {
            client.newCall(request).execute()
        } catch (e: IOException) {
            throw e
        }
        response.use { resp ->
            val raw = resp.body?.string().orEmpty()
            if (resp.code == 401) {
                onUnauthorized()
                throw ApiException(401, "authentication required", code = "authentication required")
            }
            if (!resp.isSuccessful) {
                val parsed = runCatching { AppJson.decodeFromString<ErrorPayload>(raw) }.getOrNull()
                val message = parsed?.error?.takeIf { it.isNotBlank() }
                    ?: "request failed (${resp.code})"
                throw ApiException(
                    status = resp.code,
                    message = message,
                    code = parsed?.error,
                    state = parsed?.state,
                    lifecycle = parsed?.lifecycle,
                    listener = parsed?.listener,
                    intentVersion = parsed?.intentVersion,
                    retryAfterSeconds = resp.header("Retry-After")?.trim()?.toLongOrNull(),
                )
            }
            return raw
        }
    }

    private inline fun <reified T> executeJson(request: Request): T {
        val raw = executeRaw(request)
        return AppJson.decodeFromString<T>(raw)
    }

    private fun executeUnit(request: Request) {
        executeRaw(request)
    }

    private fun getJson(path: String): Request = Request.Builder()
        .url(url(path))
        .get()
        .commonHeaders(mutation = false)
        .build()

    private fun sendJson(path: String, method: String, body: String): Request = Request.Builder()
        .url(url(path))
        .method(method, body.toRequestBody(jsonMediaType))
        .commonHeaders(mutation = true)
        .build()

    private fun deleteJson(path: String, body: String): Request = Request.Builder()
        .url(url(path))
        .delete(body.toRequestBody(jsonMediaType))
        .commonHeaders(mutation = true)
        .build()

    // ---- authentication -----------------------------------------------------

    /**
     * POST /api/session with the same-origin Origin header the control server
     * requires. Redirects are disabled so the login outcome and Set-Cookie
     * headers are inspected directly. The session and CSRF cookies are stored
     * by the encrypted CookieJar.
     */
    fun login(token: String) {
        cookieJar.clear()
        val body = FormBody.Builder().add("token", token).build()
        val request = Request.Builder()
            .url(url("/api/session"))
            .post(body)
            .header("Origin", origin)
            .header("X-Control-Device", "Android")
            .header("Accept", "text/html,application/json")
            .header("Cache-Control", "no-store")
            .build()
        client.newCall(request).execute().use { resp ->
            val location = resp.header("Location").orEmpty()
            val failedLocation = location.startsWith("/login")
            if (resp.code == 403) {
                cookieJar.clear()
                throw ApiException(403, "Sign-in was rejected by the server's origin policy. Check the server URL.")
            }
            if (resp.code == 429) {
                cookieJar.clear()
                throw ApiException(429, "Too many failed attempts. Wait a minute and try again.")
            }
            if (!failedLocation && resp.isRedirect && cookieJar.hasSessionCookie()) {
                return
            }
            if (failedLocation || resp.code == 401) {
                cookieJar.clear()
                throw ApiException(401, loginErrorMessage(location))
            }
            if (resp.isSuccessful && cookieJar.hasSessionCookie()) return
            cookieJar.clear()
            throw ApiException(resp.code, "Sign-in failed (${resp.code}).")
        }
    }

    private fun loginErrorMessage(location: String): String = when {
        location.contains("error=rate") -> "Too many failed attempts. Wait a minute and try again."
        location.contains("error=format") -> "The sign-in form could not be read. Try again."
        else -> "Invalid control token. Try again."
    }

    fun logout() {
        val request = Request.Builder()
            .url(url("/api/session"))
            .delete()
            .commonHeaders(mutation = true)
            .build()
        try {
            executeRaw(request)
        } finally {
            cookieJar.clear()
        }
    }

    /**
     * Slides the server-managed session after explicit user activity. The
     * server decides whether the daily (or shorter-TTL) renewal is due and may
     * rotate both the signed session cookie and CSRF cookie in the response.
     */
    fun refreshSession(): SessionRefreshResponse =
        executeJson(sendJson("/api/session/refresh", "POST", "{}"))

    // ---- QR pairing ---------------------------------------------------------

    /**
     * Exchange a short-lived single-use pairing grant for a distinct paired
     * credential. The grant travels only in the POST JSON body (never in a URL),
     * and the response session/CSRF cookies are stored by the existing
     * encrypted cookie jar. No grant or cookie value is logged.
     */
    fun exchangePairing(grant: String, label: String = "Android device"): PairingExchangeResponse {
        cookieJar.clear()
        val body = AppJson.encodeToString(PairingExchangeRequest(grant = grant, label = label))
        val request = Request.Builder()
            .url(url("/api/pair/exchange"))
            .post(body.toRequestBody(jsonMediaType))
            .header("Origin", origin)
            .header("Accept", "application/json")
            .header("Cache-Control", "no-store")
            .build()
        try {
            val raw = executeRaw(request)
            if (!cookieJar.hasSessionCookie()) {
                cookieJar.clear()
                throw ApiException(502, "Pairing failed: the server did not issue a session.")
            }
            val parsed = try {
                AppJson.decodeFromString<PairingExchangeResponse>(raw)
            } catch (_: Exception) {
                cookieJar.clear()
                throw ApiException(502, "Pairing failed: the server returned an invalid response.")
            }
            if (parsed.role != "paired") {
                cookieJar.clear()
                throw ApiException(502, "Pairing failed: the server did not issue a paired credential.")
            }
            return parsed
        } catch (e: ApiException) {
            cookieJar.clear()
            val message = when (e.status) {
                400 -> "The pairing request could not be read. Check the code and try again."
                403 -> "Pairing was rejected by the server's origin policy. Check the server URL."
                404, 409, 410 -> "Pairing code is invalid, expired, or already used. Create a new code on the web setup screen."
                429 -> "Too many pairing attempts. Wait a moment and try again."
                else -> e.message ?: "Pairing failed (${e.status})."
            }
            throw ApiException(
                status = if (e.status == 400) 400 else e.status,
                message = message,
                retryAfterSeconds = e.retryAfterSeconds,
            )
        } catch (e: IOException) {
            cookieJar.clear()
            throw e
        }
    }

    // ---- state and listener lease ------------------------------------------

    fun getState(): StatePayload = executeJson(getJson("/api/state"))

    fun claimListener(request: ClaimRequest): ClaimResponse =
        executeJson(sendJson("/api/listener/claim", "POST", AppJson.encodeToString(request)))

    fun releaseListener(request: ReleaseRequest) {
        executeUnit(sendJson("/api/listener/release", "POST", AppJson.encodeToString(request)))
    }

    // ---- transport and server controls --------------------------------------

    fun play(version: Long): StatePayload =
        executeJson(sendJson("/api/play", "POST", AppJson.encodeToString(IntentEnvelope(IntentRequest(version, "user")))))

    fun pause(version: Long): StatePayload =
        executeJson(sendJson("/api/pause", "POST", AppJson.encodeToString(IntentEnvelope(IntentRequest(version, "user")))))

    fun next(): StatePayload = executeJson(sendJson("/api/next", "POST", "{}"))

    fun previous(): StatePayload = executeJson(sendJson("/api/previous", "POST", "{}"))

    fun seek(positionMs: Long): StatePayload =
        executeJson(sendJson("/api/seek", "POST", AppJson.encodeToString(SeekRequest(positionMs))))

    fun setVolume(volume: Double): StatePayload =
        executeJson(sendJson("/api/volume", "PUT", AppJson.encodeToString(VolumeRequest(volume))))

    fun setRepeat(mode: String): StatePayload =
        executeJson(sendJson("/api/repeat", "PUT", AppJson.encodeToString(RepeatRequest(mode))))

    fun startLifecycle(): LifecycleStatus =
        executeJson(sendJson("/api/lifecycle/start", "POST", "{}"))

    fun stopLifecycle(): LifecycleStatus =
        executeJson(sendJson("/api/lifecycle/stop", "POST", "{}"))

    // ---- temporary Spotify Desktop -----------------------------------------

    /**
     * Explicitly ends the temporary desktop authorization. The desktop cookie
     * is stored in the encrypted jar and sent with the normal session + CSRF.
     */
    fun stopDesktop() {
        executeUnit(sendJson("/api/desktop/stop", "POST", "{}"))
    }

    /** Reads the control service health/version fields without authenticating. */
    fun getHealth(): ServerHealth {
        val request = Request.Builder()
            .url(url("/healthz"))
            .get()
            .header("Origin", origin)
            .header("Accept", "application/json")
            .header("Cache-Control", "no-store")
            .build()
        client.newCall(request).execute().use { resp ->
            val raw = resp.body?.string().orEmpty()
            if (resp.code != 200 && resp.code != 503) {
                throw ApiException(resp.code, "Server health check failed (${resp.code}).")
            }
            val parsed = runCatching { AppJson.decodeFromString<ServerHealth>(raw) }.getOrNull()
                ?: throw ApiException(resp.code, "The server returned an invalid health response.")
            return parsed
        }
    }

    // ---- discovery ----------------------------------------------------------

    fun getHome(): HomeData = executeJson(getJson("/api/home"))

    fun getHistory(offset: Int, limit: Int): HistoryData =
        executeJson(getJson("/api/history?offset=$offset&limit=$limit"))

    fun getRecommendations(): RecommendationsData = executeJson(getJson("/api/recommendations"))

    fun search(query: String): SearchResults {
        val encoded = URLEncoder.encode(query, "UTF-8").replace("+", "%20")
        return executeJson(getJson("/api/search?q=$encoded"))
    }

    fun getLibrary(): LibraryData = executeJson(getJson("/api/library"))

    fun getPlaylist(uri: String, offset: Int, limit: Int): PlaylistTracksResponse {
        val encoded = URLEncoder.encode(uri, "UTF-8").replace("+", "%20")
        return executeJson(getJson("/api/playlist?uri=$encoded&offset=$offset&limit=$limit"))
    }

    fun getArtist(uri: String): ArtistDetailData {
        val encoded = URLEncoder.encode(uri.trim(), "UTF-8").replace("+", "%20")
        return executeJson(getJson("/api/artist?uri=$encoded"))
    }

    fun getAlbum(uri: String, offset: Int, limit: Int): AlbumDetailData {
        val encoded = URLEncoder.encode(uri.trim(), "UTF-8").replace("+", "%20")
        return executeJson(getJson("/api/album?uri=$encoded&offset=$offset&limit=$limit"))
    }

    fun getQueue(): QueueData = executeJson(getJson("/api/queue"))

    fun addToQueue(uri: String) {
        executeUnit(sendJson("/api/queue", "POST", AppJson.encodeToString(UriRequest(uri))))
    }

    fun removeFromQueue(uri: String, queueUid: String? = null) {
        executeUnit(deleteJson("/api/queue", AppJson.encodeToString(QueueRemoveRequest(uri, queueUid))))
    }

    fun playUri(uri: String) {
        executeUnit(sendJson("/api/play-uri", "POST", AppJson.encodeToString(UriRequest(uri))))
    }

    // ---- track favorites ----------------------------------------------------

    private fun executeTrackLiked(request: Request): TrackLikedResponse {
        val raw = executeRaw(request)
        val element = strictJson.decodeFromString(JsonElement.serializer(), raw)
        val obj = element as? JsonObject
            ?: throw SerializationException("track liked response must be an object")
        if (obj.keys != setOf("uri", "liked")) {
            throw SerializationException("track liked response fields did not match the contract")
        }
        val uri = obj["uri"] as? JsonPrimitive
        if (uri == null || !uri.isString) {
            throw SerializationException("track liked uri must be a string")
        }
        val likedValue = obj["liked"] as? JsonPrimitive
        if (likedValue == null || likedValue.isString) {
            throw SerializationException("track liked liked must be a boolean")
        }
        val liked = when (likedValue.content) {
            "true" -> true
            "false" -> false
            else -> throw SerializationException("track liked liked must be a boolean")
        }
        return TrackLikedResponse(uri.content, liked)
    }

    fun getTrackLiked(uri: String): TrackLikedResponse {
        val encoded = URLEncoder.encode(uri, "UTF-8").replace("+", "%20")
        return executeTrackLiked(getJson("/api/track/liked?uri=$encoded"))
    }

    fun setTrackLiked(uri: String, liked: Boolean): TrackLikedResponse =
        executeTrackLiked(
            sendJson(
                "/api/track/liked",
                "POST",
                AppJson.encodeToString(TrackLikedRequest(uri, liked)),
            ),
        )

    // ---- lyrics -------------------------------------------------------------

    fun getLyrics(uri: String): LyricsResponse {
        val encoded = URLEncoder.encode(uri, "UTF-8").replace("+", "%20")
        val raw = executeRaw(getJson("/api/lyrics?uri=$encoded"))
        return parseLyricsResponse(raw, uri)
    }

    // ---- WebRTC signalling --------------------------------------------------

    private fun sanitizeWebRtcError(error: ApiException): ApiException =
        ApiException(
            status = error.status,
            message = "WebRTC request failed",
            retryAfterSeconds = error.retryAfterSeconds,
        )

    private fun executeWebRtcStatus(request: Request): WebRtcStatus {
        val raw = try {
            executeRaw(request)
        } catch (e: ApiException) {
            throw sanitizeWebRtcError(e)
        }
        val obj = try {
            strictJson.decodeFromString(JsonElement.serializer(), raw) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: throw SerializationException("invalid WebRTC status response")
        if (obj.keys != setOf("enabled")) {
            throw SerializationException("invalid WebRTC status response")
        }
        val enabled = obj["enabled"] as? JsonPrimitive
        if (enabled == null || enabled.isString) {
            throw SerializationException("invalid WebRTC status response")
        }
        val value = when (enabled.content) {
            "true" -> true
            "false" -> false
            else -> throw SerializationException("invalid WebRTC status response")
        }
        return WebRtcStatus(value)
    }

    private fun executeWebRtcAnswer(request: Request): WebRtcAnswer {
        val raw = try {
            executeRaw(request)
        } catch (e: ApiException) {
            throw sanitizeWebRtcError(e)
        }
        val obj = try {
            strictJson.decodeFromString(JsonElement.serializer(), raw) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: throw SerializationException("invalid WebRTC answer response")
        if (obj.keys != setOf("type", "sdp")) {
            throw SerializationException("invalid WebRTC answer response")
        }
        val type = obj["type"] as? JsonPrimitive
        val sdp = obj["sdp"] as? JsonPrimitive
        if (type == null || !type.isString || type.content != "answer" ||
            sdp == null || !sdp.isString || sdp.content.isBlank() ||
            sdp.content.length > MAX_WEBRTC_SDP_CHARS
        ) {
            throw SerializationException("invalid WebRTC answer response")
        }
        return WebRtcAnswer(sdp.content)
    }

    fun getWebRtcStatus(): WebRtcStatus =
        executeWebRtcStatus(getJson("/api/webrtc/status"))

    fun postWebRtcOffer(sdp: String): WebRtcAnswer {
        if (sdp.isBlank() || sdp.length > MAX_WEBRTC_SDP_CHARS) {
            throw SerializationException("invalid WebRTC offer")
        }
        return executeWebRtcAnswer(
            sendJson(
                "/api/webrtc/offer",
                "POST",
                AppJson.encodeToString(WebRtcOfferRequest("offer", sdp)),
            ),
        )
    }

    // ---- server-sent events -------------------------------------------------

    /** Opens an authenticated streaming GET /api/events request. */
    fun openEvents(listener: SseListener): SseConnection {
        val request = Request.Builder()
            .url(url("/api/events"))
            .get()
            .header("Origin", origin)
            .header("Accept", "text/event-stream")
            .header("Cache-Control", "no-store")
            .build()
        return openSse(client = sseClient, request = request, onUnauthorized = onUnauthorized, listener = listener)
    }
}

/** Kept separate so the login request can never accidentally share this client. */
fun openSse(
    client: OkHttpClient,
    request: Request,
    onUnauthorized: () -> Unit,
    listener: SseListener,
): SseConnection = SseConnection(client, request, onUnauthorized, listener)

@Suppress("unused")
private fun RequestBody.emptyJson(): RequestBody = "{}".toRequestBody("application/json; charset=utf-8".toMediaType())

private const val MAX_WEBRTC_SDP_CHARS = 1_000_000

@Suppress("unused")
private fun parseHttpUrl(url: String) = url.toHttpUrl()
