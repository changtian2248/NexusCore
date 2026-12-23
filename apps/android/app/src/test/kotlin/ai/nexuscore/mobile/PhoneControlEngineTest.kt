package ai.nexuscore.mobile

import ai.nexuscore.mobile.core.control.PhoneControlEngine
import ai.nexuscore.mobile.core.control.ProtocolOverlayController
import ai.nexuscore.mobile.core.models.OverlayPermissionState
import ai.nexuscore.mobile.core.models.PhoneAppTarget
import ai.nexuscore.mobile.core.models.PhoneControlActionKind
import ai.nexuscore.mobile.core.models.PhoneControlActionRequest
import ai.nexuscore.mobile.core.models.PhoneControlActionStatus
import ai.nexuscore.mobile.core.models.PhoneControlRejectReason
import ai.nexuscore.mobile.core.models.PhoneControlSessionState
import ai.nexuscore.mobile.core.models.PhoneControlSessionStatus
import ai.nexuscore.mobile.core.models.PhoneControlStopSource
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PhoneControlEngineTest {
    private fun sampleSession() = PhoneControlSessionState(
        sessionId = "pcs-1",
        taskId = "task-1",
        initiatingNodeId = "node-desktop-1",
        peerId = "peer-1",
        purpose = "测试手机操控授权骨架",
        status = PhoneControlSessionStatus.AWAITING_AUTH,
        version = 1,
        authRequestHash = "hash-123",
        harnessPermissionPreset = "full_access",
    )

    @Test
    fun blocksApprovalWithoutOverlayAndEnforcesHardBansAndStopSemantics() {
        val overlay = ProtocolOverlayController()
        val engine = PhoneControlEngine(overlay) { "2026-12-22T14:00:00Z" }
        engine.onIncomingAuthRequest(sampleSession())

        // 无悬浮窗权限不得批准
        assertTrue(engine.approveActiveSession("hash-123", 1).isFailure)

        // 授权限后批准成功且悬浮窗可见
        overlay.updatePermission(OverlayPermissionState.GRANTED)
        val approved = engine.approveActiveSession("hash-123", 1)
        assertTrue(approved.isSuccess)
        assertTrue(overlay.state.value.visible)

        // 金融硬禁（支付宝 & 微信钱包组件）
        val alipay = engine.evaluateAndEnqueue(
            PhoneControlActionRequest(
                actionId = "a1",
                sessionId = "pcs-1",
                seq = 1,
                kind = PhoneControlActionKind.LAUNCH_APP,
                target = PhoneAppTarget("com.eg.android.AlipayGphone", appLabel = "支付宝"),
                summary = "打开支付宝",
            ),
        )
        assertFalse(alipay.accepted)
        assertEquals(PhoneControlRejectReason.FINANCIAL_PAYMENT_HARD_BANNED, alipay.rejectReason)

        val wxWallet = engine.evaluateAndEnqueue(
            PhoneControlActionRequest(
                actionId = "a2",
                sessionId = "pcs-1",
                seq = 2,
                kind = PhoneControlActionKind.TAP,
                target = PhoneAppTarget("com.tencent.mm", componentName = "com.tencent.mm.plugin.wallet.ui.WalletUI"),
                summary = "点击钱包",
            ),
        )
        assertFalse(wxWallet.accepted)
        assertEquals(PhoneControlRejectReason.FINANCIAL_PAYMENT_HARD_BANNED, wxWallet.rejectReason)

        // 用户禁用名单
        engine.addBlocklistPackage("com.secret.*")
        val blocked = engine.evaluateAndEnqueue(
            PhoneControlActionRequest(
                actionId = "a3",
                sessionId = "pcs-1",
                seq = 3,
                kind = PhoneControlActionKind.LAUNCH_APP,
                target = PhoneAppTarget("com.secret.vault"),
                summary = "打开私密应用",
            ),
        )
        assertFalse(blocked.accepted)
        assertEquals(PhoneControlRejectReason.BLOCKLISTED_APP, blocked.rejectReason)

        // 对外发送消息需二次确认
        val sendMsg = engine.evaluateAndEnqueue(
            PhoneControlActionRequest(
                actionId = "a4",
                sessionId = "pcs-1",
                seq = 4,
                kind = PhoneControlActionKind.SEND_MESSAGE,
                target = PhoneAppTarget("com.tencent.mm"),
                summary = "发送消息",
            ),
        )
        assertFalse(sendMsg.accepted)
        assertEquals(PhoneControlActionStatus.AWAITING_EXTERNAL_CONFIRM, sendMsg.status)

        // 点击悬浮窗 × 强停：立即终止、隐藏悬浮窗、取消队列并拒收后续动作
        overlay.simulateStopButtonTap()
        assertFalse(overlay.state.value.visible)
        assertEquals(PhoneControlSessionStatus.STOPPED, engine.activeSession.value?.status)
        assertEquals(PhoneControlStopSource.OVERLAY_STOP_BUTTON, engine.activeSession.value?.stopSource)
        assertEquals(PhoneControlActionStatus.CANCELLED, engine.queuedActions.value.first().status)

        val afterStop = engine.evaluateAndEnqueue(
            PhoneControlActionRequest(
                actionId = "a5",
                sessionId = "pcs-1",
                seq = 5,
                kind = PhoneControlActionKind.TAP,
                target = PhoneAppTarget("com.android.settings"),
                summary = "停止后尝试点击",
            ),
        )
        assertFalse(afterStop.accepted)
        assertEquals(PhoneControlRejectReason.SESSION_STOPPED, afterStop.rejectReason)
    }

    @Test
    fun revokingOverlayPermissionInterruptsActiveSession() {
        val overlay = ProtocolOverlayController()
        overlay.updatePermission(OverlayPermissionState.GRANTED)
        val engine = PhoneControlEngine(overlay) { "2026-12-22T14:00:00Z" }
        engine.onIncomingAuthRequest(sampleSession())
        assertTrue(engine.approveActiveSession("hash-123", 1).isSuccess)

        overlay.updatePermission(OverlayPermissionState.DENIED)
        assertEquals(PhoneControlSessionStatus.INTERRUPTED, engine.activeSession.value?.status)
        assertEquals(PhoneControlStopSource.OVERLAY_PERMISSION_REVOKED, engine.activeSession.value?.stopSource)
    }

    @Test
    fun confirmsOrRejectsExternalActionAndChecksOverlayOnConfirm() {
        val overlay = ProtocolOverlayController()
        overlay.updatePermission(OverlayPermissionState.GRANTED)
        val engine = PhoneControlEngine(overlay) { "2026-12-23T10:30:00Z" }
        engine.onIncomingAuthRequest(sampleSession())
        assertTrue(engine.approveActiveSession("hash-123", 1).isSuccess)

        val action = PhoneControlActionRequest(
            actionId = "ext-1",
            sessionId = "pcs-1",
            seq = 1,
            kind = PhoneControlActionKind.SEND_MESSAGE,
            target = PhoneAppTarget("com.tencent.mm"),
            summary = "向同事发送确认消息",
        )
        val enqueued = engine.evaluateAndEnqueue(action)
        assertEquals(PhoneControlActionStatus.AWAITING_EXTERNAL_CONFIRM, enqueued.status)
        assertEquals("ext-1", engine.pendingExternalAction.value?.actionId)

        // 用户拒绝后恢复 EXECUTING，该动作标记为 REJECTED
        val rejected = engine.confirmExternalAction("pcs-1", "ext-1", approved = false)
        assertTrue(rejected.isSuccess)
        assertEquals(PhoneControlActionStatus.REJECTED, rejected.getOrThrow().status)
        assertEquals(PhoneControlSessionStatus.EXECUTING, engine.activeSession.value?.status)

        // 再次发起对外发送，期间悬浮窗权限被撤销 -> 确认必须失败并进入 INTERRUPTED
        val action2 = action.copy(actionId = "ext-2", seq = 2)
        engine.evaluateAndEnqueue(action2)
        overlay.updatePermission(OverlayPermissionState.DENIED)
        assertEquals(PhoneControlSessionStatus.INTERRUPTED, engine.activeSession.value?.status)
        assertTrue(engine.confirmExternalAction("pcs-1", "ext-2", approved = true).isFailure)
        assertTrue(engine.auditHistory.value.isNotEmpty())
    }

    @Test
    fun enforcesStopPriorityOverrideWithoutResurrectingSession() {
        val overlay = ProtocolOverlayController()
        overlay.updatePermission(OverlayPermissionState.GRANTED)
        val engine = PhoneControlEngine(overlay) { "2026-12-23T14:40:00Z" }
        engine.onIncomingAuthRequest(sampleSession())
        assertTrue(engine.approveActiveSession("hash-123", 1).isSuccess)

        // 低优先级 AGENT_COMPLETED 先结束
        engine.forceStop(source = PhoneControlStopSource.AGENT_COMPLETED, reason = "Agent 完成")
        assertEquals(PhoneControlSessionStatus.COMPLETED, engine.activeSession.value?.status)
        assertEquals(PhoneControlStopSource.AGENT_COMPLETED, engine.activeSession.value?.stopSource)

        // 迟到的悬浮窗 × 强停（竞态：Agent 完成刚隐藏悬浮窗，手机端强停回调随后到达）仍提升 stopSource 并转为 STOPPED（仍为终止态，不复活）
        engine.forceStop(
            sessionId = "pcs-1",
            source = PhoneControlStopSource.OVERLAY_STOP_BUTTON,
            reason = "用户点击悬浮窗 × 强停",
        )
        assertEquals(PhoneControlSessionStatus.STOPPED, engine.activeSession.value?.status)
        assertEquals(PhoneControlStopSource.OVERLAY_STOP_BUTTON, engine.activeSession.value?.stopSource)
        assertTrue(engine.activeSession.value?.status?.isTerminal == true)

        // 再来更低优先级的 REMOTE_STOP 不得覆盖 OVERLAY_STOP_BUTTON
        engine.forceStop(source = PhoneControlStopSource.REMOTE_STOP, reason = "远端停止")
        assertEquals(PhoneControlStopSource.OVERLAY_STOP_BUTTON, engine.activeSession.value?.stopSource)
    }
}
