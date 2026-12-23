package ai.nexuscore.mobile.core.platform

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import java.util.Locale

enum class DeviceVendorFamily {
    XIAOMI,
    HUAWEI,
    OPPO,
    VIVO,
    SAMSUNG,
    STOCK_ANDROID,
}

data class SettingsIntentCandidate(
    val labelZh: String,
    val labelEn: String,
    val action: String? = null,
    val packageName: String? = null,
    val className: String? = null,
    val isVendorSpecific: Boolean = false,
)

data class VendorKeepAliveGuide(
    val vendor: DeviceVendorFamily,
    val manufacturer: String,
    val brand: String,
    val sdkInt: Int,
    val titleZh: String,
    val titleEn: String,
    val stepsZh: List<String>,
    val stepsEn: List<String>,
    val intentCandidates: List<SettingsIntentCandidate>,
)

data class KeepAliveLaunchOutcome(
    val opened: Boolean,
    val usedVendorIntent: Boolean,
    val usedFallback: Boolean,
    val targetLabelZh: String,
    val targetLabelEn: String,
    val manualStepsRequired: Boolean,
)

/**
 * 厂商后台运行与省电策略引导（基于真实 Build 信息，绝不伪造系统包名）。
 *
 * 原则：
 * - 按小米 / 华为 / OPPO / vivo / 三星 / 原生 Android 提供中英双语设置指引；
 * - 跳转前先通过 PackageManager.resolveActivity 核实目标页面确实存在；
 * - 无法跳转时诚实回退到标准 Android 电池/应用详情页，或提示用户按手动步骤设置。
 */
object VendorKeepAliveHelper {
    fun detectVendorFamily(
        manufacturer: String = Build.MANUFACTURER.orEmpty(),
        brand: String = Build.BRAND.orEmpty(),
    ): DeviceVendorFamily {
        val probe = "${manufacturer.lowercase(Locale.ROOT)} ${brand.lowercase(Locale.ROOT)}"
        return when {
            "xiaomi" in probe || "redmi" in probe || "poco" in probe -> DeviceVendorFamily.XIAOMI
            "huawei" in probe || "honor" in probe -> DeviceVendorFamily.HUAWEI
            "oppo" in probe || "oneplus" in probe || "realme" in probe -> DeviceVendorFamily.OPPO
            "vivo" in probe || "iqoo" in probe -> DeviceVendorFamily.VIVO
            "samsung" in probe -> DeviceVendorFamily.SAMSUNG
            else -> DeviceVendorFamily.STOCK_ANDROID
        }
    }

