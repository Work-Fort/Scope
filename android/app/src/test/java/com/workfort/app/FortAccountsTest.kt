// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import com.workfort.app.FortAccounts.Handling
import com.workfort.app.FortAccounts.PageResult
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** A disk: what was written survives a "restart", which is a new [FortAccounts]. */
internal class Disk : FortAccounts.Vault {
    @Volatile var text: String? = null
    @Volatile var locked = false
    @Volatile var full = false

    override fun read(): String? = if (locked) throw IOException("locked") else text

    override fun write(text: String) {
        if (locked || full) throw IOException("not written")
        this.text = text
    }
}

class FortAccountsTest {
    private val disk = Disk()
    private var accounts = FortAccounts(disk)
    private val mia = FortAccountKey("default", "mia")
    private val ben = FortAccountKey("default", "ben")
    private val shown = mutableListOf<Long>()
    private val dismissed = mutableListOf<Long>()

    private fun signIn(key: FortAccountKey, token: String = "session-${key.account}", server: String = "https://one.example.com/sf", main: Boolean = true) =
        accounts.signIn(FortAccounts.SignedIn(key, server, token, main))

    private fun ticket(key: FortAccountKey = mia) = accounts.ticket(key)!!

    private fun message(id: Long, channel: String = "design", urgency: String = "active") =
        NotificationProtocol.parseIncomingFrame("""{"id":"$id","channel":"$channel","channel_uuid":"u-$channel","title":"#$channel","urgency":"$urgency"}""")
            as IncomingFrame.Message

    private fun page(ids: List<Long>, next: Long, more: Boolean = false, resync: Boolean = false, read: Map<String, Long> = emptyMap()) = NotificationPage.parse(
        """{"notifications":[${ids.joinToString { """{"id":"$it","channel":"design","channel_uuid":"u-design","title":"#design","urgency":"active"}""" }}],
        "dismissals":[${read.entries.joinToString { """{"type":"dismiss","channel":"${it.key}","channel_uuid":"u-${it.key}","up_to_id":"${it.value}"}""" }}],
        "next_cursor":"$next","has_more":$more,"resync_required":$resync}""",
    )

    private fun fetch(t: ReplayTicket, page: NotificationPage, fail: Long = -1) = accounts.fromPage(
        t, page, { _, d -> dismissed += d.frame.upToId },
        { _, m -> (m.frame.id != fail).also { if (it) shown += m.frame.id } },
    )

    private fun stream(t: ReplayTicket, id: Long, critical: Boolean = false) =
        accounts.fromStream(t, message(id, urgency = if (critical) "critical" else "active"), critical) { shown += id }

    private fun startAt(cursor: Long) {
        signIn(mia)
        assertEquals(PageResult.APPLIED, fetch(ticket(), page(emptyList(), cursor)))
    }

    @Test
    fun `state survives a restart, and printing it shows no token`() {
        startAt(5)
        accounts.addRoute(accounts.get(mia)!!, PushRoute("reg_1", 1, 99, "k", "s"))
        accounts.confirmRoute(accounts.get(mia)!!, "reg_1")
        accounts.dismissed(ticket(), IncomingFrame.Dismiss("design", 4, "u-design"))
        stream(ticket(), 9, critical = true)
        accounts.enrolled(PushDevice("credential", "dev_1", 1, "hash"))
        accounts.setProof(PushProof(true, "handle", "hash2", 77, 2))
        accounts = FortAccounts(disk)
        val a = accounts.byRoute("reg_1", 98)!!
        assertEquals(ReplayState(0, 5, setOf(9L), mapOf("id:u-design" to 4L)), a.replay)
        assertEquals("session-mia", a.sessionToken)
        assertEquals("credential", accounts.device()!!.credential)
        assertEquals("handle", accounts.proof()!!.handle)
        assertNull("expired", accounts.byRoute("reg_1", 99))
        assertFalse("session-mia" in "$a ${accounts.signedIn()}")
    }

