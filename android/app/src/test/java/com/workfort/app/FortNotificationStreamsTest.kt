package com.workfort.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FortNotificationStreamsTest {
    private fun svc(name: String, base: String, path: String = "/notifications/subscribe") =
        NotificationServiceEndpoint(name, base, path)

    private fun msg(route: String?, id: Long = 7L, channel: String? = null) = IncomingFrame.Message(
        id = id,
        channel = channel,
        channelType = null,
        from = null,
        fromType = null,
        title = "t",
        body = null,
        urgency = "passive",
        route = route,
        sentAt = null,
    )

    // --- URLs ---

    @Test
    fun serviceEndpointUrlMapsHttpSchemesToWebSocket() {
        assertEquals(
            "wss://flow.example/notifications/subscribe",
            FortNotificationStreams.serviceEndpointUrl("https://flow.example/", "/notifications/subscribe"),
        )
        assertEquals(
            "ws://10.0.0.2:8080/api/flow/notifications",
            FortNotificationStreams.serviceEndpointUrl(" http://10.0.0.2:8080 ", " /api/flow/notifications "),
        )
    }

    @Test
    fun serviceEndpointUrlRejectsUnsafeOrOddInputs() {
        assertNull(FortNotificationStreams.serviceEndpointUrl("https://flow.example", "notifications"))
        assertNull(FortNotificationStreams.serviceEndpointUrl("https://flow.example", "//evil.example/x"))
        assertNull(FortNotificationStreams.serviceEndpointUrl("https://flow.example", "/a b"))
        assertNull(FortNotificationStreams.serviceEndpointUrl("ftp://flow.example", "/n"))
        assertNull(FortNotificationStreams.serviceEndpointUrl("flow.example", "/n"))
        assertNull(FortNotificationStreams.serviceEndpointUrl("https://", "/n"))
    }

    @Test
    fun buildStreamUrlAddsSubscribeQueryAndSince() {
        assertEquals(
            "wss://flow.example/notifications/subscribe?ping_interval=60s&pong_timeout=150s&full_body=true&delay=45s&since=9&surface=mobile",
            NotificationProtocol.buildStreamUrl("wss://flow.example/notifications/subscribe", 9L),
        )
        assertEquals(
            "wss://flow.example/n?v=1&ping_interval=60s&pong_timeout=150s&full_body=true&delay=45s&surface=mobile",
            NotificationProtocol.buildStreamUrl("wss://flow.example/n?v=1", null),
        )
    }

    // --- Service list ---

    @Test
    fun parseServicesDropsMalformedEntriesAndRoundTrips() {
        val raw = """[
            {"name":"flow","base_url":"https://flow.example","notification_path":"/notifications/subscribe"},
            {"name":"nopath","base_url":"https://x.example"},
            {"name":"bad name","base_url":"https://x.example","notification_path":"/n"},
            {"name":null,"base_url":"https://x.example","notification_path":"/n"},
            "junk"
        ]"""
        val parsed = FortNotificationStreams.parseServices(raw)
        assertEquals(listOf(svc("flow", "https://flow.example")), parsed)
        assertEquals(parsed, FortNotificationStreams.parseServices(FortNotificationStreams.servicesToJson(parsed)))
        assertTrue(FortNotificationStreams.parseServices("not json").isEmpty())
        assertTrue(FortNotificationStreams.parseServices(null).isEmpty())
    }

    @Test
    fun wantedStreamsSkipsSharkfinByNameAndUrlAndInvalidPaths() {
        val wanted = FortNotificationStreams.wantedStreams(
            listOf(
                svc("sharkfin", "https://sf.example"),
                svc("chat", "https://sf.example/"),
                svc("flow", "https://flow.example"),
                svc("flow", "https://other.example"),
                svc("hive", "https://hive.example", "relative"),
                svc("combine", "http://combine.example", "/events/notifications"),
            ),
            sharkfinUrl = "https://sf.example",
        )
        assertEquals(
            mapOf(
                "flow" to "wss://flow.example/notifications/subscribe",
                "combine" to "ws://combine.example/events/notifications",
            ),
            wanted,
        )
    }

    @Test
    fun wantedStreamsKeepsAServiceOnAPathOfSharkfinsHost() {
        val wanted = FortNotificationStreams.wantedStreams(
            listOf(svc("sharkfin", "https://fort.example"), svc("flow", "https://fort.example/flow")),
            sharkfinUrl = "https://fort.example",
        )
        assertEquals(mapOf("flow" to "wss://fort.example/flow/notifications/subscribe"), wanted)
    }

    // --- Reconciliation ---

    @Test
    fun reconcileStartsNewStopsGoneAndRestartsChangedUrls() {
        val running = mapOf(
            "flow" to "wss://flow.example/n",
            "hive" to "wss://hive.example/n",
            "combine" to "wss://combine-old.example/n",
        )
        val wanted = mapOf(
            "flow" to "wss://flow.example/n",
            "combine" to "wss://combine.example/n",
            "nexus" to "wss://nexus.example/n",
        )
        val plan = FortNotificationStreams.reconcile(running, wanted)
        assertEquals(setOf("hive", "combine"), plan.stop)
        assertEquals(
            mapOf("combine" to "wss://combine.example/n", "nexus" to "wss://nexus.example/n"),
            plan.start,
        )
    }

    @Test
    fun reconcileIsANoOpWhenUnchangedAndStopsAllWhenEmpty() {
        val running = mapOf("flow" to "wss://flow.example/n")
        val same = FortNotificationStreams.reconcile(running, running)
        assertTrue(same.stop.isEmpty())
        assertTrue(same.start.isEmpty())

        val empty = FortNotificationStreams.reconcile(running, emptyMap())
        assertEquals(setOf("flow"), empty.stop)
        assertTrue(empty.start.isEmpty())
    }

    // --- Routes ---

    @Test
    fun routeForUsesServiceRouteAndNormalizesIt() {
        assertEquals(
            "/flow/work-items/wi_1",
            FortNotificationStreams.routeFor("flow", msg("/flow/work-items/wi_1")),
        )
        assertEquals(
            "/flow/work-items/wi_1?tab=log",
            FortNotificationStreams.routeFor("flow", msg("flow/work-items/wi_1?tab=log")),
        )
    }

    @Test
    fun routeForFallsBackToServiceRootForMissingOrUnsafeRoutes() {
        assertEquals("/flow", FortNotificationStreams.routeFor("flow", msg(null)))
        assertEquals("/flow", FortNotificationStreams.routeFor("flow", msg("  ")))
        assertEquals("/flow", FortNotificationStreams.routeFor("flow", msg("https://evil.example/x")))
        assertEquals("/flow", FortNotificationStreams.routeFor("flow", msg("//evil.example/x")))
        assertEquals("/flow", FortNotificationStreams.routeFor("flow", msg("/a\nb")))
        assertEquals("/flow", FortNotificationStreams.routeFor("flow", msg("/\\evil.example")))
    }

    @Test
    fun routeForSharkfinKeepsChatDeepLinks() {
        assertEquals(
            "/chat?channel=general&message_id=7",
            FortNotificationStreams.routeFor("sharkfin", msg(null, channel = "general")),
        )
        // A Sharkfin message without route or channel opens chat, not `/sharkfin`.
        assertEquals("/chat", FortNotificationStreams.routeFor("sharkfin", msg(null)))
    }

    // --- Notification ids ---

    @Test
    fun notificationIdKeepsSharkfinRangeAndSeparatesServices() {
        assertEquals(10_042, FortNotificationStreams.notificationId("sharkfin", 42L))
        assertNull(FortNotificationStreams.notificationId("flow", 0L))

        val flow = FortNotificationStreams.notificationId("flow", 42L)!!
        val hive = FortNotificationStreams.notificationId("hive", 42L)!!
        assertNotEquals(flow, hive)
        for (id in listOf(flow, hive, FortNotificationStreams.notificationId("flow", Long.MAX_VALUE)!!)) {
            assertTrue("$id in service range", id in 2_000_000 until 3_000_000)
        }
        assertEquals(flow, FortNotificationStreams.notificationId("flow", 42L))
    }

    // --- Several forts ---

    @Test
    fun aRouteIsAlwaysOneOfTheFortThatSentIt() {
        assertEquals("/forts/team/chat?channel=a", FortNotificationStreams.inFort("team", "/chat?channel=a"))
        // Services name their fort as they like, or lead into another one.
        assertEquals("/forts/team/flow/x", FortNotificationStreams.inFort("team", "/forts/other/flow/x"))
        assertEquals("/forts/team", FortNotificationStreams.inFort("team", "/forts/other"))
        assertEquals("/forts/team/fortsight", FortNotificationStreams.inFort("team", "fortsight"))
    }

    @Test
    fun equalMessagesOfTwoFortsHaveTwoNotifications() {
        for (service in listOf("sharkfin", "flow")) {
            val ids = listOf("default", "team", "local").map { FortNotificationStreams.notificationId(service, 42L, it)!! }
            assertEquals(3, ids.toSet().size)
            assertTrue(ids.drop(1).all { it >= 3_000_000 })
            // Those of the fort that earlier versions knew stay as they were.
            assertEquals(FortNotificationStreams.notificationId(service, 42L), ids[0])
        }
        assertNull(FortNotificationStreams.notificationId("flow", 0L, "team"))
    }
}
