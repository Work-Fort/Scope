package com.workfort.app

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.security.MessageDigest
import java.text.ParseException
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone

/** Why a request can't be shown. Trying again won't help. */
class UnreadableRequest(message: String) : Exception(message)

/** `workfort.scope.v1.RemoteApprovalRequest`: another machine asks to run one command as root. */
data class ApprovalRequest(
    val machineId: String,
    val id: String,
    val host: String,
    val requester: String,
    val cwd: String,
    val executable: String,
    val argv: List<String>,
    val script: String?,
    val warnings: List<String>,
    val inlineApprove: Boolean,
    /** Milliseconds since 1970; `null`: it doesn't expire. */
    val expiresAt: Long?,
    val createdAt: Long?,
    val details: String?,
)

/** A request that waits at a gate in Flow, as checked and shown. */
data class RemoteRequest(
    /** The work item. */
    val item: String,
    /** What the gate asks to approve; Flow refuses an approval with another one. */
    val digest: String,
    /** When the item last changed: it may have been at the gate before. */
    val updatedAt: String,
    /** Of the exact bytes that [request] was read from; this is what gets signed. */
    val sha256: String,
    val request: ApprovalRequest,
    /** Why the last answer didn't count, as Flow tells it. */
    val refusal: String?,
    /** Whose Flow it came from; the answer goes there and nowhere else. */
    val fort: String = "",
) {
    /** Names the exact bytes, so an answer never applies to others than those that were shown. */
    val key: String get() = "flow:$item:$sha256"
}

/**
 * Requests of other machines and the answers to them, as pure Kotlin, like
 * `go/scope/internal/sudoapproval/remote.go`. Flow only carries both: what is shown
 * is read from the request's own bytes, after their SHA-256 was compared with the
 * one that the gate is for.
 */
object RemoteApproval {
    const val SUBJECT_KIND = "workfort-remote-approval"
    const val ALGORITHM = "ecdsa-p256-sha256"
    const val REFUSAL_FIELD = "last_answer_refused"

    /** A newer request may have something in it that the user must see. */
    private const val VERSION = 1
    private const val PURPOSE = "workfort-remote-approval"
    private const val MAX_REFUSAL = 300

    /** Lines and columns of a notification that shows all of a request. */
    private const val LINES = 4
    private const val COLUMNS = 34
    private const val PREVIEW = 100

    private val SAFE_ARGUMENT = Regex("^[A-Za-z0-9_\\-./:=@%+,]+$")
    private val HASH = Regex("^[0-9a-f]{64}$")

    fun isHash(text: String): Boolean = HASH.matches(text)

    fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it.toInt() and 0xff) }

    /** Reads a request, if these are the bytes that the gate is for. */
    @Throws(UnreadableRequest::class)
    fun read(bytes: ByteArray, expectedSha256: String): ApprovalRequest {
        if (sha256Hex(bytes) != expectedSha256) {
            throw UnreadableRequest("the attached request isn't the one to be approved")
        }
        val request = try {
            val text = Charsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(bytes)).toString()
            val o = JSONObject(text)
            if (o.optInt("version") != VERSION) throw UnreadableRequest("it needs a newer version of WorkFort")
            ApprovalRequest(
                machineId = string(o, "machine_id").orEmpty(),
                id = string(o, "id").orEmpty(),
                host = string(o, "host").orEmpty(),
                requester = string(o, "requester").orEmpty(),
                cwd = string(o, "cwd").orEmpty(),
                executable = string(o, "executable").orEmpty(),
                argv = strings(o, "argv"),
                script = string(o, "script"),
                warnings = strings(o, "warnings"),
                inlineApprove = if (o.isNull("inline_approve")) false else o.getBoolean("inline_approve"),
                expiresAt = string(o, "expires_at")?.let { millis(it) },
                createdAt = string(o, "created_at")?.let { millis(it) },
                details = string(o, "details"),
            )
        } catch (_: CharacterCodingException) {
            throw UnreadableRequest("the request can't be read")
        } catch (_: JSONException) {
            throw UnreadableRequest("the request can't be read")
        } catch (_: ParseException) {
            throw UnreadableRequest("the request can't be read")
        }
        if (request.id.isEmpty() || request.machineId.isEmpty()) {
            throw UnreadableRequest("the request doesn't say which machine it is for")
        }
        return request
    }

    /** `null` when absent. Anything but a string is an error, never turned into one. */
    private fun string(o: JSONObject, name: String): String? {
        if (o.isNull(name)) return null
        return o.get(name) as? String ?: throw JSONException("$name is not a string")
    }

    private fun strings(o: JSONObject, name: String): List<String> {
        if (o.isNull(name)) return emptyList()
        val array = o.getJSONArray(name)
        return (0 until array.length()).map { array.get(it) as? String ?: throw JSONException("$name is not text") }
    }

    /** A Timestamp of ProtoJSON: RFC 3339 in UTC, with up to nine digits after the second. */
    internal fun millis(time: String): Long {
        val match = Regex("^(\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d)(?:\\.(\\d{1,9}))?Z$").matchEntire(time)
            ?: throw ParseException("not a time in UTC", 0)
        val format = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.ROOT)
        format.timeZone = TimeZone.getTimeZone("UTC")
        val fraction = match.groupValues[2].padEnd(3, '0').take(3).toLong()
        return (format.parse(match.groupValues[1]) ?: throw ParseException("no time", 0)).time + fraction
    }

    /** The `RemoteApprovalStatement` to sign. Encoded once: these bytes are signed and sent. */
    fun statement(remote: RemoteRequest, approve: Boolean): ByteArray =
        JSONObject()
            .put("version", VERSION)
            .put("purpose", PURPOSE)
            .put("machine_id", remote.request.machineId)
            .put("request_id", remote.request.id)
            .put("request_sha256", remote.sha256)
            .put("decision", if (approve) "approve" else "deny")
            .toString().toByteArray(Charsets.UTF_8)

    /** Flow's reason, from the item's fields. */
    fun refusal(item: JSONObject): String? {
        val why = (item.optJSONObject("fields")?.opt(REFUSAL_FIELD) as? String)?.ifEmpty { null } ?: return null
        val end = why.offsetByCodePoints(0, minOf(MAX_REFUSAL, why.codePointCount(0, why.length)))
        return why.substring(0, end)
    }

    // ---- Text of a notification -----------------------------------------

    /** The command quoted for a shell, as the approval service (`go/scope/internal/sudoapprover`) does. */
    fun oneLine(argv: List<String>): String =
        argv.joinToString(" ") { if (SAFE_ARGUMENT.matches(it)) it else "'" + it.replace("'", "'\\''") + "'" }

    /** Characters that don't show, or change how others show; as in `web/shell/src/sudo/reveal.ts`. */
    private fun hidden(c: Int): Boolean =
        when (Character.getType(c).toByte()) {
            Character.CONTROL, Character.FORMAT, Character.LINE_SEPARATOR, Character.PARAGRAPH_SEPARATOR,
            Character.PRIVATE_USE, Character.SURROGATE, Character.UNASSIGNED,
            -> true
            Character.SPACE_SEPARATOR -> c != ' '.code
            else -> c == 0x034F || c == 0x115F || c == 0x1160 || c == 0x17B4 || c == 0x17B5 ||
                c == 0x2800 || c == 0x3164 || c == 0xFFA0 ||
                c in 0x180B..0x180F || c in 0xFE00..0xFE0F || c in 0xE0100..0xE01EF
        }

    fun reveal(text: String): String = buildString {
        var i = 0
        while (i < text.length) {
            val c = text.codePointAt(i)
            if (hidden(c)) append("⟨U+%04X⟩".format(Locale.ROOT, c)) else appendCodePoint(c)
            i += Character.charCount(c)
        }
    }

    private fun preview(text: String): String =
        if (text.codePointCount(0, text.length) <= PREVIEW) {
            reveal(text)
        } else {
            reveal(text.substring(0, text.offsetByCodePoints(0, PREVIEW))) + "…"
        }

    private fun machine(r: ApprovalRequest, show: (String) -> String): String =
        if (r.host == r.machineId) show(r.machineId) else "${show(r.host)} (${show(r.machineId)})"

    /** Everything there is to know about a request without a script or warnings. */
    private fun inFull(r: ApprovalRequest): String = buildString {
        append(reveal(oneLine(r.argv)))
        append("\non ${machine(r, ::reveal)} for ${reveal(r.requester)}")
        append("\nin ${reveal(r.cwd)}")
        if (r.argv.firstOrNull() != r.executable) append("\nruns ${reveal(r.executable)}")
    }

    /** The lines a text takes at most, broken anywhere. */
    private fun lines(text: String): Int =
        text.split('\n').sumOf { line ->
            var lines = 1
            var used = 0
            for (word in line.split(' ')) {
                val length = word.codePointCount(0, word.length)
                if (used > 0 && used + 1 + length <= COLUMNS) {
                    used += 1 + length
                    continue
                }
                lines += (if (used > 0) 1 else 0) + maxOf(length - 1, 0) / COLUMNS
                used = maxOf(length - 1, 0) % COLUMNS + 1
            }
            lines
        }

    /** Whether a notification may offer Approve: the machine allows it, and all of the request shows there. */
    fun canApproveInline(r: ApprovalRequest): Boolean =
        r.inlineApprove && r.script == null && r.details == null && r.warnings.isEmpty() && lines(inFull(r)) <= LINES

    fun notificationTitle(r: ApprovalRequest): String =
        "${preview(r.requester)} wants to run a command as root on ${preview(r.host)}"

    fun notificationText(remote: RemoteRequest): String {
        val r = remote.request
        val text = if (canApproveInline(r)) {
            inFull(r)
        } else {
            val what = when {
                r.warnings.size == 1 -> "There is a warning."
                r.warnings.size > 1 -> "There are ${r.warnings.size} warnings."
                r.script != null -> "It runs a script."
                else -> "Open Review to see all of it."
            }
            "${preview(oneLine(r.argv))}\non ${machine(r, ::preview)} for ${preview(r.requester)}\n$what"
        }
        return if (remote.refusal == null) text else "$text\nAn earlier answer didn't count."
    }
}