    fun buildGuide(
        manufacturer: String = Build.MANUFACTURER.orEmpty(),
        brand: String = Build.BRAND.orEmpty(),
        sdkInt: Int = Build.VERSION.SDK_INT,
    ): VendorKeepAliveGuide {
        val vendor = detectVendorFamily(manufacturer, brand)
        val standardFallbacks = buildStandardCandidates(sdkInt)
        return when (vendor) {
            DeviceVendorFamily.XIAOMI -> VendorKeepAliveGuide(
                vendor = vendor,
                manufacturer = manufacturer,
                brand = brand,
                sdkInt = sdkInt,
                titleZh = "小米 / Redmi / POCO（MIUI / HyperOS）",
                titleEn = "Xiaomi / Redmi / POCO (MIUI / HyperOS)",
                stepsZh = listOf(
                    "进入「设置 → 应用设置 → 应用管理」，找到 NexusCore。",
                    "打开「自启动」或「后台自启动」开关。",
                    "进入「省电策略」，选择「无限制」。",
                    "在最近任务界面下拉锁定 NexusCore，防止一键清理。",
                    "检查通知管理与后台弹出界面权限（按需开启）。",
                ),
                stepsEn = listOf(
                    "Open Settings -> Apps -> Manage apps -> NexusCore.",
                    "Enable Autostart / Background autostart.",
                    "Open Battery saver and select No restrictions.",
                    "Lock NexusCore in Recents to prevent task clearing.",
                    "Verify Notification settings are enabled.",
                ),
                intentCandidates = listOf(
                    SettingsIntentCandidate(
                        labelZh = "小米自启动管理",
                        labelEn = "Xiaomi Autostart",
                        packageName = "com.miui.securitycenter",
                        className = "com.miui.permcenter.autostart.AutoStartManagementActivity",
                        isVendorSpecific = true,
                    ),
                    SettingsIntentCandidate(
                        labelZh = "小米省电策略",
                        labelEn = "Xiaomi Battery Saver",
                        packageName = "com.miui.powerkeeper",
                        className = "com.miui.powerkeeper.ui.HiddenAppsConfigActivity",
                        isVendorSpecific = true,
                    ),
                ) + standardFallbacks,
            )

            DeviceVendorFamily.HUAWEI -> VendorKeepAliveGuide(
                vendor = vendor,
                manufacturer = manufacturer,
                brand = brand,
                sdkInt = sdkInt,
                titleZh = "华为 / 荣耀（EMUI / HarmonyOS / MagicOS）",
                titleEn = "Huawei / Honor (EMUI / HarmonyOS / MagicOS)",
                stepsZh = listOf(
                    "进入「设置 → 电池 → 应用启动管理」（或直接搜索“应用启动管理”）。",
                    "找到 NexusCore，关闭「自动管理」。",
                    "在手动管理弹窗中打开「允许自启动」「允许后台活动」。",
                    "如系统仍杀后台，检查「应用和服务 → 应用管理 → NexusCore → 耗电详情」。",
                    "确认通知权限已开启。",
                ),
                stepsEn = listOf(
                    "Open Settings -> Battery -> App launch.",
                    "Find NexusCore and toggle off Manage automatically.",
                    "Enable Auto-launch and Run in background.",
                    "Check Apps -> NexusCore -> Power usage details if killed.",
                    "Ensure notifications are allowed.",
                ),
                intentCandidates = listOf(
                    SettingsIntentCandidate(
                        labelZh = "华为应用启动管理",
                        labelEn = "Huawei App Launch",
                        packageName = "com.huawei.systemmanager",
                        className = "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
                        isVendorSpecific = true,
                    ),
                    SettingsIntentCandidate(
                        labelZh = "华为后台保护应用",
                        labelEn = "Huawei Protected Apps",
                        packageName = "com.huawei.systemmanager",
                        className = "com.huawei.systemmanager.optimize.process.ProtectActivity",
                        isVendorSpecific = true,
                    ),
                ) + standardFallbacks,
            )

            DeviceVendorFamily.OPPO -> VendorKeepAliveGuide(
                vendor = vendor,
                manufacturer = manufacturer,
                brand = brand,
                sdkInt = sdkInt,
                titleZh = "OPPO / 一加 / realme（ColorOS）",
                titleEn = "OPPO / OnePlus / realme (ColorOS)",
                stepsZh = listOf(
                    "进入「设置 → 应用 → 应用管理」，找到 NexusCore。",
                    "进入「耗电管理」，开启「允许完全后台行为」或「允许后台活动」。",
                    "进入「权限管理 / 自启动管理」，允许自启动。",
                    "在最近任务界面点击应用卡片右上角锁定 NexusCore。",
                    "确认通知权限已开启。",
                ),
                stepsEn = listOf(
                    "Open Settings -> Apps -> App management -> NexusCore.",
                    "Open Battery usage and allow full background activity.",
                    "Allow Auto-launch in app permissions if available.",
                    "Lock NexusCore in Recents.",
                    "Confirm notification permission is granted.",
                ),
                intentCandidates = listOf(
                    SettingsIntentCandidate(
                        labelZh = "ColorOS 自启动管理",
                        labelEn = "ColorOS Auto-launch",
                        packageName = "com.coloros.safecenter",
                        className = "com.coloros.safecenter.permission.startup.StartupAppListActivity",
                        isVendorSpecific = true,
                    ),
                    SettingsIntentCandidate(
                        labelZh = "OPPO/一加 耗电管理",
                        labelEn = "ColorOS Battery Settings",
                        packageName = "com.oplus.battery",
                        className = "com.oplus.powermanager.fuelgaue.PowerUsageModelActivity",
                        isVendorSpecific = true,
                    ),
                ) + standardFallbacks,
            )

            DeviceVendorFamily.VIVO -> VendorKeepAliveGuide(
                vendor = vendor,
                manufacturer = manufacturer,
                brand = brand,
                sdkInt = sdkInt,
                titleZh = "vivo / iQOO（OriginOS / FuntouchOS）",
                titleEn = "vivo / iQOO (OriginOS / FuntouchOS)",
                stepsZh = listOf(
                    "进入「设置 → 应用与权限 → 权限管理 → 自启动」，允许 NexusCore。",
                    "进入「设置 → 电池 → 后台耗电管理」，将 NexusCore 设为「允许后台高耗电」。",
                    "在最近任务界面下拉锁定 NexusCore。",
                    "确认通知权限及提醒类别已开启。",
                ),
                stepsEn = listOf(
                    "Open Settings -> Apps & permissions -> Autostart and allow NexusCore.",
                    "Open Settings -> Battery -> Background power consumption -> High background power usage.",
                    "Lock NexusCore in Recents.",
                    "Confirm notification permission is enabled.",
                ),
                intentCandidates = listOf(
                    SettingsIntentCandidate(
                        labelZh = "vivo 自启动管理",
                        labelEn = "vivo Autostart",
                        packageName = "com.vivo.permissionmanager",
                        className = "com.vivo.permissionmanager.activity.BgStartUpManagerActivity",
                        isVendorSpecific = true,
                    ),
                    SettingsIntentCandidate(
                        labelZh = "vivo/iQOO 后台白名单",
                        labelEn = "vivo/iQOO Background Whitelist",
                        packageName = "com.iqoo.secure",
                        className = "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity",
                        isVendorSpecific = true,
                    ),
                ) + standardFallbacks,
            )

            DeviceVendorFamily.SAMSUNG -> VendorKeepAliveGuide(
                vendor = vendor,
                manufacturer = manufacturer,
                brand = brand,
                sdkInt = sdkInt,
                titleZh = "三星（One UI）",
                titleEn = "Samsung (One UI)",
                stepsZh = listOf(
                    "进入「设置 → 应用程序 → NexusCore → 电池」，选择「无限制」。",
                    "进入「设置 → 电池和设备维护 → 电池 → 后台使用限制」。",
                    "确保 NexusCore 未被放入「休眠应用」或「深度休眠应用」。",
                    "可按需将 NexusCore 加入「永不休眠的应用」。",
                ),
                stepsEn = listOf(
                    "Open Settings -> Apps -> NexusCore -> Battery -> Unrestricted.",
                    "Open Settings -> Battery and device care -> Battery -> Background usage limits.",
                    "Ensure NexusCore is not listed under Sleeping or Deep sleeping apps.",
                    "Optionally add NexusCore to Never sleeping apps.",
                ),
                intentCandidates = standardFallbacks,
            )

            DeviceVendorFamily.STOCK_ANDROID -> VendorKeepAliveGuide(
                vendor = vendor,
                manufacturer = manufacturer,
                brand = brand,
                sdkInt = sdkInt,
                titleZh = "原生 Android / Pixel / 其他机型",
                titleEn = "Stock Android / Pixel / Other",
                stepsZh = buildList {
                    add("打开「应用详情 → 电池 / 应用电池用量」。")
                    if (sdkInt >= Build.VERSION_CODES.S) {
                        add("选择「无限制（Unrestricted）」，避免后台被暂停。")
                    } else {
                        add("在「电池优化」中将 NexusCore 设为「不优化」。")
                    }
                    if (sdkInt >= Build.VERSION_CODES.TIRAMISU) {
                        add("确认已授予「通知」权限（Android 13+）。")
                    }
                    add("若系统仍因内存不足或省电模式回收进程，本地引擎会诚实显示离线并在重开后按偏好恢复。")
                },
                stepsEn = buildList {
                    add("Open App info -> Battery / App battery usage.")
                    if (sdkInt >= Build.VERSION_CODES.S) {
                        add("Select Unrestricted so background activity is not paused.")
                    } else {
                        add("Set Battery optimization to Don't optimize.")
                    }
                    if (sdkInt >= Build.VERSION_CODES.TIRAMISU) {
                        add("Confirm POST_NOTIFICATIONS permission is granted (Android 13+).")
                    }
                    add("If the OS kills the process under memory pressure, local engine reports offline honestly.")
                },
                intentCandidates = standardFallbacks,
            )
        }
    }

