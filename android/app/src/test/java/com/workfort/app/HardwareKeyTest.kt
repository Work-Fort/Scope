package com.workfort.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class HardwareKeyTest {
    @Test
    fun readsAReview() {
        val json = """{"handle":7,"title":"Approve","lines":[["For","host"],["Action","<b>x</b>"]],
            "keys":["One","Two"],"key":1,"fido":true}"""
        val expected = HardwareKeyReview.Request(
            handle = 7,
            title = "Approve",
            lines = listOf("For" to "host", "Action" to "<b>x</b>"),
            keys = listOf("One", "Two"),
            key = 1,
            fido = true,
        )
        assertEquals(expected, HardwareKeyReview.parse(json))
    }

    @Test
    fun showsNothingItCannotRead() {
        assertEquals(HardwareKeyReview.Refused("No."), HardwareKeyReview.parse("""{"error":"No.","code":"stale"}"""))
        val unavailable = HardwareKeyReview.Refused(HardwareKeyReview.UNAVAILABLE)
        for (bad in listOf("", "[]", "{}", """{"handle":7,"title":"Approve"}""")) {
            assertEquals(unavailable, HardwareKeyReview.parse(bad))
        }
    }

    @Test
    fun tellsTheFidoInterfaceFromTheKeyboard() {
        val fido = byteArrayOf(0x06, 0xd0.toByte(), 0xf1.toByte(), 0x09, 0x01)
        assertTrue(UsbLink.isFidoDescriptor(fido))
        assertFalse(UsbLink.isFidoDescriptor(byteArrayOf(0x05, 0x01, 0x09, 0x06)))
        assertFalse(UsbLink.isFidoDescriptor(ByteArray(0)))
    }
}