    @Test
    fun `the stream and a fetch share one cursor`() {
        startAt(100)
        val socket = ticket()
        val request = ticket()
        assertEquals(Handling.NEW, stream(socket, 101))
        assertEquals(PageResult.APPLIED, fetch(request, page(listOf(101, 102, 103), 105)))
        assertEquals(listOf(101L, 102L, 103L), shown)
        assertEquals(Handling.DUPLICATE, stream(socket, 102))
        assertEquals(105L, ticket().cursor)
        // An answer from before never moves it back.
        assertEquals(PageResult.APPLIED, fetch(request, page(listOf(101), 101)))
        assertEquals(105L, ticket().cursor)
        assertEquals(listOf(101L, 102L, 103L), shown)
    }

    @Test
    fun `a critical one from the stream holds the cursor, and the fetch neither repeats it nor skips the ones below`() {
        startAt(100)
        val socket = ticket()
        assertEquals(Handling.NEW, stream(socket, 105, critical = true))
        assertEquals(100L, ticket().cursor)
        assertEquals(setOf(105L), ticket().held)
        accounts = FortAccounts(disk) // also after a crash
        assertEquals(PageResult.APPLIED, fetch(ticket(), page(listOf(103, 105), 105)))
        assertEquals(listOf(105L, 103L), shown)
        assertEquals(emptySet<Long>(), ticket().held)
        assertEquals(Handling.DUPLICATE, stream(ticket(), 103))
    }

    @Test
    fun `the stream waits while a fetch is being handled`() {
        startAt(0)
        val socket = ticket()
        val inside = CountDownLatch(1)
        val order = java.util.Collections.synchronizedList(mutableListOf<String>())
        var result: Handling? = null
        val t = thread {
            inside.await()
            result = accounts.fromStream(socket, message(2), false) { order += "stream 2" }
            order += "stream done"
        }
        accounts.fromPage(ticket(), page(listOf(1, 2), 2), { _, _ -> }) { _, m ->
            inside.countDown()
            if (m.frame.id == 2L) Thread.sleep(100)
            order.add("page ${m.frame.id}")
        }
        t.join(5_000)
        assertEquals(listOf("page 1", "page 2", "stream done"), order)
        assertEquals(Handling.DUPLICATE, result)
    }

    @Test
    fun `many deliveries of both at once show each exactly once`() {
        startAt(0)
        val seen = java.util.Collections.synchronizedList(mutableListOf<Long>())
        val socket = ticket()
        val go = CountDownLatch(1)
        val workers = listOf(
            thread { go.await(); for (id in 1L..200L) accounts.fromStream(socket, message(id), false) { seen += id } },
            thread {
                go.await()
                while (true) {
                    val t = ticket()
                    if (t.cursor >= 200) break
                    val ids = (t.cursor + 1..minOf(t.cursor + 7, 200)).toList()
                    accounts.fromPage(t, page(ids, ids.last()), { _, _ -> }) { _, m -> seen.add(m.frame.id) }
                }
            },
        )
        go.countDown()
        workers.forEach { it.join(TimeUnit.SECONDS.toMillis(30)) }
        assertEquals((1L..200L).toList(), seen.toList())
        assertEquals(200L, ticket().cursor)
    }

    @Test
    fun `the cursor stays before what couldn't be handled or stored`() {
        startAt(100)
        assertEquals(PageResult.PARTIAL, fetch(ticket(), page(listOf(101, 102, 103), 110), fail = 102))
        assertEquals(101L, ticket().cursor)
        disk.full = true
        assertThrows(IOException::class.java) { fetch(ticket(), page(listOf(102), 110)) }
        disk.full = false
        assertEquals(101L, ticket().cursor)
        assertEquals(PageResult.APPLIED, fetch(ticket(), page(listOf(102, 103), 110)))
        assertEquals(110L, ticket().cursor)
    }

