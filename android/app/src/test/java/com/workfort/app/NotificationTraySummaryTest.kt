package com.workfort.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NotificationTraySummaryTest {
    private class Posted(val title: String, val body: String?, val at: Long, val group: String?)

    /** A tray that acts like Android's: cancelling a summary also cancels what is in its group. */
    private class Tray {
        val posted = LinkedHashMap<String, Posted>()
        var summary: TraySummary? = null
        private var clock = 0L

        fun post(key: String, tier: NotificationTier = NotificationTier.ACTIVE, title: String = key, body: String? = null) =
            put(key, title, body, NotificationTraySummary.groupFor(tier))

        fun put(key: String, title: String, body: String?, group: String?) {
            posted[key] = Posted(title, body, ++clock, group)
        }

        fun settle() {
            repeat(5) {
                val messages = posted.filterValues { NotificationTraySummary.counts(it.group, isSummary = false) }
                    .map { (key, n) -> TrayMessage(key, n.title, n.body, n.at, n.group == NotificationTraySummary.GROUP) }
                val plan = NotificationTraySummary.plan(messages, summary)
                if (plan.done) return
                plan.join.forEach { move(it, NotificationTraySummary.GROUP) }
                plan.part.forEach { move(it, NotificationTraySummary.APART) }
                plan.show?.let { summary = it }
                if (plan.cancelSummary) {
                    summary = null
                    posted.values.removeAll { it.group == NotificationTraySummary.GROUP }
                }
            }
            throw AssertionError("the tray never settles")
        }

        private fun move(key: String, group: String) {
            posted[key] = posted.getValue(key).let { Posted(it.title, it.body, it.at, group) }
        }
    }

    private fun trayOf(count: Int) = Tray().apply {
        for (i in 1..count) post("m$i")
        settle()
    }

    @Test
    fun upToThreeStandAlone() {
        for (count in 0..3) {
            val tray = trayOf(count)
            assertNull("$count", tray.summary)
            assertEquals(count, tray.posted.size)
        }
    }

    @Test
    fun moreThanThreeCollapseWithTheNewestFirst() {
        for (count in listOf(4, 5, 10)) {
            val summary = trayOf(count).summary!!
            assertEquals(count, summary.count)
            assertEquals("$count notifications", summary.text)
            assertEquals((count downTo 1).take(5).map { "m$it" }, summary.lines)
        }
    }

    @Test
    fun aLineHasTheBodyOnlyWhenThereIsOne() {
        val tray = Tray()
        tray.post("a", title = "Ada", body = "Hello")
        tray.post("b", title = "Ben", body = " ")
        tray.post("c", title = "Cleo", body = null)
        tray.post("d", title = "Dan", body = "x".repeat(5_000))
        tray.settle()
        val lines = tray.summary!!.lines
        assertEquals(listOf("Cleo", "Ben", "Ada: Hello"), lines.drop(1))
        assertEquals(200, lines[0].length)
    }

    @Test
    fun fortsAndBothWaysOfPostingCountTogether() {
        val tray = Tray()
        // The service posts without a tag, FetchedTray with one of its fort and account.
        tray.post("null|10001", NotificationTier.ACTIVE)
        tray.post("null|3000001", NotificationTier.PASSIVE)
        tray.post("fetched:work|10001", NotificationTier.ACTIVE)
        tray.settle()
        assertNull(tray.summary)
        tray.post("fetched:home|10001", NotificationTier.PASSIVE)
        tray.settle()
        assertEquals(4, tray.summary?.count)
    }

    @Test
    fun urgentAndLastingOnesAreNeverGroupedOrCounted() {
        assertNull(NotificationTraySummary.groupFor(NotificationTier.CRITICAL))
        assertEquals(NotificationTraySummary.GROUP, NotificationTraySummary.groupFor(NotificationTier.ACTIVE))
        assertEquals(NotificationTraySummary.GROUP, NotificationTraySummary.groupFor(NotificationTier.PASSIVE))
        assertFalse(NotificationTraySummary.counts(null, isSummary = false))
        assertFalse(NotificationTraySummary.counts("silent", isSummary = false))
        assertFalse(NotificationTraySummary.counts(NotificationTraySummary.GROUP, isSummary = true))

        val tray = trayOf(3)
        tray.post("critical", NotificationTier.CRITICAL)
        // Sudo requests and the expired session have no group; androidx gives the silent service one.
        tray.put("sudo", "Sudo request", null, null)
        tray.put("expired", "WorkFort sign-in required", null, null)
        tray.put("service", "WorkFort", "Connected", "silent")
        tray.settle()
        assertNull(tray.summary)
        tray.post("m4")
        tray.settle()
        assertEquals(4, tray.summary?.count)
        assertEquals(listOf("m4", "m3", "m2", "m1"), tray.summary?.lines)
        listOf("m1", "m2").forEach(tray.posted::remove)
        tray.settle()
        assertEquals(setOf("m3", "critical", "sudo", "expired", "service", "m4"), tray.posted.keys)
    }

    @Test
    fun theSummaryFollowsWhatGoesAway() {
        val tray = trayOf(5)
        tray.posted.remove("m5")
        tray.settle()
        assertEquals("4 notifications", tray.summary?.text)
        assertEquals(listOf("m4", "m3", "m2", "m1"), tray.summary?.lines)

        // The other three must outlive the summary.
        tray.posted.remove("m4")
        tray.settle()
        assertNull(tray.summary)
        assertEquals(setOf("m1", "m2", "m3"), tray.posted.keys)
    }

    @Test
    fun signingOutOfEverythingTakesTheSummaryAlong() {
        val tray = trayOf(4)
        tray.posted.clear()
        tray.settle()
        assertNull(tray.summary)
    }

    @Test
    fun theSummaryIsOnlyCancelledOnceItsGroupIsEmpty() {
        val messages = (1..3).map { TrayMessage("m$it", "m$it", null, it.toLong()) }
        val shown = TraySummary(4, listOf("m4", "m3", "m2", "m1"))
        val first = NotificationTraySummary.plan(messages, shown)
        assertEquals(listOf("m1", "m2", "m3"), first.part)
        assertFalse(first.cancelSummary)
        // One arrived in between: it has to leave the group as well.
        val mixed = messages.map { it.copy(together = it.key == "m3") }
        assertEquals(TrayPlan(part = listOf("m3")), NotificationTraySummary.plan(mixed, shown))
        val apart = messages.map { it.copy(together = false) }
        assertTrue(NotificationTraySummary.plan(apart, shown).cancelSummary)
    }

    @Test
    fun theyCollapseAgainAfterTheyStoodApart() {
        val tray = trayOf(4)
        tray.posted.remove("m1")
        tray.settle()
        tray.post("m5")
        tray.settle()
        assertEquals(listOf("m5", "m4", "m3", "m2"), tray.summary?.lines)
        assertTrue(tray.posted.values.all { it.group == NotificationTraySummary.GROUP })
    }

    @Test
    fun theCopyIsPlain() {
        val copy = NotificationTraySummary.TITLE + " " + trayOf(4).summary!!.text
        assertEquals("WorkFort 4 notifications", copy)
        assertFalse(copy.contains('\u2014'))
        assertFalse(Regex("sharkfin|scope|flow\\b|hive|combine|nexus|pylon", RegexOption.IGNORE_CASE).containsMatchIn(copy.replace("WorkFort", "")))
    }
}
