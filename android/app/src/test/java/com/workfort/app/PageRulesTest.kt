// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import com.workfort.app.PageRules.Action

class PageRulesTest {
    private val origin = "http://wf-0123.localhost:40001"

    @Test
    fun `a preview loads in a frame only, and from its own origin only`() {
        val preview = "http://pv-4567.localhost:40002"
        assertTrue(PageRules.isPreviewFrame(preview, "$preview/a?b=1", mainFrame = false))
        assertFalse(PageRules.isPreviewFrame(preview, "$preview/", mainFrame = true))
        assertEquals(Action.Refuse, PageRules.navigation(origin, "$preview/"))
        for (url in listOf("https://example.com/", "http://pv-4567.localhost:40003/", "http://pv-9999.localhost:40002/", "http://x@pv-4567.localhost:40002/", "")) {
            assertFalse(url, PageRules.isPreviewFrame(preview, url, mainFrame = false))
            assertFalse(url, PageRules.isPreviewFrame("", url, mainFrame = false))
        }
    }

    @Test
    fun `the shell's own pages load, and files of services are saved`() {
        for (path in listOf("/", "/forts/default/chat", "/forts/default", "/forts/default/api/")) {
            assertEquals(path, Action.Load, PageRules.navigation(origin, origin + path))
        }
        assertEquals(Action.Download, PageRules.navigation(origin, "$origin/forts/default/api/sharkfin/media/a.pdf?exp=1&sig=2"))
    }

    @Test
    fun `nothing else loads in the window`() {
        for (url in listOf(
            "https://example.com/", "http://example.com/forts/default/api/x", "mailto:a@example.com",
        )) assertEquals(url, Action.Leave, PageRules.navigation(origin, url))
        for (url in listOf(
            "http://wf-0123.localhost:40002/", "http://wf-9999.localhost:40001/", "http://127.0.0.1:40001/", "http://localhost:40001/",
            "https://wf-0123.localhost:40001/", "http://user@wf-0123.localhost:40001/",
            "javascript:alert(1)", "file:///data/data/app/scope.db", "content://x/y", "intent://x#Intent;end", "workfort://open?route=/",
            "data:text/html,x", "about:blank", "", "http://", "https://a b/",
        )) assertEquals(url, Action.Refuse, PageRules.navigation(origin, url))
    }

    @Test
    fun `a page can't pass for the shell`() {
        assertFalse(PageRules.isOwn(origin, "http://wf-0123.localhost:400011/"))
        assertFalse(PageRules.isOwn(origin, "http://wf-0123.localhost:40001.evil.example/"))
        assertFalse(PageRules.isOwn("", "https://example.com/"))
        assertEquals("/a%20b?c=%2F", PageRules.pathOf("$origin/a%20b?c=%2F#d"))
    }

    @Test
    fun `a signed link to a file is saved, one to a page or picture is opened`() {
        val storage = "https://bucket.storage.example/k?X-Amz-Signature=1"
        assertEquals(Action.Download, PageRules.leaving("$storage&$asked"))
        assertEquals("attachment; filename=\"report.pdf\"", PageRules.disposition("$storage&$asked"))
        assertEquals(Action.Leave, PageRules.leaving("$storage&response-content-disposition=inline"))
        assertEquals(Action.Leave, PageRules.leaving(storage))
        assertNull(PageRules.disposition("$storage&response-content-disposition=%ZZ".replace("%ZZ", "%")))
    }

    private val asked = "response-content-disposition=attachment%3B%20filename%3D%22report.pdf%22"

    @Test
    fun `a fort on plain HTTP saves files from storage on plain HTTP`() {
        for (host in listOf("192.168.1.20:9000", "minio.lan:9000", "127.0.0.1:9000", "bucket.storage.example")) {
            val url = "http://$host/k?X-Amz-Signature=1&$asked"
            assertEquals(url, Action.Download, PageRules.leaving(url, plainHttp = true))
            assertEquals(url, Action.Download, PageRules.navigation(origin, url, plainHttp = true))
            assertTrue(url, PageRules.isSavable(url, plainHttp = true))
        }
        assertEquals(Action.Download, PageRules.leaving("https://bucket.storage.example/k?$asked", plainHttp = true))
        // Only files: a page still opens in the browser.
        assertEquals(Action.Leave, PageRules.leaving("http://192.168.1.20:9000/k", plainHttp = true))
    }

    @Test
    fun `a fort on HTTPS never saves a file over plain HTTP`() {
        val url = "http://bucket.storage.example/k?X-Amz-Signature=1&$asked"
        assertEquals(Action.Leave, PageRules.leaving(url, plainHttp = false))
        assertEquals(Action.Leave, PageRules.navigation(origin, url, plainHttp = false))
        assertEquals("the default", Action.Leave, PageRules.leaving(url))
        assertFalse(PageRules.isSavable(url, plainHttp = false))
        assertTrue(PageRules.isSavable("https://bucket.storage.example/k?$asked", plainHttp = false))
    }

    @Test
    fun `no fort saves a file from any other scheme`() {
        for (plainHttp in listOf(false, true)) {
            for (url in listOf(
                "file:///data/data/app/scope.db?$asked", "file://host/x?$asked", "javascript:alert(1)", "javascript://host/x?$asked",
                "content://x/y?$asked", "intent://x?$asked", "ftp://host/x?$asked", "data:text/html,x", "blob:http://host/x",
                "http:///x?$asked", "", "x", "$origin/x?$asked", "http://wf-9999.localhost:1/x?$asked",
            )) {
                assertFalse(url, PageRules.isSavable(url, plainHttp))
                assertEquals(url, Action.Refuse, PageRules.leaving(url, plainHttp))
            }
        }
    }

    @Test
    fun `the fort that the app shows decides about plain HTTP`() {
        fun account(main: Boolean, plain: Boolean) = JSONObject().put("main", main).put("plain_http", plain)
        assertTrue(HostAuth.isMainOnPlainHttp(JSONArray(listOf(account(main = false, plain = false), account(main = true, plain = true)))))
        assertFalse(HostAuth.isMainOnPlainHttp(JSONArray(listOf(account(main = true, plain = false), account(main = false, plain = true)))))
        assertFalse(HostAuth.isMainOnPlainHttp(JSONArray()))
    }

    @Test
    fun `Custom Tabs open web pages only`() {
        assertTrue(PageRules.isWeb("https://keys.example/ceremony?id=1"))
        for (url in listOf("intent://x", "mailto:a@example.com", "file:///x", "$origin/", "http://127.0.0.1/", "x")) {
            assertFalse(url, PageRules.isWeb(url))
        }
    }

    @Test
    fun `a file name stays in its folder`() {
        assertEquals("passwd", PageRules.fileName("../../etc/passwd"))
        assertEquals("a_b_.txt", PageRules.fileName("..\\a:b\u0000.txt"))
        assertEquals("bashrc", PageRules.fileName(".bashrc"))
        assertEquals("download", PageRules.fileName("dir/"))
        assertEquals(120, PageRules.fileName("a".repeat(500)).length)
    }
}
