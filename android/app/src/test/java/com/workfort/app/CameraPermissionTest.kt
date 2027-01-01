// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import android.webkit.PermissionRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CameraPermissionTest {
    private val shell = "http://wf-0a1b.localhost:40123"
    private val camera = PermissionRequest.RESOURCE_VIDEO_CAPTURE
    private val microphone = PermissionRequest.RESOURCE_AUDIO_CAPTURE

    /** A request that, as WebView's, takes one answer and none once it is canceled. */
    private class Request(val origin: String, val resources: List<String>) {
        var answer: String? = null

        fun end(how: String) {
            check(answer == null) { "answered twice: $answer, $how" }
            answer = how
        }
    }

    private inner class Phone(var has: Boolean = false) : CameraRequests.Host<Request> {
        var questions = 0
        override var origin = shell
        override fun originOf(request: Request) = request.origin
        override fun resourcesOf(request: Request) = request.resources
        override fun granted() = has
        override fun ask() {
            questions++
        }

        override fun grant(request: Request) = request.end("granted")
        override fun deny(request: Request) = request.end("denied")
    }

    private fun ask(origin: String = "$shell/", vararg resources: String = arrayOf(camera)) = Request(origin, resources.toList())

    @Test
    fun `only the shell's own address may ask`() {
        assertEquals(camera, CameraRequests.CAMERA)
        for (own in listOf(shell, "$shell/")) assertTrue(own, CameraRequests.allowed(shell, own, listOf(camera)))
        for (other in listOf(
            "", "null", "about:blank", "https://example.com/", "http://pv-0a1b.localhost:40123/", "http://localhost:40123/",
            "http://127.0.0.1:40123/", "http://wf-0a1b.localhost:40124/", "http://wf-0a1b.localhost:401234/", "http://wf-0a1b.localhost/",
            "https://wf-0a1b.localhost:40123/", "http://wf-0a1b.localhost:40123@example.com/", "http://x@wf-0a1b.localhost:40123/",
        )) {
            assertFalse(other, CameraRequests.allowed(shell, other, listOf(camera)))
        }
        // Before there is a page, nobody is the shell.
        for (other in listOf("", "://", "$shell/")) assertFalse(CameraRequests.allowed("", other, listOf(camera)))
    }

    @Test
    fun `only the camera, and it alone`() {
        for (resources in listOf(
            emptyList(), listOf(microphone), listOf(camera, microphone), listOf(microphone, camera),
            listOf(PermissionRequest.RESOURCE_MIDI_SYSEX), listOf(PermissionRequest.RESOURCE_PROTECTED_MEDIA_ID, camera), listOf("x"),
        )) {
            assertFalse("$resources", CameraRequests.allowed(shell, "$shell/", resources))
        }
    }

    @Test
    fun `what is refused never leads to a question`() {
        for (has in listOf(true, false)) {
            val phone = Phone(has)
            val requests = CameraRequests(phone)
            for (r in listOf(ask("http://pv-0a1b.localhost:40123/"), ask(resources = arrayOf(camera, microphone)), ask(resources = arrayOf(microphone)))) {
                requests.request(r)
                assertEquals("denied", r.answer)
            }
            assertEquals(0, phone.questions)
        }
    }

    @Test
    fun `no question when the app has the camera`() {
        val phone = Phone(has = true)
        val r = ask()
        CameraRequests(phone).request(r)
        assertEquals("granted", r.answer)
        assertEquals(0, phone.questions)
    }

    @Test
    fun `the user's answer is for all that wait`() {
        for ((answer, want) in mapOf(true to "granted", false to "denied")) {
            val phone = Phone()
            val requests = CameraRequests(phone)
            val both = listOf(ask(), ask())
            both.forEach(requests::request)
            assertEquals(listOf(null, null), both.map { it.answer })
            assertEquals(1, phone.questions)
            requests.answered(answer)
            assertEquals(listOf(want, want), both.map { it.answer })

            // After a refusal Android decides whether the user sees the question again.
            requests.request(ask())
            assertEquals(2, phone.questions)
        }
    }

    @Test
    fun `a canceled request gets no answer`() {
        for (answer in listOf(true, false)) {
            val phone = Phone()
            val requests = CameraRequests(phone)
            val gone = ask()
            val stays = ask()
            requests.request(gone)
            requests.request(stays)
            requests.canceled(gone)
            requests.canceled(ask()) // one that never waited
            requests.answered(answer)
            assertEquals(null, gone.answer)
            assertEquals(if (answer) "granted" else "denied", stays.answer)
            requests.canceled(stays) // late
            requests.answered(answer) // and an answer that nobody waits for
        }
    }

    @Test
    fun `a page that goes gets nothing later`() {
        val phone = Phone()
        val requests = CameraRequests(phone)
        val old = ask()
        requests.request(old)
        requests.drop()
        assertEquals("denied", old.answer)

        // The question is still on the screen: the next page's request waits for the same answer.
        val next = ask()
        requests.request(next)
        assertEquals(1, phone.questions)
        requests.answered(true)
        assertEquals("denied", old.answer)
        assertEquals("granted", next.answer)
    }
}
