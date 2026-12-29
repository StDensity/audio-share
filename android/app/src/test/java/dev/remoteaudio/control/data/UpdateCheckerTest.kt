package dev.remoteaudio.control.data

import dev.remoteaudio.control.InMemoryKeyValueStore
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.TimeUnit

class UpdateCheckerTest {
    private lateinit var server: MockWebServer
    private lateinit var store: InMemoryKeyValueStore
    private var nowMs = 1_000_000_000_000L
    private val client = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        store = InMemoryKeyValueStore()
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun checker(version: String = "1.2.3") = UpdateChecker(
        store = store,
        currentVersion = version,
        apiUrl = server.url("/repos/StDensity/audio-share/releases/latest").toString(),
        now = { nowMs },
        client = client,
    )

    private fun enqueueRelease(tag: String = "v1.2.4") {
        server.enqueue(
            MockResponse().setBody(
                """
                {
                  "tag_name":"$tag",
                  "draft":false,
                  "prerelease":false,
                  "assets":[
                    {"name":"Audio-Share-$tag.apk","browser_download_url":"https://github.com/StDensity/audio-share/releases/download/$tag/Audio-Share-$tag.apk"}
                  ]
                }
                """.trimIndent(),
            ),
        )
    }

    @Test
    fun rejectsMalformedReleaseTagsIncludingDoubleV() {
        assertNull(parseReleaseTag("vv1.2.3"))
        assertNull(parseReleaseTag("v1.2"))
        assertNull(parseReleaseTag("1.2.3"))
        assertNotNull(parseReleaseTag("v1.2.3"))

        enqueueRelease("vv1.2.3")
        val result = checker().check(manual = false).state
        assertEquals("no_release", result.state)
        assertNull(result.latestVersion)
        assertNull(result.apkUrl)
    }

    @Test
    fun comparesAppAndServerIndependentlyAgainstOneTrustedRelease() {
        enqueueRelease("v1.2.4")
        val appOld = checker("1.2.3").check(manual = false, serverVersion = "v1.2.4").state
        assertEquals(1, server.requestCount)
        assertEquals("update_available", appOld.state)
        assertEquals("up_to_date", appOld.serverState)
        assertEquals("v1.2.4", appOld.latestVersion)
        assertEquals(UPDATE_INSTALL_RELEASE_COMPOSE, appOld.serverInstallMethod)
        assertEquals(RELEASE_COMPOSE_COMMAND, appOld.serverUpdateCommand)
        assertEquals(RELEASE_COMPOSE_HINT, appOld.serverUpdateHint)
        assertTrue(appOld.updateAvailable)

        store = InMemoryKeyValueStore()
        enqueueRelease("v1.2.4")
        val serverOld = checker("1.2.4").check(manual = false, serverVersion = "1.2.3").state
        assertEquals(2, server.requestCount)
        assertEquals("up_to_date", serverOld.state)
        assertEquals("update_available", serverOld.serverState)
        assertTrue(serverOld.serverUpdateAvailable)
        assertTrue(serverOld.updateAvailable)

        store = InMemoryKeyValueStore()
        enqueueRelease("v1.2.4")
        val previewApp = checker("1.2.4-preview").check(manual = false, serverVersion = "1.2.3").state
        assertEquals(3, server.requestCount)
        assertEquals("unknown", previewApp.state)
        assertEquals("update_available", previewApp.serverState)
        assertFalse(previewApp.appUpdateAvailable)
        assertTrue(previewApp.updateAvailable)

        store = InMemoryKeyValueStore()
        enqueueRelease("v1.2.4")
        val sourceServer = checker("1.2.3").check(manual = false, serverVersion = "prod").state
        assertEquals(4, server.requestCount)
        assertEquals("update_available", sourceServer.state)
        assertEquals("unknown", sourceServer.serverState)
        assertEquals(UPDATE_INSTALL_SOURCE_CHECKOUT, sourceServer.serverInstallMethod)
        assertEquals(SOURCE_CHECKOUT_COMMAND, sourceServer.serverUpdateCommand)
        assertEquals(SOURCE_CHECKOUT_HINT, sourceServer.serverUpdateHint)
    }

    @Test
    fun offlineServerStillAllowsIndependentAppCheck() {
        enqueueRelease("v1.2.4")
        val state = checker("1.2.3").check(
            manual = false,
            serverVersion = null,
            serverOffline = true,
        ).state
        assertEquals(1, server.requestCount)
        assertEquals("update_available", state.state)
        assertEquals("offline", state.serverState)
        assertTrue(state.updateAvailable)
        assertEquals("v1.2.4", state.latestVersion)
    }

    @Test
    fun developmentAppStillChecksForStableServerAndDoesNotFetchWhenBothUnknown() {
        enqueueRelease("v1.2.4")
        val serverCheck = checker("dev").check(manual = false, serverVersion = "1.2.3").state
        assertEquals(1, server.requestCount)
        assertEquals("unknown", serverCheck.state)
        assertEquals("update_available", serverCheck.serverState)

        store = InMemoryKeyValueStore()
        val unknown = checker("dev").check(manual = true, serverVersion = "prod").state
        assertEquals(1, server.requestCount)
        assertEquals("unknown", unknown.state)
        assertEquals("unknown", unknown.serverState)
        assertNull(unknown.latestVersion)
    }

