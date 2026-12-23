package ai.nexuscore.mobile.core.security

/**
 * 设备凭据（nxd_）存储接口。
 * 骨架阶段提供内存实现占位；后续正式版接入 Android Keystore / EncryptedSharedPreferences，
 * 且绝不将明文令牌写入日志、备份或外部存储。
 */
interface DeviceCredentialStore {
    fun getToken(peerNodeId: String): String?
    fun saveToken(peerNodeId: String, token: String)
    fun removeToken(peerNodeId: String)
    fun clearAll()
}

class InMemoryDeviceCredentialStore : DeviceCredentialStore {
    private val tokens = mutableMapOf<String, String>()

    override fun getToken(peerNodeId: String): String? = tokens[peerNodeId]

    override fun saveToken(peerNodeId: String, token: String) {
        tokens[peerNodeId] = token
    }

    override fun removeToken(peerNodeId: String) {
        tokens.remove(peerNodeId)
    }

    override fun clearAll() {
        tokens.clear()
    }
}
