package dev.remoteaudio.control.data

import kotlinx.coroutines.CancellationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InterruptedIOException
import java.nio.charset.StandardCharsets
import java.util.concurrent.TimeUnit

const val GITHUB_LATEST_RELEASE_URL =
    "https://api.github.com/repos/StDensity/audio-share/releases/latest"
const val RELEASE_NOTES_BASE = "https://github.com/StDensity/audio-share/releases/tag"
const val RELEASE_DOWNLOAD_BASE = "https://github.com/StDensity/audio-share/releases/download"
const val UPDATE_CACHE_TTL_MS = 24L * 60L * 60L * 1000L
const val UPDATE_MANUAL_THROTTLE_MS = 60_000L
const val UPDATE_MAX_RESPONSE_BYTES = 512 * 1024
const val UPDATE_USER_AGENT = "remote-audio-android-update-checker"
const val GITHUB_API_VERSION = "2022-11-28"

const val UPDATE_INSTALL_RELEASE_COMPOSE = "release-compose"
const val UPDATE_INSTALL_SOURCE_CHECKOUT = "source-checkout"
const val RELEASE_COMPOSE_COMMAND = "docker compose up -d --pull always"
const val SOURCE_CHECKOUT_COMMAND = "git pull && docker compose up -d --build"
const val RELEASE_COMPOSE_HINT =
    "Run this in the folder that contains your release Compose file. It pulls the latest images and keeps your existing data volumes."
const val SOURCE_CHECKOUT_HINT =
    "This build does not report a stable release version. In a source checkout, pull the latest source and rebuild the local images."

private val STABLE_VERSION = Regex("""^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$""")
private val RELEASE_TAG = Regex("""^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$""")
private val TRUSTED_RELEASE_URL_REGEX =
    Regex("""^https://github\.com/StDensity/audio-share/releases/(?:tag|download)/[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)?$""")

private const val KEY_UPDATE_OPT_OUT = "update_checks_opt_out"
private const val KEY_UPDATE_CACHE = "update_check_cache_v1"
private const val KEY_UPDATE_LAST_MANUAL = "update_last_manual_at"

enum class AppUpdateState {
    Unknown,
    NoRelease,
    UpdateAvailable,
    UpToDate,
    Error,
    Idle,
    Disabled,
}

data class AppUpdateStatus(
    val state: AppUpdateState,
    val currentVersion: String,
    val latestVersion: String? = null,
    val releaseUrl: String? = null,
    val apkUrl: String? = null,
    val checkedAtMs: Long = 0L,
    val error: String? = null,
)

data class StableVersion(val major: Long, val minor: Long, val patch: Long)

enum class ReleaseFetchState { Found, NoRelease, Error }

data class ReleaseFetchResult(
    val state: ReleaseFetchState,
    val latestVersion: String? = null,
    val releaseUrl: String? = null,
    val apkName: String? = null,
    val apkUrl: String? = null,
    val checkedAtMs: Long = 0L,
    val error: String? = null,
)

fun parseCurrentVersion(raw: String): StableVersion? {
    val match = STABLE_VERSION.matchEntire(raw.trim()) ?: return null
    return parseVersionMatch(match)
}

fun parseReleaseTag(raw: String): StableVersion? {
    val match = RELEASE_TAG.matchEntire(raw.trim()) ?: return null
    return parseVersionMatch(match)
}

private fun parseVersionMatch(match: MatchResult): StableVersion? {
    return StableVersion(
        match.groupValues[1].toLongOrNull() ?: return null,
        match.groupValues[2].toLongOrNull() ?: return null,
        match.groupValues[3].toLongOrNull() ?: return null,
    )
}

fun compareStableVersions(a: StableVersion, b: StableVersion): Int =
    compareValuesBy(a, b, { it.major }, { it.minor }, { it.patch })

fun expectedApkName(tag: String): String = "Audio-Share-$tag.apk"

fun expectedReleaseNotesUrl(tag: String): String = "$RELEASE_NOTES_BASE/$tag"

fun expectedApkUrl(tag: String): String =
    "$RELEASE_DOWNLOAD_BASE/$tag/${expectedApkName(tag)}"

fun isTrustedReleaseUrl(url: String?): Boolean =
    url != null && TRUSTED_RELEASE_URL_REGEX.matches(url)

data class UpdateInstallGuidance(
    val method: String,
    val command: String,
    val hint: String,
)

