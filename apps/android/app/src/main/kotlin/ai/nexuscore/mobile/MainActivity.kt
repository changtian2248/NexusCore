package ai.nexuscore.mobile

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import ai.nexuscore.mobile.ui.components.NexusAppRoot
import ai.nexuscore.mobile.ui.theme.NexusTheme

/**
 * 主 Activity。处理 nexuscore://pair?... 扫码/深链配对地址，
 * 并把统一状态契约交给 Compose 导航壳（前端精修由 Astra 接手）。
 */
class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val container = (application as NexusCoreApplication).container
        handleDeepLink(intent, container)

        setContent {
            val uiState by container.uiState.collectAsState()
            LaunchedEffect(Unit) {
                container.onAppStarted()
            }
            NexusTheme {
                NexusAppRoot(
                    state = uiState,
                    actions = container,
                )
            }
        }
    }

    override fun onResume() {
        super.onResume()
        val container = (application as NexusCoreApplication).container
        container.onRefreshSystemPermissions()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val container = (application as NexusCoreApplication).container
        handleDeepLink(intent, container)
    }

    private fun handleDeepLink(intent: Intent?, container: ai.nexuscore.mobile.core.AppContainer) {
        val data = intent?.dataString ?: return
        if (data.startsWith("nexuscore://pair?")) {
            container.onQrUriScanned(data)
        }
    }
}
