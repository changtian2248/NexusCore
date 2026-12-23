package ai.nexuscore.mobile.core.qr

import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.LuminanceSource
import com.google.zxing.MultiFormatReader
import com.google.zxing.NotFoundException
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer

/**
 * 纯 JVM 可测试的 ZXing 二维码解码器（无 Google Play 服务依赖，国内机型离线可用）。
 */
object QrDecodeHelper {
    private fun createReader(): MultiFormatReader = MultiFormatReader().apply {
        setHints(
            mapOf(
                DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
                DecodeHintType.TRY_HARDER to true,
                DecodeHintType.CHARACTER_SET to "UTF-8",
            ),
        )
    }

    /**
     * 从 CameraX YUV_420_888 的 Y 平面字节数组解码二维码。
     * 正确处理 rowStride 与 pixelStride，不假装扫到任何内容。
     */
    fun decodeYPlane(
        yData: ByteArray,
        width: Int,
        height: Int,
        rowStride: Int,
        pixelStride: Int = 1,
    ): String? {
        if (width <= 0 || height <= 0 || rowStride <= 0 || pixelStride <= 0) return null
        val packed = if (rowStride == width && pixelStride == 1 && yData.size >= width * height) {
            yData
        } else {
            val out = ByteArray(width * height)
            for (row in 0 until height) {
                val srcRowOffset = row * rowStride
                val dstRowOffset = row * width
                for (col in 0 until width) {
                    val srcIdx = srcRowOffset + col * pixelStride
                    if (srcIdx >= yData.size) return null
                    out[dstRowOffset + col] = yData[srcIdx]
                }
            }
            out
        }
        return decodeSource(
            PlanarYUVLuminanceSource(
                packed,
                width,
                height,
                0,
                0,
                width,
                height,
                false,
            ),
        )
    }

    fun decodeArgb(pixels: IntArray, width: Int, height: Int): String? {
        if (width <= 0 || height <= 0 || pixels.size < width * height) return null
        return decodeSource(RGBLuminanceSource(width, height, pixels))
    }

    private fun decodeSource(source: LuminanceSource): String? {
        val reader = createReader()
        return try {
            val bitmap = BinaryBitmap(HybridBinarizer(source))
            reader.decodeWithState(bitmap).text?.takeIf { it.isNotBlank() }
        } catch (_: NotFoundException) {
            null
        } catch (_: Exception) {
            null
        } finally {
            reader.reset()
        }
    }
}
