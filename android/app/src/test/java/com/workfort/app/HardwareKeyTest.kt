package com.workfort.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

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
    fun namesThePinItNeeds() {
        fun review(fido: Boolean) = HardwareKeyReview.parse(
            """{"handle":7,"title":"Approve","lines":[],"keys":["One"],"key":0,"fido":$fido}""",
        ) as HardwareKeyReview.Request

        assertEquals(R.string.hardware_key_pin_piv, review(fido = false).pinLabel)
        assertEquals(R.string.hardware_key_pin_piv_hint, review(fido = false).pinHint)
        assertEquals(R.string.hardware_key_pin_fido2, review(fido = true).pinLabel)
        assertEquals(R.string.hardware_key_pin_fido2_hint, review(fido = true).pinHint)

        // The same words as on the desktop (go/scope/internal/hardwarekey).
        val strings = File("src/main/res/values/strings.xml").readText()
        for ((name, text) in listOf(
            "piv" to "PIV PIN",
            "piv_hint" to "Not the FIDO2 PIN you use to sign in.",
            "fido2" to "FIDO2 PIN",
            "fido2_hint" to "Not the PIV PIN.",
        )) {
            assertTrue(name, strings.contains("""<string name="hardware_key_pin_$name">$text</string>"""))
        }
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
