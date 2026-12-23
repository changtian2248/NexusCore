package ai.nexuscore.mobile

import ai.nexuscore.mobile.core.bridge.SystemBridgeAdapter
import ai.nexuscore.mobile.core.bridge.SystemBridgeEnvironmentProbe
import ai.nexuscore.mobile.core.bridge.SystemBridgeManager
import ai.nexuscore.mobile.core.bridge.SystemBridgeProbeSnapshot
import ai.nexuscore.mobile.core.models.SystemBridgeCapability
import ai.nexuscore.mobile.core.models.SystemBridgeMode
import ai.nexuscore.mobile.core.models.SystemBridgeState
import ai.nexuscore.mobile.core.models.SystemBridgeStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SystemBridgeManagerTest {
    private fun probeWith(snapshot: SystemBridgeProbeSnapshot) = object : SystemBridgeEnvironmentProbe {
        override fun captureSnapshot(): SystemBridgeProbeSnapshot = snapshot
    }

    @Test
    fun probesShizukuHonestyAcrossMissingNoSdkAndDeniedStates() {
        val managerMissing = SystemBridgeManager(
            probeWith(SystemBridgeProbeSnapshot(sdkInt = 34, shizukuInstalled = false)),
        )
        managerMissing.selectMode(SystemBridgeMode.SHIZUKU)
        assertEquals(SystemBridgeState.DISCONNECTED, managerMissing.status.value.state)
        assertTrue(managerMissing.status.value.capabilities.isEmpty())
        assertTrue(managerMissing.status.value.errorReason.orEmpty().contains("Shizuku"))

        val managerNoSdk = SystemBridgeManager(
            probeWith(
                SystemBridgeProbeSnapshot(
                    sdkInt = 34,
                    shizukuInstalled = true,
                    shizukuVersion = "13.5.4",
                    shizukuProviderPresent = true,
                    shizukuSdkIntegrated = false,
                ),
            ),
        )
        managerNoSdk.selectMode(SystemBridgeMode.SHIZUKU)
        assertEquals(SystemBridgeState.UNSUPPORTED, managerNoSdk.status.value.state)
        assertTrue(managerNoSdk.status.value.capabilities.isEmpty())
        assertTrue(managerNoSdk.lastProbeReport.value?.summaryZh.orEmpty().contains("13.5.4"))

        val managerDenied = SystemBridgeManager(
            probeWith(
                SystemBridgeProbeSnapshot(
                    sdkInt = 34,
                    shizukuInstalled = true,
                    shizukuSdkIntegrated = true,
                    shizukuBinderAlive = true,
                    shizukuPermissionGranted = false,
                ),
            ),
        )
        managerDenied.selectMode(SystemBridgeMode.SHIZUKU)
        assertEquals(SystemBridgeState.PERMISSION_DENIED, managerDenied.status.value.state)
        assertTrue(managerDenied.status.value.capabilities.isEmpty())
    }

    @Test
    fun probesAdbModesNeverPretendConnectedAndEscalateRecoveryAfterThreeAttempts() {
        val emitted = mutableListOf<SystemBridgeStatus>()
        val manager = SystemBridgeManager(
            probeWith(
                SystemBridgeProbeSnapshot(
                    sdkInt = 29,
                    developerOptionsEnabled = true,
                    usbAdbEnabled = true,
                    wirelessDebuggingEnabled = null,
                ),
            ),
        )
        manager.setOnStatusChangedListener { emitted += it }

        // API 29 下无线调试必须诚实标记为 UNSUPPORTED
        manager.selectMode(SystemBridgeMode.ADB_WIRELESS)
        assertEquals(SystemBridgeState.UNSUPPORTED, manager.status.value.state)
        assertTrue(manager.status.value.capabilities.isEmpty())

        // 即使 USB 调试已开启，未连接授权桥通道前绝不假装 CONNECTED
        manager.selectMode(SystemBridgeMode.ADB_PC)
        assertEquals(SystemBridgeState.DISCONNECTED, manager.status.value.state)
        assertTrue(manager.status.value.errorReason.orEmpty().contains("USB 调试开启"))

        // 自动恢复 3 次后进入 NEEDS_REACTIVATION
        manager.requestAutoRecover()
        assertEquals(SystemBridgeState.RECOVERING, manager.status.value.state)
        manager.requestAutoRecover()
        assertEquals(SystemBridgeState.RECOVERING, manager.status.value.state)
        manager.requestAutoRecover()
        assertEquals(SystemBridgeState.NEEDS_REACTIVATION, manager.status.value.state)
        assertEquals(3, manager.status.value.autoRecoverAttempt)
        assertTrue(emitted.isNotEmpty())
    }

    @Test
    fun connectedAdapterReportsOnlyRealCapabilitiesAndResetsAttemptCounter() {
        val manager = SystemBridgeManager(
            probeWith(SystemBridgeProbeSnapshot(sdkInt = 34, wirelessDebuggingEnabled = true)),
        )
        manager.attachAdapter(
            object : SystemBridgeAdapter {
                override val mode = SystemBridgeMode.ADB_WIRELESS
                override fun isConnected() = true
                override fun probeCapabilities() = setOf(
                    SystemBridgeCapability.SHELL_EXEC,
                    SystemBridgeCapability.LIST_PROCESSES,
                )
            },
        )
        manager.selectMode(SystemBridgeMode.ADB_WIRELESS)
        assertEquals(SystemBridgeState.CONNECTED, manager.status.value.state)
        assertEquals(0, manager.status.value.autoRecoverAttempt)
        assertEquals(
            setOf(SystemBridgeCapability.SHELL_EXEC, SystemBridgeCapability.LIST_PROCESSES),
            manager.status.value.capabilities,
        )
        assertTrue(SystemBridgeCapability.FREEZE_APP in manager.status.value.unsupportedCapabilities)
    }
}
