package dev.remoteaudio.control.data

import java.util.Base64
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PairingTest {
    private val origin = "https://control.example"
    private val grant = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

    private fun qrPayload(
        origin: String = this.origin,
        grant: String = this.grant,
        version: Int? = null,
        extra: String = "",
    ): String {
        val versionPart = if (version == null) "" else """"v":$version,"""
        val json = """{$versionPart"origin":"$origin","grant":"$grant"$extra}"""
        val encoded = Base64.getUrlEncoder().withoutPadding().encodeToString(json.toByteArray(Charsets.UTF_8))
        return PAIRING_QR_PREFIX + encoded
    }

    @Test
    fun parsesValidQrPayloadAndNormalizesGrant() {
        val result = parsePairingQr(qrPayload(grant = grant.lowercase()))
        assertTrue(result is PairingParseResult.Success)
        val candidate = (result as PairingParseResult.Success).candidate
        assertEquals("https://control.example", candidate.server.origin)
        assertEquals("https://control.example/", candidate.server.baseUrl)
        assertEquals(grant, candidate.grant)
        assertEquals(true, candidate.server.https)
    }

    @Test
    fun acceptsVersionOneAndRejectsUnknownOrMalformedPayloads() {
        assertTrue(parsePairingQr(qrPayload(version = 1)) is PairingParseResult.Success)
        assertTrue(parsePairingQr(qrPayload(version = 2)) is PairingParseResult.Failure)
        assertTrue(parsePairingQr("https://control.example/pair?grant=secret") is PairingParseResult.Failure)
        assertTrue(parsePairingQr("remoteaudio-pair:v1:%%%") is PairingParseResult.Failure)
        assertTrue(
            parsePairingQr(PAIRING_QR_PREFIX + Base64.getUrlEncoder().withoutPadding().encodeToString("""{"origin":"https://control.example"}""".toByteArray()))
                is PairingParseResult.Failure,
        )
        assertTrue(parsePairingQr("x".repeat(5000)) is PairingParseResult.Failure)
    }

    @Test
    fun rejectsCleartextAndNonOriginHostsByDefault() {
        for (badOrigin in listOf(
            "http://control.example",
            "https://user:pass@control.example",
            "https://control.example/path",
            "https://control.example?x=1",
            "not a url",
        )) {
            val result = parsePairingQr(qrPayload(origin = badOrigin))
            assertTrue("expected failure for $badOrigin", result is PairingParseResult.Failure)
        }
    }

    @Test
    fun rejectsInvalidGrantShapes() {
        for (badGrant in listOf(
            "",
            "ABC",
            "ABCDEFGHIJKLMNOPQRSTUVWXYZ23456", // 31 chars
            "ABCDEFGHIJKLMNOPQRSTUVWXYZ2345678", // 33 chars
            "ABCDEFGHIJKLMNOPQRSTUVWXYZ234560", // 0 is not base32
            "ABCDEFGHIJKLMNOPQRSTUVWXYZ234561", // 1 is not base32
        )) {
            val result = parsePairingQr(qrPayload(grant = badGrant))
            assertTrue("expected failure for grant '$badGrant'", result is PairingParseResult.Failure)
        }
    }

    @Test
    fun manualFallbackAcceptsGroupedCodeAndRejectsHttp() {
        val grouped = "abcd-efgh-ijkl-mnop-qrst-uvwx-yz23-4567"
        val success = parseManualPairing("https://control.example:8443", grouped)
        assertTrue(success is PairingParseResult.Success)
        val candidate = (success as PairingParseResult.Success).candidate
        assertEquals("https://control.example:8443", candidate.server.origin)
        assertEquals(grant, candidate.grant)
        assertEquals(8443, candidate.server.port)

        val http = parseManualPairing("http://control.example", grant)
        assertTrue(http is PairingParseResult.Failure)
        assertTrue((http as PairingParseResult.Failure).message.contains("HTTPS", ignoreCase = true))

        assertTrue(parseManualPairing("https://control.example", "short") is PairingParseResult.Failure)
        assertNull(normalizePairingGrant("not-a-valid-code"))
        assertNotNull(normalizePairingGrant(grouped))
    }

    @Test
    fun formatsGrantForDisplay() {
        assertEquals("ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567", formatPairingGrant(grant))
        assertNull(formatPairingGrant("bad"))
    }
}
