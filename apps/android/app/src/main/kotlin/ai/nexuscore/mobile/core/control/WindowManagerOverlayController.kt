package ai.nexuscore.mobile.core.control

import android.app.AppOpsManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.content.ContextCompat
import ai.nexuscore.mobile.core.models.OverlayPermissionState
import ai.nexuscore.mobile.core.models.OverlayState
import ai.nexuscore.mobile.core.models.PhoneControlStopSource
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlin.math.abs

/**
 * 真实 WindowManager 跨应用可拖动悬浮窗控制器（阶段 4）。
 *
 * 特性与安全边界：
 * - 尺寸适中、可拖动并持久化上次位置，使用 TYPE_APPLICATION_OVERLAY 常驻跨应用；
 * - 显眼红色“×”停止按钮：点击立即移除悬浮窗并回调 [PhoneControlStopSource.OVERLAY_STOP_BUTTON]，
 *   触发协议层立刻停止接单、撤销授权、取消排队动作并上报远端；
 * - 监听 AppOpsManager OPSTR_SYSTEM_ALERT_WINDOW 变更与前台 refreshPermission()，
 *   一旦权限被撤销立即移除悬浮窗并进入 [PhoneControlStopSource.OVERLAY_PERMISSION_REVOKED] 停止态；
 * - 绝不伪造 visible=true：若未授权或 WindowManager.addView 失败，诚实返回 false。
 */
