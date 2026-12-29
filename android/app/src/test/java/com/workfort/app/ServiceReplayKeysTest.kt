package com.workfort.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

class ServiceReplayKeysTest {
    @Test
    fun `what an earlier version stored becomes the one fort's that it knew`() {
        val keys = setOf("service_cursor.flow", "held_criticals.flow", "held_criticals.sharkfin", "token_enc", "service_cursor.team/hive")
        assertEquals(
            mapOf("service_cursor.flow" to "service_cursor.default/flow", "held_criticals.flow" to "held_criticals.default/flow"),
            ServiceReplayKeys.moves("default", keys),
        )
        // Moving again moves nothing.
        assertEquals(emptyMap<String, String>(), ServiceReplayKeys.moves("team", ServiceReplayKeys.moves("default", keys).values.toSet()))
    }

    @Test
    fun `each fort has its own keys`() {
        assertNotEquals(ServiceReplayKeys.cursor("default", "flow"), ServiceReplayKeys.cursor("team", "flow"))
        val team = listOf(ServiceReplayKeys.cursor("team", "flow"), ServiceReplayKeys.held("team", "hive"))
        val others = listOf(ServiceReplayKeys.cursor("team-2", "flow"), ServiceReplayKeys.held("default", "team"), "service_cursor.team", "fort_name")
        assertEquals(team, ServiceReplayKeys.of("team", (team + others).toSet()))
    }
}
