package ai.nexuscore.mobile.core.control

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import ai.nexuscore.mobile.NexusCoreApplication
import ai.nexuscore.mobile.core.models.PhoneControlStopSource

/**
 * 手机操控期间的前台通知保活服务。
 *
 * 通知栏同时提供「立即停止」操作按钮，免打扰模式绝不抑制或跳过安全停止入口。
 */
class PhoneControlOverlayService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP_CONTROL -> {
                val app = application as? NexusCoreApplication
                app?.container?.onStopPhoneControl(PhoneControlStopSource.OVERLAY_STOP_BUTTON)
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            else -> {
                val sessionId = intent?.getStringExtra(EXTRA_SESSION_ID).orEmpty()
                val notification = buildNotification(sessionId)
                runCatching {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                        startForeground(
                            NOTIFICATION_ID,
                            notification,
                            ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
                        )
                    } else {
                        startForeground(NOTIFICATION_ID, notification)
                    }
                }.onFailure {
                    stopSelf()
                }
            }
        }
        return START_NOT_STICKY
    }

    private fun buildNotification(sessionId: String): Notification {
        ensureChannel()
        val stopIntent = Intent(this, PhoneControlOverlayService::class.java).apply {
            action = ACTION_STOP_CONTROL
            putExtra(EXTRA_SESSION_ID, sessionId)
        }
        val stopPendingIntent = PendingIntent.getService(
            this,
            1001,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_dialog_alert)
            .setContentTitle("NexusCore 正在操控手机 / Controlling phone")
            .setContentText("点击停止按钮或悬浮窗 × 立即终止 / Tap Stop or × to terminate")
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "立即停止 / Stop", stopPendingIntent)
            .build()
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = getSystemService(NotificationManager::class.java) ?: return
            if (mgr.getNotificationChannel(CHANNEL_ID) == null) {
                mgr.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_ID,
                        "手机操控状态 / Phone Control",
                        NotificationManager.IMPORTANCE_HIGH,
                    ).apply {
                        description = "显示持续可见的手机操控提示与强制停止入口"
                    },
                )
            }
        }
    }

    companion object {
        const val CHANNEL_ID = "nexuscore_phone_control"
        const val NOTIFICATION_ID = 41001
        const val ACTION_START = "ai.nexuscore.mobile.action.OVERLAY_START"
        const val ACTION_STOP_CONTROL = "ai.nexuscore.mobile.action.OVERLAY_STOP"
        const val EXTRA_SESSION_ID = "session_id"
    }
}
