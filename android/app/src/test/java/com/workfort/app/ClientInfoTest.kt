// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class ClientInfoTest {
    private val repo = File(System.getProperty("workfort.repo")!!)

    private fun info(currency: StoreCurrency, channel: String? = "play-store") =
        ClientInfo.json("0.193.2", "16", channel, currency, now = 1_767_340_000_000)

    @Test
    fun `the fort hears of the version and no more`() {
        val json = info(StoreCurrency.UP_TO_DATE)
        assertEquals(setOf("version", "os_version", "install_channel", "currency", "checked_at"), json.keys().asSequence().toSet())
        assertEquals("0.193.2", json.getString("version"))
        assertEquals("up_to_date", json.getString("currency"))
        assertEquals("update_available", info(StoreCurrency.UPDATE_AVAILABLE).getString("currency"))
    }

    @Test
    fun `unknown is not up to date and no check`() {
        val json = info(StoreCurrency.UNKNOWN, channel = null)
        assertEquals("unknown", json.getString("currency"))
        assertFalse(json.has("checked_at"))
        assertFalse(json.has("install_channel"))
    }

    @Test
    fun `where it was installed from`() {
        assertEquals("play-store", ClientInfo.channel("com.android.vending", storeBuild = true))
        assertEquals("apk", ClientInfo.channel("com.android.packageinstaller", storeBuild = false))
        assertEquals("apk", ClientInfo.channel(null, storeBuild = false))
        assertNull(ClientInfo.channel("com.android.shell", storeBuild = true))
    }

    /** Go's names for it: `Android.client` in mobile.go. */
    @Test
    fun `Go reads the same names`() {
        val go = File(repo, "go/scope/internal/native/mobile.go").readText()
        for (name in info(StoreCurrency.UP_TO_DATE).keys()) assertTrue(name, "json:\"$name\"" in go)
        for (currency in StoreCurrency.entries - StoreCurrency.UNKNOWN) {
            assertTrue(currency.name, "case \"${currency.name.lowercase()}\"" in go)
        }
        // The page's commands all have another name.
        assertFalse("client_info" in go.substringAfter("var androidCommands").substringBefore("\n}"))
    }
}
