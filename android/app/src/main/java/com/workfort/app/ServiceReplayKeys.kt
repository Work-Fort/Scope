package com.workfort.app

/**
 * Where [SecureSessionStore] keeps how far the notification streams of a fort's services
 * were read. Each fort has its own: IDs of two forts have nothing to do with each other.
 * No Android here, so JVM tests cover it.
 */
object ServiceReplayKeys {
    private const val CURSOR = "service_cursor."
    private const val HELD = "held_criticals."

    /** The names of services have no `/`. */
    private fun scoped(fort: String, service: String) = "$fort/$service"

    fun cursor(fort: String, service: String) = CURSOR + scoped(fort, service)

    fun held(fort: String, service: String) = HELD + scoped(fort, service)

    /** Sharkfin's held ones as versions before [FortAccounts] stored them; they go there. */
    const val EARLIER_SHARKFIN_HELD = HELD + FortNotificationStreams.SHARKFIN

    /** Those of [keys] that are [fort]'s. */
    fun of(fort: String, keys: Set<String>): List<String> =
        keys.filter { it.substringBeforeLast('/', "") == CURSOR + fort || it.substringBeforeLast('/', "") == HELD + fort }

    /** Keys from before there were several forts, each with the one that takes its place: [fort]'s. */
    fun moves(fort: String, keys: Set<String>): Map<String, String> = keys.mapNotNull { key ->
        when {
            '/' in key || key == EARLIER_SHARKFIN_HELD -> null
            key.startsWith(CURSOR) -> key to cursor(fort, key.removePrefix(CURSOR))
            key.startsWith(HELD) -> key to held(fort, key.removePrefix(HELD))
            else -> null
        }
    }.toMap()
}
