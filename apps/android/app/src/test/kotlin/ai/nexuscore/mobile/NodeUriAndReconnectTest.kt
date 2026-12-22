package ai.nexuscore.mobile

import ai.nexuscore.mobile.core.models.NodeConnectUri
import ai.nexuscore.mobile.core.models.NodeQrPayload
import ai.nexuscore.mobile.core.models.NodeRole
import ai.nexuscore.mobile.core.models.ReconnectPolicy
import ai.nexuscore.mobile.core.network.ReconnectController
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class NodeUriAndReconnectTest {
    @Test
    fun buildAndParseQrUriRoundTrips() {
        val original = NodeQrPayload(
            nodeId = "node-desktop-1",
            displayName = "青柠电脑",
            role = NodeRole.DESKTOP,
            address = "192.168.1.25",
            port = 43110,
            tls = false,
            pairCode = "NXC-ABCD-EFGH-1234",
            expiresAt = "2026-12-22T15:00:00.000Z",
        )
        val uri = NodeConnectUri.build(original)
        assertTrue(uri.startsWith("nexuscore://pair?"))
        val parsed = NodeConnectUri.parse(uri)
        assertEquals(original, parsed)
    }

    @Test
    fun rejectsInvalidHostsAndVersions() {
        assertThrows(IllegalArgumentException::class.java) {
            NodeConnectUri.parse("https://example.com")
        }
        assertThrows(IllegalArgumentException::class.java) {
            NodeConnectUri.parse(
                "nexuscore://pair?v=2&node_id=a&name=b&role=desktop&host=127.0.0.1&port=43110&tls=0&code=123456&exp=2026-12-22T00:00:00Z",
            )
        }
    }

    @Test
    fun reconnectBackoffStopsAtMaxRetries() {
        val controller = ReconnectController(
            ReconnectPolicy(initialDelayMs = 1000L, maxDelayMs = 8000L, maxRetries = 3, jitterRatio = 0.0),
        )
        assertEquals(1000L, controller.computeDelayMs(0))
        assertEquals(2000L, controller.computeDelayMs(1))
        assertEquals(4000L, controller.computeDelayMs(2))
        assertNull(controller.computeDelayMs(3))
    }
}