    @Test
    fun `dismissals are cutoffs and never move the cursor`() {
        startAt(260)
        assertEquals(PageResult.APPLIED, fetch(ticket(), page(listOf(270, 280), 280, read = mapOf("design" to 275, "general" to 9000))))
        assertEquals(listOf(280L), shown)
        assertEquals(listOf(275L, 9000L), dismissed)
        assertEquals(280L, ticket().cursor)
        // Left out of a later list: nothing is undone.
        fetch(ticket(), page(emptyList(), 280))
        assertEquals(mapOf("id:u-design" to 275L, "id:u-general" to 9000L), accounts.get(mia)!!.replay.cutoffs)
        assertEquals(Handling.DISMISSED, accounts.fromStream(ticket(), message(281, "general"), false) { shown += 281 })
    }

    @Test
    fun `a reset starts an epoch in which IDs count again`() {
        startAt(8000)
        val socket = ticket()
        assertEquals(Handling.NEW, stream(socket, 9000, critical = true))
        accounts.dismissed(socket, IncomingFrame.Dismiss("design", 8990, "u-design"))
        accounts.advance(socket, 9000)
        shown.clear()
        val late = ticket()
        assertEquals(PageResult.APPLIED, fetch(ticket(), page(listOf(301), 301, resync = true, read = mapOf("design" to 275))))
        assertEquals(listOf(301L), shown)
        assertEquals(ReplayState(1, 301, emptySet(), mapOf("id:u-design" to 275L)), accounts.get(mia)!!.replay)
        assertEquals(PageResult.APPLIED, fetch(ticket(), page(listOf(305), 305)))
        // The delayed second answer, and the socket from before the reset.
        assertEquals(PageResult.DROPPED, fetch(late, page(listOf(301), 301, resync = true)))
        assertEquals(Handling.STALE, stream(socket, 9001))
        assertFalse(accounts.advance(socket, 9001))
        assertFalse(accounts.dismissed(socket, IncomingFrame.Dismiss("design", 9001, "u-design")))
        assertEquals(305L, ticket().cursor)
        assertEquals(listOf(301L, 305L), shown)
    }

    @Test
    fun `a reset counts only with its whole page`() {
        startAt(9000)
        assertEquals(PageResult.PARTIAL, fetch(ticket(), page(listOf(301, 302), 302, resync = true, read = mapOf("design" to 1)), fail = 302))
        assertEquals(ReplayState(0, 9000), accounts.get(mia)!!.replay)
        disk.full = true
        assertThrows(IOException::class.java) { fetch(ticket(), page(listOf(301), 301, resync = true)) }
        disk.full = false
        accounts = FortAccounts(disk)
        assertEquals(9000L, ticket().cursor)
    }

    @Test
    fun `an answer for a sign-in that is over changes nobody's state`() {
        startAt(9000)
        val asked = ticket()
        accounts.sync(listOf(FortAccounts.SignedIn(ben, "https://one.example.com/sf", "session-ben", true)))
        fetch(ticket(ben), page(emptyList(), 50))
        for (resync in listOf(true, false)) assertEquals(PageResult.DROPPED, fetch(asked, page(listOf(301), 301, resync = resync)))
        assertEquals(emptyList<Long>(), shown)
        assertEquals(50L, ticket(ben).cursor)
        // The same user again: another sign-in, with the cursor kept.
        signIn(mia, "session-mia-2")
        assertEquals(PageResult.DROPPED, fetch(asked, page(listOf(301), 301)))
        assertEquals(9000L, ticket().cursor)
    }

    @Test
    fun `signing out during a page stops it`() {
        startAt(0)
        val result = accounts.fromPage(ticket(), page(listOf(1, 2, 3), 3), { _, _ -> }) { _, m ->
            shown += m.frame.id
            accounts.signOut(mia)
            true
        }
        assertEquals(PageResult.DROPPED, result)
        assertEquals(listOf(1L), shown)
    }

