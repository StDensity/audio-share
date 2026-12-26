package dev.remoteaudio.control.data

import dev.remoteaudio.control.InMemoryKeyValueStore
import dev.remoteaudio.control.allowLoopbackHttpUrl
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.test.TestDispatcher
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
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
import org.junit.Before
import org.junit.Test
import java.util.concurrent.TimeUnit

@OptIn(ExperimentalCoroutinesApi::class)
class QuickWinsTest {
    private lateinit var server: MockWebServer
    private lateinit var store: InMemoryKeyValueStore
    private lateinit var plainStore: InMemoryKeyValueStore
    private lateinit var scope: CoroutineScope
    private var nowMs = 1_700_000_000_000L

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        store = InMemoryKeyValueStore()
        plainStore = InMemoryKeyValueStore()
    }

    @After
    fun tearDown() {
        runCatching { scope.cancel() }
        runCatching { server.shutdown() }
    }

    private fun newController(testScope: CoroutineScope): ControlController {
        val parentScheduler = (testScope.coroutineContext[kotlin.coroutines.ContinuationInterceptor] as? TestDispatcher)?.scheduler
            ?: TestCoroutineScheduler()
        val controllerScope = CoroutineScope(
            testScope.coroutineContext +
                SupervisorJob(testScope.coroutineContext[kotlinx.coroutines.Job]) +
                UnconfinedTestDispatcher(parentScheduler),
        )
        scope = controllerScope
        return ControlController(
            store = store,
            plainStore = plainStore,
            scope = controllerScope,
            ioDispatcher = Dispatchers.Unconfined,
            clock = { nowMs },
            elapsed = { 10_000L },
            autoSync = false,
            normalizeUrl = ::allowLoopbackHttpUrl,
        )
    }

    private fun login(controller: ControlController) {
        server.enqueue(
            MockResponse()
                .setResponseCode(303)
                .addHeader("Location", "/")
                .addHeader("Set-Cookie", "ra_control_session=session-value; Path=/; HttpOnly; SameSite=Strict")
                .addHeader("Set-Cookie", "ra_control_csrf=csrf-value; Path=/; SameSite=Strict"),
        )
        controller.login(server.url("/").toString(), "secret-token")
        assertEquals(AuthState.Main, controller.ui.value.auth)
        assertNotNull(server.takeRequest(1, TimeUnit.SECONDS))
    }

    private fun enqueueJson(body: String) {
        server.enqueue(MockResponse().setResponseCode(200).setBody(body))
    }

    private fun track() = Track(
        title = "Song",
        artist = "Artist",
        album = "Album",
        artworkUrl = "https://images.example/cover.jpg",
        durationMs = 180_000L,
        trackId = "spotify:track:abc",
    )

    private fun state(
        playing: Boolean = false,
        playback: String = if (playing) "playing" else "idle",
    ) = StatePayload(
        available = true,
        connection = "connected",
        serverTime = "2026-12-18T12:00:00Z",
        playing = playing,
        stopped = false,
        playback = playback,
        track = track(),
        positionMs = 12_000L,
        volume = 0.5,
        repeat = "none",
        capabilities = Capabilities(
            play = true,
            pause = true,
            next = true,
            previous = true,
            seek = true,
            volume = true,
            repeat = true,
        ),
        lifecycle = LifecycleStatus(state = "ready"),
        listener = ListenerInfo(state = "none"),
        sessionAuthenticated = true,
        trackKey = "spotify:track:abc",
    )

    private fun enqueueState(state: StatePayload = state()) {
        enqueueJson(AppJson.encodeToString(StatePayload.serializer(), state))
    }

    @Test
    fun recentSearchHelpersDedupeAndCapAtSix() {
        assertEquals(listOf("ALPHA", "beta"), addRecentSearch(listOf("alpha", "beta"), "  ALPHA  "))
        assertEquals(
            listOf("g", "a", "b", "c", "d", "e"),
            addRecentSearch(listOf("a", "b", "c", "d", "e", "f"), "g"),
        )
        assertEquals(listOf("a"), addRecentSearch(listOf("a"), "   "))
        assertEquals(
            listOf("seven", "six", "five", "four", "three", "two"),
            parseRecentSearches("seven\nsix\nfive\nfour\nthree\ntwo\none"),
        )
        assertEquals(
            listOf("two", "one"),
            parseRecentSearches(encodeRecentSearches(listOf("two", "one"))),
        )
    }

    @Test
    fun sleepTimerHelpersDescribeDurationAndRemainingTime() {
        assertEquals(0L, sleepTimerDurationMs("off", 1000L))
        assertEquals(15 * 60_000L, sleepTimerDurationMs("15", 1000L))
        assertEquals(30 * 60_000L, sleepTimerDurationMs("30", 1000L))
        assertEquals(60 * 60_000L, sleepTimerDurationMs("60", 1000L))
        assertEquals(1000L, sleepTimerDurationMs("end", 0L))
        assertEquals(4200L, sleepTimerDurationMs("end", 4200L))
        assertEquals("Sleep timer off.", sleepTimerSummary("off", null, 1000L))
        assertEquals("Pausing in 1:30.", sleepTimerSummary("30", 1000L + 90_000L, 1000L))
        assertEquals(
            "Pausing at the end of this track (0:42).",
            sleepTimerSummary("end", 1000L + 42_000L, 1000L),
        )
        assertEquals(
            "Pausing when this track ends.",
            sleepTimerSummary("end", null, 1000L),
        )
        assertEquals(
            "Pausing at the end of this track (0:42).",
            sleepTimerSummary(
                "end",
                1000L + 42_000L,
                999_000L,
                playing = false,
                trackRemainingMs = 42_000L,
            ),
        )
    }

    @Test
    fun recentSearchesPersistAcrossControllerRestarts() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        for (term in listOf("one", "two", "three", "four", "five", "six", "seven")) {
            controller.onSearchQueryChange(term)
            enqueueJson("""{"query":"$term","tracks":[],"artists":[],"albums":[],"playlists":[]}""")
            controller.submitSearch()
            val request = server.takeRequest(1, TimeUnit.SECONDS)!!
            assertTrue(request.requestUrl!!.encodedPath.startsWith("/api/search"))
        }
        assertEquals(
            listOf("seven", "six", "five", "four", "three", "two"),
            controller.ui.value.recentSearches,
        )
        assertNotNull(plainStore.getString("recent_searches"))

        // A fresh controller restores the saved window from the plain store.
        val restored = newController(backgroundScope)
        assertEquals(AuthState.Main, restored.ui.value.auth)
        assertEquals(
            listOf("seven", "six", "five", "four", "three", "two"),
            restored.ui.value.recentSearches,
        )
        restored.clearRecentSearches()
        assertTrue(restored.ui.value.recentSearches.isEmpty())
        assertNull(plainStore.getString("recent_searches"))
    }

    @Test
    fun cachedHomeAppearsOnRestartAndRefreshesInBackground() = runTest {
        val first = newController(backgroundScope)
        login(first)
        enqueueJson(
            """{"available":true,"recent":[],"liked":[],"playlists":[{"uri":"spotify:playlist:cached","name":"Cached","owner":"You","tracks":2}]}""",
        )
        enqueueJson("""{"available":true,"sections":[]}""")
        // The default tab is Home, so the first state update loads Home.
        first.ingestState(state())
        assertEquals("/api/home", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)
        assertEquals("/api/recommendations", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)
        assertEquals("Cached", first.ui.value.home?.playlists?.firstOrNull()?.name)
        assertNotNull(plainStore.getString("cache_home_v1"))

        // Restart: the cached list is visible before any network request.
        val second = newController(backgroundScope)
        assertEquals(AuthState.Main, second.ui.value.auth)
        assertEquals("Cached", second.ui.value.home?.playlists?.firstOrNull()?.name)

        // The first state update triggers one background refresh of the cached list.
        enqueueJson(
            """{"available":true,"recent":[],"liked":[],"playlists":[{"uri":"spotify:playlist:fresh","name":"Fresh","owner":"You","tracks":3}]}""",
        )
        enqueueJson("""{"available":true,"sections":[]}""")
        second.ingestState(state())
        val refresh = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/home", refresh.requestUrl?.encodedPath)
        assertEquals("/api/recommendations", server.takeRequest(1, TimeUnit.SECONDS)!!.requestUrl?.encodedPath)
        assertEquals("Fresh", second.ui.value.home?.playlists?.firstOrNull()?.name)
        assertTrue(plainStore.getString("cache_home_v1")!!.contains("Fresh"))
    }

    @Test
    fun historyNormalizationKeepsEmptyPagesPageableAndBoundsPrefixGrowth() {
        val empty = normalizeHistoryPage(
            HistoryData(available = true, hasMore = true),
            fallbackOffset = 0,
            fallbackLimit = HISTORY_PAGE_SIZE,
        )
        assertEquals(0, empty.offset)
        assertEquals(HISTORY_PAGE_SIZE, empty.limit)
        assertEquals(0, empty.total)
        assertEquals(true, empty.hasMore)
        assertTrue(historyCanLoadMore(empty))
        assertEquals(40, minOf(HISTORY_MAX_LIMIT, historyWindowLimit(empty) + HISTORY_PAGE_SIZE))

        val capped = empty.copy(limit = HISTORY_MAX_LIMIT, total = HISTORY_MAX_LIMIT + 25)
        assertEquals(HISTORY_MAX_LIMIT, historyWindowLimit(capped))
        assertFalse(historyCanLoadMore(capped))
    }

    @Test
    fun clearQueueFlowDeletesEachQueuedUriAndReloads() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())

        enqueueJson(
            """{"available":true,"current":null,"nextUp":[{"uri":"spotify:track:next","name":"Next"}],"queue":[{"uri":"spotify:track:a","queueUid":"queue-item-a","name":"A"},{"uri":"spotify:track:b","queueUid":"queue-item-b","name":"B"}]}""",
        )
        controller.showTab(MainTab.Queue)
        val initial = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/queue", initial.requestUrl?.encodedPath)
        assertEquals(2, controller.ui.value.queue?.queue?.size)

        enqueueJson("""{"queued":"spotify:track:a"}""")
        enqueueJson("""{"queued":"spotify:track:b"}""")
        enqueueJson("""{"available":true,"current":null,"nextUp":[],"queue":[]}""")
        controller.clearQueue()

        val deleteA = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("DELETE", deleteA.method)
        assertEquals("/api/queue", deleteA.requestUrl?.encodedPath)
        val deleteABody = Json.parseToJsonElement(deleteA.body.readUtf8()).jsonObject
        assertEquals("spotify:track:a", deleteABody["uri"]!!.jsonPrimitive.content)
        assertEquals("queue-item-a", deleteABody["queueUid"]!!.jsonPrimitive.content)
        val deleteB = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("DELETE", deleteB.method)
        val deleteBBody = Json.parseToJsonElement(deleteB.body.readUtf8()).jsonObject
        assertEquals("spotify:track:b", deleteBBody["uri"]!!.jsonPrimitive.content)
        assertEquals("queue-item-b", deleteBBody["queueUid"]!!.jsonPrimitive.content)
        val reload = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("GET", reload.method)
        assertEquals("/api/queue", reload.requestUrl?.encodedPath)
        assertFalse(controller.ui.value.queueClearing)
        assertTrue(controller.ui.value.queue?.queue.orEmpty().isEmpty())
        assertTrue(controller.ui.value.banner?.text?.contains("Cleared 2 queued tracks") == true)
        assertNotNull(plainStore.getString("cache_queue_v1"))
        assertTrue(plainStore.getString("cache_queue_v1")!!.contains("\"available\":true"))
    }

    @Test
    fun sleepTimerPausesAtExpiry() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())

        controller.setSleepTimer("end")
        assertEquals("end", controller.ui.value.sleepTimerMode)
        assertEquals(nowMs + 168_000L, controller.ui.value.sleepTimerEndsAt)

        controller.ingestState(state(playing = true))
        controller.setSleepTimer("15")
        assertEquals("15", controller.ui.value.sleepTimerMode)
        assertEquals(nowMs + 15 * 60_000L, controller.ui.value.sleepTimerEndsAt)

        enqueueState(state(playing = false))
        testScheduler.advanceTimeBy(15 * 60_000L)
        testScheduler.runCurrent()

        val pause = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", pause.method)
        assertEquals("/api/pause", pause.requestUrl?.encodedPath)
        val body = Json.parseToJsonElement(pause.body.readUtf8()).jsonObject
        assertEquals("user", body["intent"]!!.jsonObject["source"]!!.jsonPrimitive.content)
        assertEquals("off", controller.ui.value.sleepTimerMode)
        assertNull(controller.ui.value.sleepTimerEndsAt)
        assertTrue(controller.ui.value.banner?.text?.contains("Sleep timer") == true)
        assertFalse(controller.ui.value.state?.playing == true)
    }

    @Test
    fun turningSleepTimerOffCancelsThePendingPause() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state(playing = true))
        controller.setSleepTimer("15")
        controller.setSleepTimer("off")
        assertEquals("off", controller.ui.value.sleepTimerMode)
        assertNull(controller.ui.value.sleepTimerEndsAt)
        testScheduler.advanceTimeBy(16 * 60_000L)
        testScheduler.runCurrent()
        assertNull(server.takeRequest(100, TimeUnit.MILLISECONDS))
    }

    @Test
    fun endOfTrackTimerPausesOnTrackChangeBeforeOldWallClock() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state(playing = true))
        controller.setSleepTimer("end")
        assertEquals("end", controller.ui.value.sleepTimerMode)

        enqueueState(state(playing = false))
        val nextTrack = track().copy(trackId = "spotify:track:def", title = "Next Song")
        controller.ingestState(
            state(playing = true).copy(
                track = nextTrack,
                trackKey = "spotify:track:def",
                positionMs = 0L,
            ),
        )
        val pause = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("POST", pause.method)
        assertEquals("/api/pause", pause.requestUrl?.encodedPath)
        assertEquals("off", controller.ui.value.sleepTimerMode)
        assertNull(controller.ui.value.sleepTimerEndsAt)
        assertTrue(controller.ui.value.banner?.text?.contains("End of track") == true)
        assertFalse(controller.ui.value.state?.playing == true)
    }

    @Test
    fun endOfTrackTimerPausesWhilePausedAndReschedulesOnResumeAndSeek() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state(playing = true))
        controller.setSleepTimer("end")
        assertEquals(nowMs + 168_000L, controller.ui.value.sleepTimerEndsAt)

        // Pausing cancels the wall-clock job; it must not fire while paused.
        controller.ingestState(state(playing = false))
        testScheduler.advanceTimeBy(200_000L)
        testScheduler.runCurrent()
        assertNull(server.takeRequest(100, TimeUnit.MILLISECONDS))
        assertEquals("end", controller.ui.value.sleepTimerMode)

        // Resuming re-arms the remaining track time.
        controller.ingestState(state(playing = true))
        testScheduler.advanceTimeBy(167_000L)
        testScheduler.runCurrent()
        assertNull(server.takeRequest(100, TimeUnit.MILLISECONDS))

        // A seek to 120 s leaves 60 s, so the timer is rescheduled to 60 s.
        enqueueState(state(playing = true).copy(positionMs = 120_000L))
        controller.seekTo(120_000L)
        val seek = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/seek", seek.requestUrl?.encodedPath)
        assertEquals(nowMs + 60_000L, controller.ui.value.sleepTimerEndsAt)
        testScheduler.advanceTimeBy(59_000L)
        testScheduler.runCurrent()
        assertNull(server.takeRequest(100, TimeUnit.MILLISECONDS))

        enqueueState(state(playing = false))
        testScheduler.advanceTimeBy(1_000L)
        testScheduler.runCurrent()
        val pause = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/pause", pause.requestUrl?.encodedPath)
        assertEquals("off", controller.ui.value.sleepTimerMode)
        assertFalse(controller.ui.value.state?.playing == true)
    }

    @Test
    fun endOfTrackTimerUnknownDurationWaitsForTrackChangeInsteadOfFiringAfterOneSecond() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        val unknownDurationTrack = track().copy(durationMs = null)
        controller.ingestState(
            state(playing = true).copy(
                track = unknownDurationTrack,
                trackKey = "spotify:track:abc",
            ),
        )
        controller.setSleepTimer("end")
        assertEquals("end", controller.ui.value.sleepTimerMode)
        assertNull(controller.ui.value.sleepTimerEndsAt)
        assertEquals(
            "Pausing when this track ends.",
            sleepTimerSummary(
                controller.ui.value.sleepTimerMode,
                controller.ui.value.sleepTimerEndsAt,
                nowMs,
                playing = true,
                trackRemainingMs = null,
            ),
        )

        testScheduler.advanceTimeBy(10_000L)
        testScheduler.runCurrent()
        assertNull(server.takeRequest(100, TimeUnit.MILLISECONDS))

        enqueueState(state(playing = false))
        val nextTrack = track().copy(trackId = "spotify:track:def", title = "Next Song")
        controller.ingestState(
            state(playing = true).copy(
                track = nextTrack,
                trackKey = "spotify:track:def",
                positionMs = 0L,
            ),
        )
        val pause = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/pause", pause.requestUrl?.encodedPath)
        assertEquals("off", controller.ui.value.sleepTimerMode)
    }

    @Test
    fun endOfTrackTimerFreezesPausedCountdownAndResumesAccurately() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state(playing = true))
        controller.setSleepTimer("end")
        val initialEndsAt = nowMs + 168_000L
        assertEquals(initialEndsAt, controller.ui.value.sleepTimerEndsAt)

        controller.ingestState(state(playing = false))
        assertEquals(initialEndsAt, controller.ui.value.sleepTimerEndsAt)

        // Wall clock and coroutine time advance while paused: no fire, frozen target.
        nowMs += 300_000L
        testScheduler.advanceTimeBy(300_000L)
        testScheduler.runCurrent()
        assertNull(server.takeRequest(100, TimeUnit.MILLISECONDS))
        assertEquals("end", controller.ui.value.sleepTimerMode)
        assertEquals(initialEndsAt, controller.ui.value.sleepTimerEndsAt)
        assertEquals(
            "Pausing at the end of this track (2:48).",
            sleepTimerSummary(
                controller.ui.value.sleepTimerMode,
                controller.ui.value.sleepTimerEndsAt,
                nowMs,
                playing = false,
                trackRemainingMs = 168_000L,
            ),
        )

        controller.ingestState(state(playing = true))
        assertEquals(nowMs + 168_000L, controller.ui.value.sleepTimerEndsAt)
        testScheduler.advanceTimeBy(167_000L)
        testScheduler.runCurrent()
        assertNull(server.takeRequest(100, TimeUnit.MILLISECONDS))
        enqueueState(state(playing = false))
        testScheduler.advanceTimeBy(1_000L)
        testScheduler.runCurrent()
        val pause = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/pause", pause.requestUrl?.encodedPath)
        assertEquals("off", controller.ui.value.sleepTimerMode)
    }

    @Test
    fun endOfTrackTimerPausesOnRepeatOneBoundary() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state(playing = true).copy(repeat = "track"))
        controller.setSleepTimer("end")
        assertEquals(nowMs + 168_000L, controller.ui.value.sleepTimerEndsAt)

        // Repeat-one restarts the same track key at position 0 just before the
        // old boundary; this is an end-of-track wrap, not a user seek.
        nowMs += 167_500L
        enqueueState(state(playing = false).copy(repeat = "track"))
        controller.ingestState(
            state(playing = true).copy(
                repeat = "track",
                positionMs = 0L,
            ),
        )
        val pause = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/pause", pause.requestUrl?.encodedPath)
        assertEquals("off", controller.ui.value.sleepTimerMode)
        assertTrue(controller.ui.value.banner?.text?.contains("End of track") == true)
    }

    @Test
    fun endOfTrackTimerExplicitSeekNearOldBoundaryReschedulesInsteadOfPausing() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(
            state(playing = true).copy(
                repeat = "track",
                positionMs = 170_000L,
            ),
        )
        controller.setSleepTimer("end")
        assertEquals(nowMs + 10_000L, controller.ui.value.sleepTimerEndsAt)

        nowMs += 9_500L
        enqueueState(
            state(playing = true).copy(
                repeat = "track",
                positionMs = 0L,
            ),
        )
        controller.seekTo(0L)
        val seek = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/seek", seek.requestUrl?.encodedPath)
        assertEquals("end", controller.ui.value.sleepTimerMode)
        assertEquals(nowMs + 180_000L, controller.ui.value.sleepTimerEndsAt)

        testScheduler.advanceTimeBy(179_000L)
        testScheduler.runCurrent()
        assertNull(server.takeRequest(100, TimeUnit.MILLISECONDS))
        enqueueState(state(playing = false).copy(repeat = "track"))
        testScheduler.advanceTimeBy(1_000L)
        testScheduler.runCurrent()
        val pause = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/pause", pause.requestUrl?.encodedPath)
        assertEquals("off", controller.ui.value.sleepTimerMode)
    }

    @Test
    fun invalidEndTimerRequestDoesNotCancelExistingTimer() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state(playing = true))
        controller.setSleepTimer("15")
        val endsAt = controller.ui.value.sleepTimerEndsAt
        assertEquals(nowMs + 15 * 60_000L, endsAt)

        controller.ingestState(
            state(playing = false, playback = "stopped").copy(
                track = null,
                trackKey = "",
            ),
        )
        controller.setSleepTimer("end")
        assertEquals("15", controller.ui.value.sleepTimerMode)
        assertEquals(endsAt, controller.ui.value.sleepTimerEndsAt)
        assertTrue(controller.ui.value.banner?.text?.contains("Play a track") == true)

        controller.setSleepTimer("bogus")
        assertEquals("15", controller.ui.value.sleepTimerMode)
        assertEquals(endsAt, controller.ui.value.sleepTimerEndsAt)
    }
}
