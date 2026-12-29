package dev.remoteaudio.control.data

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.nio.charset.StandardCharsets
import java.util.concurrent.TimeUnit

enum class AppUpdateState {
    Unknown,
    NoRelease,
    UpdateAvailable,
    UpToDate,
    Error,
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

/**
 * Reads only the public latest-release metadata. It never uses the configured
 * server client or sends server credentials, cookies, or account information.
 */
class GitHubReleaseChecker(
    private val client: OkHttpClient = defaultClient,
    private val latestReleaseUrl: String = LATEST_RELEASE_URL,
) {
    fun check(currentVersion: String, checkedAtMs: Long = System.currentTimeMillis()): AppUpdateStatus {
        val current = parseVersion(currentVersion)
            ?: return AppUpdateStatus(AppUpdateState.Unknown, currentVersion, checkedAtMs = checkedAtMs)

        return try {
            val request = Request.Builder()
                .url(latestReleaseUrl)
                .header("Accept", "application/vnd.github+json")
                .header("X-GitHub-Api-Version", "2022-11-28")
                .header("User-Agent", "remote-audio-android-update-checker")
                .get()
                .build()
            client.newCall(request).execute().use { response ->
                when {
                    response.code == 404 ->
                        AppUpdateStatus(AppUpdateState.NoRelease, currentVersion, checkedAtMs = checkedAtMs)
                    response.code != 200 ->
                        AppUpdateStatus(
                            AppUpdateState.Error,
                            currentVersion,
                            checkedAtMs = checkedAtMs,
                            error = "GitHub returned HTTP ${response.code}.",
                        )
                    else -> {
                        val body = response.body
                            ?: return AppUpdateStatus(
                                AppUpdateState.Error,
                                currentVersion,
                                checkedAtMs = checkedAtMs,
                                error = "GitHub returned an empty update response.",
                            )
                        val bytes = readBounded(body.byteStream(), MAX_RESPONSE_BYTES)
                            ?: return AppUpdateStatus(
                                AppUpdateState.Error,
                                currentVersion,
                                checkedAtMs = checkedAtMs,
                                error = "GitHub returned an oversized update response.",
                            )
                        parseRelease(
                            currentVersion,
                            current,
                            String(bytes, StandardCharsets.UTF_8),
                            checkedAtMs,
                        )
                    }
                }
            }
        } catch (_: IOException) {
            AppUpdateStatus(
                AppUpdateState.Error,
                currentVersion,
                checkedAtMs = checkedAtMs,
                error = "Could not reach GitHub.",
            )
        } catch (_: IllegalArgumentException) {
            AppUpdateStatus(
                AppUpdateState.Error,
                currentVersion,
                checkedAtMs = checkedAtMs,
                error = "GitHub returned an invalid update response.",
            )
        }
    }

    private fun parseRelease(
        currentVersion: String,
        current: VersionParts,
        body: String,
        checkedAtMs: Long,
    ): AppUpdateStatus {
        val root = Json.parseToJsonElement(body).jsonObject
        val tag = root["tag_name"]?.jsonPrimitive?.contentOrNull()?.trim().orEmpty()
        val latest = parseReleaseTag(tag)
            ?: return AppUpdateStatus(AppUpdateState.NoRelease, currentVersion, checkedAtMs = checkedAtMs)
        val draft = root["draft"]?.jsonPrimitive?.booleanOrNull == true
        val prerelease = root["prerelease"]?.jsonPrimitive?.booleanOrNull == true
        if (draft || prerelease) {
            return AppUpdateStatus(AppUpdateState.NoRelease, currentVersion, checkedAtMs = checkedAtMs)
        }

        val releaseUrl = "$RELEASES_URL/tag/$tag"
        val expectedApkName = "Audio-Share-$tag.apk"
        val expectedApkUrl = "$RELEASES_URL/download/$tag/$expectedApkName"
        val apkUrl = root["assets"]
            ?.jsonArray
            ?.firstNotNullOfOrNull { element ->
                val asset = element.jsonObject
                val name = asset["name"]?.jsonPrimitive?.contentOrNull()
                val url = asset["browser_download_url"]?.jsonPrimitive?.contentOrNull()
                expectedApkUrl.takeIf { name == expectedApkName && url == expectedApkUrl }
            }
        return AppUpdateStatus(
            state = if (compareVersions(latest, current) > 0) {
                AppUpdateState.UpdateAvailable
            } else {
                AppUpdateState.UpToDate
            },
            currentVersion = currentVersion,
            latestVersion = tag,
            releaseUrl = releaseUrl,
            apkUrl = apkUrl,
            checkedAtMs = checkedAtMs,
        )
    }

    private fun parseVersion(raw: String): VersionParts? {
        val match = STABLE_VERSION.matchEntire(raw.trim()) ?: return null
        return VersionParts(
            match.groupValues[1].toLongOrNull() ?: return null,
            match.groupValues[2].toLongOrNull() ?: return null,
            match.groupValues[3].toLongOrNull() ?: return null,
        )
    }

    private fun parseReleaseTag(raw: String): VersionParts? {
        val match = RELEASE_TAG.matchEntire(raw) ?: return null
        return VersionParts(
            match.groupValues[1].toLongOrNull() ?: return null,
            match.groupValues[2].toLongOrNull() ?: return null,
            match.groupValues[3].toLongOrNull() ?: return null,
        )
    }

    private fun compareVersions(left: VersionParts, right: VersionParts): Int {
        if (left.major != right.major) return left.major.compareTo(right.major)
        if (left.minor != right.minor) return left.minor.compareTo(right.minor)
        return left.patch.compareTo(right.patch)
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

    private data class VersionParts(val major: Long, val minor: Long, val patch: Long)

    private companion object {
        const val LATEST_RELEASE_URL = "https://api.github.com/repos/StDensity/audio-share/releases/latest"
        const val RELEASES_URL = "https://github.com/StDensity/audio-share/releases"
        const val MAX_RESPONSE_BYTES = 512 * 1024
        val STABLE_VERSION = Regex("""^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$""")
        val RELEASE_TAG = Regex("""^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$""")
        val defaultClient = OkHttpClient.Builder()
            .callTimeout(8, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .build()
    }
}

private fun kotlinx.serialization.json.JsonPrimitive.contentOrNull(): String? =
    runCatching { content }.getOrNull()
