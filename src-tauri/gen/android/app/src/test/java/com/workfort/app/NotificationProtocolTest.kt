package com.workfort.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NotificationProtocolTest {
    @Test
    fun buildsSubscribeUrlWithHttpsAndSince() {
        val url = NotificationProtocol.buildSubscribeUrl("https://chat.example.com/", 42L)
        assertEquals(
            "wss://chat.example.com/notifications/subscribe?ping_interval=60s&pong_timeout=150s&full_body=true&delay=45s&since=42",
            url,
        )
    }

    @Test
    fun omitsSinceWhenZeroOrNull() {
        val url = NotificationProtocol.buildSubscribeUrl("http://localhost:16000", 0L)
        assertEquals(
            "ws://localhost:16000/notifications/subscribe?ping_interval=60s&pong_timeout=150s&full_body=true&delay=45s",
            url,
        )
    }

    @Test
    fun omitsDelayWhenZero() {
        val url = NotificationProtocol.buildSubscribeUrl("https://chat.example.com", 0L, delaySec = 0)
        assertEquals(
            "wss://chat.example.com/notifications/subscribe?ping_interval=60s&pong_timeout=150s&full_body=true",
            url,
        )
    }

    @Test
    fun parsesControlAndMessageFrames() {
        assertEquals(IncomingFrame.Ping, NotificationProtocol.parseIncomingFrame("""{"type":"ping"}"""))
        assertEquals(IncomingFrame.Pong, NotificationProtocol.parseIncomingFrame("""{"type":"pong"}"""))
        assertEquals(IncomingFrame.Ignored, NotificationProtocol.parseIncomingFrame("not json"))

        val frame = NotificationProtocol.parseIncomingFrame(
            """{"id":105,"channel":"general","channel_type":"channel","from":"alice","from_type":"user","title":"#general: alice","body":"hello there","urgency":"active","route":"/chat/general","sent_at":"2026-12-11T04:00:00Z"}""",
        )
        assertTrue(frame is IncomingFrame.Message)
        val msg = frame as IncomingFrame.Message
        assertEquals(105L, msg.id)
        assertEquals("active", msg.urgency)
        assertEquals("#general: alice", msg.title)
        assertEquals("hello there", msg.body)
        assertEquals("/chat/general", msg.route)

        val passive = NotificationProtocol.parseIncomingFrame(
            """{"id":106,"title":"#ops: bob","urgency":"passive"}""",
        ) as IncomingFrame.Message
        assertNull(passive.body)
        assertEquals("passive", passive.urgency)
    }

    @Test
    fun backoffCapsAtMax() {
        assertEquals(2_000L, NotificationProtocol.computeBackoffMs(0))
        assertEquals(4_000L, NotificationProtocol.computeBackoffMs(1))
        assertEquals(60_000L, NotificationProtocol.computeBackoffMs(8))
    }

    @Test
    fun detectsUrgentNotificationFrames() {
        for (urgency in listOf("active", "ACTIVE", "high", "urgent", "critical")) {
            val frame = NotificationProtocol.parseIncomingFrame(
                """{"id":200,"title":"Alert","urgency":"$urgency"}""",
            ) as IncomingFrame.Message
            assertTrue("Expected urgent for $urgency", NotificationProtocol.isUrgent(frame))
        }
        val passive = NotificationProtocol.parseIncomingFrame(
            """{"id":201,"title":"Info","urgency":"passive"}""",
        ) as IncomingFrame.Message
        assertTrue(!NotificationProtocol.isUrgent(passive))
    }

    @Test
    fun buildsDeepLinkRoutesForChatAndOtherApps() {
        val pathChannel = NotificationProtocol.parseIncomingFrame(
            """{"id":42,"channel":"agent-scope-antigravity","title":"Alert","route":"/chat/agent-scope-antigravity"}""",
        ) as IncomingFrame.Message
        assertEquals(
            "/chat?channel=agent-scope-antigravity&message_id=42",
            NotificationProtocol.buildDeepLinkRoute(pathChannel),
        )

        val bareChat = NotificationProtocol.parseIncomingFrame(
            """{"id":99,"channel":"general","title":"Msg","route":"/chat"}""",
        ) as IncomingFrame.Message
        assertEquals(
            "/chat?channel=general&message_id=99",
            NotificationProtocol.buildDeepLinkRoute(bareChat),
        )

        val noRouteWithChannel = NotificationProtocol.parseIncomingFrame(
            """{"id":101,"channel":"ops","title":"Msg"}""",
        ) as IncomingFrame.Message
        assertEquals(
            "/chat?channel=ops&message_id=101",
            NotificationProtocol.buildDeepLinkRoute(noRouteWithChannel),
        )

        val nexusJob = NotificationProtocol.parseIncomingFrame(
            """{"id":102,"title":"Nexus","route":"/nexus#/jobs/job_123"}""",
        ) as IncomingFrame.Message
        assertEquals(
            "/nexus#/jobs/job_123",
            NotificationProtocol.buildDeepLinkRoute(nexusJob),
        )
    }

    @Test
    fun parsesDismissFrames() {
        assertEquals(
            IncomingFrame.Dismiss(channel = "scope", upToId = 450L),
            NotificationProtocol.parseIncomingFrame("""{"type":"dismiss","channel":"scope","up_to_id":450}"""),
        )
        assertEquals(
            IncomingFrame.Ignored,
            NotificationProtocol.parseIncomingFrame("""{"type":"dismiss","channel":"","up_to_id":450}"""),
        )
        assertEquals(
            IncomingFrame.Ignored,
            NotificationProtocol.parseIncomingFrame("""{"type":"dismiss","channel":"scope","up_to_id":0}"""),
        )
    }
}
