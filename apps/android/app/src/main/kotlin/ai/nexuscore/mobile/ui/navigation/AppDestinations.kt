package ai.nexuscore.mobile.ui.navigation

/**
 * 全部页面路由定义：首次启动模式选择 + 8 个完整功能页。
 * Astra 可在此基础上调整底部栏/抽屉/过渡动效，建议保持 route 字符串稳定。
 */
enum class AppDestination(val route: String, val label: String) {
    ONBOARDING("onboarding", "运行模式"),
    NODES("nodes", "节点"),
    SESSIONS("sessions", "会话"),
    TASKS("tasks", "任务"),
    APPROVALS("approvals", "审批"),
    TERMINAL("terminal", "终端"),
    FILES("files", "文件"),
    SETTINGS("settings", "设置"),
    BRIDGE_STATUS("bridge", "桥状态"),
    ;

    companion object {
        val MAIN_PAGES: List<AppDestination> = listOf(
            NODES,
            SESSIONS,
            TASKS,
            APPROVALS,
            TERMINAL,
            FILES,
            SETTINGS,
            BRIDGE_STATUS,
        )
    }
}