/** What an approval window shows. */
sealed class SudoView {
    data object List : SudoView()
    data object Device : SudoView()
    data object Jobs : SudoView()
    data class Review(val key: String, val fromList: Boolean) : SudoView()

    fun toJson(): JSONObject = when (this) {
        List -> JSONObject().put("kind", "list")
        Device -> JSONObject().put("kind", "device")
        Jobs -> JSONObject().put("kind", "jobs")
        is Review -> JSONObject().put("kind", "review").put("id", key).put("from_list", fromList)
    }
}

/** A request in Flow that can't be shown, so can't be answered. */
data class BrokenRequest(val item: String, val why: String)

/** The open requests, and what follows from each change. Thread-safe; no Android here. */
class SudoRequests {
    data class Change(val added: List<RemoteRequest>, val removed: List<RemoteRequest>, val any: Boolean)

    private val open = LinkedHashMap<String, RemoteRequest>()
    private var broken = emptyList<BrokenRequest>()
    private val answering = HashSet<String>()
    private val failed = HashMap<String, String>()

    @get:Synchronized
    val count: Int get() = open.size

    @Synchronized
    fun all(): List<RemoteRequest> = open.values.toList()

    @Synchronized
    fun get(key: String): RemoteRequest? = open[key]

    /** Whether the work item [item] is a request that is shown here. */
    @Synchronized
    fun shows(item: String?): Boolean = open.values.any { it.item == item }

