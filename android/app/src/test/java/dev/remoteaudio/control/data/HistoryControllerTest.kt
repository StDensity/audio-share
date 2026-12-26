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
class HistoryControllerTest {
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
        val parentScheduler =
            (testScope.coroutineContext[kotlin.coroutines.ContinuationInterceptor] as? TestDispatcher)?.scheduler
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

    private fun enqueueJson(body: String, status: Int = 200) {
        server.enqueue(MockResponse().setResponseCode(status).setBody(body))
    }

    private fun state() = StatePayload(
        available = true,
        connection = "connected",
        serverTime = "2026-12-18T12:00:00Z",
        playing = false,
        stopped = false,
        playback = "idle",
        track = Track(
            title = "Song",
            artist = "Artist",
            album = "Album",
            artworkUrl = "https://images.example/cover.jpg",
            durationMs = 180_000L,
            trackId = "spotify:track:abc",
        ),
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

    private fun historyJson(
        items: String,
        offset: Int = 0,
        limit: Int = 20,
        total: Int = 2,
        hasMore: Boolean = false,
    ): String = """
        {
          "source": "mock",
          "available": true,
          "items": [$items],
          "offset": $offset,
          "limit": $limit,
          "total": $total,
          "hasMore": $hasMore
        }
    """.trimIndent()

    @Test
    fun historyLoadsIndependentlyOfHomeAndPreservesRepeats() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())
        enqueueJson(
            historyJson(
                items = """
                    {"uri":"spotify:track:repeat","name":"Repeat Song","artists":["Artist"],"album":"Album"},
                    {"uri":"spotify:track:repeat","name":"Repeat Song","artists":["Artist"],"album":"Album"}
                """.trimIndent(),
                offset = 0,
                limit = 20,
                total = 21,
                hasMore = true,
            ),
        )
        controller.setLibraryTab(LibraryTab.History)