    @Test
    fun `an earlier version's cursor is taken over once`() {
        val old = FortAccountKey("default", "")
        accounts.signIn(FortAccounts.SignedIn(old, "https://one.example.com/sf/", "t", true), ReplayState(cursor = 70, held = setOf(72)))
        signIn(mia)
        assertEquals(70L, ticket().cursor)
        assertEquals(setOf(72L), ticket().held)
        assertNull(accounts.ticket(old))
        // Another server under the same name: its IDs are others.
        signIn(mia, server = "https://two.example.com/sf")
        assertEquals(-1L, ticket().cursor)
    }

    @Test
    fun `a renewed session is the same sign-in`() {
        startAt(3)
        val before = ticket()
        assertTrue(accounts.renewed(before, "session-new"))
        assertEquals("session-new", ticket().sessionToken)
        assertEquals(PageResult.APPLIED, fetch(before, page(listOf(4), 4)))
        accounts.signOut(mia)
        assertFalse(accounts.renewed(before, "session-newer"))
        assertNull(accounts.get(mia))
        assertFalse("a signed-out session stays stored", "session-new" in disk.text!!)
    }

    @Test
    fun `nothing is lost while the state can't be read`() {
        startAt(3)
        disk.locked = true
        accounts = FortAccounts(disk)
        assertThrows(IOException::class.java) { accounts.byRoute("reg_1", 0) }
        assertThrows(IOException::class.java) { signIn(ben) }
        disk.locked = false
        assertNotNull(accounts.get(mia))
    }

    @Test
    fun `changing the main fort keeps both forts' cursors and sign-ins`() {
        val team = FortAccountKey("team", "mia")
        startAt(9000)
        val before = ticket()
        fun sync(main: FortAccountKey) = accounts.sync(
            listOf(mia, team).map { FortAccounts.SignedIn(it, "https://${it.fort}.example.com/sf", "session-${it.fort}", it == main, "The ${it.fort}") },
        )
        accounts.sync(listOf(FortAccounts.SignedIn(mia, "https://one.example.com/sf", "session-mia", true, "Home")))
        assertEquals("Home", accounts.label("default"))
        accounts.signIn(FortAccounts.SignedIn(team, "https://team.example.com/sf", "session-team", true, "Team"))
        assertTrue(accounts.get(team)!!.main)
        assertFalse(accounts.get(mia)!!.main)
        // What the earlier fort's connection still sends counts for that fort alone.
        assertEquals(Handling.NEW, stream(before, 9001))
        assertEquals(9001L, ticket().cursor)
        assertEquals(-1L, ticket(team).cursor)
        sync(mia)
        assertTrue(accounts.get(mia)!!.main)
        assertFalse(accounts.get(team)!!.main)
    }

    @Test
    fun `a fort's name follows a rename, stays without one, and is stored`() {
        signIn(mia)
        assertEquals("", accounts.label("default"))
        fun named(label: String?) = accounts.signIn(FortAccounts.SignedIn(mia, "https://one.example.com/sf", "session-mia", true, label))
        named("Home")
        named(null)
        assertEquals("Home", accounts.label("default"))
        named("Office")
        accounts = FortAccounts(disk)
        assertEquals("Office", accounts.label("default"))
        assertEquals("", accounts.label("team"))
        // As stored by a version without names.
        disk.text = disk.text!!.replace(Regex(",?\"label\":\"Office\""), "").replace("{,", "{")
        accounts = FortAccounts(disk)
        assertEquals("", accounts.label("default"))
        assertNotNull(accounts.get(mia))
    }

    @Test
    fun `signing out of one fort leaves the other one's state`() {
        val team = FortAccountKey("team", "mia")
        startAt(9000)
        accounts.signIn(FortAccounts.SignedIn(team, "https://team.example.com/sf", "session-team", false, "Team"))
        fetch(ticket(team), page(emptyList(), 50))
        accounts.signOut(team)
        assertNull(accounts.get(team))
        assertEquals(9000L, ticket().cursor)
    }
}
