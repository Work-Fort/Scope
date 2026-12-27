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
            "wss://chat.example.com/notifications/subscribe?ping_interval=60s&pong_timeout=150s&full_body=true&delay=45s&since=42&surface=mobile",
            url,
        )
    }

    @Test
    fun omitsSinceWhenZeroOrNull() {
        val url = NotificationProtocol.buildSubscribeUrl("http://localhost:16000", 0L)
        assertEquals(
            "ws://localhost:16000/notifications/subscribe?ping_interval=60s&pong_timeout=150s&full_body=true&delay=45s&surface=mobile",
            url,
        )
    }

    @Test
    fun omitsDelayWhenZero() {
        val url = NotificationProtocol.buildSubscribeUrl("https://chat.example.com", 0L, delaySec = 0)
        assertEquals(
            "wss://chat.example.com/notifications/subscribe?ping_interval=60s&pong_timeout=150s&full_body=true&surface=mobile",
            url,
        )
    }

    @Test
    fun omitsSurfaceWhenNullOrBlank() {
        val expected =
            "wss://chat.example.com/notifications/subscribe?ping_interval=60s&pong_timeout=150s&full_body=true&delay=45s"
        assertEquals(expected, NotificationProtocol.buildSubscribeUrl("https://chat.example.com", null, surface = null))
        assertEquals(expected, NotificationProtocol.buildSubscribeUrl("https://chat.example.com", null, surface = "  "))
    }

    @Test
    fun appendsCustomSurfaceTrimmedAndEncoded() {
        assertEquals(
            "wss://chat.example.com/notifications/subscribe?ping_interval=60s&pong_timeout=150s&full_body=true&delay=45s&surface=tablet",
            NotificationProtocol.buildSubscribeUrl("https://chat.example.com", null, surface = " tablet "),
        )
        assertEquals(
            "wss://chat.example.com/notifications/subscribe?ping_interval=60s&pong_timeout=150s&full_body=true&delay=45s&surface=car+kit%2F1",
            NotificationProtocol.buildSubscribeUrl("https://chat.example.com", null, surface = "car kit/1"),
        )
    }

    @Test
    fun parsesControlAndMessageFrames() {
        assertEquals(IncomingFrame.Ping, NotificationProtocol.parseIncomingFrame("""{"type":"ping"}"""))
        assertEquals(IncomingFrame.Pong, NotificationProtocol.parseIncomingFrame("""{"type":"pong"}"""))
        assertEquals(
            IncomingFrame.Malformed("not a JSON object"),
            NotificationProtocol.parseIncomingFrame("not json"),
        )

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
    fun keepsSeqDeepLinksWithoutAddingMessageId() {
        fun route(route: String): String = NotificationProtocol.buildDeepLinkRoute(
            NotificationProtocol.parseIncomingFrame(
                """{"id":900,"channel":"ops","title":"Msg","route":"$route"}""",
            ) as IncomingFrame.Message,
        )
        assertEquals("/chat?channel=ops&seq=42", route("/chat?channel=ops&seq=42"))
        assertEquals("/chat?seq=42&channel=ops", route("/chat?seq=42"))
        assertEquals("/chat?channel=dev&seq=42", route("/c/dev/42"))
        assertEquals("/chat?channel=dev&seq=42", route("/chat/c/dev/42"))
        assertEquals("/chat?channel=my%20room&message_id=900", route("/chat/c/my%20room"))
        // Legacy links keep their own message id.
        assertEquals("/chat?channel=ops&message_id=5", route("/chat?channel=ops&message_id=5"))
        assertEquals("/chat?channel=ops&messageId=5", route("/chat?channel=ops&messageId=5"))
    }

    @Test
    fun parsesDismissFrames() {
        assertEquals(
            IncomingFrame.Dismiss(channel = "scope", upToId = 450L),
            NotificationProtocol.parseIncomingFrame("""{"type":"dismiss","channel":"scope","up_to_id":450}"""),
        )
        assertEquals(
            IncomingFrame.Malformed("dismiss frame without channel"),
            NotificationProtocol.parseIncomingFrame("""{"type":"dismiss","channel":"","up_to_id":450}"""),
        )
        assertEquals(
            IncomingFrame.Malformed("dismiss frame without a valid up_to_id"),
            NotificationProtocol.parseIncomingFrame("""{"type":"dismiss","channel":"scope","up_to_id":0}"""),
        )
    }

    @Test
    fun parsesCommonV1NotificationFrames() {
        val msg = NotificationProtocol.parseIncomingFrame(
            """{"id":"105","channel":"general","channel_uuid":"3f2b8c1e-7d4a-4c9b-9e21-5a6f0d8b1c42","channel_type":"public","from":"alice","from_type":"user","title":"#general: alice","body":"hello","urgency":"active","route":"/chat/general","sent_at":"2026-12-17T10:00:00Z","metadata":{"seq":12,"attachments":2}}""",
        ) as IncomingFrame.Message
        assertEquals(105L, msg.id)
        assertEquals("general", msg.channel)
        assertEquals("3f2b8c1e-7d4a-4c9b-9e21-5a6f0d8b1c42", msg.channelUuid)
        assertEquals("public", msg.channelType)
        assertEquals("hello", msg.body)
        assertEquals(12L, msg.seq)
        assertEquals(2, msg.attachmentCount)
        assertEquals("/chat?channel=general&message_id=105", NotificationProtocol.buildDeepLinkRoute(msg))

        // Struct numbers may arrive as doubles or strings.
        val doubles = NotificationProtocol.parseIncomingFrame(
            """{"id":" 7 ","title":"t","metadata":{"seq":4.0,"attachments":[{"name":"a.png"}]}}""",
        ) as IncomingFrame.Message
        assertEquals(7L, doubles.id)
        assertEquals(4L, doubles.seq)
        assertEquals(1, doubles.attachmentCount)
    }

    @Test
    fun parsesCommonV1DismissFrames() {
        assertEquals(
            IncomingFrame.Dismiss(channel = "scope", upToId = 450L, channelUuid = "u-1"),
            NotificationProtocol.parseIncomingFrame(
                """{"type":"dismiss","channel":"scope","channel_uuid":"u-1","up_to_id":"450"}""",
            ),
        )
        assertEquals(
            IncomingFrame.Malformed("dismiss frame without a valid up_to_id"),
            NotificationProtocol.parseIncomingFrame("""{"type":"dismiss","channel":"scope","up_to_id":"abc"}"""),
        )
        assertEquals(
            IncomingFrame.Malformed("dismiss frame without a valid up_to_id"),
            NotificationProtocol.parseIncomingFrame("""{"type":"dismiss","channel":"scope","up_to_id":null}"""),
        )
        assertEquals(
            IncomingFrame.Malformed("dismiss frame without channel"),
            NotificationProtocol.parseIncomingFrame("""{"type":"dismiss","channel":null,"up_to_id":"5"}"""),
        )
    }

    @Test
    fun parsesLegacyFramesWithTopLevelSeqAndAttachments() {
        val msg = NotificationProtocol.parseIncomingFrame(
            """{"id":300,"channel":"ops","title":"Msg","seq":9,"attachments":[{"id":"a"},{"id":"b"},{"id":"c"}]}""",
        ) as IncomingFrame.Message
        assertEquals(300L, msg.id)
        assertEquals(9L, msg.seq)
        assertEquals(3, msg.attachmentCount)
        assertNull(msg.channelUuid)

        val plain = NotificationProtocol.parseIncomingFrame("""{"id":301,"title":"Msg"}""") as IncomingFrame.Message
        assertEquals(0L, plain.seq)
        assertEquals(0, plain.attachmentCount)
    }

    @Test
    fun parsesLarge64BitStringIds() {
        val msg = NotificationProtocol.parseIncomingFrame(
            """{"id":"9223372036854775807","title":"Big"}""",
        ) as IncomingFrame.Message
        assertEquals(Long.MAX_VALUE, msg.id)

        // 2^53 + 1 is not representable as a Double; must not be rounded.
        val precise = NotificationProtocol.parseIncomingFrame(
            """{"id":"9007199254740993","title":"Big"}""",
        ) as IncomingFrame.Message
        assertEquals(9_007_199_254_740_993L, precise.id)

        assertEquals(
            IncomingFrame.Dismiss(channel = "scope", upToId = 9_007_199_254_740_993L),
            NotificationProtocol.parseIncomingFrame(
                """{"type":"dismiss","channel":"scope","up_to_id":"9007199254740993"}""",
            ),
        )

        // Out of range or fractional IDs fall back to 0.
        val overflow = NotificationProtocol.parseIncomingFrame(
            """{"id":"9223372036854775808","title":"Big"}""",
        ) as IncomingFrame.Message
        assertEquals(0L, overflow.id)
        val fractional = NotificationProtocol.parseIncomingFrame("""{"id":1.5,"title":"t"}""") as IncomingFrame.Message
        assertEquals(0L, fractional.id)
    }

    @Test
    fun explicitJsonNullOptionalFieldsBecomeNull() {
        val msg = NotificationProtocol.parseIncomingFrame(
            """{"id":null,"channel":null,"channel_uuid":null,"channel_type":null,"from":null,"from_type":null,"title":"t","body":null,"urgency":null,"route":null,"sent_at":null,"metadata":null,"seq":null,"attachments":null}""",
        ) as IncomingFrame.Message
        assertEquals(0L, msg.id)
        assertNull(msg.channel)
        assertNull(msg.channelUuid)
        assertNull(msg.channelType)
        assertNull(msg.from)
        assertNull(msg.fromType)
        assertNull(msg.body)
        assertNull(msg.route)
        assertNull(msg.sentAt)
        assertEquals("passive", msg.urgency)
        assertEquals(0L, msg.seq)
        assertEquals(0, msg.attachmentCount)
        assertEquals("/chat", NotificationProtocol.buildDeepLinkRoute(msg))

        assertEquals(
            IncomingFrame.Malformed("notification without title, channel or from"),
            NotificationProtocol.parseIncomingFrame("""{"id":1,"title":null}"""),
        )
    }

    /** JSON written from the Proto types; regenerate with `mise run proto-samples`. */
    private fun parseSample(name: String): IncomingFrame = NotificationProtocol.parseIncomingFrame(
        javaClass.getResource("/samples/common/v1/$name.json")!!.readText(),
    )

    @Test
    fun parsesProtoNotificationSamples() {
        assertEquals(
            IncomingFrame.Message(
                id = 98765L,
                channel = "flow",
                channelType = "public",
                from = "flow-lead",
                fromType = "agent",
                title = "#flow",
                body = "@kaz the release is out",
                urgency = "active",
                route = "/sharkfin?channel=flow&seq=1234",
                sentAt = "2026-12-17T08:30:00Z",
                channelUuid = "0b7e1a52-2c1d-4c39-9d0e-3f5f2f6c1a10",
                seq = 1234L,
                sound = "urgent",
            ),
            parseSample("notification"),
        )

        val attachments = parseSample("notification_attachments") as IncomingFrame.Message
        assertEquals(9_007_199_254_740_993L, attachments.id)
        assertEquals(12L, attachments.seq)
        assertEquals(2, attachments.attachmentCount)
        assertNull(attachments.sound)
    }

    @Test
    fun parsesProtoDismissSamples() {
        assertEquals(IncomingFrame.Dismiss(channel = "flow", upToId = 98765L), parseSample("notification_dismissed"))
        assertEquals(
            IncomingFrame.Dismiss(
                channel = "general",
                upToId = 9_007_199_254_740_993L,
                channelUuid = "3f2b8c1e-7d4a-4c9b-9e21-5a6f0d8b1c42",
            ),
            parseSample("notification_dismissed_uuid"),
        )
    }

    @Test
    fun untitledNotificationsFallBackToChannelThenSender() {
        val minimal = parseSample("notification_minimal") as IncomingFrame.Message
        assertEquals("#general", minimal.title)
        assertEquals("hello", minimal.body)

        val direct = NotificationProtocol.parseIncomingFrame("""{"id":"1","from":"kaz","title":""}""")
        assertEquals("kaz", (direct as IncomingFrame.Message).title)
    }

    @Test
    fun otherFrameTypesAreIgnoredNotMalformed() {
        for (raw in listOf("""{"type":"badge","count":3}""", """{"type":"ceremony_status","request_id":"cer_1","state":"CEREMONY_STATE_READY"}""", """{"type":"typing","channel":"general","from":"kaz"}""")) {
            assertEquals(IncomingFrame.Ignored, NotificationProtocol.parseIncomingFrame(raw))
        }
    }

    @Test
    fun malformedReasonsNeverQuoteTheFrame() {
        for (raw in listOf("secret text", """{"body":"secret text" oops}""", """{"body":"secret text"}""", """["secret text"]""")) {
            val frame = NotificationProtocol.parseIncomingFrame(raw)
            assertTrue("Expected malformed for $raw", frame is IncomingFrame.Malformed)
            assertTrue("secret" !in (frame as IncomingFrame.Malformed).reason)
        }
    }

    @Test
    fun keepsOnlyValidSoundKeys() {
        fun sound(json: String) =
            (NotificationProtocol.parseIncomingFrame("""{"title":"t","sound":$json}""") as IncomingFrame.Message).sound
        assertEquals("deploy", sound("\"deploy\""))
        assertNull(sound("\"../x\""))
        assertNull(sound("\"\""))
        assertNull(sound("null"))
    }

    private fun tierOf(urgencyField: String): NotificationTier = NotificationProtocol.tier(
        NotificationProtocol.parseIncomingFrame("""{"id":1,"title":"t"$urgencyField}""") as IncomingFrame.Message,
    )

    @Test
    fun urgencyMapsToATier() {
        assertEquals(NotificationTier.CRITICAL, tierOf(""","urgency":"critical""""))
        assertEquals(NotificationTier.ACTIVE, tierOf(""","urgency":"active""""))
        assertEquals(NotificationTier.PASSIVE, tierOf(""","urgency":"passive""""))
        assertEquals(NotificationTier.PASSIVE, tierOf(""))
        assertEquals(NotificationTier.PASSIVE, tierOf(""","urgency":"""""))
        // A tier added after this version is shown as active, not dropped.
        assertEquals(NotificationTier.ACTIVE, tierOf(""","urgency":"emergency""""))
    }

    @Test
    fun parsesTheProtoCriticalSample() {
        val msg = parseSample("notification_critical") as IncomingFrame.Message
        assertEquals(98767L, msg.id)
        assertEquals("critical", msg.sound)
        assertEquals(NotificationTier.CRITICAL, NotificationProtocol.tier(msg))
        assertTrue(NotificationProtocol.isUrgent(msg))
    }
}
