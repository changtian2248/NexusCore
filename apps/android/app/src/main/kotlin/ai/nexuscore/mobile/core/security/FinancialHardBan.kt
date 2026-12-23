package ai.nexuscore.mobile.core.security

import ai.nexuscore.mobile.core.models.PhoneAppTarget
import ai.nexuscore.mobile.core.models.PhoneControlRejectReason

data class AppAccessDecision(
    val allowed: Boolean,
    val rejectReason: PhoneControlRejectReason? = null,
    val matchedRule: String? = null,
    val hardBanned: Boolean = false,
    val blocklisted: Boolean = false,
    val message: String? = null,
)

/**
 * 与桌面端 packages/contracts/src/phone-control.ts 严格同口径的本地终审规则。
 *
 * 手机执行桥是最终检查点：金融/支付类 App 即使用户明确表示允许也不能放行。
 */
object FinancialHardBan {
    val HARD_BAN_PACKAGES: Set<String> = setOf(
        "com.eg.android.AlipayGphone",
        "com.eg.android.AlipayGphoneRC",
        "com.unionpay",
        "com.unionpay.tsmservice",
        "com.icbc",
        "com.chinamworld.main",
        "com.chinamworld.bocmbci",
        "com.android.bankabc",
        "com.bankcomm.Bankcomm",
        "cmb.pb",
        "com.pingan.paces.ccms",
        "com.cib.cibmb",
        "com.spdb.spdbapp",
        "com.cebbank.mobile.cemb",
        "com.citicbank.mobile",
        "com.hxb.mobile.client",
        "com.cmbc.cc.mbank",
        "com.tencent.wallet",
        "com.jd.jrapp",
        "com.baidu.wallet",
        "com.suning.mobile.epa",
        "com.hexin.plat.android",
        "com.eastmoney.android.berlin",
        "com.google.android.apps.walletnfcrel",
        "com.paypal.android.p2pmobile",
        "com.venmo",
        "com.squareup.cash",
        "com.revolut.revolut",
        "com.coinbase.android",
        "com.binance.dev",
        "com.okinc.okex.gp",
        "io.metamask",
        "com.metamask",
    ).map { it.lowercase() }.toSet()

    private val COMPONENT_PATTERNS: List<Regex> = listOf(
        Regex("\\.plugin\\.wallet", RegexOption.IGNORE_CASE),
        Regex("\\.plugin\\.remittance", RegexOption.IGNORE_CASE),
        Regex("\\.plugin\\.luckymoney", RegexOption.IGNORE_CASE),
        Regex("\\.plugin\\.offline", RegexOption.IGNORE_CASE),
        Regex("\\.wallet\\.", RegexOption.IGNORE_CASE),
        Regex("\\.pay\\.", RegexOption.IGNORE_CASE),
        Regex("cashier", RegexOption.IGNORE_CASE),
        Regex("checkout", RegexOption.IGNORE_CASE),
    )

    private val PACKAGE_PATTERN = Regex(
        "(^|[._-])(alipay|unionpay|wechatpay|tenpay|paypal|venmo|cashapp|revolut|icbc|ccb|bocmbci|bankabc|bankcomm|spdb|cebbank|citicbank|coinbase|binance|okex|metamask|bank|banking|wallet|payment|payments|ebank|mbank|securities|brokerage|crypto|walletpay)([._-]|$)",
        RegexOption.IGNORE_CASE,
    )

    private val LABEL_PATTERN = Regex(
        "(银行|支付|钱包|证券|理财|借贷|信用卡|支付宝|云闪付|网银|交易所|比特币|crypto|wallet|banking|paypal)",
        RegexOption.IGNORE_CASE,
    )

    fun isHardBanned(target: PhoneAppTarget): AppAccessDecision? {
        val category = target.category?.trim()?.lowercase().orEmpty()
        if (category in setOf("finance", "banking", "payment")) {
            return AppAccessDecision(
                allowed = false,
                rejectReason = PhoneControlRejectReason.FINANCIAL_PAYMENT_HARD_BANNED,
                matchedRule = "category:$category",
                hardBanned = true,
                message = "金融与支付类应用属于硬性禁止范围，即使用户表示允许也不得操作",
            )
        }
        val pkg = target.packageName?.trim()?.lowercase().orEmpty()
        if (pkg.isNotEmpty() && pkg in HARD_BAN_PACKAGES) {
            return AppAccessDecision(
                allowed = false,
                rejectReason = PhoneControlRejectReason.FINANCIAL_PAYMENT_HARD_BANNED,
                matchedRule = "package:$pkg",
                hardBanned = true,
                message = "应用 $pkg 属于金融与支付类硬性禁止清单，已拒绝执行",
            )
        }
        if (pkg.isNotEmpty() && PACKAGE_PATTERN.containsMatchIn(pkg)) {
            return AppAccessDecision(
                allowed = false,
                rejectReason = PhoneControlRejectReason.FINANCIAL_PAYMENT_HARD_BANNED,
                matchedRule = "package_pattern:financial_payment",
                hardBanned = true,
                message = "应用包名 $pkg 命中金融/支付类硬性禁止规则，已拒绝执行",
            )
        }
        val component = target.componentName?.trim().orEmpty()
        if (component.isNotEmpty()) {
            val matched = COMPONENT_PATTERNS.firstOrNull { it.containsMatchIn(component) }
            if (matched != null) {
                return AppAccessDecision(
                    allowed = false,
                    rejectReason = PhoneControlRejectReason.FINANCIAL_PAYMENT_HARD_BANNED,
                    matchedRule = "component_pattern:${matched.pattern}",
                    hardBanned = true,
                    message = "目标页面 $component 属于支付/钱包敏感组件，已硬性禁止操作",
                )
            }
        }
        val label = target.appLabel?.trim().orEmpty()
        if (label.isNotEmpty() && LABEL_PATTERN.containsMatchIn(label)) {
            return AppAccessDecision(
                allowed = false,
                rejectReason = PhoneControlRejectReason.FINANCIAL_PAYMENT_HARD_BANNED,
                matchedRule = "label_pattern:financial_payment",
                hardBanned = true,
                message = "应用「$label」命中金融/支付类硬性禁止规则，已拒绝执行",
            )
        }
        return null
    }

    fun matchesBlocklist(packageName: String, pattern: String): Boolean {
        val pkg = packageName.trim().lowercase()
        val pat = pattern.trim().lowercase()
        if (pkg.isEmpty() || pat.isEmpty()) return false
        return if (pat.endsWith(".*")) {
            val base = pat.removeSuffix(".*")
            pkg == base || pkg.startsWith("$base.")
        } else {
            pkg == pat
        }
    }

    fun evaluate(target: PhoneAppTarget, userBlocklist: Collection<String>): AppAccessDecision {
        isHardBanned(target)?.let { return it }
        val pkg = target.packageName?.trim().orEmpty()
        if (pkg.isNotEmpty()) {
            val hit = userBlocklist.firstOrNull { matchesBlocklist(pkg, it) }
            if (hit != null) {
                return AppAccessDecision(
                    allowed = false,
                    rejectReason = PhoneControlRejectReason.BLOCKLISTED_APP,
                    matchedRule = "blocklist:$hit",
                    blocklisted = true,
                    message = "应用 $pkg 位于用户「禁止 AI 操作」禁用名单（规则：$hit）",
                )
            }
        }
        return AppAccessDecision(allowed = true)
    }
}
