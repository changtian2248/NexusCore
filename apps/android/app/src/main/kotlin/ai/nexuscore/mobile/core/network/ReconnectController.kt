package ai.nexuscore.mobile.core.network

import ai.nexuscore.mobile.core.models.ReconnectPolicy
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToLong

/**
 * 与桌面端 @nexuscore/contracts/nodes.ts 同口径的指数退避重连控制器。
 * 连接失败先自动重试；达到 maxRetries 后返回 null，通知 UI 进入 retry_exhausted 交由用户决定。
 */
class ReconnectController(
    val policy: ReconnectPolicy = ReconnectPolicy(),
) {
    fun computeDelayMs(attempt: Int, randomUnit: Double = 0.5): Long? {
        val safeAttempt = attempt.coerceAtLeast(0)
        if (safeAttempt >= policy.maxRetries) return null
        val raw = min(
            policy.maxDelayMs.toDouble(),
            policy.initialDelayMs.toDouble() * policy.backoffMultiplier.pow(safeAttempt.toDouble()),
        )
        val clamped = randomUnit.coerceIn(0.0, 1.0)
        val jitter = 1.0 + (clamped * 2.0 - 1.0) * policy.jitterRatio
        return min(policy.maxDelayMs.toDouble(), raw * jitter)
            .roundToLong()
            .coerceAtLeast(policy.initialDelayMs)
    }
}
