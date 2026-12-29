package dev.remoteaudio.control.data

import dev.remoteaudio.control.InMemoryKeyValueStore
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class ApiClientTest {
    private lateinit var server: MockWebServer
    private lateinit var store: InMemoryKeyValueStore
    private lateinit var jar: PersistentCookieJar
    private lateinit var client: ApiClient
    private var unauthorizedCount = 0

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        store = InMemoryKeyValueStore()
        jar = PersistentCookieJar(store)
        client = ApiClient(
            baseUrl = server.url("/").toString(),
            cookieJar = jar,
            onUnauthorized = { unauthorizedCount += 1 },
        )
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun loginOk() {
        server.enqueue(
            MockResponse()
                .setResponseCode(303)
                .addHeader("Location", "/")
                .addHeader("Set-Cookie", "ra_control_session=session-value; Path=/; HttpOnly; SameSite=Strict")
                .addHeader("Set-Cookie", "ra_control_csrf=csrf-value; Path=/; SameSite=Strict"),
        )
        client.login("secret-token")
    }

    private val stateJson = """
        {
          "available": true,
          "connection": "connected",
          "playing": true,
          "playback": "playing",
          "track": {"title": "Song", "artist": "Artist", "album": "Album", "durationMs": 180000},
          "positionMs": 1200,
          "volume": 0.42,
          "repeat": "none",
          "capabilities": {"play": true, "pause": true, "next": true, "previous": true, "seek": true, "volume": true, "repeat": true},
          "listener": {"state": "active", "listenerId": "listener-1234567890", "generation": 2, "held": true}
        }
    """.trimIndent()

    @Test
    fun loginPostsFormWithOriginAndPersistsCookies() {
        loginOk()
        val request = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", request.method)
        assertEquals("/api/session", request.requestUrl?.encodedPath)
        assertEquals("token=secret-token", request.body.readUtf8())
        assertTrue(request.headers["Content-Type"]!!.startsWith("application/x-www-form-urlencoded"))
        assertTrue(request.getHeader("Origin")!!.startsWith("http://localhost:"))
        assertTrue(jar.hasSessionCookie())
        assertEquals("csrf-value", jar.csrfToken())
        val stored = store.snapshot().values.joinToString("\n")
        assertTrue(stored.contains("session-value"))
        assertTrue(!stored.contains("secret-token"))
        assertTrue(request.headers["Content-Type"]!!.startsWith("application/x-www-form-urlencoded"))

        server.enqueue(MockResponse().setBody(stateJson))
        val state = client.getState()
        assertEquals("playing", state.playback)
        assertEquals(180000L, state.track?.durationMs)
        assertEquals(0.42, state.volume!!, 0.0001)
        val getRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/state", getRequest.requestUrl?.encodedPath)
        assertTrue(getRequest.getHeader("Cookie")!!.contains("ra_control_session=session-value"))
        assertTrue(getRequest.getHeader("Cookie")!!.contains("ra_control_csrf=csrf-value"))
        assertNotNull(getRequest.getHeader("Origin"))
        assertNull(getRequest.getHeader("X-Control-CSRF"))
        assertEquals(0, unauthorizedCount)
    }

    @Test
    fun loginFailuresMapToUsefulErrorsAndClearCookies() {
        server.enqueue(MockResponse().setResponseCode(303).addHeader("Location", "/login?error=token"))
        try {
            client.login("wrong")
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(401, e.status)
            assertTrue(e.message!!.contains("Invalid control token"))
        }
        assertTrue(!jar.hasSessionCookie())
        server.takeRequest(1, TimeUnit.SECONDS)

        server.enqueue(MockResponse().setResponseCode(303).addHeader("Location", "/login?error=rate"))
        try {
            client.login("wrong")
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertTrue(e.message!!.contains("Too many failed attempts"))
        }
        server.takeRequest(1, TimeUnit.SECONDS)

        server.enqueue(MockResponse().setResponseCode(403))
        try {
            client.login("wrong")
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(403, e.status)
            assertTrue(e.message!!.contains("origin policy"))
        }
        server.takeRequest(1, TimeUnit.SECONDS)
    }

    @Test
    fun mutationSendsCsrfOriginLeaseHeadersAndJsonIntent() {
        loginOk()
        server.takeRequest(1, TimeUnit.SECONDS)
        client.leaseHeader = LeaseHeader("lease-abc", 5)
        server.enqueue(MockResponse().setBody(stateJson))
        val returned = client.play(7)
        assertEquals("playing", returned.playback)
        val request = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", request.method)
        assertEquals("/api/play", request.requestUrl?.encodedPath)
        assertEquals("csrf-value", request.getHeader("X-Control-CSRF"))
        assertEquals("lease-abc", request.getHeader("X-Listener-Lease"))
        assertEquals("5", request.getHeader("X-Listener-Generation"))
        assertNotNull(request.getHeader("Origin"))
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals("7", body["intent"]!!.jsonObject["version"]!!.jsonPrimitive.content)
        assertEquals("user", body["intent"]!!.jsonObject["source"]!!.jsonPrimitive.content)

        server.enqueue(MockResponse().setBody(stateJson))
        client.seek(33000)
        val seekRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/seek", seekRequest.requestUrl?.encodedPath)
        assertEquals("""{"positionMs":33000}""", seekRequest.body.readUtf8())

        server.enqueue(MockResponse().setBody(stateJson))
        client.setVolume(0.25)
        val volumeRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("PUT", volumeRequest.method)
        assertEquals("/api/volume", volumeRequest.requestUrl?.encodedPath)
        assertEquals("""{"volume":0.25}""", volumeRequest.body.readUtf8())

        server.enqueue(MockResponse().setBody(stateJson))
        client.setRepeat("track")
        val repeatRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("PUT", repeatRequest.method)
        assertEquals("""{"mode":"track"}""", repeatRequest.body.readUtf8())

        server.enqueue(MockResponse().setBody(stateJson))
        client.next()
        val nextRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", nextRequest.method)
        assertEquals("/api/next", nextRequest.requestUrl?.encodedPath)
        assertEquals("csrf-value", nextRequest.getHeader("X-Control-CSRF"))
    }

    @Test
    fun refreshSessionPostsWithCsrfAndStoresRotatedCookies() {
        loginOk()
        server.takeRequest(1, TimeUnit.SECONDS)
        server.enqueue(
            MockResponse()
                .setBody("""{"renewed":true,"expiresAt":"2099-01-01T00:00:01Z","renewAfterSeconds":86400}""")
                .addHeader("Set-Cookie", "ra_control_session=rotated-session; Path=/; HttpOnly; SameSite=Strict")
                .addHeader("Set-Cookie", "ra_control_csrf=rotated-csrf; Path=/; SameSite=Strict"),
        )

        val refreshed = client.refreshSession()
        assertTrue(refreshed.renewed)
        assertEquals(86400L, refreshed.renewAfterSeconds)
        val request = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", request.method)
        assertEquals("/api/session/refresh", request.requestUrl?.encodedPath)
        assertEquals("csrf-value", request.getHeader("X-Control-CSRF"))
        assertNotNull(request.getHeader("Origin"))
        assertEquals("{}", request.body.readUtf8())
        assertTrue(request.getHeader("Cookie")!!.contains("ra_control_session=session-value"))

        assertEquals("rotated-csrf", jar.csrfToken())
        assertTrue(jar.hasSessionCookie())
        val header = jar.cookieHeader(server.url("/"))!!
        assertTrue(header.contains("ra_control_session=rotated-session"))
        assertTrue(header.contains("ra_control_csrf=rotated-csrf"))
    }

    @Test
    fun structuredErrorsExposeListenerAndUnauthorizedCallback() {
        loginOk()
        server.takeRequest(1, TimeUnit.SECONDS)
        server.enqueue(
            MockResponse().setResponseCode(409).setBody(
                """{"error":"listener busy","listener":{"state":"active","listenerId":"owner-listener-1234","generation":3}}""",
            ),
        )
        try {
            client.claimListener(ClaimRequest("my-listener-123456", takeover = false, gapMs = 0))
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(409, e.status)
            assertEquals("listener busy", e.message)
            assertEquals("owner-listener-1234", e.listener?.listenerId)
            assertEquals(3L, e.listener?.generation)
        }
        val claimRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/listener/claim", claimRequest.requestUrl?.encodedPath)
        assertEquals("csrf-value", claimRequest.getHeader("X-Control-CSRF"))
        val claimBody = Json.parseToJsonElement(claimRequest.body.readUtf8()).jsonObject
        assertEquals("my-listener-123456", claimBody["listenerId"]!!.jsonPrimitive.content)
        assertEquals("false", claimBody["takeover"]!!.jsonPrimitive.content)

        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"authentication required"}"""))
        try {
            client.getState()
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(401, e.status)
        }
        assertEquals(1, unauthorizedCount)
    }

    @Test
    fun stateErrorCarriesAuthoritativeStateAndRetryAfter() {
        loginOk()
        server.takeRequest(1, TimeUnit.SECONDS)
        server.enqueue(
            MockResponse()
                .setResponseCode(429)
                .addHeader("Retry-After", "2")
                .setBody("""{"error":"rate limit exceeded"}"""),
        )
        try {
            client.play(2)
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(429, e.status)
            assertEquals(2L, e.retryAfterSeconds)
        }
        server.takeRequest(1, TimeUnit.SECONDS)

        server.enqueue(
            MockResponse().setResponseCode(503).setBody(
                """{"error":"Spotify unavailable","state":{"available":false,"playback":"stopped"}}""",
            ),
        )
        try {
            client.play(3)
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(503, e.status)
            assertEquals("stopped", e.state?.playback)
        }
    }

    @Test
    fun discoveryAndQueueEndpointsUseExpectedVerbsAndQueries() {
        loginOk()
        server.takeRequest(1, TimeUnit.SECONDS)
        server.enqueue(MockResponse().setBody("""{"available":true,"recent":[],"liked":[],"playlists":[]}"""))
        client.getHome()
        assertEquals("/api/home", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)

        server.enqueue(MockResponse().setBody("""{"available":true,"items":[],"offset":20,"limit":20,"total":0,"hasMore":false}"""))
        client.getHistory(offset = 20, limit = 20)
        val history = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/history", history.requestUrl?.encodedPath)
        assertEquals("20", history.requestUrl?.queryParameter("offset"))
        assertEquals("20", history.requestUrl?.queryParameter("limit"))

        server.enqueue(
            MockResponse().setBody(
                """{"available":true,"sections":[{"title":"Made for You","items":[{"kind":"playlist","uri":"spotify:playlist:fixturemix","name":"Fixture Daily Mix","owner":"Listener","tracks":30}]}]}""",
            ),
        )
        val recommendations = client.getRecommendations()
        assertEquals("/api/recommendations", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)
        assertEquals(true, recommendations.available)
        assertEquals("Made for You", recommendations.sections.first().title)
        assertEquals("Fixture Daily Mix", recommendations.sections.first().items.first().name)

        server.enqueue(MockResponse().setBody("""{"query":"daft punk","tracks":[],"artists":[],"albums":[],"playlists":[]}"""))
        client.search("daft punk")
        val search = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/search", search.requestUrl?.encodedPath)
        assertEquals("daft punk", search.requestUrl?.queryParameter("q"))

        server.enqueue(MockResponse().setBody("""{"available":true,"liked":[],"playlists":[]}"""))
        client.getLibrary()
        assertEquals("/api/library", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)

        server.enqueue(MockResponse().setBody("""{"items":[],"offset":0,"limit":50,"total":0,"hasMore":false}"""))
        client.getPlaylist("spotify:playlist:abc", offset = 50, limit = 50)
        val playlist = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/playlist", playlist.requestUrl?.encodedPath)
        assertEquals("spotify:playlist:abc", playlist.requestUrl?.queryParameter("uri"))
        assertEquals("50", playlist.requestUrl?.queryParameter("offset"))

        server.enqueue(
            MockResponse().setBody(
                """{"available":true,"uri":"spotify:artist:abc","name":"Fixture Artist","topTracks":[],"albums":[],"relatedArtists":[]}""",
            ),
        )
        val artist = client.getArtist("spotify:artist:abc")
        val artistRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/artist", artistRequest.requestUrl?.encodedPath)
        assertEquals("spotify:artist:abc", artistRequest.requestUrl?.queryParameter("uri"))
        assertEquals("Fixture Artist", artist.name)

        server.enqueue(
            MockResponse().setBody(
                """{"available":true,"uri":"spotify:album:def","name":"Fixture Album","artists":[],"tracks":[],"offset":50,"limit":50,"total":0,"hasMore":false}""",
            ),
        )
        val album = client.getAlbum("spotify:album:def", offset = 50, limit = 50)
        val albumRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/album", albumRequest.requestUrl?.encodedPath)
        assertEquals("spotify:album:def", albumRequest.requestUrl?.queryParameter("uri"))
        assertEquals("50", albumRequest.requestUrl?.queryParameter("offset"))
        assertEquals("50", albumRequest.requestUrl?.queryParameter("limit"))
        assertEquals("Fixture Album", album.name)

        server.enqueue(
            MockResponse().setBody(
                """{"current":null,"nextUp":[],"queue":[{"uri":"spotify:track:queued","queueUid":"queue-item-1"}]}""",
            ),
        )
        val queue = client.getQueue()
        assertEquals("/api/queue", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)
        assertEquals("queue-item-1", queue.queue.single().queueUid)

        server.enqueue(MockResponse().setBody("""{"ok":true}"""))
        client.addToQueue("spotify:track:111")
        val addQueue = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", addQueue.method)
        assertEquals("""{"uri":"spotify:track:111"}""", addQueue.body.readUtf8())

        server.enqueue(MockResponse().setBody("""{"ok":true}"""))
        client.removeFromQueue("spotify:track:111")
        val removeQueue = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("DELETE", removeQueue.method)
        assertEquals("""{"uri":"spotify:track:111"}""", removeQueue.body.readUtf8())

        server.enqueue(MockResponse().setBody("""{"ok":true}"""))
        client.removeFromQueue("spotify:track:111", "queue-item-111")
        val removeQueueItem = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("DELETE", removeQueueItem.method)
        assertEquals(
            """{"uri":"spotify:track:111","queueUid":"queue-item-111"}""",
            removeQueueItem.body.readUtf8(),
        )

        server.enqueue(MockResponse().setBody("""{"ok":true}"""))
        client.playUri("spotify:album:222")
        val playUri = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/play-uri", playUri.requestUrl?.encodedPath)
        assertEquals("""{"uri":"spotify:album:222"}""", playUri.body.readUtf8())
    }

    @Test
    fun lifecycleErrorsCarryLifecycleAndSuccessParsesStatus() {
        loginOk()
        server.takeRequest(1, TimeUnit.SECONDS)
        server.enqueue(
            MockResponse().setResponseCode(503).setBody(
                """{"error":"lifecycle agent unavailable","lifecycle":{"state":"failed","error":"boom"}}""",
            ),
        )
        try {
            client.startLifecycle()
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(503, e.status)
            assertEquals("failed", e.lifecycle?.state)
        }
        val lifecycle = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/lifecycle/start", lifecycle.requestUrl?.encodedPath)
        assertEquals("POST", lifecycle.method)
        server.enqueue(MockResponse().setBody("""{"state":"starting"}"""))
        val status = client.stopLifecycle()
        assertEquals("starting", status.state)
        assertEquals("/api/lifecycle/stop", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)
    }

    @Test
    fun logoutClearsCookiesEvenIfServerRejects() {
        loginOk()
        server.takeRequest(1, TimeUnit.SECONDS)
        server.enqueue(MockResponse().setResponseCode(403).setBody("""{"error":"cross-origin request rejected"}"""))
        try {
            client.logout()
        } catch (_: ApiException) {
            // Even a failed logout clears local encrypted session state.
        }
        assertTrue(!jar.hasSessionCookie())
        val logout = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("DELETE", logout.method)
        assertEquals("/api/session", logout.requestUrl?.encodedPath)
        assertEquals("csrf-value", logout.getHeader("X-Control-CSRF"))
    }

    @Test
    fun sseConnectionParsesFramesAndHandlesClose() {
        loginOk()
        server.takeRequest(1, TimeUnit.SECONDS)
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("Content-Type", "text/event-stream")
                .setBody(
                    "retry: 3000\n\n" +
                        "id: 1\nevent: state\ndata: {\"playback\":\"idle\"}\n\n" +
                        ": keepalive\n\n" +
                        "id: 2\nevent: position\ndata: {\"positionMs\":5}\n\n",
                ),
        )
        val opened = CountDownLatch(1)
        val events = mutableListOf<SseEvent>()
        val closed = CountDownLatch(1)
        val errors = mutableListOf<Throwable>()
        val connection = client.openEvents(object : SseListener {
            override fun onOpen() {
                opened.countDown()
            }

            override fun onEvent(event: SseEvent) {
                synchronized(events) { events.add(event) }
            }

            override fun onError(error: Throwable) {
                synchronized(errors) { errors.add(error) }
                closed.countDown()
            }

            override fun onClosed() {
                closed.countDown()
            }
        })
        connection.start()
        assertTrue(opened.await(3, TimeUnit.SECONDS))
        assertTrue(closed.await(3, TimeUnit.SECONDS))
        assertTrue(errors.isEmpty())
        assertEquals(2, events.size)
        assertEquals("state", events[0].name)
        assertEquals("1", events[0].id)
        assertEquals("position", events[1].name)
        assertTrue(events[1].data.contains("positionMs"))
        val request = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/events", request.requestUrl?.encodedPath)
        assertTrue(request.getHeader("Accept")!!.contains("text/event-stream"))
    }

    @Test
    fun trackLikedEndpointsUseContractQueryBodyAndSecurityHeaders() {
        loginOk()
        server.takeRequest(1, TimeUnit.SECONDS)
        client.leaseHeader = LeaseHeader("lease-abc", 5)

        server.enqueue(
            MockResponse().setBody("""{"uri":"spotify:track:abc123","liked":true}"""),
        )
        val liked = client.getTrackLiked("spotify:track:abc123")
        assertEquals("spotify:track:abc123", liked.uri)
        assertTrue(liked.liked)
        val getRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("GET", getRequest.method)
        assertEquals("/api/track/liked", getRequest.requestUrl?.encodedPath)
        assertEquals("spotify:track:abc123", getRequest.requestUrl?.queryParameter("uri"))
        assertEquals(1, getRequest.requestUrl?.querySize)
        assertNotNull(getRequest.getHeader("Origin"))
        assertTrue(getRequest.getHeader("Cookie")!!.contains("ra_control_session=session-value"))
        assertTrue(!getRequest.getHeader("Cookie")!!.contains("secret-token"))
        assertNull(getRequest.getHeader("X-Control-CSRF"))

        server.enqueue(
            MockResponse().setBody("""{"uri":"spotify:track:abc123","liked":false}"""),
        )
        val changed = client.setTrackLiked("spotify:track:abc123", false)
        assertEquals("spotify:track:abc123", changed.uri)
        assertFalse(changed.liked)
        val postRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", postRequest.method)
        assertEquals("/api/track/liked", postRequest.requestUrl?.encodedPath)
        assertEquals("csrf-value", postRequest.getHeader("X-Control-CSRF"))
        assertNotNull(postRequest.getHeader("Origin"))
        assertEquals("lease-abc", postRequest.getHeader("X-Listener-Lease"))
        assertEquals("5", postRequest.getHeader("X-Listener-Generation"))
        assertEquals(
            """{"uri":"spotify:track:abc123","liked":false}""",
            postRequest.body.readUtf8(),
        )
    }

    @Test
    fun trackLikedResponsesRequireExactContractShape() {
        loginOk()
        server.takeRequest(1, TimeUnit.SECONDS)
        val invalidBodies = listOf(
            """{"uri":"spotify:track:abc123","liked":true,"extra":1}""",
            """{"uri":"spotify:track:abc123","liked":"true"}""",
            """{"uri":"spotify:track:abc123"}""",
            """{"uri":"spotify:track:abc123","liked":null}""",
            """[]""",
            """not-json""",
        )
        for (body in invalidBodies) {
            server.enqueue(MockResponse().setBody(body))
            try {
                client.getTrackLiked("spotify:track:abc123")
                fail("expected SerializationException for $body")
            } catch (_: SerializationException) {
                // Non-contract bodies are rejected instead of treated as state.
            }
            server.takeRequest(1, TimeUnit.SECONDS)!!
        }

        server.enqueue(
            MockResponse().setBody("""{"uri":"spotify:track:abc123","liked":true,"extra":1}"""),
        )
        try {
            client.setTrackLiked("spotify:track:abc123", true)
            fail("expected SerializationException")
        } catch (_: SerializationException) {
            // Non-contract mutation confirmations cannot fake success.
        }
        server.takeRequest(1, TimeUnit.SECONDS)!!
    }

    @Test
    fun leaseHeaderIsOmittedWhenNoLeaseIsHeld() {
        loginOk()
        server.takeRequest(1, TimeUnit.SECONDS)
        server.enqueue(MockResponse().setBody(stateJson))
        client.getState()
        val request = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertNull(request.getHeader("X-Listener-Lease"))
        assertNull(request.getHeader("X-Listener-Generation"))
    }

    @Test
    fun stopDesktopPostsCsrfOriginAndDesktopCookie() {
        loginOk()
        server.takeRequest(1, TimeUnit.SECONDS)
        jar.importHostCookie(server.url("/"), "ra_desktop", "desktop-token", httpOnly = true)
        server.enqueue(MockResponse().setResponseCode(204))

        client.stopDesktop()

        val request = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", request.method)
        assertEquals("/api/desktop/stop", request.requestUrl?.encodedPath)
        assertEquals("csrf-value", request.getHeader("X-Control-CSRF"))
        assertNotNull(request.getHeader("Origin"))
        val cookie = request.getHeader("Cookie").orEmpty()
        assertTrue(cookie.contains("ra_control_session=session-value"))
        assertTrue(cookie.contains("ra_desktop=desktop-token"))
        assertTrue(!cookie.contains("secret-token"))
    }

    @Test
    fun healthReadsOkAndDegradedResponsesWithoutAuth() {
        server.enqueue(
            MockResponse().setBody(
                """{"status":"ok","version":"1.2.3","uptimeSeconds":125,"ffmpeg":"ok"}""",
            ),
        )
        val ok = client.getHealth()
        assertEquals("ok", ok.status)
        assertEquals("1.2.3", ok.version)
        assertEquals(125.0, ok.uptimeSeconds!!, 0.001)
        assertEquals("ok", ok.ffmpeg)
        val okRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("GET", okRequest.method)
        assertEquals("/healthz", okRequest.requestUrl?.encodedPath)
        assertNull(okRequest.getHeader("X-Control-CSRF"))

        server.enqueue(
            MockResponse().setResponseCode(503).setBody(
                """{"status":"degraded","version":"1.2.3","uptimeSeconds":90.5,"ffmpeg":"unavailable"}""",
            ),
        )
        val degraded = client.getHealth()
        assertEquals("degraded", degraded.status)
        assertEquals("unavailable", degraded.ffmpeg)
        assertEquals(90.5, degraded.uptimeSeconds!!, 0.001)
        server.takeRequest(1, TimeUnit.SECONDS)

        server.enqueue(MockResponse().setResponseCode(500).setBody("""{"error":"boom"}"""))
        try {
            client.getHealth()
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(500, e.status)
            assertTrue(e.message!!.contains("health check failed"))
        }
        server.takeRequest(1, TimeUnit.SECONDS)

        server.enqueue(MockResponse().setBody("not-json"))
        try {
            client.getHealth()
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertTrue(e.message!!.contains("invalid health response"))
        }
    }

    @Test
    fun webRtcEndpointsUseContractHeadersBodyAndSecurity() {
        loginOk()
        server.takeRequest(1, TimeUnit.SECONDS)
        client.leaseHeader = LeaseHeader("lease-rtc", 9)

        server.enqueue(MockResponse().setBody("""{"enabled":true}"""))
        assertTrue(client.getWebRtcStatus().enabled)
        val statusRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("GET", statusRequest.method)
        assertEquals("/api/webrtc/status", statusRequest.requestUrl?.encodedPath)
        assertEquals("lease-rtc", statusRequest.getHeader("X-Listener-Lease"))
        assertEquals("9", statusRequest.getHeader("X-Listener-Generation"))
        assertTrue(statusRequest.getHeader("Cookie")!!.contains("ra_control_session=session-value"))
        assertNotNull(statusRequest.getHeader("Origin"))
        assertNull(statusRequest.getHeader("X-Control-CSRF"))

        val offer = "v=0\r\no=- 1 1 IN IP4 10.0.0.2\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=recvonly\r\na=candidate:1 1 udp 1 10.0.0.2 50000 typ host\r\n"
        val answer = "v=0\r\no=- 2 2 IN IP4 10.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n"
        server.enqueue(
            MockResponse().setBody(
                """{"type":"answer","sdp":"v=0\r\no=- 2 2 IN IP4 10.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n"}""",
            ),
        )
        val returned = client.postWebRtcOffer(offer)
        assertEquals(answer, returned.sdp)
        val offerRequest = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", offerRequest.method)
        assertEquals("/api/webrtc/offer", offerRequest.requestUrl?.encodedPath)
        assertEquals("csrf-value", offerRequest.getHeader("X-Control-CSRF"))
        assertEquals("lease-rtc", offerRequest.getHeader("X-Listener-Lease"))
        assertEquals("9", offerRequest.getHeader("X-Listener-Generation"))
        assertNotNull(offerRequest.getHeader("Origin"))
        val body = Json.parseToJsonElement(offerRequest.body.readUtf8()).jsonObject
        assertEquals(setOf("type", "sdp"), body.keys)
        assertEquals("offer", body["type"]!!.jsonPrimitive.content)
        assertEquals(offer, body["sdp"]!!.jsonPrimitive.content)
    }

    @Test
    fun webRtcResponsesRequireExactContractShapeAndErrorsDoNotLeakSdp() {
        loginOk()
        server.takeRequest(1, TimeUnit.SECONDS)
        client.leaseHeader = LeaseHeader("lease-rtc", 9)
        val invalidStatuses = listOf(
            """{"enabled":"true"}""",
            """{"enabled":true,"extra":1}""",
            """{"enabled":1}""",
            """{}""",
            """not-json""",
        )
        for (body in invalidStatuses) {
            server.enqueue(MockResponse().setBody(body))
            try {
                client.getWebRtcStatus()
                fail("expected SerializationException for $body")
            } catch (_: SerializationException) {
                // strict status contract
            }
            server.takeRequest(1, TimeUnit.SECONDS)!!
        }

        val invalidAnswers = listOf(
            """{"type":"offer","sdp":"v=0"}""",
            """{"type":"answer","sdp":""}""",
            """{"type":"answer","sdp":null}""",
            """{"type":"answer","sdp":"v=0","extra":1}""",
            """{"answer":"v=0"}""",
        )
        for (body in invalidAnswers) {
            server.enqueue(MockResponse().setBody(body))
            try {
                client.postWebRtcOffer("v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=recvonly\r\n")
                fail("expected SerializationException for $body")
            } catch (_: SerializationException) {
                // strict answer contract
            }
            server.takeRequest(1, TimeUnit.SECONDS)!!
        }

        val secretSdp = "v=0\r\no=secret-sdp-body\r\n"
        server.enqueue(MockResponse().setResponseCode(500).setBody("""{"error":"$secretSdp"}"""))
        try {
            client.postWebRtcOffer("v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=recvonly\r\n")
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(500, e.status)
            assertFalse(e.message.orEmpty().contains("secret-sdp-body"))
            assertFalse(e.message.orEmpty().contains("v=0"))
        }
        server.takeRequest(1, TimeUnit.SECONDS)!!
    }

    @Test
    fun lyricsEndpointUsesAuthenticatedContractAndParsesNormalizedLyrics() {
        loginOk()
        server.takeRequest(1, TimeUnit.SECONDS)
        client.leaseHeader = LeaseHeader("lease-abc", 5)
        val uri = "spotify:track:abc123"
        server.enqueue(
            MockResponse().setBody(
                """{"uri":"$uri","available":true,"synced":true,"lines":[{"startTimeMs":0,"text":"Synthetic line one"},{"startTimeMs":4200,"text":"Synthetic line two"}]}""",
            ),
        )
        val lyrics = client.getLyrics(uri)
        assertTrue(lyrics.available)
        assertTrue(lyrics.synced)
        assertEquals(uri, lyrics.uri)
        assertEquals(
            listOf(LyricsLine(0L, "Synthetic line one"), LyricsLine(4200L, "Synthetic line two")),
            lyrics.lines,
        )
        assertNull(lyrics.reason)

        val request = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("GET", request.method)
        assertEquals("/api/lyrics", request.requestUrl?.encodedPath)
        assertEquals(uri, request.requestUrl?.queryParameter("uri"))
        assertEquals(1, request.requestUrl?.querySize)
        assertNotNull(request.getHeader("Origin"))
        assertTrue(request.getHeader("Cookie")!!.contains("ra_control_session=session-value"))
        assertTrue(!request.getHeader("Cookie")!!.contains("secret-token"))
        assertNull(request.getHeader("X-Control-CSRF"))
        assertEquals("lease-abc", request.getHeader("X-Listener-Lease"))
        assertEquals("5", request.getHeader("X-Listener-Generation"))

        server.enqueue(
            MockResponse().setBody(
                """{"uri":"$uri","available":false,"synced":false,"lines":[],"reason":"no_lyrics"}""",
            ),
        )
        val unavailable = client.getLyrics(uri)
        assertFalse(unavailable.available)
        assertFalse(unavailable.synced)
        assertTrue(unavailable.lines.isEmpty())
        assertEquals("no_lyrics", unavailable.reason)
        server.takeRequest(1, TimeUnit.SECONDS)!!
    }

    @Test
    fun lyricsResponsesRequireExactBoundedContractAndErrorsStayStructured() {
        loginOk()
        server.takeRequest(1, TimeUnit.SECONDS)
        val uri = "spotify:track:abc123"
        val invalidBodies = listOf(
            """{"uri":"$uri","available":true,"synced":true,"lines":[]}""",
            """{"uri":"spotify:track:other","available":false,"synced":false,"lines":[]}""",
            """{"uri":"$uri","available":true,"synced":true,"lines":[{"startTimeMs":400,"text":"a"},{"startTimeMs":300,"text":"b"}]}""",
            """{"uri":"$uri","available":true,"synced":true,"lines":[{"startTimeMs":0,"text":"x"}],"extra":1}""",
            """{"uri":"$uri","available":true,"synced":true,"lines":[{"startTimeMs":0,"text":"${"x".repeat(301)}"}]}""",
            """{"uri":"$uri","available":true,"synced":true,"lines":[{"startTimeMs":-1,"text":"x"}]}""",
            """{"uri":"$uri","available":false,"synced":true,"lines":[]}""",
            """{"uri":"$uri","available":false,"synced":false,"lines":[{"startTimeMs":0,"text":"x"}]}""",
            """{"uri":"$uri","available":true,"synced":true,"lines":[${(0 until LYRICS_MAX_LINES + 1).joinToString(",") { """{"startTimeMs":$it,"text":"x"}""" }}]}""",
            """{"uri":"$uri","available":true,"synced":false,"lines":[{"startTimeMs":0,"text":""}]}""",
            """[]""",
            """not-json""",
        )
        for (body in invalidBodies) {
            server.enqueue(MockResponse().setBody(body))
            try {
                client.getLyrics(uri)
                fail("expected SerializationException for $body")
            } catch (_: SerializationException) {
                // Strict validation rejects malformed/oversized responses.
            }
            server.takeRequest(1, TimeUnit.SECONDS)!!
        }

        server.enqueue(MockResponse().setResponseCode(429).addHeader("Retry-After", "7").setBody("""{"error":"too many requests"}"""))
        try {
            client.getLyrics(uri)
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(429, e.status)
            assertEquals("too many requests", e.message)
            assertEquals(7L, e.retryAfterSeconds)
        }
        val limited = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/lyrics", limited.requestUrl?.encodedPath)
    }
}
