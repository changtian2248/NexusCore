package ai.nexuscore.mobile.ui.components

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import ai.nexuscore.mobile.core.models.NodeConnectUri
import ai.nexuscore.mobile.core.qr.QrDecodeHelper
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

private enum class QrScannerState {
    NO_CAMERA,
    PERMISSION_REQUIRED,
    PERMISSION_DENIED,
    SCANNING,
    INVALID_QR,
    INIT_FAILED,
}

/**
 * 真实 CameraX + ZXing 二维码扫描面板。
 *
 * 诚实原则：
 * - 检查硬件摄像头能力与运行时相机权限；无摄像头或拒绝权限时给出明确中英双语状态；
 * - 绝不伪造扫描成功结果；仅当解码出合法 `nexuscore://pair?...` URI 时才回调 [onValidQrScanned]。
 */
@Composable
fun QrScannerPanel(
    onValidQrScanned: (String) -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current

    val hasCamera = remember(context) {
        context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)
    }

    var permissionGranted by remember(context) {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
                PackageManager.PERMISSION_GRANTED,
        )
    }
    DisposableEffect(lifecycleOwner, context) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                permissionGranted = ContextCompat.checkSelfPermission(
                    context,
                    Manifest.permission.CAMERA,
                ) == PackageManager.PERMISSION_GRANTED
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    var permissionRequestedOnce by remember { mutableStateOf(false) }
    var invalidQrMessage by remember { mutableStateOf<String?>(null) }
    var initError by remember { mutableStateOf<String?>(null) }
    var paused by remember { mutableStateOf(false) }

    val handled = remember { AtomicBoolean(false) }

    val permissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        permissionRequestedOnce = true
        permissionGranted = granted
    }

    val scannerState = when {
        !hasCamera -> QrScannerState.NO_CAMERA
        !permissionGranted && permissionRequestedOnce -> QrScannerState.PERMISSION_DENIED
        !permissionGranted -> QrScannerState.PERMISSION_REQUIRED
        initError != null -> QrScannerState.INIT_FAILED
        invalidQrMessage != null -> QrScannerState.INVALID_QR
        else -> QrScannerState.SCANNING
    }

    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(10.dp),
        color = MaterialTheme.colorScheme.surfaceVariant,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "相机扫码 / QR Scanner",
                    style = MaterialTheme.typography.titleSmall,
                )
                TextButton(onClick = onClose) {
                    Text("关闭 / Close")
                }
            }

            when (scannerState) {
                QrScannerState.NO_CAMERA -> {
                    Text(
                        text = "当前设备未检测到可用摄像头，请改用下方粘贴 URI 或手动添加节点。\nNo camera hardware detected. Paste a pairing URI or add the node manually.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }

                QrScannerState.PERMISSION_REQUIRED -> {
                    Text(
                        text = "需要相机权限以扫描电脑/服务器端显示的配对二维码（仅在扫码页面开启摄像头）。\nCamera permission is required to scan pairing QR codes.",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    Button(
                        onClick = { permissionLauncher.launch(Manifest.permission.CAMERA) },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("授予相机权限 / Grant Camera")
                    }
                }

                QrScannerState.PERMISSION_DENIED -> {
                    Text(
                        text = "相机权限已被拒绝，无法启动扫码。你可重新申请权限、前往系统应用设置开启，或使用下方粘贴配对 URI。\nCamera permission denied. Retry, enable it in Settings, or paste the URI below.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Button(
                            onClick = { permissionLauncher.launch(Manifest.permission.CAMERA) },
                            modifier = Modifier.weight(1f),
                        ) {
                            Text("重试 / Retry")
                        }
                        OutlinedButton(
                            onClick = { openAppSettings(context) },
                            modifier = Modifier.weight(1f),
                        ) {
                            Text("系统设置 / Settings")
                        }
                    }
                }

                QrScannerState.INIT_FAILED -> {
                    Text(
                        text = "相机初始化失败：${initError.orEmpty()}\nCamera initialization failed. Please check camera availability or paste the URI manually.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                    OutlinedButton(
                        onClick = {
                            initError = null
                            handled.set(false)
                            paused = false
                        },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("重新初始化 / Retry")
                    }
                }

                QrScannerState.INVALID_QR -> {
                    Text(
                        text = "已扫到二维码但格式无效：${invalidQrMessage.orEmpty()}\nScanned QR code is not a valid nexuscore://pair URI.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                    Button(
                        onClick = {
                            invalidQrMessage = null
                            handled.set(false)
                            paused = false
                        },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("重新扫描 / Scan Again")
                    }
                }

                QrScannerState.SCANNING -> {
                    Text(
                        text = "请对准桌面端或服务器端生成的配对二维码（ZXing 离线识别，不依赖 GMS）。\nPoint camera at the pairing QR code (offline ZXing decoding).",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(240.dp)
                            .clip(RoundedCornerShape(8.dp)),
                    ) {
                        CameraPreviewAnalyzer(
                            context = context,
                            lifecycleOwner = lifecycleOwner,
                            paused = paused,
                            onQrText = { raw ->
                                if (handled.compareAndSet(false, true)) {
                                    paused = true
                                    val parse = runCatching { NodeConnectUri.parse(raw) }
                                    if (parse.isSuccess) {
                                        onValidQrScanned(raw)
                                    } else {
                                        invalidQrMessage = parse.exceptionOrNull()?.message
                                            ?: "需要 nexuscore://pair?... 地址"
                                    }
                                }
                            },
                            onError = { err ->
                                initError = err
                            },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun CameraPreviewAnalyzer(
    context: Context,
    lifecycleOwner: androidx.lifecycle.LifecycleOwner,
    paused: Boolean,
    onQrText: (String) -> Unit,
    onError: (String) -> Unit,
) {
    val analysisExecutor = remember { Executors.newSingleThreadExecutor() }
    val pausedRef = remember { AtomicBoolean(paused) }
    pausedRef.set(paused)
    val previewView = remember(context) {
        PreviewView(context).apply {
            implementationMode = PreviewView.ImplementationMode.COMPATIBLE
        }
    }

    DisposableEffect(lifecycleOwner, previewView) {
        val mainExecutor = ContextCompat.getMainExecutor(context)
        val cameraProviderFuture = ProcessCameraProvider.getInstance(context)
        val disposed = AtomicBoolean(false)
        var providerRef: ProcessCameraProvider? = null

        cameraProviderFuture.addListener(
            {
                if (disposed.get()) return@addListener
                runCatching {
                    val provider = cameraProviderFuture.get()
                    if (disposed.get()) {
                        runCatching { provider.unbindAll() }
                        return@runCatching
                    }
                    providerRef = provider
                    val preview = Preview.Builder().build().also {
                        it.setSurfaceProvider(previewView.surfaceProvider)
                    }
                    val analysis = ImageAnalysis.Builder()
                        .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                        .build()
                    analysis.setAnalyzer(analysisExecutor) { imageProxy ->
                        try {
                            if (!pausedRef.get()) {
                                val plane = imageProxy.planes.firstOrNull()
                                if (plane != null) {
                                    val buffer = plane.buffer
                                    val bytes = ByteArray(buffer.remaining())
                                    buffer.get(bytes)
                                    val decoded = QrDecodeHelper.decodeYPlane(
                                        yData = bytes,
                                        width = imageProxy.width,
                                        height = imageProxy.height,
                                        rowStride = plane.rowStride,
                                        pixelStride = plane.pixelStride,
                                    )
                                    if (decoded != null) {
                                        mainExecutor.execute { onQrText(decoded) }
                                    }
                                }
                            }
                        } finally {
                            imageProxy.close()
                        }
                    }

                    val selector = if (provider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA)) {
                        CameraSelector.DEFAULT_BACK_CAMERA
                    } else if (provider.hasCamera(CameraSelector.DEFAULT_FRONT_CAMERA)) {
                        CameraSelector.DEFAULT_FRONT_CAMERA
                    } else {
                        error("未找到可用摄像头镜头 / No usable camera lens")
                    }

                    provider.unbindAll()
                    provider.bindToLifecycle(lifecycleOwner, selector, preview, analysis)
                }.onFailure { err ->
                    onError(err.message ?: err.javaClass.simpleName)
                }
            },
            mainExecutor,
        )

        onDispose {
            disposed.set(true)
            runCatching { providerRef?.unbindAll() }
            analysisExecutor.shutdownNow()
        }
    }

    AndroidView(
        factory = { previewView },
        modifier = Modifier.fillMaxSize(),
    )
}

private fun openAppSettings(context: Context) {
    runCatching {
        context.startActivity(
            Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.fromParts("package", context.packageName, null),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }
}
