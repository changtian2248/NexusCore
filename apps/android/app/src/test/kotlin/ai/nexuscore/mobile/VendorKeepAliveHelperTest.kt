package ai.nexuscore.mobile

import ai.nexuscore.mobile.core.platform.DeviceVendorFamily
import ai.nexuscore.mobile.core.platform.VendorKeepAliveHelper
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VendorKeepAliveHelperTest {
    @Test
    fun detectsAllSupportedVendorFamilies() {
        assertEquals(DeviceVendorFamily.XIAOMI, VendorKeepAliveHelper.detectVendorFamily("Xiaomi", "Redmi"))
        assertEquals(DeviceVendorFamily.XIAOMI, VendorKeepAliveHelper.detectVendorFamily("Xiaomi", "POCO"))
        assertEquals(DeviceVendorFamily.HUAWEI, VendorKeepAliveHelper.detectVendorFamily("HUAWEI", "HONOR"))
        assertEquals(DeviceVendorFamily.OPPO, VendorKeepAliveHelper.detectVendorFamily("OnePlus", "OnePlus"))
        assertEquals(DeviceVendorFamily.OPPO, VendorKeepAliveHelper.detectVendorFamily("realme", "realme"))
        assertEquals(DeviceVendorFamily.VIVO, VendorKeepAliveHelper.detectVendorFamily("vivo", "iQOO"))
        assertEquals(DeviceVendorFamily.SAMSUNG, VendorKeepAliveHelper.detectVendorFamily("samsung", "samsung"))
        assertEquals(DeviceVendorFamily.STOCK_ANDROID, VendorKeepAliveHelper.detectVendorFamily("Google", "google"))
    }

    @Test
    fun buildsBilingualGuidesWithFallbackSettingsForEveryVendor() {
        val samples = listOf(
            "Xiaomi" to "xiaomi",
            "HUAWEI" to "huawei",
            "OPPO" to "oppo",
            "vivo" to "vivo",
            "samsung" to "samsung",
            "Google" to "google",
        )
        for ((manufacturer, brand) in samples) {
            val guide = VendorKeepAliveHelper.buildGuide(manufacturer, brand, sdkInt = 34)
            assertTrue(guide.stepsZh.isNotEmpty())
            assertEquals(guide.stepsZh.size, guide.stepsEn.size)
            assertTrue(guide.intentCandidates.any { !it.isVendorSpecific })
            // 不允许出现伪造系统应用或本应用冒充系统包名
            assertFalse(guide.intentCandidates.any { it.packageName == "com.android.systemui" })
        }
    }
}