class WindowManagerOverlayController(
    context: Context,
) : OverlayController {
    private val appContext = context.applicationContext
    private val windowManager = appContext.getSystemService(Context.WINDOW_SERVICE) as WindowManager
    private val appOpsManager = appContext.getSystemService(Context.APP_OPS_SERVICE) as? AppOpsManager
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val mainHandler = Handler(Looper.getMainLooper())

    private val _state = MutableStateFlow(
        OverlayState(permission = readOverlayPermission()),
    )
    override val state: StateFlow<OverlayState> = _state.asStateFlow()

    private var onStopPressed: ((String, PhoneControlStopSource) -> Unit)? = null
    private var overlayView: View? = null
    private var layoutParams: WindowManager.LayoutParams? = null
    private var opChangedListener: AppOpsManager.OnOpChangedListener? = null
    private var currentSessionId: String? = null

    init {
        registerPermissionWatcher()
    }

    override fun updatePermission(permission: OverlayPermissionState) {
        val prev = _state.value
        if (permission != OverlayPermissionState.GRANTED) {
            val sessionId = currentSessionId ?: prev.activeSessionId
            detachOverlayView()
            stopOverlayService()
            currentSessionId = null
            _state.value = prev.copy(
                permission = permission,
                visible = false,
                showingStopButton = false,
                activeSessionId = null,
                reason = "悬浮窗权限未授予或已被撤销 / Overlay permission missing or revoked",
            )
            if (sessionId != null) {
                onStopPressed?.invoke(sessionId, PhoneControlStopSource.OVERLAY_PERMISSION_REVOKED)
            }
            return
        }
        _state.value = prev.copy(
            permission = OverlayPermissionState.GRANTED,
            reason = if (prev.visible) null else prev.reason,
        )
    }

    override fun refreshPermission() {
        val actual = readOverlayPermission()
        updatePermission(actual)
    }

    override fun showForSession(sessionId: String): Boolean {
        val actualPermission = readOverlayPermission()
        if (actualPermission != OverlayPermissionState.GRANTED) {
            updatePermission(actualPermission)
            return false
        }
        if (Looper.myLooper() != Looper.getMainLooper()) {
            _state.value = _state.value.copy(
                permission = OverlayPermissionState.GRANTED,
                visible = false,
                showingStopButton = false,
                activeSessionId = null,
                reason = "悬浮窗必须在主线程挂载 / Overlay must attach on main thread",
            )
            return false
        }

        // 若已在展示其他视图先安全移除
        detachOverlayView()

        val displayMetrics = appContext.resources.displayMetrics
        val savedX = prefs.getInt(KEY_POS_X, dp(16))
        val savedY = prefs.getInt(KEY_POS_Y, dp(140))
        val clampedX = savedX.coerceIn(0, (displayMetrics.widthPixels - dp(160)).coerceAtLeast(0))
        val clampedY = savedY.coerceIn(0, (displayMetrics.heightPixels - dp(72)).coerceAtLeast(0))

        val lp = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = clampedX
            y = clampedY
        }

        val view = buildOverlayView(sessionId, lp)
        return try {
            windowManager.addView(view, lp)
            overlayView = view
            layoutParams = lp
            currentSessionId = sessionId
            val serviceStarted = startOverlayService(sessionId)
            _state.value = OverlayState(
                permission = OverlayPermissionState.GRANTED,
                visible = true,
                draggable = true,
                showingStopButton = true,
                activeSessionId = sessionId,
                reason = if (serviceStarted) {
                    null
                } else {
                    "悬浮窗已显示，但前台保活服务未启动（切换后台时可能被系统回收）/ Overlay visible; foreground service unavailable"
                },
            )
            true
        } catch (err: Throwable) {
            overlayView = null
            layoutParams = null
            currentSessionId = null
            stopOverlayService()
            _state.value = OverlayState(
                permission = readOverlayPermission(),
                visible = false,
                draggable = true,
                showingStopButton = false,
                activeSessionId = null,
                reason = "无法显示悬浮窗：${err.message ?: err.javaClass.simpleName}",
            )
            false
        }
    }

    override fun hide() {
        val cleanup = {
            detachOverlayView()
            stopOverlayService()
            currentSessionId = null
            _state.value = _state.value.copy(
                visible = false,
                showingStopButton = false,
                activeSessionId = null,
            )
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            cleanup()
        } else {
            mainHandler.post(cleanup)
        }
    }

    override fun updatePosition(x: Int, y: Int) {
        val dm = appContext.resources.displayMetrics
        val cx = x.coerceIn(0, (dm.widthPixels - dp(120)).coerceAtLeast(0))
        val cy = y.coerceIn(0, (dm.heightPixels - dp(56)).coerceAtLeast(0))
        prefs.edit().putInt(KEY_POS_X, cx).putInt(KEY_POS_Y, cy).apply()
        val lp = layoutParams ?: return
        val view = overlayView ?: return
        lp.x = cx
        lp.y = cy
        mainHandler.post {
            runCatching { windowManager.updateViewLayout(view, lp) }
        }
    }

    override fun setOnStopPressedListener(listener: (sessionId: String, source: PhoneControlStopSource) -> Unit) {
        onStopPressed = listener
    }

    override fun simulateStopButtonTap() {
        val sessionId = currentSessionId ?: _state.value.activeSessionId ?: return
        hide()
        onStopPressed?.invoke(sessionId, PhoneControlStopSource.OVERLAY_STOP_BUTTON)
    }

    fun release() {
        hide()
        opChangedListener?.let { listener ->
            runCatching { appOpsManager?.stopWatchingMode(listener) }
        }
        opChangedListener = null
    }

    private fun buildOverlayView(sessionId: String, lp: WindowManager.LayoutParams): View {
        val touchSlop = ViewConfiguration.get(appContext).scaledTouchSlop
        val root = LinearLayout(appContext).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(12), dp(6), dp(6), dp(6))
            elevation = dp(6).toFloat()
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(24).toFloat()
                setColor(Color.argb(232, 24, 30, 38))
                setStroke(dp(1), Color.argb(110, 145, 214, 179))
            }
            contentDescription = "NexusCore AI 正在操控手机，可拖动 / AI controlling phone, draggable"
        }

        val statusLabel = TextView(appContext).apply {
            text = "AI 操控中"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            setPadding(0, 0, dp(10), 0)
        }

        val stopButton = TextView(appContext).apply {
            text = "×"
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
            minWidth = dp(34)
            minHeight = dp(34)
            contentDescription = "停止手机操控 / Stop phone control"
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.rgb(198, 40, 40))
            }
            setOnClickListener {
                val activeId = currentSessionId ?: sessionId
                hide()
                onStopPressed?.invoke(activeId, PhoneControlStopSource.OVERLAY_STOP_BUTTON)
            }
        }

        root.addView(statusLabel)
        root.addView(stopButton)

        var downRawX = 0f
        var downRawY = 0f
        var startX = 0
        var startY = 0
        var dragging = false

        root.setOnTouchListener { _, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downRawX = event.rawX
                    downRawY = event.rawY
                    startX = lp.x
                    startY = lp.y
                    dragging = false
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (event.rawX - downRawX).toInt()
                    val dy = (event.rawY - downRawY).toInt()
                    if (!dragging && (abs(dx) > touchSlop || abs(dy) > touchSlop)) {
                        dragging = true
                    }
                    if (dragging) {
                        val dm = appContext.resources.displayMetrics
                        val maxX = (dm.widthPixels - root.width.coerceAtLeast(dp(120))).coerceAtLeast(0)
                        val maxY = (dm.heightPixels - root.height.coerceAtLeast(dp(48))).coerceAtLeast(0)
                        lp.x = (startX + dx).coerceIn(0, maxX)
                        lp.y = (startY + dy).coerceIn(0, maxY)
                        runCatching { windowManager.updateViewLayout(root, lp) }
                    }
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    if (dragging) {
                        prefs.edit().putInt(KEY_POS_X, lp.x).putInt(KEY_POS_Y, lp.y).apply()
                    }
                    true
                }
                else -> false
            }
        }
        return root
    }

    private fun detachOverlayView() {
        val view = overlayView ?: return
        overlayView = null
        layoutParams = null
        runCatching { windowManager.removeViewImmediate(view) }
            .onFailure { runCatching { windowManager.removeView(view) } }
    }

    private fun startOverlayService(sessionId: String): Boolean {
        val intent = Intent(appContext, PhoneControlOverlayService::class.java).apply {
            action = PhoneControlOverlayService.ACTION_START
            putExtra(PhoneControlOverlayService.EXTRA_SESSION_ID, sessionId)
        }
        return runCatching {
            ContextCompat.startForegroundService(appContext, intent)
            true
        }.getOrDefault(false)
    }

    private fun stopOverlayService() {
        runCatching {
            appContext.stopService(Intent(appContext, PhoneControlOverlayService::class.java))
        }
    }

    private fun registerPermissionWatcher() {
        val mgr = appOpsManager ?: return
        val listener = AppOpsManager.OnOpChangedListener { op, packageName ->
            if (packageName == appContext.packageName && op == AppOpsManager.OPSTR_SYSTEM_ALERT_WINDOW) {
                mainHandler.post {
                    val actual = readOverlayPermission()
                    if (actual != OverlayPermissionState.GRANTED &&
                        (currentSessionId != null || _state.value.visible)
                    ) {
                        updatePermission(actual)
                    } else if (actual != _state.value.permission) {
                        updatePermission(actual)
                    }
                }
            }
        }
        opChangedListener = listener
        runCatching {
            mgr.startWatchingMode(AppOpsManager.OPSTR_SYSTEM_ALERT_WINDOW, appContext.packageName, listener)
        }
    }

    private fun readOverlayPermission(): OverlayPermissionState {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            if (runCatching { Settings.canDrawOverlays(appContext) }.getOrDefault(false)) {
                OverlayPermissionState.GRANTED
            } else {
                OverlayPermissionState.DENIED
            }
        } else {
            OverlayPermissionState.GRANTED
        }
    }

    private fun dp(value: Int): Int = TypedValue.applyDimension(
        TypedValue.COMPLEX_UNIT_DIP,
        value.toFloat(),
        appContext.resources.displayMetrics,
    ).toInt()

    companion object {
        private const val PREFS_NAME = "nexuscore_overlay_prefs"
        private const val KEY_POS_X = "overlay_pos_x"
        private const val KEY_POS_Y = "overlay_pos_y"
    }
}
