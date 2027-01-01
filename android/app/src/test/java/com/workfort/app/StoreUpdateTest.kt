// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import com.workfort.app.StoreUpdateRules.Step
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class StoreUpdateTest {
    private val current = StoreUpdateState(supported = true)
    private val available = StoreUpdateState(supported = true, available = true, availableVersionCode = 46_000)
    private val project = File(System.getProperty("workfort.android")!!)

    /** Runs for both kinds of build: `-PworkfortStore=play` has push, too. */
    @Test
    fun `only builds for Google Play update through it`() {
        assertEquals(StorePush.AVAILABLE, StoreUpdate.isSupported())
        val selfhosted = File(project, "src/selfhosted/java/com/workfort/app/StoreUpdate.kt").readText()
        assertFalse("com.google" in selfhosted)
        assertTrue("fun isSupported(): Boolean = false" in selfhosted)
    }

    @Test
    fun `the shell gets what there is to say`() {
        assertEquals(setOf("supported", "available", "downloaded"), StoreUpdateState(supported = false).json().keys().asSequence().toSet())
        assertFalse(StoreUpdateState(supported = false).json().getBoolean("supported"))
        assertEquals(46_000, available.json().getInt("availableVersionCode"))
        assertEquals("timeout", current.copy(error = "timeout").json().getString("error"))
    }

    @Test
    fun `an update goes through Google Play's sheet, else its store page`() {
        assertEquals(Step.FLEXIBLE, StoreUpdateRules.step(available, flexible = true, immediate = true))
        assertEquals(Step.IMMEDIATE, StoreUpdateRules.step(available, immediate = true))
        assertEquals(Step.IMMEDIATE, StoreUpdateRules.step(available, interrupted = true, flexible = true, immediate = true))
        assertEquals(Step.LISTING, StoreUpdateRules.step(available))
        assertEquals(Step.LISTING, StoreUpdateRules.step(available, downloading = true, flexible = true))
        assertEquals(Step.LISTING, StoreUpdateRules.step(current, flexible = true))
    }

    @Test
    fun `a downloaded update only needs a restart`() {
        assertEquals(Step.RESTART, StoreUpdateRules.step(available.copy(downloaded = true), flexible = true, immediate = true))
    }

    @Test
    fun `the store page opens in the browser without the Play Store`() {
        val market = "market://details?id=app.workfort.android"
        val web = "https://play.google.com/store/apps/details?id=app.workfort.android"
        val tried = mutableListOf<String>()
        assertTrue(StoreUpdateRules.openListing("app.workfort.android") { tried += it; true })
        assertEquals(listOf(market), tried)
        tried.clear()
        assertTrue(StoreUpdateRules.openListing("app.workfort.android") { tried += it; it == web })
        assertEquals(listOf(market, web), tried)
        assertFalse(StoreUpdateRules.openListing("app.workfort.android") { false })
    }
}
