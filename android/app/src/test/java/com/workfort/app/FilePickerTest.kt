// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FilePickerTest {
    private val known = mapOf("png" to "image/png", "pdf" to "application/pdf")
    private fun types(vararg accept: String) = FilePicker.mimeTypes(arrayOf(*accept), known::get)

    @Test
    fun `accept becomes MIME types`() {
        assertEquals(listOf("image/*"), types("image/*"))
        assertEquals(listOf("image/png", "application/pdf"), types(".png, .PDF", "image/png"))
        assertEquals(emptyList<String>(), types())
        assertEquals(emptyList<String>(), types(""))
        // Android doesn't know .step: any file may be one.
        assertEquals(emptyList<String>(), types(".step", "image/png"))
        assertEquals(emptyList<String>(), types("image/png", "*/*"))
    }

    @Test
    fun `a chooser can't hand over the app's own files`() {
        val app = "app.workfort.android"
        assertTrue(FilePicker.mayUpload("content", "com.android.providers.media.documents", app))
        assertTrue(FilePicker.mayUpload("content", "10@com.android.providers.media.documents", app))
        assertFalse(FilePicker.mayUpload("file", null, app))
        assertFalse(FilePicker.mayUpload("file", "", app))
        assertFalse(FilePicker.mayUpload("content", "$app.fileprovider", app))
        assertFalse(FilePicker.mayUpload("content", "0@$app.fileprovider", app))
        assertFalse(FilePicker.mayUpload(null, "x", app))
    }
}
