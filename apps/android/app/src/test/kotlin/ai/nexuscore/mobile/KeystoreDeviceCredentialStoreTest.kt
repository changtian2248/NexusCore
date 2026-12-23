package ai.nexuscore.mobile

import ai.nexuscore.mobile.core.security.CredentialCipher
import ai.nexuscore.mobile.core.security.CredentialKvStore
import ai.nexuscore.mobile.core.security.KeystoreDeviceCredentialStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.charset.StandardCharsets
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class KeystoreDeviceCredentialStoreTest {
    private class MapKvStore(initial: Map<String, String> = emptyMap()) : CredentialKvStore {
        private val data = initial.toMutableMap()
        var failPut: Boolean = false
        var deletedBacking: Boolean = false

        override fun get(key: String): String? = data[key]
        override fun getAll(): Map<String, String> = data.toMap()
        override fun putSync(key: String, value: String): Boolean {
            if (failPut) return false
            data[key] = value
            return true
        }
        override fun removeSync(key: String): Boolean {
            data.remove(key)
            return true
        }
        override fun clearSync(): Boolean {
            data.clear()
            return true
        }
        override fun deleteBackingStore(): Boolean {
            data.clear()
            deletedBacking = true
            return true
        }
    }

    private class TestAesGcmCipher : CredentialCipher {
        private val key: SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        override fun encrypt(plaintext: String): String {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key)
            val iv = cipher.iv
            val ct = cipher.doFinal(plaintext.toByteArray(StandardCharsets.UTF_8))
            return "${Base64.getEncoder().encodeToString(iv)}:${Base64.getEncoder().encodeToString(ct)}"
        }
        override fun decrypt(encoded: String): String {
            val sep = encoded.indexOf(':')
            require(sep > 0)
            val iv = Base64.getDecoder().decode(encoded.substring(0, sep))
            val ct = Base64.getDecoder().decode(encoded.substring(sep + 1))
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
            return String(cipher.doFinal(ct), StandardCharsets.UTF_8)
        }
    }

    @Test
    fun migratesLegacyPlaintextAndWipesOldStore() {
        val encrypted = MapKvStore()
        val legacy = MapKvStore(
            mapOf(
                "node-a" to "nxd_secret_alpha",
                "tok_node-b" to "nxd_secret_beta",
            ),
        )
        val store = KeystoreDeviceCredentialStore(encrypted, legacy, TestAesGcmCipher())
        val report = store.migrationReport()

        assertEquals(2, report.migratedCount)
        assertEquals(0, report.failedCount)
        assertTrue(report.legacyCleared)
        assertTrue(legacy.deletedBacking)
        assertTrue(legacy.getAll().isEmpty())

        assertEquals("nxd_secret_alpha", store.getToken("node-a"))
        assertEquals("nxd_secret_beta", store.getToken("node-b"))
        assertEquals(setOf("node-a", "node-b"), store.listPeerNodeIds())
        // 加密存储中绝不包含明文
        assertFalse(encrypted.getAll().values.any { it.contains("nxd_secret_") })
    }

    @Test
    fun preservesLegacyEntryWhenEncryptedWriteFails() {
        val encrypted = MapKvStore().apply { failPut = true }
        val legacy = MapKvStore(mapOf("node-a" to "nxd_keep_me"))
        val store = KeystoreDeviceCredentialStore(encrypted, legacy, TestAesGcmCipher())
        val report = store.migrationReport()

        assertEquals(0, report.migratedCount)
        assertEquals(1, report.failedCount)
        assertFalse(report.legacyCleared)
        assertFalse(legacy.deletedBacking)
        assertEquals("nxd_keep_me", legacy.get("node-a"))
        assertNull(store.getToken("node-a"))
    }

    @Test
    fun detectsTamperedCiphertextAndRemovesLegacyOnOverwrite() {
        val encrypted = MapKvStore()
        val legacy = MapKvStore(mapOf("node-c" to "nxd_old"))
        val cipher = TestAesGcmCipher()
        val store = KeystoreDeviceCredentialStore(encrypted, legacy, cipher)

        assertEquals("nxd_old", store.getToken("node-c"))
        store.saveToken("node-c", "nxd_new")
        assertEquals("nxd_new", store.getToken("node-c"))
        assertTrue(legacy.getAll().isEmpty())

        // 篡改密文后必须解密失败并返回 null（不回退明文）
        encrypted.putSync("tok_node-c", encrypted.get("tok_node-c")!!.dropLast(2) + "AA")
        assertNull(store.getToken("node-c"))

        store.removeToken("node-c")
        assertTrue(store.listPeerNodeIds().isEmpty())
    }
}
