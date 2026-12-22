package ai.nexuscore.mobile.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import ai.nexuscore.mobile.core.models.RuntimeMode

/** 首次启动运行模式选择页（方案书 §3）。远程模式绝不下载 PRoot 系统包。 */
@Composable
fun OnboardingModeScreen(
    currentMode: RuntimeMode,
    onSelectMode: (RuntimeMode) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("选择运行方式", style = MaterialTheme.typography.headlineSmall)
        Text(
            "应用安装包不预置系统包与 NexusCore 核心；选择远程模式可永久不下载本地组件。之后随时可切换。",
            style = MaterialTheme.typography.bodyMedium,
        )

        Card(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("连接电脑", style = MaterialTheme.typography.titleMedium)
                Text("扫码或手动输入局域网地址，由电脑端批准配对。", style = MaterialTheme.typography.bodySmall)
                Button(onClick = { onSelectMode(RuntimeMode.REMOTE_DESKTOP) }) {
                    Text(if (currentMode == RuntimeMode.REMOTE_DESKTOP) "当前：连接电脑" else "选择连接电脑")
                }
            }
        }

        Card(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("连接服务器", style = MaterialTheme.typography.titleMedium)
                Text("手动输入自建服务器地址和端口（支持 TLS），不依赖中心中继。", style = MaterialTheme.typography.bodySmall)
                Button(onClick = { onSelectMode(RuntimeMode.REMOTE_SERVER) }) {
                    Text(if (currentMode == RuntimeMode.REMOTE_SERVER) "当前：连接服务器" else "选择连接服务器")
                }
            }
        }

        Card(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("手机本地运行（PRoot，阶段 2 后置）", style = MaterialTheme.typography.titleMedium)
                Text("当前版本仅保留入口与后台引导占位，不会自动下载系统包。", style = MaterialTheme.typography.bodySmall)
                OutlinedButton(onClick = { onSelectMode(RuntimeMode.LOCAL_PROOT) }) {
                    Text(if (currentMode == RuntimeMode.LOCAL_PROOT) "当前：本地运行占位" else "仅进入占位预览")
                }
            }
        }
    }
}