/**
 * Mirrors internal/control/updates.go updateInstallGuidance:
 * stable server release builds use the release Compose command, every other
 * build (dev/prod/preview/source) uses the source checkout command.
 */
fun updateInstallGuidance(currentVersion: String?): UpdateInstallGuidance {
    return if (parseCurrentVersion(currentVersion.orEmpty()) != null) {
        UpdateInstallGuidance(
            method = UPDATE_INSTALL_RELEASE_COMPOSE,
            command = RELEASE_COMPOSE_COMMAND,
            hint = RELEASE_COMPOSE_HINT,
        )
    } else {
        UpdateInstallGuidance(
            method = UPDATE_INSTALL_SOURCE_CHECKOUT,
            command = SOURCE_CHECKOUT_COMMAND,
            hint = SOURCE_CHECKOUT_HINT,
        )
    }
}

fun updateInstallMethodLabel(method: String?): String =
    if (method == UPDATE_INSTALL_SOURCE_CHECKOUT) "Source checkout" else "Release Compose"

fun updateVersionLabel(version: String?): String? {
    val trimmed = version?.trim().orEmpty()
    if (trimmed.isEmpty()) return null
    if (trimmed.startsWith("v")) return trimmed
    if (Regex("""^\d+\.\d+\.\d+(?:[-+].*)?$""").matches(trimmed)) return "v$trimmed"
    return trimmed
}

/**
 * Android update check state owned by ControlController. [state] describes the
 * Android app and [serverState] describes the connected server, both compared
 * against the same trusted latest GitHub release.
 */
@Serializable
data class UpdateCheckState(
    val enabled: Boolean = true,
    val state: String = "idle",
    val currentVersion: String = "",
    val latestVersion: String? = null,
    val releaseUrl: String? = null,
    val apkName: String? = null,
    val apkUrl: String? = null,
    val checkedAt: Long? = null,
    val error: String? = null,
    val busy: Boolean = false,
    val notice: String? = null,
    val releaseState: String = "idle",
    val serverVersion: String? = null,
    val serverState: String = "unknown",
    val serverError: String? = null,
    val serverInstallMethod: String? = null,
    val serverUpdateCommand: String? = null,
    val serverUpdateHint: String? = null,
)

val UpdateCheckState.updateAvailable: Boolean
    get() = state == "update_available" || serverState == "update_available"

val UpdateCheckState.appUpdateAvailable: Boolean
    get() = state == "update_available"

val UpdateCheckState.serverUpdateAvailable: Boolean
    get() = serverState == "update_available"

data class UpdateCheckResult(
    val state: UpdateCheckState,
    val throttled: Boolean = false,
    val retryAfterSeconds: Int = 0,
)

fun updateStatusSummary(update: UpdateCheckState): String {
    if (update.busy) return "Checking GitHub for updates\u2026"
    return when (update.state) {
        "disabled" -> "Automatic update checks are turned off."
        "unknown" -> "This build does not report a stable release version, so update checks are unavailable."
        "update_available" ->
            "Update available: ${updateVersionLabel(update.latestVersion) ?: "new release"}."
        "up_to_date" ->
            update.latestVersion?.let { "App is up to date (${updateVersionLabel(it)})." }
                ?: "App is up to date."
        "no_release" -> "No published release was found on GitHub."
        "error" -> update.error?.takeIf { it.isNotBlank() } ?: "Could not check for updates."
        "idle" -> "Not checked yet."
        else -> "Update status is not available."
    }
}

fun serverUpdateStatusSummary(
    update: UpdateCheckState,
    healthBusy: Boolean = false,
    healthError: String? = null,
): String {
    if (healthError != null && update.serverState == "offline") {
        return "Server is offline or unreachable."
    }
    if (healthBusy && update.serverVersion == null) return "Checking server version\u2026"
    return when (update.serverState) {
        "offline" -> "Server is offline or unreachable."
        "unknown" -> if (update.serverVersion == null) {
            "Run a connection check to read the server version."
        } else {
            "This server build does not report a stable release version, so update checks are unavailable."
        }
        "update_available" ->
            "Server update available: ${updateVersionLabel(update.latestVersion) ?: "new release"}."
        "up_to_date" ->
            update.latestVersion?.let { "Server is up to date (${updateVersionLabel(it)})." }
                ?: "Server is up to date."
        "no_release" -> "No published release was found on GitHub."
        "error" -> update.serverError?.takeIf { it.isNotBlank() }
            ?: "Could not check the server update status."
        else -> "Server update status is not available."
    }
}

