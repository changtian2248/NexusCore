package ai.nexuscore.mobile

import ai.nexuscore.mobile.core.models.NodeConnectUri
import ai.nexuscore.mobile.core.models.NodeQrPayload
import ai.nexuscore.mobile.core.models.NodeRole
import ai.nexuscore.mobile.core.qr.QrDecodeHelper
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class QrDecodeHelperTest {
    @Test
    fun decodesGeneratedNodePairQrFromArgbAndPaddedYPlane() {
        val uri = NodeConnectUri.build(
            NodeQrPayload(
                nodeId = "desktop-qr-1",
                displayName = "工作台",
                role = NodeRole.DESKTOP,
                address = "192.168.1.42",
                port = 43110,
                tls = false,
                pairCode = "NXC-1234-5678-90AB",
                expiresAt = "2026-12-23T12:00:00.000Z",
            ),
        )
        val size = 240
        val matrix = QRCodeWriter().encode(uri, BarcodeFormat.QR_CODE, size, size)

        val argb = IntArray(size * size)
        val rowStride = size + 16
        val yPlane = ByteArray(rowStride * size)
        for (y in 0 until size) {
            for (x in 0 until size) {
                val dark = matrix.get(x, y)
                argb[y * size + x] = if (dark) 0xFF000000.toInt() else 0xFFFFFFFF.toInt()
                yPlane[y * rowStride + x] = if (dark) 16.toByte() else 235.toByte()
            }
        }

        assertEquals(uri, QrDecodeHelper.decodeArgb(argb, size, size))
        assertEquals(uri, QrDecodeHelper.decodeYPlane(yPlane, size, size, rowStride = rowStride, pixelStride = 1))
    }

    @Test
    fun blankFrameReturnsNullWithoutFabricatingResult() {
        val blank = ByteArray(128 * 128) { 200.toByte() }
        assertNull(QrDecodeHelper.decodeYPlane(blank, 128, 128, rowStride = 128))
        assertNull(QrDecodeHelper.decodeYPlane(ByteArray(0), 0, 0, rowStride = 0))
    }
}
