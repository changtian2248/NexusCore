package ai.nexuscore.mobile.ui.components

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Card
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import ai.nexuscore.mobile.core.models.RuntimeMode
import ai.nexuscore.mobile.ui.navigation.AppDestination
import ai.nexuscore.mobile.ui.screens.ApprovalsScreen
import ai.nexuscore.mobile.ui.screens.BridgeStatusScreen
import ai.nexuscore.mobile.ui.screens.FilesScreen
import ai.nexuscore.mobile.ui.screens.NodesScreen
import ai.nexuscore.mobile.ui.screens.OnboardingModeScreen
import ai.nexuscore.mobile.ui.screens.SessionsScreen
import ai.nexuscore.mobile.ui.screens.SettingsScreen
import ai.nexuscore.mobile.ui.screens.TasksScreen
import ai.nexuscore.mobile.ui.screens.TerminalScreen
import ai.nexuscore.mobile.ui.state.AppActions
import ai.nexuscore.mobile.ui.state.AppUiState

/**
 * 简单朴素的导航壳占位：顶栏 + 可横滑的 8 页导航条 + 内容区。
 * 视觉精修与导航交互优化交由 Astra 接手。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NexusAppRoot(
    state: AppUiState,
    actions: AppActions,
) {
    val navController = rememberNavController()
    val backStack by navController.currentBackStackEntryAsState()
    val currentRoute = backStack?.destination?.route
    val startDestination = if (state.runtimeMode == RuntimeMode.UNSELECTED) {
        AppDestination.ONBOARDING.route
    } else {
        AppDestination.NODES.route
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("NexusCore") },
                actions = {
                    if (state.runtimeMode != RuntimeMode.UNSELECTED) {
                        TextButton(onClick = { navController.navigate(AppDestination.ONBOARDING.route) }) {
                            Text("切换模式")
                        }
                    }
                },
            )
        },
        bottomBar = {
            if (currentRoute != AppDestination.ONBOARDING.route) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    AppDestination.MAIN_PAGES.forEach { dest ->
                        FilterChip(
                            selected = currentRoute == dest.route,
                            onClick = {
                                navController.navigate(dest.route) {
                                    launchSingleTop = true
                                }
                            },
                            label = { Text(dest.label) },
                        )
                    }
                }
            }
        },
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            state.statusBanner?.let { banner ->
                Card(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = banner,
                            style = MaterialTheme.typography.bodySmall,
                            modifier = Modifier.weight(1f),
                        )
                        TextButton(onClick = actions::onDismissStatusBanner) {
                            Text("关闭")
                        }
                    }
                }
            }

            NavHost(
                navController = navController,
                startDestination = startDestination,
                modifier = Modifier.weight(1f),
            ) {
                composable(AppDestination.ONBOARDING.route) {
                    OnboardingModeScreen(
                        currentMode = state.runtimeMode,
                        onSelectMode = { mode ->
                            actions.onSelectRuntimeMode(mode)
                            navController.navigate(AppDestination.NODES.route) {
                                popUpTo(AppDestination.ONBOARDING.route) { inclusive = true }
                            }
                        },
                    )
                }
                composable(AppDestination.NODES.route) {
                    NodesScreen(state = state, actions = actions)
                }
                composable(AppDestination.SESSIONS.route) {
                    SessionsScreen(state = state, actions = actions)
                }
                composable(AppDestination.TASKS.route) {
                    TasksScreen(state = state, actions = actions)
                }
                composable(AppDestination.APPROVALS.route) {
                    ApprovalsScreen(state = state, actions = actions)
                }
                composable(AppDestination.TERMINAL.route) {
                    TerminalScreen(state = state, actions = actions)
                }
                composable(AppDestination.FILES.route) {
                    FilesScreen(state = state, actions = actions)
                }
                composable(AppDestination.SETTINGS.route) {
                    SettingsScreen(state = state, actions = actions)
                }
                composable(AppDestination.BRIDGE_STATUS.route) {
                    BridgeStatusScreen(state = state, actions = actions)
                }
            }
        }
    }
}
