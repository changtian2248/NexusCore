package ai.nexuscore.mobile

import android.app.Application
import ai.nexuscore.mobile.core.AppContainer

/**
 * NexusCore Android 应用入口。
 * 只持有单一依赖容器 [AppContainer]，UI 精修与导航层均由该容器获取接口。
 */
class NexusCoreApplication : Application() {
    lateinit var container: AppContainer
        private set

    override fun onCreate() {
        super.onCreate()
        container = AppContainer(applicationContext)
    }
}
