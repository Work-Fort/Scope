// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import android.content.SharedPreferences
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NotificationPreferencesStoreTest {
    /** Keeps what is put in memory. */
    private class Memory : SharedPreferences, SharedPreferences.Editor {
        val values = HashMap<String, Any?>()

        private fun set(key: String, value: Any?) = also { values[key] = value }

        @Suppress("UNCHECKED_CAST")
        private fun <T> read(key: String, fallback: T): T = if (key in values) values[key] as T else fallback

        override fun getAll(): MutableMap<String, *> = values
        override fun getString(key: String, fallback: String?) = read(key, fallback)
        override fun getStringSet(key: String, fallback: MutableSet<String>?) = read(key, fallback)
        override fun getInt(key: String, fallback: Int) = read(key, fallback)
        override fun getLong(key: String, fallback: Long) = read(key, fallback)
        override fun getFloat(key: String, fallback: Float) = read(key, fallback)
        override fun getBoolean(key: String, fallback: Boolean) = read(key, fallback)
        override fun contains(key: String) = key in values
        override fun edit(): SharedPreferences.Editor = this
        override fun registerOnSharedPreferenceChangeListener(l: SharedPreferences.OnSharedPreferenceChangeListener?) {}
        override fun unregisterOnSharedPreferenceChangeListener(l: SharedPreferences.OnSharedPreferenceChangeListener?) {}

        override fun putString(key: String, value: String?) = set(key, value)
        override fun putStringSet(key: String, value: MutableSet<String>?) = set(key, value)
        override fun putInt(key: String, value: Int) = set(key, value)
        override fun putLong(key: String, value: Long) = set(key, value)
        override fun putFloat(key: String, value: Float) = set(key, value)
        override fun putBoolean(key: String, value: Boolean) = set(key, value)
        override fun remove(key: String) = also { values.remove(key) }
        override fun clear() = also { values.clear() }
        override fun commit() = true
        override fun apply() {}
    }

    private val disk = Memory()
    private val store = NotificationPreferencesStore(disk)

    @Test
    fun `direct notifications are off until the user turns them on, and stay on`() {
        assertFalse(store.load().directNotifications)
        assertFalse(JSONObject(store.toJson()).getBoolean("directNotifications"))

        assertTrue(store.updateFromJson("""{"directNotifications":true}""").directNotifications)
        assertEquals(true, disk.values["direct_notifications"])
        val restarted = NotificationPreferencesStore(disk)
        assertTrue(restarted.load().directNotifications)
        assertTrue(JSONObject(restarted.toJson()).getBoolean("directNotifications"))

        assertFalse(store.updateFromJson("""{"directNotifications":false}""").directNotifications)
        assertFalse(restarted.load().directNotifications)
    }

    @Test
    fun `other settings and direct notifications leave each other alone`() {
        store.updateFromJson("""{"directNotifications":true,"criticalFlash":true}""")
        store.updateFromJson("""{"muted":true}""")
        assertEquals(NotificationPrefs(muted = true, criticalFlash = true, directNotifications = true), store.load())
        store.updateFromJson("not JSON")
        assertTrue(store.load().directNotifications)
    }
}
