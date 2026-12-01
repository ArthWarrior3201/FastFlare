package org.larkspur.hwsec

/**
 * Just enough DER (ASN.1) to read Android key attestation records.
 * Handles multi-byte (high) tag numbers, which attestation uses for its
 * context tags (e.g. [704] rootOfTrust).
 */
class DerElement(
    /** Tag class: 0 universal, 1 application, 2 context-specific, 3 private. */
    val tagClass: Int,
    val constructed: Boolean,
    val tagNumber: Int,
    val bytes: ByteArray,
    val start: Int,
    val end: Int,
) {
    val length get() = end - start

    fun content(): ByteArray = bytes.copyOfRange(start, end)

    /** Children of a constructed element (SEQUENCE, SET, explicit context tag). */
    fun children(): List<DerElement> {
        require(constructed) { "not a constructed element (tag $tagNumber)" }
        val out = ArrayList<DerElement>()
        var pos = start
        while (pos < end) {
            val e = Der.parse(bytes, pos, end)
            out += e
            pos = e.end
        }
        return out
    }

    fun asLong(): Long {
        require(length in 1..8) { "integer too long: $length bytes" }
        var v = if (bytes[start] < 0) -1L else 0L
        for (i in start until end) v = (v shl 8) or (bytes[i].toLong() and 0xFF)
        return v
    }

    fun asInt(): Int = asLong().toInt()
    fun asBoolean(): Boolean = length == 1 && bytes[start] != 0.toByte()

    val isSequence get() = tagClass == 0 && tagNumber == 0x10
    val isContext get() = tagClass == 2
}

object Der {
    fun parse(bytes: ByteArray): DerElement = parse(bytes, 0, bytes.size)

    fun parse(bytes: ByteArray, offset: Int, limit: Int): DerElement {
        var pos = offset
        fun next(): Int {
            if (pos >= limit) throw IllegalArgumentException("truncated DER at $pos")
            return bytes[pos++].toInt() and 0xFF
        }
        val first = next()
        val tagClass = first ushr 6
        val constructed = (first and 0x20) != 0
        var tag = first and 0x1F
        if (tag == 0x1F) {
            tag = 0
            var b: Int
            var count = 0
            do {
                b = next()
                tag = (tag shl 7) or (b and 0x7F)
                if (++count > 4) throw IllegalArgumentException("tag number too large")
            } while (b and 0x80 != 0)
        }
        var len = next()
        if (len and 0x80 != 0) {
            val n = len and 0x7F
            if (n == 0 || n > 4) throw IllegalArgumentException("unsupported length form")
            len = 0
            repeat(n) { len = (len shl 8) or next() }
            if (len < 0) throw IllegalArgumentException("negative length")
        }
        val end = pos + len
        if (end > limit || end < pos) throw IllegalArgumentException("element overruns its parent")
        return DerElement(tagClass, constructed, tag, bytes, pos, end)
    }

    /** X509Certificate.getExtensionValue returns the value wrapped in an OCTET STRING. */
    fun unwrapOctetString(bytes: ByteArray): ByteArray {
        val e = parse(bytes)
        require(e.tagClass == 0 && e.tagNumber == 0x04) { "expected OCTET STRING" }
        return e.content()
    }
}
