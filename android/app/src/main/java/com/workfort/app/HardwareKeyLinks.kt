package com.workfort.app

import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbEndpoint
import android.hardware.usb.UsbInterface
import android.hardware.usb.UsbManager
import android.nfc.Tag
import android.nfc.tech.IsoDep
import java.io.IOException

/** A key held to the phone. A key that moves away makes [IsoDep] throw. */
class NfcLink private constructor(private val card: IsoDep) : HardwareKeyLink, AutoCloseable {
    override fun transceive(data: ByteArray): ByteArray = card.transceive(data)
    override fun write(data: ByteArray): ByteArray? = throw IOException("not USB")
    override fun read(unused: ByteArray): ByteArray? = throw IOException("not USB")

    override fun close() {
        try {
            card.close()
        } catch (_: IOException) {
            // Already gone.
        }
    }

    companion object {
        private const val TIMEOUT_MS = 10_000

        /** Null if [tag] isn't a smart card. */
        fun open(tag: Tag): NfcLink? {
            val card = IsoDep.get(tag) ?: return null
            card.connect()
            card.timeout = TIMEOUT_MS
            return NfcLink(card)
        }
    }
}

/** A key in the USB port: its smart card interface (CCID), or its FIDO one (HID). */
class UsbLink private constructor(
    private val manager: UsbManager,
    private val device: UsbDevice,
    private val connection: UsbDeviceConnection,
    private val usbInterface: UsbInterface,
    private val input: UsbEndpoint,
    private val output: UsbEndpoint,
    private val timeoutMs: Int,
) : HardwareKeyLink, AutoCloseable {
    override fun transceive(data: ByteArray): ByteArray = throw IOException("not NFC")

    override fun write(data: ByteArray): ByteArray? {
        if (connection.bulkTransfer(output, data, data.size, WRITE_TIMEOUT_MS) != data.size) {
            throw IOException("not sent")
        }
        // A message that fills its last packet needs an empty one after it.
        if (output.type == UsbConstants.USB_ENDPOINT_XFER_BULK && data.size % output.maxPacketSize == 0) {
            connection.bulkTransfer(output, data, 0, WRITE_TIMEOUT_MS)
        }
        return null
    }

    override fun read(unused: ByteArray): ByteArray? {
        val packet = ByteArray(input.maxPacketSize)
        val length = connection.bulkTransfer(input, packet, packet.size, timeoutMs)
        try {
            if (length >= 0) return packet.copyOf(length)
        } finally {
            packet.fill(0)
        }
        // Android reports a timeout and a missing key the same way.
        if (!manager.deviceList.containsKey(device.deviceName)) throw IOException("unplugged")
        return null
    }

    override fun close() {
        connection.releaseInterface(usbInterface)
        connection.close()
    }

    companion object {
        private const val YUBICO = 0x1050
        private const val WRITE_TIMEOUT_MS = 3_000
        private const val CCID_TIMEOUT_MS = 5_000
        private const val HID_TIMEOUT_MS = 100
        private const val GET_DESCRIPTOR = 0x06
        private const val REPORT_DESCRIPTOR = 0x2200
        private const val FROM_INTERFACE = 0x81

        fun isKey(device: UsbDevice): Boolean = device.vendorId == YUBICO

        /** Null if the key has no such interface. Needs permission for [device]. */
        fun open(manager: UsbManager, device: UsbDevice, fido: Boolean): UsbLink? {
            val connection = manager.openDevice(device) ?: throw IOException("not opened")
            val wanted = if (fido) UsbConstants.USB_CLASS_HID else UsbConstants.USB_CLASS_CSCID
            for (index in 0 until device.interfaceCount) {
                val usbInterface = device.getInterface(index)
                if (usbInterface.interfaceClass != wanted) continue
                val type = if (fido) UsbConstants.USB_ENDPOINT_XFER_INT else UsbConstants.USB_ENDPOINT_XFER_BULK
                val endpoints = (0 until usbInterface.endpointCount).map { usbInterface.getEndpoint(it) }
                    .filter { it.type == type }
                val input = endpoints.find { it.direction == UsbConstants.USB_DIR_IN } ?: continue
                val output = endpoints.find { it.direction == UsbConstants.USB_DIR_OUT } ?: continue
                if (!connection.claimInterface(usbInterface, true)) continue
                if (!fido || isFido(connection, usbInterface)) {
                    val timeout = if (fido) HID_TIMEOUT_MS else CCID_TIMEOUT_MS
                    return UsbLink(manager, device, connection, usbInterface, input, output, timeout)
                }
                connection.releaseInterface(usbInterface)
            }
            connection.close()
            return null
        }

        /** Whether the HID interface is FIDO's, and not the keyboard that types passwords. */
        private fun isFido(connection: UsbDeviceConnection, usbInterface: UsbInterface): Boolean {
            val descriptor = ByteArray(64)
            val length = connection.controlTransfer(
                FROM_INTERFACE, GET_DESCRIPTOR, REPORT_DESCRIPTOR, usbInterface.id,
                descriptor, descriptor.size, WRITE_TIMEOUT_MS,
            )
            return isFidoDescriptor(descriptor.copyOf(maxOf(length, 0)))
        }

        fun isFidoDescriptor(descriptor: ByteArray): Boolean =
            descriptor.take(3) == listOf(0x06.toByte(), 0xd0.toByte(), 0xf1.toByte())
    }
}
