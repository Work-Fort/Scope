package com.workfort.app

/** A message notification in the tray, of any fort, posted by [SharkfinNotificationService] or [FetchedTray]. */
data class TrayMessage(
    val key: String,
    val title: String,
    val body: String?,
    val at: Long,
    /** In [NotificationTraySummary.GROUP], so the summary hides it, and takes it along when cancelled. */
    val together: Boolean = true,
)

/** What the one summary shows. */
data class TraySummary(val count: Int, val lines: List<String>) {
    val text: String get() = "$count notifications"
}

/** The next step towards the tray that [NotificationTraySummary] wants. */
data class TrayPlan(
    /** Keys of messages to post again in the group. */
    val join: List<String> = emptyList(),
    /** Keys of messages to post again outside the group. */
    val part: List<String> = emptyList(),
    val show: TraySummary? = null,
    val cancelSummary: Boolean = false,
) {
    val done: Boolean get() = this == TrayPlan()
}

/**
 * Collapses the message notifications of all forts into one once more than [MAX_SINGLE] are in the
 * tray. Pure rules; [MessageTray] carries them out.
 *
 * Android only collapses a group that has a summary. Cancelling the summary cancels the messages in
 * its group too (NotificationManagerService.cancelGroupChildrenLocked, since Android 7), so those
 * that stay leave the group first, and the summary goes one step later.
 *
 * They go to [APART] instead of no group: Android bundles notifications without a group by itself,
 * from 2 or 4 on. Up to Android 15 it leaves a group without a summary alone. Android 16 may bundle
 * that too, and an app can't prevent it.
 */
object NotificationTraySummary {
    const val GROUP = "com.workfort.app.MESSAGES"
    const val APART = "com.workfort.app.MESSAGES_APART"
    const val TITLE = "WorkFort"
    const val MAX_SINGLE = 3
    const val MAX_LINES = 5
    private const val MAX_LINE_LENGTH = 200

    /** The group to post a message in. A critical one has none, so that nothing ever hides it. */
    fun groupFor(tier: NotificationTier): String? = if (tier == NotificationTier.CRITICAL) null else GROUP

    /** Whether a notification in the tray is a message that counts. */
    fun counts(group: String?, isSummary: Boolean): Boolean = !isSummary && (group == GROUP || group == APART)

    fun summaryOf(messages: List<TrayMessage>): TraySummary? {
        if (messages.size <= MAX_SINGLE) return null
        return TraySummary(messages.size, messages.sortedByDescending { it.at }.take(MAX_LINES).map(::line))
    }

    private fun line(m: TrayMessage) = (if (m.body.isNullOrBlank()) m.title else "${m.title}: ${m.body}").take(MAX_LINE_LENGTH)

    /** [shown] is the summary in the tray now. */
    fun plan(messages: List<TrayMessage>, shown: TraySummary?): TrayPlan {
        val wanted = summaryOf(messages)
        if (wanted != null) {
            return TrayPlan(join = messages.filter { !it.together }.map { it.key }, show = wanted.takeIf { it != shown })
        }
        if (shown == null) return TrayPlan()
        val part = messages.filter { it.together }.map { it.key }
        return TrayPlan(part = part, cancelSummary = part.isEmpty())
    }
}
