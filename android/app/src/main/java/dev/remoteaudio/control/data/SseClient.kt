package dev.remoteaudio.control.data

import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException

data class SseEvent(val id: String?, val name: String, val data: String)

/** Incremental server-sent-events parser for the control API's framed JSON. */
class SseParser {
    private val data = StringBuilder()
    private var eventName: String? = null
    private var eventId: String? = null

    /** Feed one line (without trailing CR/LF). Returns a completed event on a blank line. */
    fun feedLine(rawLine: String): SseEvent? {
        val line = rawLine.removeSuffix("\r")
        if (line.isEmpty()) {
            if (data.isEmpty() && eventName == null) return null
            val payload = data.toString().trimEnd('\n')
            val event = SseEvent(
                id = eventId,
                name = eventName?.takeIf { it.isNotBlank() } ?: "message",
                data = payload,
            )
            data.setLength(0)
            eventName = null
            // The id persists across events per the SSE specification; the
            // control server sends one on every frame.
            return event
        }
        if (line.startsWith(":")) return null
        val colon = line.indexOf(':')
        val field = if (colon < 0) line else line.substring(0, colon)
        var value = if (colon < 0) "" else line.substring(colon + 1)
        if (value.startsWith(" ")) value = value.substring(1)
        when (field) {
            "event" -> eventName = value
            "data" -> {
                if (data.isNotEmpty()) data.append('\n')
                data.append(value)
            }
            "id" -> if (!value.contains('\u0000')) eventId = value
            else -> Unit // retry and unknown fields are ignored
        }
        return null
    }

    fun reset() {
        data.setLength(0)
        eventName = null
        eventId = null
    }
}

interface SseListener {
    fun onOpen()
    fun onEvent(event: SseEvent)
    fun onError(error: Throwable)
    fun onClosed()
}

/** One cancellable SSE HTTP call. Callbacks run on OkHttp's reader thread. */
class SseConnection(
    client: OkHttpClient,
    request: Request,
    private val onUnauthorized: () -> Unit,
    private val listener: SseListener,
) {
    private val call: Call = client.newCall(request)

    fun start() {
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                if (!call.isCanceled()) listener.onError(e)
            }

            override fun onResponse(call: Call, response: Response) {
                try {
                    response.use { resp ->
                        if (resp.code == 401) {
                            onUnauthorized()
                            return
                        }
                        if (!resp.isSuccessful) {
                            listener.onError(ApiException(resp.code, "events request failed (${resp.code})"))
                            return
                        }
                        val body = resp.body ?: run {
                            listener.onError(IOException("empty event stream"))
                            return
                        }
                        listener.onOpen()
                        val parser = SseParser()
                        val source = body.source()
                        while (!call.isCanceled()) {
                            val line = source.readUtf8Line() ?: break
                            val event = parser.feedLine(line) ?: continue
                            listener.onEvent(event)
                        }
                        if (!call.isCanceled()) listener.onClosed()
                    }
                } catch (e: Exception) {
                    if (!call.isCanceled()) listener.onError(e)
                }
            }
        })
    }

    fun cancel() {
        call.cancel()
    }
}
