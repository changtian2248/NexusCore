# NexusCore Android 工程骨架

> 状态：阶段 1（节点连接基础）+ 阶段 4（手机操控授权骨架）工程占位与协议层已完成；PRoot 本地运行（阶段 2）与系统桥真机激活（阶段 5）已按约定后置；UI 仅提供简单朴素占位，前端精修由 **Astra** 接手。

## 环境要求与构建说明

- Android Studio Ladybug+ 或 JDK 17 + Android SDK 35 + Gradle 8.9+
- 最小系统版本：`minSdk = 26`（Android 8.0+），目标版本：`targetSdk = 35`
- 在具备 Android SDK / Gradle 的机器上：
  ```bash
  cd apps/android
  gradle wrapper --gradle-version 8.9   # 首次生成 wrapper（本机未预置 gradle/SDK，故未提交伪造的 gradlew）
  ./gradlew testDebugUnitTest
  ./gradlew assembleDebug
  ```

> **诚实声明**：当前构建宿主未安装 `java`、`javac`、`gradle`、`kotlinc` 与 Android SDK，因此本次提交的 Kotlin/Gradle 代码**尚未经过真实 Gradle 编译与真机验证**；协议与状态机逻辑已在桌面端 `@nexuscore/contracts` 与 `@nexuscore/server` 中通过自动化测试。

## 给 Astra 的交接入口

- 单一依赖入口：[`AppContainer.kt`](app/src/main/kotlin/ai/nexuscore/mobile/core/AppContainer.kt)
- UI 状态契约：[`AppUiState.kt`](app/src/main/kotlin/ai/nexuscore/mobile/ui/state/AppUiState.kt)
- 导航路由（首次模式选择 + 8 个功能页）：[`AppDestinations.kt`](app/src/main/kotlin/ai/nexuscore/mobile/ui/navigation/AppDestinations.kt)
- 主题占位：[`NexusTheme.kt`](app/src/main/kotlin/ai/nexuscore/mobile/ui/theme/NexusTheme.kt)
- 详细接口与不可削弱的安全红线见 [`../../docs/ANDROID_UI_HANDOFF.md`](../../docs/ANDROID_UI_HANDOFF.md)。

## 功能页清单

1. 首次启动模式选择（`OnboardingModeScreen`）：连接电脑 / 连接服务器 / 手机本地运行（占位，远程模式绝不下载 PRoot）
2. 节点（`NodesScreen`）
3. 会话（`SessionsScreen`）
4. 任务（`TasksScreen`）
5. 审批（`ApprovalsScreen`）
6. 终端（`TerminalScreen`）
7. 文件（`FilesScreen`）
8. 设置（`SettingsScreen`）
9. 桥状态（`BridgeStatusScreen`）

## 核心安全红线（UI 层不得绕过）

- 金融/支付类 App 硬禁在 [`FinancialHardBan.kt`](app/src/main/kotlin/ai/nexuscore/mobile/core/security/FinancialHardBan.kt) 与服务端双重强制执行，不可提供放行开关。
- 长期设备配对信任 ≠ 单次任务手机操控授权；[`PhoneControlEngine.kt`](app/src/main/kotlin/ai/nexuscore/mobile/core/control/PhoneControlEngine.kt) 是本地执行桥最终检查点。
- 未获悬浮窗权限或悬浮窗不可见时禁止开启手机操控；悬浮窗“×”停止按钮必须始终可见并优先终止会话与取消队列。
- 发送聊天消息 / 发布内容等对外动作必须单独二次确认。
- 应用内免打扰仅改变通知呈现，不影响安全授权、悬浮窗或金融硬禁。
- 不得伪装系统应用包名以规避厂商后台策略。