    @Test
    fun optOutSkipsAutomaticChecksWhileExplicitManualCheckStillWorks() {
        val checker = checker()
        val disabled = checker.setEnabled(false)
        assertFalse(disabled.enabled)
        assertEquals("disabled", disabled.state)
        assertFalse(disabled.updateAvailable)
        val automatic = checker.check(manual = false).state
        assertEquals("disabled", automatic.state)
        assertEquals(0, server.requestCount)

        enqueueRelease("v1.2.4")
        val manual = checker.check(manual = true).state
        assertEquals(1, server.requestCount)
        assertEquals("update_available", manual.state)
        assertFalse(manual.enabled)
        assertTrue(manual.updateAvailable)

        val enabled = checker.setEnabled(true)
        assertTrue(enabled.enabled)
        assertEquals("update_available", enabled.state)
    }

    @Test
    fun automaticCheckIsCachedFor24HoursAndManualRefreshIsThrottledThenForced() {
        val checker = checker()
        enqueueRelease("v1.2.4")
        assertEquals("update_available", checker.check(manual = false).state.state)
        assertEquals(1, server.requestCount)

        nowMs += UPDATE_CACHE_TTL_MS - 1
        checker.check(manual = false)
        assertEquals(1, server.requestCount)

        nowMs += 2
        enqueueRelease("v1.2.5")
        val refreshed = checker.check(manual = false).state
        assertEquals(2, server.requestCount)
        assertEquals("v1.2.5", refreshed.latestVersion)

        nowMs += 5_000
        enqueueRelease("v1.2.5")
        val firstManual = checker.check(manual = true)
        assertFalse(firstManual.throttled)
        assertEquals(3, server.requestCount)

        nowMs += 30_000
        val throttled = checker.check(manual = true)
        assertTrue(throttled.throttled)
        assertEquals(30, throttled.retryAfterSeconds)
        assertEquals(3, server.requestCount)
        assertTrue(throttled.state.notice?.contains("Try again in 30 seconds") == true)

        nowMs += 31_000
        enqueueRelease("v1.2.6")
        val manual = checker.check(manual = true)
        assertFalse(manual.throttled)
        assertEquals(4, server.requestCount)
        assertEquals("v1.2.6", manual.state.latestVersion)

        nowMs += 23L * 60L * 60L * 1000L
        checker.check(manual = false)
        assertEquals(4, server.requestCount)
    }

    @Test
    fun appUpgradeInvalidatesCachedResultsAndTimestamp() {
        val oldApp = checker("1.2.3")
        enqueueRelease("v1.2.4")
        assertEquals("update_available", oldApp.check(manual = false).state.state)
        assertEquals(1, server.requestCount)
        assertTrue(oldApp.cacheFresh())

        val upgradedApp = checker("1.2.4")
        val initial = upgradedApp.initialState()
        assertEquals("idle", initial.state)
        assertNull(initial.latestVersion)
        assertFalse(upgradedApp.cacheFresh())
        assertNull(store.getString("update_check_cache_v1"))

        enqueueRelease("v1.2.4")
        val checked = upgradedApp.check(manual = false).state
        assertEquals(2, server.requestCount)
        assertEquals("up_to_date", checked.state)
        assertEquals("v1.2.4", checked.latestVersion)
    }

    @Test
    fun cachesFailuresAndRejectsUntrustedCachedUrls() {
        server.enqueue(MockResponse().setResponseCode(500).setBody("upstream secret body"))
        val checker = checker()
        val failed = checker.check(manual = false).state
        assertEquals("error", failed.state)
        assertFalse(failed.updateAvailable)
        assertFalse(failed.error?.contains("upstream secret body") == true)
        checker.check(manual = false)
        assertEquals(1, server.requestCount)

        store.putString(
            "update_check_cache_v1",
            """
            {"enabled":true,"state":"update_available","currentVersion":"1.2.3","latestVersion":"v1.2.4",
             "releaseUrl":"https://evil.example/releases/tag/v1.2.4",
             "apkName":"Audio-Share-v1.2.4.apk",
             "apkUrl":"https://evil.example/Audio-Share-v1.2.4.apk",
             "checkedAt":1000,"releaseState":"found"}
            """.trimIndent(),
        )
        val sanitized = checker.initialState()
        assertEquals("update_available", sanitized.state)
        assertEquals("v1.2.4", sanitized.latestVersion)
        assertNull(sanitized.releaseUrl)
        assertNull(sanitized.apkUrl)
        assertNull(sanitized.apkName)
    }

    @Test
    fun serverGuidanceMatchesControlUpdatesGo() {
        for (version in listOf("v1.2.3", "1.2.3", " v1.2.3 ")) {
            val guidance = updateInstallGuidance(version)
            assertEquals(UPDATE_INSTALL_RELEASE_COMPOSE, guidance.method)
            assertEquals("docker compose up -d --pull always", guidance.command)
            assertEquals(
                "Run this in the folder that contains your release Compose file. It pulls the latest images and keeps your existing data volumes.",
                guidance.hint,
            )
        }
        for (version in listOf("dev", "prod", "v1.2.3-preview", "1.2", "", null)) {
            val guidance = updateInstallGuidance(version)
            assertEquals(UPDATE_INSTALL_SOURCE_CHECKOUT, guidance.method)
            assertEquals("git pull && docker compose up -d --build", guidance.command)
            assertEquals(
                "This build does not report a stable release version. In a source checkout, pull the latest source and rebuild the local images.",
                guidance.hint,
            )
        }
    }
}
