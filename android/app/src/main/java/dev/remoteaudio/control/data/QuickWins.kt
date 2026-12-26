package dev.remoteaudio.control.data

import dev.remoteaudio.control.util.formatTime

const val MAX_RECENT_SEARCHES = 6
val SLEEP_TIMER_MODES = listOf("off", "15", "30", "60", "end")

fun normalizeRecentSearch(query: String): String =
    query.trim().replace(Regex("\\s+"), " ").take(120)

fun normalizeHistoryPage(data: HistoryData, fallbackOffset: Int, fallbackLimit: Int): HistoryData {
    val offset = (data.offset ?: fallbackOffset).takeIf { it >= 0 } ?: fallbackOffset
    val limit = (data.limit ?: fallbackLimit).takeIf { it > 0 } ?: fallbackLimit
    val total = (data.total ?: (offset + data.items.size)).takeIf { it >= 0 } ?: (offset + data.items.size)
    return data.copy(
        available = data.available == true,
        offset = offset,
        limit = limit,
        total = total,
        hasMore = data.hasMore == true,
    )
}

fun historyWindowLimit(data: HistoryData?): Int {
    val limit = (data?.limit ?: HISTORY_PAGE_SIZE).takeIf { it > 0 } ?: HISTORY_PAGE_SIZE
    val count = data?.items?.size ?: 0
    return minOf(HISTORY_MAX_LIMIT, maxOf(HISTORY_PAGE_SIZE, limit, count))
}

fun historyCanLoadMore(data: HistoryData?): Boolean =
    data?.available == true &&
        data.hasMore == true &&
        historyWindowLimit(data) < HISTORY_MAX_LIMIT

/** Add a search to the front of a six-entry, case-insensitively unique list. */
fun addRecentSearch(list: List<String>, query: String): List<String> {
    val term = normalizeRecentSearch(query)
    if (term.isEmpty()) return list.take(MAX_RECENT_SEARCHES)
    val key = term.lowercase()
    return (listOf(term) + list.filter { normalizeRecentSearch(it).lowercase() != key })
        .map { normalizeRecentSearch(it) }
        .filter { it.isNotEmpty() }
        .distinctBy { it.lowercase() }
        .take(MAX_RECENT_SEARCHES)
}

fun parseRecentSearches(raw: String?): List<String> {
    if (raw.isNullOrEmpty()) return emptyList()
    return raw.split('\n')
        .map { normalizeRecentSearch(it) }
        .filter { it.isNotEmpty() }
        .distinctBy { it.lowercase() }
        .take(MAX_RECENT_SEARCHES)
}

fun encodeRecentSearches(list: List<String>): String =
    list.map { normalizeRecentSearch(it) }.filter { it.isNotEmpty() }.take(MAX_RECENT_SEARCHES).joinToString("\n")

fun sleepTimerDurationMs(mode: String, remainingTrackMs: Long): Long = when (mode) {
    "15" -> 15 * 60_000L
    "30" -> 30 * 60_000L
    "60" -> 60 * 60_000L
    "end" -> maxOf(1000L, remainingTrackMs)
    else -> 0L
}

fun sleepTimerSummary(
    mode: String,
    endsAt: Long?,
    now: Long,
    playing: Boolean = true,
    trackRemainingMs: Long? = null,
): String {
    if (mode == "off") return "Sleep timer off."
    if (mode == "end") {
        val remaining = when {
            !playing && trackRemainingMs != null -> maxOf(0L, trackRemainingMs)
            endsAt != null -> maxOf(0L, endsAt - now)
            else -> 0L
        }
        return if (remaining > 0) {
            "Pausing at the end of this track (${formatTime(remaining)})."
        } else {
            "Pausing when this track ends."
        }
    }
    if (endsAt == null) return "Sleep timer off."
    val remaining = maxOf(0L, endsAt - now)
    return "Pausing in ${formatTime(remaining)}."
}
