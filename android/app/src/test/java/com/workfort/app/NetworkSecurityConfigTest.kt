// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element
import java.io.File
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import javax.xml.parsers.DocumentBuilderFactory

/** Which forts Android lets the app's Kotlin code and WebView reach, and whose certificates count. */
class NetworkSecurityConfigTest {
    private val main = File(System.getProperty("workfort.android")!!, "src/main")
    private val config = xml("res/xml/network_security_config.xml")

    private fun xml(path: String): Element =
        DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(File(main, path)).documentElement

    private fun Element.all(tag: String): List<Element> =
        getElementsByTagName(tag).let { found -> (0 until found.length).map { found.item(it) as Element } }

    private val base get() = config.all("base-config").single()

    /** As Android decides it: the longest matching domain, then what is around it, then the base. */
    private fun allowsHttp(host: String): Boolean {
        var at = config.all("domain")
            .filter {
                val name = it.textContent.trim()
                host == name || it.getAttribute("includeSubdomains") == "true" && host.endsWith(".$name")
            }
            .maxByOrNull { it.textContent.trim().length }?.parentNode as? Element ?: base
        while (!at.hasAttribute("cleartextTrafficPermitted")) {
            at = (at.parentNode as Element).takeIf { it.tagName == "domain-config" } ?: base
            if (at === base) break
        }
        return at.getAttribute("cleartextTrafficPermitted") == "true"
    }

    @Test
    fun `forts on plain HTTP are reachable`() {
        val app = xml("AndroidManifest.xml").all("application").single()
        assertEquals("@xml/network_security_config", app.getAttribute("android:networkSecurityConfig"))
        for (host in listOf("192.168.1.20", "10.0.0.2", "100.64.0.7", "fort", "fort.local", "fort.home.arpa", "fort.example.com")) {
            assertTrue(host, allowsHttp(host))
        }
    }

    @Test
    fun `the app's own page on this phone is reachable`() {
        for (host in listOf("localhost", "wf-0123.localhost")) assertTrue(host, allowsHttp(host))
    }

    @Test
    fun `certificates of the system and of the user count for every host`() {
        assertEquals(listOf("system", "user"), base.all("certificates").map { it.getAttribute("src") })
        assertEquals("no other trust anchors", 1, config.all("trust-anchors").size)
        assertEquals("no pins", 0, config.all("pin-set").size)
    }

    @Test
    fun `the notification stream of a fort on plain HTTP connects`() {
        MockWebServer().use { fort ->
            fort.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    webSocket.send("hello")
                }
            }))
            val url = NotificationProtocol.buildSubscribeUrl(fort.url("/").toString(), since = null)
            assertTrue(url, url.startsWith("ws://"))
            assertEquals("hello", firstEvent(url))
            assertEquals("Bearer token", fort.takeRequest().getHeader("Authorization"))
        }
    }

    /** A fort on HTTPS never takes the stream to plain HTTP: the user agreed to nothing there. */
    @Test
    fun `the notification stream stays on the scheme of its fort`() {
        assertFalse(notificationStreamClient().followSslRedirects)
        assertTrue(NotificationProtocol.buildSubscribeUrl("https://fort.example", since = null).startsWith("wss://"))
        assertTrue(NotificationProtocol.buildSubscribeUrl("fort.example", since = null).startsWith("wss://"))
    }

    private fun firstEvent(url: String): String? {
        val events = LinkedBlockingQueue<String>()
        val client = notificationStreamClient()
        val socket = client.newWebSocket(
            Request.Builder().url(url).header("Authorization", "Bearer token").build(),
            object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) {
                    events.add(text)
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    events.add("failed: $t")
                }
            },
        )
        try {
            return events.poll(10, TimeUnit.SECONDS)
        } finally {
            socket.cancel()
            client.dispatcher.executorService.shutdown()
        }
    }
}