    private fun buildStandardCandidates(sdkInt: Int): List<SettingsIntentCandidate> = buildList {
        if (sdkInt >= Build.VERSION_CODES.M) {
            add(
                SettingsIntentCandidate(
                    labelZh = "系统电池优化设置",
                    labelEn = "Battery optimization settings",
                    action = Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS,
                ),
            )
        }
        add(
            SettingsIntentCandidate(
                labelZh = "应用详情设置",
                labelEn = "App info settings",
                action = Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            ),
        )
    }

    fun launchBestSettings(
        context: Context,
        guide: VendorKeepAliveGuide = buildGuide(),
        preferVendorIntent: Boolean = true,
    ): KeepAliveLaunchOutcome {
        val candidates = if (preferVendorIntent) {
            guide.intentCandidates
        } else {
            guide.intentCandidates.filterNot { it.isVendorSpecific }
        }
        val pm = context.packageManager

        for (candidate in candidates) {
            val intent = buildIntent(context, candidate) ?: continue
            val resolvable = runCatching { pm.resolveActivity(intent, 0) != null }.getOrDefault(false)
            if (!resolvable) continue
            val launched = runCatching {
                context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                true
            }.getOrDefault(false)
            if (launched) {
                return KeepAliveLaunchOutcome(
                    opened = true,
                    usedVendorIntent = candidate.isVendorSpecific,
                    usedFallback = !candidate.isVendorSpecific && guide.intentCandidates.any { it.isVendorSpecific },
                    targetLabelZh = candidate.labelZh,
                    targetLabelEn = candidate.labelEn,
                    manualStepsRequired = !candidate.isVendorSpecific && guide.intentCandidates.any { it.isVendorSpecific },
                )
            }
        }

        return KeepAliveLaunchOutcome(
            opened = false,
            usedVendorIntent = false,
            usedFallback = false,
            targetLabelZh = "无法自动跳转系统页面",
            targetLabelEn = "Unable to open system settings directly",
            manualStepsRequired = true,
        )
    }

    private fun buildIntent(context: Context, candidate: SettingsIntentCandidate): Intent? {
        return when {
            candidate.packageName != null && candidate.className != null -> {
                Intent().apply {
                    component = ComponentName(candidate.packageName, candidate.className)
                }
            }
            candidate.action == Settings.ACTION_APPLICATION_DETAILS_SETTINGS -> {
                Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.fromParts("package", context.packageName, null),
                )
            }
            candidate.action != null -> Intent(candidate.action)
            else -> null
        }
    }
}
