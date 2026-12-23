package ai.nexuscore.mobile.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import ai.nexuscore.mobile.core.models.RuntimeMode

/**
 * 首次启动运行模式选择页。
 *
 * 原则：
 * - 安装包不预置 PRoot 系统包与 NexusCore 核心；
 * - 选择远程模式（连接电脑 / 连接服务器）全程绝不下载任何 PRoot 本地组件；
 * - 节点配对信任与单次手机操控任务授权严格解耦，进入后随时可在设置页切换模式。
 */
@Composable
fun OnboardingModeScreen(
    currentMode: RuntimeMode,
    onSelectMode: (RuntimeMode) -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(PaddingValues(horizontal = 16.dp, vertical = 20.dp)),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
                text = "选择运行方式",
                style = MaterialTheme.typography.headlineSmall,
                fontWeight = FontWeight.SemiBold,
            )
            Text(
                text = "安装包不包含系统包与 NexusCore 核心。选择远程模式全程不下载 PRoot 本地组件；进入后随时可在设置中切换。",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        ModeOptionCard(
            title = "连接电脑",
            subtitle = "局域网直连（推荐）",
            description = "扫描电脑端生成的配对二维码，或手动输入局域网地址与端口，由电脑端批准配对。不下载任何本地系统包。",
            badgeText = "不下载 PRoot",
            isSelected = currentMode == RuntimeMode.REMOTE_DESKTOP,
            primaryActionLabel = if (currentMode == RuntimeMode.REMOTE_DESKTOP) {
                "继续使用连接电脑"
            } else {
                "选择连接电脑"
            },
            usePrimaryButton = true,
            onClick = { onSelectMode(RuntimeMode.REMOTE_DESKTOP) },
        )

        ModeOptionCard(
            title = "连接服务器",
            subtitle = "自建直连（不经中心中继）",
            description = "手动输入自建服务器域名或 IP、端口（支持 TLS），由服务器端批准配对并签发独立设备凭据。不下载任何本地系统包。",
            badgeText = "不下载 PRoot",
            isSelected = currentMode == RuntimeMode.REMOTE_SERVER,
            primaryActionLabel = if (currentMode == RuntimeMode.REMOTE_SERVER) {
                "继续使用连接服务器"
            } else {
                "选择连接服务器"
            },
            usePrimaryButton = true,
            onClick = { onSelectMode(RuntimeMode.REMOTE_SERVER) },
        )

        ModeOptionCard(
            title = "手机本地运行（PRoot）/ Local PRoot",
            subtitle = "阶段 2 骨架 · 仅本地模式按需下载",
            description = "进入后可配置清单 URL、检查更新并由你决定是否下载系统包与核心（支持断点续传、SHA-256 校验、失败保留旧版）。真机 PRoot 容器拉起尚未在设备验证，缺失 proot 二进制时会诚实报错。",
            badgeText = "按需下载",
            isSelected = currentMode == RuntimeMode.LOCAL_PROOT,
            primaryActionLabel = if (currentMode == RuntimeMode.LOCAL_PROOT) {
                "继续使用本地运行骨架 / Continue Local PRoot"
            } else {
                "选择手机本地运行 / Choose Local PRoot"
            },
            usePrimaryButton = false,
            onClick = { onSelectMode(RuntimeMode.LOCAL_PROOT) },
        )

        HorizontalDivider()

        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(10.dp),
            color = MaterialTheme.colorScheme.surfaceVariant,
        ) {
            Column(
                modifier = Modifier.padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = "安全与权限说明",
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.Medium,
                )
                Text(
                    text = "1. 设备配对信任不等于授权操作手机；每个手机操控任务仍需在 App 内单独批准，且必须先授予悬浮窗权限并显示“×”停止按钮。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(
                    text = "2. 金融与支付类应用受硬性禁止保护，不可在界面中放行；发送聊天消息、发布内容等对外动作需额外二次确认。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(
                    text = "3. 应用内免打扰仅调整通知提醒方式，不会跳过安全授权或关闭停止悬浮窗。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun ModeOptionCard(
    title: String,
    subtitle: String,
    description: String,
    badgeText: String,
    isSelected: Boolean,
    primaryActionLabel: String,
    usePrimaryButton: Boolean,
    onClick: () -> Unit,
) {
    OutlinedCard(modifier = Modifier.fillMaxWidth()) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(
                        text = title,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Text(
                        text = subtitle,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }

                Surface(
                    shape = RoundedCornerShape(6.dp),
                    color = if (isSelected) {
                        MaterialTheme.colorScheme.primaryContainer
                    } else {
                        MaterialTheme.colorScheme.surfaceVariant
                    },
                ) {
                    Text(
                        text = if (isSelected) "当前选择" else badgeText,
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                        style = MaterialTheme.typography.labelSmall,
                        color = if (isSelected) {
                            MaterialTheme.colorScheme.onPrimaryContainer
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        },
                    )
                }
            }

            Text(
                text = description,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )

            if (usePrimaryButton) {
                Button(
                    onClick = onClick,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(primaryActionLabel)
                }
            } else {
                OutlinedButton(
                    onClick = onClick,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(primaryActionLabel)
                }
            }
        }
    }
}
