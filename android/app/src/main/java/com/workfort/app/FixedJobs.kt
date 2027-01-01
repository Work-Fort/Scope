package com.workfort.app

import org.json.JSONArray
import org.json.JSONObject

/** A fixed job of another machine, as its item in Flow has it. Unsigned: shown, never trusted. */
data class FixedJobItem(
    /** The work item. */
    val item: String,
    val updatedAt: String,
    /** Those of [FixedJobs.FIELDS] that are set. The page reads them (`web/shell/src/sudo/jobs.ts`). */
    val fields: Map<String, String>,
)

/** The job to switch off, as the page showed it. */
data class JobOff(val item: String, val machineId: String, val jobName: String, val nonce: String)

/**
 * The fixed jobs of other machines and switching them off, as pure Kotlin, like
 * `go/scope/internal/sudoapproval/jobs.go`. A job is shown as off only once its machine
 * reports that, and nothing here can switch one on. Thread-safe.
 */
class FixedJobs {
    private var loaded = false
    private var items = emptyList<FixedJobItem>()
    private var failed: String? = null
    private val sending = LinkedHashSet<String>()
    private val notSent = LinkedHashMap<String, String>()

    /** The same state of an item, which needn't be read again. */
    @Synchronized
    fun unchanged(item: String, updatedAt: String): FixedJobItem? =
        items.firstOrNull { it.item == item && it.updatedAt == updatedAt }

    @Synchronized
    fun found(all: List<FixedJobItem>, complete: Boolean) {
        loaded = loaded || complete
        items = all
        failed = if (complete) null else "Workflows can't be reached."
    }

    @Synchronized
    fun notFound(why: String) {
        failed = why
    }

    /** Forgets everything, as after signing out. */
    @Synchronized
    fun clear() {
        loaded = false
        items = emptyList()
        failed = null
        notSent.clear()
    }

    /** Whether [item] is one of the jobs shown. */
    @Synchronized
    fun has(item: String): Boolean = items.any { it.item == item }

    /** Marks a job as being switched off. `false` when that is under way already. */
    @Synchronized
    fun start(item: String): Boolean {
        if (!sending.add(item)) return false
        notSent.remove(item)
        return true
    }

    /** The end of it; [why] when Flow didn't get it. */
    @Synchronized
    fun end(item: String, why: String?) {
        sending.remove(item)
        if (why != null) notSent[item] = why
    }

    /** `SudoJobs` in `web/shell/src/sudo/api.ts`. */
    @Synchronized
    fun toJson(): JSONObject =
        JSONObject()
            .put("loaded", loaded)
            .put("items", JSONArray(items.map { JSONObject().put("item", it.item).put("fields", JSONObject(it.fields)) }))
            .put("failed", failed ?: JSONObject.NULL)
            .put("sending", JSONArray(sending.toList()))
            .put("not_sent", JSONObject(notSent.toMap()))

    companion object {
        /** The step where the items of jobs are (`go/scope/internal/sudoapprover/flow.go`). */
        const val STEP = "fixed_job"
        const val OFF_FIELD = "fixed_job_off"
        val FIELDS = listOf(
            "machine_id", "job_name", "fixed_job_state", "fixed_job_runs", OFF_FIELD, "fixed_job_off_seen",
            "fixed_job_off_refused",
        )
        private const val VERSION = 1
        /** Its own, so that this signature never counts as an answer to a request. */
        private const val PURPOSE = "workfort-remote-job-disable"

        /** The `RemoteJobDisableStatement` to sign. Encoded once: these bytes are signed and sent. */
        fun statement(job: JobOff): ByteArray {
            require(job.machineId.isNotEmpty() && job.jobName.isNotEmpty() && job.nonce.isNotEmpty())
            return JSONObject()
                .put("version", VERSION)
                .put("purpose", PURPOSE)
                .put("machine_id", job.machineId)
                .put("job_name", job.jobName)
                .put("nonce", job.nonce)
                .toString().toByteArray(Charsets.UTF_8)
        }

        /** What to tell the user about a call that didn't work. */
        fun explain(e: Exception): String = when ((e as? FlowStatus)?.status) {
            null -> "Workflows can't be reached."
            401 -> "Your sign-in has run out. Open WorkFort, then try again."
            403 -> "You may not do this in Workflows."
            404 -> "The machine doesn't have this job any more."
            else -> "Workflows refused it (error ${e.status})."
        }
    }
}