    /** Forgets everything, as after signing out. */
    fun clear(): Change = sync(emptyList(), emptyList())

    /** The same visit of an item to its gate, which needn't be read again. */
    @Synchronized
    fun unchanged(item: String, digest: String, updatedAt: String, fort: String = ""): RemoteRequest? =
        open.values.firstOrNull { it.fort == fort && it.item == item && it.digest == digest && it.updatedAt == updatedAt }

    /** Takes what waits now, oldest first, in place of what waited before. */
    @Synchronized
    fun sync(waiting: List<RemoteRequest>, unreadable: List<BrokenRequest>): Change {
        // One that came back after an answer that didn't count is new.
        val removed = open.values.filter { it !in waiting }
        removed.forEach { forget(it.key) }
        val added = waiting.filter { it.key !in open }
        added.forEach { open[it.key] = it }
        val any = added.isNotEmpty() || removed.isNotEmpty() || broken != unreadable
        broken = unreadable
        return Change(added, removed, any)
    }

    private fun forget(key: String) {
        open.remove(key)
        answering.remove(key)
        failed.remove(key)
    }

    /** Marks a request as answered. `null` when it isn't open or is being answered already. */
    @Synchronized
    fun answer(key: String, now: Long, approve: Boolean): RemoteRequest? {
        val remote = open[key] ?: return null
        val expired = remote.request.expiresAt?.let { it <= now } ?: false
        if ((approve && expired) || !answering.add(key)) return null
        failed.remove(key)
        return remote
    }

    @Synchronized
    fun answered(key: String) = forget(key)

    @Synchronized
    fun answerFailed(key: String, why: String) {
        if (answering.remove(key)) failed[key] = why
    }

    // ---- For the page (`web/shell/src/sudo/api.ts`) ---------------------

    fun summary(): JSONObject = JSONObject().put("open", count).put("notices", 0)

    /** Where a window goes when its request is no longer open; `null`: it closes. */
    fun follow(view: SudoView): SudoView? = when {
        view !is SudoView.Review || get(view.key) != null -> view
        view.fromList -> SudoView.List
        else -> null
    }

    @Synchronized
    fun snapshot(view: SudoView, connected: Boolean, device: JSONObject?): JSONObject =
        JSONObject()
            .put("connected", connected)
            .put("view", view.toJson())
            .put("requests", JSONArray(open.values.map { item(it) }))
            .put("notices", JSONArray())
            .put("broken", JSONArray(broken.map { JSONObject().put("id", it.item).put("why", it.why) }))
            .put("device", device ?: JSONObject.NULL)

    @Synchronized
    fun detail(key: String): JSONObject? {
        val remote = open[key] ?: return null
        val r = remote.request
        return item(remote)
            .put("cwd", r.cwd)
            .put("executable", r.executable)
            .put("argv", JSONArray(r.argv))
            .put("script", r.script ?: JSONObject.NULL)
            .put("details", r.details ?: JSONObject.NULL)
            .put("warning_texts", JSONArray(r.warnings))
    }

    private fun item(remote: RemoteRequest): JSONObject {
        val r = remote.request
        return JSONObject()
            .put("id", remote.key)
            .put("requester", r.requester)
            .put("host", r.host)
            .put("command", RemoteApproval.oneLine(r.argv))
            .put("is_script", r.script != null)
            .put("warnings", r.warnings.size)
            .put("created_at", r.createdAt ?: JSONObject.NULL)
            .put("expires_at", r.expiresAt ?: JSONObject.NULL)
            .put("answering", remote.key in answering)
            .put("failed", failed[remote.key] ?: JSONObject.NULL)
            .put(
                "remote",
                JSONObject().put("machine_id", r.machineId).put("flow_refusal", remote.refusal ?: JSONObject.NULL),
            )
    }
}
