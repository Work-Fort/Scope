package com.workfort.app

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ExternalLinksTest {
    @Test
    fun opensWebAndMailLinks() {
        assertTrue(ExternalLinks.isOpenable("https", "example.com"))
        assertTrue(ExternalLinks.isOpenable("HTTP", "Example.com"))
        assertTrue(ExternalLinks.isOpenable("mailto", null))
    }

    @Test
    fun refusesOtherSchemes() {
        for (scheme in listOf("javascript", "file", "data", "content", "intent", "workfort", "tauri", null)) {
            assertFalse("$scheme", ExternalLinks.isOpenable(scheme, "example.com"))
        }
    }

    @Test
    fun neverOpensLoopbackAddresses() {
        for (host in listOf("127.0.0.1", "127.1.2.3", "localhost", "LOCALHOST", "[::1]", "::1", "", null)) {
            assertFalse("$host", ExternalLinks.isOpenable("http", host))
        }
    }
}
