package com.workfort.app

import android.content.Intent
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class IncomingIntentsTest {
    @Test
    fun ignoresRelaunchesFromRecents() {
        assertTrue(IncomingIntents.isReplayed(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY))
        assertTrue(
            IncomingIntents.isReplayed(
                Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY or Intent.FLAG_ACTIVITY_NEW_TASK,
            ),
        )
    }

    @Test
    fun handlesFreshLaunches() {
        assertFalse(IncomingIntents.isReplayed(0))
        assertFalse(IncomingIntents.isReplayed(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP))
    }
}