fun defaultUpdateHttpClient(): OkHttpClient = OkHttpClient.Builder()
    .followRedirects(false)
    .followSslRedirects(false)
    .connectTimeout(5, TimeUnit.SECONDS)
    .readTimeout(8, TimeUnit.SECONDS)
    .callTimeout(8, TimeUnit.SECONDS)
    .retryOnConnectionFailure(false)
    .build()

/**
 * Reads only the public latest-release metadata. It never uses the configured
 * server client or sends server credentials, cookies, or account information.
 */
class GitHubReleaseChecker(
    private val client: OkHttpClient = defaultUpdateHttpClient(),
    private val latestReleaseUrl: String = GITHUB_LATEST_RELEASE_URL,
) {
    fun check(currentVersion: String, checkedAtMs: Long = System.currentTimeMillis()): AppUpdateStatus {
        val current = parseCurrentVersion(currentVersion)
            ?: return AppUpdateStatus(AppUpdateState.Unknown, currentVersion, checkedAtMs = checkedAtMs)
        val fetched = fetchLatest(checkedAtMs)
        return when (fetched.state) {
            ReleaseFetchState.Found -> {
                val latest = parseReleaseTag(fetched.latestVersion.orEmpty())
                if (latest == null) {
                    AppUpdateStatus(
                        AppUpdateState.NoRelease,
                        currentVersion,
                        checkedAtMs = fetched.checkedAtMs,
                    )
                } else {
                    AppUpdateStatus(
                        state = if (compareStableVersions(latest, current) > 0) {
                            AppUpdateState.UpdateAvailable
                        } else {
                            AppUpdateState.UpToDate
                        },
                        currentVersion = currentVersion,
                        latestVersion = fetched.latestVersion,
                        releaseUrl = fetched.releaseUrl,
                        apkUrl = fetched.apkUrl,
                        checkedAtMs = fetched.checkedAtMs,
                    )
                }
            }
            ReleaseFetchState.NoRelease -> AppUpdateStatus(
                AppUpdateState.NoRelease,
                currentVersion,
                checkedAtMs = fetched.checkedAtMs,
            )
            ReleaseFetchState.Error -> AppUpdateStatus(
                AppUpdateState.Error,
                currentVersion,
                checkedAtMs = fetched.checkedAtMs,
                error = fetched.error,
            )
        }
    }

    fun fetchLatest(checkedAtMs: Long = System.currentTimeMillis()): ReleaseFetchResult {
        return try {
            val request = Request.Builder()
                .url(latestReleaseUrl)
                .header("Accept", "application/vnd.github+json")
                .header("X-GitHub-Api-Version", GITHUB_API_VERSION)
                .header("User-Agent", UPDATE_USER_AGENT)
                .get()
                .build()
            client.newCall(request).execute().use { response ->
                when {
                    response.code == 404 ->
                        ReleaseFetchResult(ReleaseFetchState.NoRelease, checkedAtMs = checkedAtMs)
                    response.code != 200 ->
                        ReleaseFetchResult(
                            ReleaseFetchState.Error,
                            checkedAtMs = checkedAtMs,
                            error = "GitHub returned HTTP ${response.code}.",
                        )
                    else -> {
                        val body = response.body
                            ?: return ReleaseFetchResult(
                                ReleaseFetchState.Error,
                                checkedAtMs = checkedAtMs,
                                error = "GitHub returned an empty update response.",
                            )
                        val bytes = readBounded(body.byteStream(), UPDATE_MAX_RESPONSE_BYTES)
                            ?: return ReleaseFetchResult(
                                ReleaseFetchState.Error,
                                checkedAtMs = checkedAtMs,
                                error = "GitHub returned an oversized update response.",
                            )
                        parseRelease(
                            String(bytes, StandardCharsets.UTF_8),
                            checkedAtMs,
                        )
                    }
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: InterruptedIOException) {
            ReleaseFetchResult(
                ReleaseFetchState.Error,
                checkedAtMs = checkedAtMs,
                error = "Update check timed out.",
            )
        } catch (_: IOException) {
            ReleaseFetchResult(
                ReleaseFetchState.Error,
                checkedAtMs = checkedAtMs,
                error = "Could not reach GitHub.",
            )
        } catch (_: Exception) {
            ReleaseFetchResult(
                ReleaseFetchState.Error,
                checkedAtMs = checkedAtMs,
                error = "GitHub returned an invalid update response.",
            )
        }
    }

    private fun parseRelease(body: String, checkedAtMs: Long): ReleaseFetchResult {
        val root = Json.parseToJsonElement(body).jsonObject
        val tag = root["tag_name"]?.jsonPrimitive?.contentOrNull()?.trim().orEmpty()
        val latest = parseReleaseTag(tag)
            ?: return ReleaseFetchResult(ReleaseFetchState.NoRelease, checkedAtMs = checkedAtMs)
        val draft = root["draft"]?.jsonPrimitive?.booleanOrNull == true
        val prerelease = root["prerelease"]?.jsonPrimitive?.booleanOrNull == true
        if (draft || prerelease) {
            return ReleaseFetchResult(ReleaseFetchState.NoRelease, checkedAtMs = checkedAtMs)
        }

        val releaseUrl = expectedReleaseNotesUrl(tag)
        val expectedName = expectedApkName(tag)
        val expectedUrl = expectedApkUrl(tag)
        val apkUrl = root["assets"]
            ?.jsonArray
            ?.firstNotNullOfOrNull { element ->
                val asset = element.jsonObject
                val name = asset["name"]?.jsonPrimitive?.contentOrNull()
                val url = asset["browser_download_url"]?.jsonPrimitive?.contentOrNull()
                expectedUrl.takeIf { name == expectedName && url == expectedUrl }
            }
        return ReleaseFetchResult(
            state = ReleaseFetchState.Found,
            latestVersion = tag,
            releaseUrl = releaseUrl,
            apkName = apkUrl?.let { expectedName },
            apkUrl = apkUrl,
            checkedAtMs = checkedAtMs,
        )
    }

    private fun readBounded(input: java.io.InputStream, maxBytes: Int): ByteArray? {
        input.use { stream ->
            val output = ByteArrayOutputStream()
            val buffer = ByteArray(8192)
            var total = 0
            while (true) {
                val count = stream.read(buffer)
                if (count < 0) break
                total += count
                if (total > maxBytes) return null
                output.write(buffer, 0, count)
            }
            return output.toByteArray()
        }
    }
}

/**
 * Persistence-aware update checker used by ControlController. It owns the
 * opt-out preference, 24-hour automatic cache, one-minute manual throttle and
 * app-version cache invalidation, and computes app and server comparisons
 * against one trusted release.
 */
class UpdateChecker(
    private val store: KeyValueStore,
    private val currentVersion: String,
    private val apiUrl: String = GITHUB_LATEST_RELEASE_URL,
    private val now: () -> Long = System::currentTimeMillis,
    private val client: OkHttpClient = defaultUpdateHttpClient(),
) {
    private val releaseChecker = GitHubReleaseChecker(client, apiUrl)

    fun isEnabled(): Boolean = store.getString(KEY_UPDATE_OPT_OUT) != "1"

    fun initialState(
        serverVersion: String? = null,
        serverOffline: Boolean = false,
    ): UpdateCheckState {
        val enabled = isEnabled()
        val cached = readCache()
        if (!enabled) {
            val base = cached ?: UpdateCheckState(currentVersion = currentVersion)
            val disabled = base.copy(
                enabled = false,
                state = "disabled",
                currentVersion = currentVersion,
                latestVersion = null,
                releaseUrl = null,
                apkName = null,
                apkUrl = null,
                error = null,
                busy = false,
                notice = null,
                releaseState = "idle",
            )
            return withServerContext(disabled, serverVersion, serverOffline)
        }
        val base = cached ?: UpdateCheckState(
            currentVersion = currentVersion,
            state = if (parseCurrentVersion(currentVersion) != null) "idle" else "unknown",
        )
        return withServerContext(
            sanitizeState(base).copy(
                enabled = true,
                currentVersion = currentVersion,
                busy = false,
                notice = null,
            ),
            serverVersion,
            serverOffline,
        )
    }

    fun setEnabled(
        enabled: Boolean,
        serverVersion: String? = null,
        serverOffline: Boolean = false,
    ): UpdateCheckState {
        store.putString(KEY_UPDATE_OPT_OUT, if (enabled) "0" else "1")
        return initialState(serverVersion, serverOffline)
    }

    fun cacheFresh(nowMs: Long = now()): Boolean {
        val cached = readCache() ?: return false
        val checkedAt = cached.checkedAt ?: return false
        val elapsed = nowMs - checkedAt
        return elapsed >= 0 && elapsed < UPDATE_CACHE_TTL_MS
    }

    fun lastManualAt(): Long = store.getString(KEY_UPDATE_LAST_MANUAL)?.toLongOrNull() ?: 0L

    fun check(
        manual: Boolean,
        serverVersion: String? = null,
        serverOffline: Boolean = false,
    ): UpdateCheckResult {
        val nowMs = now()
        if (!manual && !isEnabled()) {
            return UpdateCheckResult(initialState(serverVersion, serverOffline))
        }
        val cached = readCache()
        if (!manual && cached != null && cached.checkedAt != null) {
            val elapsed = nowMs - cached.checkedAt
            if (elapsed >= 0 && elapsed < UPDATE_CACHE_TTL_MS) {
                return UpdateCheckResult(
                    withServerContext(
                        cached.copy(
                            enabled = isEnabled(),
                            currentVersion = currentVersion,
                            busy = false,
                            notice = null,
                        ),
                        serverVersion,
                        serverOffline,
                    ),
                )
            }
        }
        val current = parseCurrentVersion(currentVersion)
        val server = parseCurrentVersion(serverVersion.orEmpty())
        if (current == null && server == null) {
            val state = UpdateCheckState(
                enabled = isEnabled(),
                state = "unknown",
                currentVersion = currentVersion,
                releaseState = "idle",
            )
            return UpdateCheckResult(withServerContext(state, serverVersion, serverOffline))
        }
        if (manual) {
            val last = lastManualAt()
            if (last > 0 && nowMs >= last && nowMs - last < UPDATE_MANUAL_THROTTLE_MS) {
                val remainingMs = UPDATE_MANUAL_THROTTLE_MS - (nowMs - last)
                val retrySeconds = ((remainingMs + 999) / 1000).coerceAtLeast(1).toInt()
                val fallback = cached?.let { sanitizeState(it) } ?: UpdateCheckState(
                    enabled = isEnabled(),
                    state = "error",
                    currentVersion = currentVersion,
                    error = "Update check was requested recently. Try again shortly.",
                )
                val withServer = withServerContext(
                    fallback.copy(
                        enabled = isEnabled(),
                        currentVersion = currentVersion,
                        busy = false,
                    ),
                    serverVersion,
                    serverOffline,
                )
                return UpdateCheckResult(
                    state = withServer.copy(
                        notice = "Update check was run recently. Try again in $retrySeconds seconds.",
                    ),
                    throttled = true,
                    retryAfterSeconds = retrySeconds,
                )
            }
            store.putString(KEY_UPDATE_LAST_MANUAL, nowMs.toString())
        }
        val fetched = releaseChecker.fetchLatest(nowMs)
        val result = withServerContext(
            stateFromRelease(fetched, current, nowMs),
            serverVersion,
            serverOffline,
        )
        store.putString(
            KEY_UPDATE_CACHE,
            AppJson.encodeToString(
                UpdateCheckState.serializer(),
                result.copy(enabled = true, busy = false, notice = null),
            ),
        )
        return UpdateCheckResult(result.copy(enabled = isEnabled()))
    }

    private fun stateFromRelease(
        fetched: ReleaseFetchResult,
        current: StableVersion?,
        nowMs: Long,
    ): UpdateCheckState {
        val releaseState = when (fetched.state) {
            ReleaseFetchState.Found -> "found"
            ReleaseFetchState.NoRelease -> "no_release"
            ReleaseFetchState.Error -> "error"
        }
        val appState = when (fetched.state) {
            ReleaseFetchState.Found -> {
                val latest = fetched.latestVersion?.let(::parseReleaseTag)
                when {
                    latest == null -> "error"
                    current == null -> "unknown"
                    compareStableVersions(latest, current) > 0 -> "update_available"
                    else -> "up_to_date"
                }
            }
            ReleaseFetchState.NoRelease -> "no_release"
            ReleaseFetchState.Error -> "error"
        }
        return UpdateCheckState(
            enabled = isEnabled(),
            state = appState,
            currentVersion = currentVersion,
            latestVersion = fetched.latestVersion,
            releaseUrl = fetched.releaseUrl,
            apkName = fetched.apkName,
            apkUrl = fetched.apkUrl,
            checkedAt = nowMs,
            error = fetched.error ?: if (appState == "error" && fetched.state == ReleaseFetchState.Found) {
                "Update service returned an invalid release version."
            } else {
                null
            },
            releaseState = releaseState,
        )
    }

    private fun readCache(): UpdateCheckState? {
        val raw = store.getString(KEY_UPDATE_CACHE) ?: return null
        val parsed = runCatching {
            AppJson.decodeFromString(UpdateCheckState.serializer(), raw)
        }.getOrNull()
        if (parsed == null) {
            store.remove(KEY_UPDATE_CACHE)
            return null
        }
        if (parsed.currentVersion != currentVersion) {
            // An app upgrade invalidates the cached comparison and timestamp.
            store.remove(KEY_UPDATE_CACHE)
            return null
        }
        return sanitizeState(parsed)
    }

    private fun sanitizeState(state: UpdateCheckState): UpdateCheckState {
        var next = state.copy(
            enabled = isEnabled(),
            currentVersion = currentVersion,
            busy = false,
            notice = null,
        )
        val tag = next.latestVersion?.takeIf { parseReleaseTag(it) != null }
        if (tag == null) {
            val wasAvailable = next.state == "update_available"
            next = next.copy(
                latestVersion = null,
                releaseUrl = null,
                apkName = null,
                apkUrl = null,
                releaseState = when {
                    next.releaseState == "error" -> "error"
                    next.releaseState == "no_release" -> "no_release"
                    next.checkedAt != null && next.error == null -> "no_release"
                    else -> "idle"
                },
            )
            if (wasAvailable) {
                next = next.copy(
                    state = "error",
                    error = "Update service returned an invalid release version.",
                )
            }
            return next
        }
        val expectedRelease = expectedReleaseNotesUrl(tag)
        next = next.copy(
            latestVersion = tag,
            releaseUrl = if (next.releaseUrl == expectedRelease) expectedRelease else null,
        )
        val name = expectedApkName(tag)
        val url = expectedApkUrl(tag)
        next = if (next.apkName == name && next.apkUrl == url) {
            next.copy(apkName = name, apkUrl = url)
        } else {
            next.copy(apkName = null, apkUrl = null)
        }
        if (next.releaseState != "found" && next.state != "error") {
            next = next.copy(releaseState = "found")
        }
        return next
    }
}

/**
 * Recomputes the connected server comparison and install guidance against the
 * release already recorded in [state]. This never performs network I/O, so an
 * offline server only affects the server fields and never blocks the app check.
 */
fun withServerContext(
    state: UpdateCheckState,
    serverVersion: String?,
    serverOffline: Boolean,
): UpdateCheckState {
    val normalizedVersion = serverVersion?.trim()?.takeIf { it.isNotEmpty() }
    val guidance = updateInstallGuidance(normalizedVersion)
    val serverState: String
    val serverError: String?
    when {
        serverOffline -> {
            serverState = "offline"
            serverError = "Server is offline or unreachable."
        }
        state.releaseState == "error" -> {
            serverState = "error"
            serverError = state.error ?: "Could not check for updates."
        }
        state.releaseState == "no_release" -> {
            serverState = "no_release"
            serverError = null
        }
        state.releaseState == "found" -> {
            val latest = state.latestVersion?.let(::parseReleaseTag)
            val server = parseCurrentVersion(normalizedVersion.orEmpty())
            when {
                latest == null -> {
                    serverState = "error"
                    serverError = "Update service returned an invalid release version."
                }
                server == null -> {
                    serverState = "unknown"
                    serverError = null
                }
                compareStableVersions(latest, server) > 0 -> {
                    serverState = "update_available"
                    serverError = null
                }
                else -> {
                    serverState = "up_to_date"
                    serverError = null
                }
            }
        }
        else -> {
            serverState = "unknown"
            serverError = null
        }
    }
    return state.copy(
        serverVersion = normalizedVersion,
        serverState = serverState,
        serverError = serverError,
        serverInstallMethod = guidance.method,
        serverUpdateCommand = guidance.command,
        serverUpdateHint = guidance.hint,
    )
}

private fun kotlinx.serialization.json.JsonPrimitive.contentOrNull(): String? =
    runCatching { content }.getOrNull()