        val request = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/history", request.requestUrl?.encodedPath)
        assertEquals("0", request.requestUrl?.queryParameter("offset"))
        assertEquals("20", request.requestUrl?.queryParameter("limit"))
        val history = controller.ui.value.history
        assertNotNull(history)
        assertEquals(2, history!!.items.size)
        assertEquals("spotify:track:repeat", history.items[0].uri)
        assertEquals("spotify:track:repeat", history.items[1].uri)
        assertTrue(history.hasMore == true)
        assertFalse(controller.ui.value.historyBusy)
        assertNull(controller.ui.value.historyStatus)
        assertTrue(plainStore.getString("cache_history_v1")!!.contains("Repeat Song"))
    }

    @Test
    fun showMoreGrowsPrefixReplacesPageAndStopsAtActualEnd() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())
        enqueueJson(
            historyJson(
                items = """
                    {"uri":"spotify:track:repeat","name":"Repeat Song","artists":["Artist"],"album":"Album"},
                    {"uri":"spotify:track:repeat","name":"Repeat Song","artists":["Artist"],"album":"Album"}
                """.trimIndent(),
                offset = 0,
                limit = 20,
                total = 3,
                hasMore = true,
            ),
        )
        controller.setLibraryTab(LibraryTab.History)
        server.takeRequest(1, TimeUnit.SECONDS)

        enqueueJson(
            historyJson(
                items = """
                    {"uri":"spotify:track:repeat","name":"Repeat Song","artists":["Artist"],"album":"Album"},
                    {"uri":"spotify:track:repeat","name":"Repeat Song","artists":["Artist"],"album":"Album"},
                    {"uri":"spotify:track:three","name":"Third Song","artists":["Artist"],"album":"Album"}
                """.trimIndent(),
                offset = 0,
                limit = 40,
                total = 3,
                hasMore = false,
            ),
        )
        controller.loadMoreHistory()
        val more = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/history", more.requestUrl?.encodedPath)
        assertEquals("0", more.requestUrl?.queryParameter("offset"))
        assertEquals("40", more.requestUrl?.queryParameter("limit"))
        val items = controller.ui.value.history?.items.orEmpty()
        assertEquals(3, items.size)
        assertEquals(
            listOf("spotify:track:repeat", "spotify:track:repeat", "spotify:track:three"),
            items.map { it.uri },
        )
        assertFalse(controller.ui.value.history?.hasMore == true)
        assertFalse(controller.ui.value.historyLoadingMore)

        controller.loadMoreHistory()
        assertNull(server.takeRequest(200, TimeUnit.MILLISECONDS))
    }

    @Test
    fun loadMoreFailureKeepsItemsAndRetryRepeatsSamePrefix() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())
        enqueueJson(
            historyJson(
                items = """{"uri":"spotify:track:one","name":"One","artists":["Artist"],"album":"Album"}""",
                offset = 0,
                limit = 20,
                total = 2,
                hasMore = true,
            ),
        )
        controller.setLibraryTab(LibraryTab.History)
        server.takeRequest(1, TimeUnit.SECONDS)

        enqueueJson("""{"error":"Discovery timed out. Try again."}""", status = 504)
        controller.loadMoreHistory()
        val failed = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("0", failed.requestUrl?.queryParameter("offset"))
        assertEquals("40", failed.requestUrl?.queryParameter("limit"))
        assertEquals(1, controller.ui.value.history?.items?.size)
        assertFalse(controller.ui.value.historyLoadingMore)
        assertTrue(controller.ui.value.historyStatus?.isError == true)
        assertTrue(controller.ui.value.historyStatus?.text?.contains("timed out") == true)

        enqueueJson(
            historyJson(
                items = """
                    {"uri":"spotify:track:one","name":"One","artists":["Artist"],"album":"Album"},
                    {"uri":"spotify:track:two","name":"Two","artists":["Artist"],"album":"Album"}
                """.trimIndent(),
                offset = 0,
                limit = 40,
                total = 2,
                hasMore = false,
            ),
        )
        controller.loadMoreHistory()
        val retried = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("0", retried.requestUrl?.queryParameter("offset"))
        assertEquals("40", retried.requestUrl?.queryParameter("limit"))
        assertEquals(2, controller.ui.value.history?.items?.size)
        assertNull(controller.ui.value.historyStatus)
    }

    @Test
    fun initialHistoryFailureShowsHonestErrorWithoutClearingHome() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())
        enqueueJson("""{"error":"unavailable"}""", status = 503)
        controller.setLibraryTab(LibraryTab.History)
        server.takeRequest(1, TimeUnit.SECONDS)

        assertEquals(false, controller.ui.value.history?.available)
        assertTrue(controller.ui.value.historyStatus?.isError == true)
        assertTrue(controller.ui.value.historyStatus?.text?.contains("Discovery is unavailable") == true)
        assertFalse(controller.ui.value.historyBusy)
        assertFalse(controller.ui.value.historyLoadingMore)

        enqueueJson(
            historyJson(
                items = """{"uri":"spotify:track:one","name":"One","artists":["Artist"],"album":"Album"}""",
                offset = 0,
                limit = 20,
                total = 1,
                hasMore = false,
            ),
        )
        controller.setLibraryTab(LibraryTab.History)
        val retried = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/history", retried.requestUrl?.encodedPath)
        assertEquals(true, controller.ui.value.history?.available)
        assertEquals(1, controller.ui.value.history?.items?.size)
        assertNull(controller.ui.value.historyStatus)
    }

    @Test
    fun showMoreReplacesShiftedNewestFirstSnapshotWithoutDedupingRepeats() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())
        enqueueJson(
            historyJson(
                items = """
                    {"uri":"spotify:track:repeat","name":"Repeat Song","artists":["Artist"],"album":"Album"},
                    {"uri":"spotify:track:repeat","name":"Repeat Song","artists":["Artist"],"album":"Album"}
                """.trimIndent(),
                offset = 0,
                limit = 20,
                total = 21,
                hasMore = true,
            ),
        )
        controller.setLibraryTab(LibraryTab.History)
        server.takeRequest(1, TimeUnit.SECONDS)

        // Two new plays shift the newest-first snapshot before Show more.
        enqueueJson(
            historyJson(
                items = """
                    {"uri":"spotify:track:new-one","name":"New One","artists":["Artist"],"album":"Album"},
                    {"uri":"spotify:track:new-two","name":"New Two","artists":["Artist"],"album":"Album"},
                    {"uri":"spotify:track:repeat","name":"Repeat Song","artists":["Artist"],"album":"Album"},
                    {"uri":"spotify:track:repeat","name":"Repeat Song","artists":["Artist"],"album":"Album"},
                    {"uri":"spotify:track:third","name":"Third Song","artists":["Artist"],"album":"Album"}
                """.trimIndent(),
                offset = 0,
                limit = 40,
                total = 23,
                hasMore = false,
            ),
        )
        controller.loadMoreHistory()
        val more = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("0", more.requestUrl?.queryParameter("offset"))
        assertEquals("40", more.requestUrl?.queryParameter("limit"))
        assertEquals(
            listOf(
                "spotify:track:new-one",
                "spotify:track:new-two",
                "spotify:track:repeat",
                "spotify:track:repeat",
                "spotify:track:third",
            ),
            controller.ui.value.history?.items?.map { it.uri },
        )
        assertEquals(23, controller.ui.value.history?.total)
        assertFalse(controller.ui.value.history?.hasMore == true)
    }

    @Test
    fun constantSizeRotationReplacesPrefixWithoutOffsetDriftOrDeduping() = runTest {
        val controller = newController(backgroundScope)
        login(controller)
        controller.showTab(MainTab.Search)
        controller.ingestState(state())
        enqueueJson(
            historyJson(
                items = """
                    {"uri":"spotify:track:repeat","name":"Repeat Song","artists":["Artist"],"album":"Album"},
                    {"uri":"spotify:track:repeat","name":"Repeat Song","artists":["Artist"],"album":"Album"}
                """.trimIndent(),
                offset = 0,
                limit = 20,
                total = 25,
                hasMore = true,
            ),
        )
        controller.setLibraryTab(LibraryTab.History)
        server.takeRequest(1, TimeUnit.SECONDS)

        // Total stays 25 while a new play rotates one older entry off the end.
        enqueueJson(
            historyJson(
                items = """
                    {"uri":"spotify:track:new-one","name":"New One","artists":["Artist"],"album":"Album"},
                    {"uri":"spotify:track:repeat","name":"Repeat Song","artists":["Artist"],"album":"Album"},
                    {"uri":"spotify:track:repeat","name":"Repeat Song","artists":["Artist"],"album":"Album"}
                """.trimIndent(),
                offset = 0,
                limit = 40,
                total = 25,
                hasMore = false,
            ),
        )
        controller.loadMoreHistory()
        val more = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("0", more.requestUrl?.queryParameter("offset"))
        assertEquals("40", more.requestUrl?.queryParameter("limit"))
        assertEquals(
            listOf(
                "spotify:track:new-one",
                "spotify:track:repeat",
                "spotify:track:repeat",
            ),
            controller.ui.value.history?.items?.map { it.uri },
        )
        assertEquals(25, controller.ui.value.history?.total)
    }

    @Test
    fun staleCachedHistoryKeepsLoadedPagesOnRefreshFailureWithoutRetryLoop() = runTest {
        val first = newController(backgroundScope)
        login(first)
        first.showTab(MainTab.Search)
        first.ingestState(state())
        enqueueJson(
            historyJson(
                items = """
                    {"uri":"spotify:track:repeat","name":"Repeat Song","artists":["Artist"],"album":"Album"},
                    {"uri":"spotify:track:repeat","name":"Repeat Song","artists":["Artist"],"album":"Album"}
                """.trimIndent(),
                offset = 0,
                limit = 20,
                total = 3,
                hasMore = true,
            ),
        )
        first.setLibraryTab(LibraryTab.History)
        server.takeRequest(1, TimeUnit.SECONDS)
        assertNotNull(plainStore.getString("cache_history_v1"))

        val restarted = newController(backgroundScope)
        assertEquals(AuthState.Main, restarted.ui.value.auth)
        assertEquals(2, restarted.ui.value.history?.items?.size)
        restarted.showTab(MainTab.Search)
        restarted.ingestState(state())

        enqueueJson("""{"error":"temporary outage"}""", status = 503)
        restarted.setLibraryTab(LibraryTab.History)
        val failed = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/history", failed.requestUrl?.encodedPath)
        assertEquals(2, restarted.ui.value.history?.items?.size)
        assertEquals(true, restarted.ui.value.history?.available)
        assertTrue(restarted.ui.value.historyStatus?.isError == true)
        assertFalse(restarted.ui.value.historyBusy)

        // Repeated state updates and revisits must not hot-loop the failed refresh.
        restarted.showTab(MainTab.Library)
        restarted.ingestState(state())
        restarted.setLibraryTab(LibraryTab.History)
        restarted.ingestState(state())
        assertNull(server.takeRequest(200, TimeUnit.MILLISECONDS))
        assertEquals(2, restarted.ui.value.history?.items?.size)

        enqueueJson(
            historyJson(
                items = """{"uri":"spotify:track:fresh","name":"Fresh","artists":["Artist"],"album":"Album"}""",
                offset = 0,
                limit = 20,
                total = 1,
                hasMore = false,
            ),
        )
        restarted.loadHistory(true)
        val refreshed = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("0", refreshed.requestUrl?.queryParameter("offset"))
        assertEquals("20", refreshed.requestUrl?.queryParameter("limit"))
        assertEquals(listOf("spotify:track:fresh"), restarted.ui.value.history?.items?.map { it.uri })
        assertNull(restarted.ui.value.historyStatus)
        restarted.ingestState(state())
        assertNull(server.takeRequest(200, TimeUnit.MILLISECONDS))
    }
}
