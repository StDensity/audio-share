package dev.remoteaudio.control.data

import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test

class ReleaseUpdatesTest {
    private lateinit var server: MockWebServer
    private lateinit var checker: GitHubReleaseChecker

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        checker = GitHubReleaseChecker(
            client = OkHttpClient.Builder().followRedirects(false).build(),
            latestReleaseUrl = server.url("/repos/StDensity/audio-share/releases/latest").toString(),
        )
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun reportsNewStableReleaseAndOnlyCanonicalApkAsset() {
        server.enqueue(
            MockResponse().setBody(
                """
                {
                  "tag_name":"v1.0.0",
                  "draft":false,
                  "prerelease":false,
                  "assets":[
                    {"name":"Audio-Share-v1.0.0.apk","browser_download_url":"https://github.com/StDensity/audio-share/releases/download/v1.0.0/Audio-Share-v1.0.0.apk"}
                  ]
                }
                """.trimIndent(),
            ),
        )

        val result = checker.check("0.5.10", checkedAtMs = 1234L)

        assertEquals(AppUpdateState.UpdateAvailable, result.state)
        assertEquals("v1.0.0", result.latestVersion)
        assertEquals("https://github.com/StDensity/audio-share/releases/tag/v1.0.0", result.releaseUrl)
        assertEquals(
            "https://github.com/StDensity/audio-share/releases/download/v1.0.0/Audio-Share-v1.0.0.apk",
            result.apkUrl,
        )
        assertEquals(1234L, result.checkedAtMs)
        val request = server.takeRequest()
        assertEquals("GET", request.method)
        assertEquals("application/vnd.github+json", request.getHeader("Accept"))
        assertEquals("remote-audio-android-update-checker", request.getHeader("User-Agent"))
        assertNull(request.getHeader("Authorization"))
        assertNull(request.getHeader("Cookie"))
    }

    @Test
    fun comparesNumericVersionsAndIgnoresUntrustedAssetUrls() {
        server.enqueue(
            MockResponse().setBody(
                """
                {
                  "tag_name":"v1.2.10",
                  "draft":false,
                  "prerelease":false,
                  "assets":[
                    {"name":"Audio-Share-v1.2.10.apk","browser_download_url":"https://evil.example/Audio-Share-v1.2.10.apk"}
                  ]
                }
                """.trimIndent(),
            ),
        )

        val result = checker.check("v1.2.9")

        assertEquals(AppUpdateState.UpdateAvailable, result.state)
        assertNull(result.apkUrl)
    }

    @Test
    fun treatsNotFoundAsNoReleaseAndDoesNotRequestForDevBuilds() {
        server.enqueue(MockResponse().setResponseCode(404))
        assertEquals(AppUpdateState.NoRelease, checker.check("v1.0.0").state)
        assertEquals(AppUpdateState.Unknown, checker.check("dev").state)
        assertEquals(1, server.requestCount)
    }

    @Test
    fun ignoresPrereleasesAndReportsCurrentStableVersionAsUpToDate() {
        server.enqueue(
            MockResponse().setBody(
                """{"tag_name":"v2.0.0-rc.1","draft":false,"prerelease":true,"assets":[]}""",
            ),
        )
        assertEquals(AppUpdateState.NoRelease, checker.check("v1.0.0").state)

        server.enqueue(
            MockResponse().setBody(
                """{"tag_name":"v1.0.0","draft":false,"prerelease":false,"assets":[]}""",
            ),
        )
        assertEquals(AppUpdateState.UpToDate, checker.check("1.0.0").state)
    }

    @Test
    fun rejectsMalformedReleaseTagsAndInvalidResponses() {
        server.enqueue(
            MockResponse().setBody(
                """{"tag_name":"vv1.0.0","draft":false,"prerelease":false,"assets":[]}""",
            ),
        )
        val malformedTag = checker.check("1.0.0")
        assertEquals(AppUpdateState.NoRelease, malformedTag.state)
        assertNull(malformedTag.latestVersion)

        server.enqueue(MockResponse().setBody("not-json"))
        val invalidResponse = checker.check("1.0.0")
        assertEquals(AppUpdateState.Error, invalidResponse.state)
    }
}
