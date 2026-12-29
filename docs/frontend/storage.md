# Storage page

`/forts/<fort>/storage`, opened with **Storage** in the app launcher, adds up what the Fort stores. It asks each of the Fort's services for `GET /v1/storage/usage` (`workfort.common.v1.StorageUsage`; the rules are in Proto's `storage_usage.proto`) and changes nothing.

- **Who is asked.** Every Fort-wide service that Pylon lists for the user, without projects' hosted services. Scope has no list of its own. A service reports only objects that it owns, so that each one counts once.
- **Services without the route.** Discovery doesn't say which services store objects, so one that answers 404 is named as not reporting, and the total stays incomplete. A service that stores nothing can answer with counts of 0. A service that Pylon doesn't list for the user can't be named.
- **Incomplete, never 0.** Live usage, estimated reclaimable, pending GC and locked backups are four separate sums. The page names each service that a sum lacks: one that can't be reached, doesn't have the route, refuses, withholds its totals, breaks the contract, says that it is incomplete, or has counts older than 24 hours. An unknown count reads "Unknown".
- **What the viewer may see.** The lists of the largest entries hold only what the service sends this user. They can overlap, so they are never added up and never change the Fort's sums.
- **Allowance.** Warnings show from 80% and from 95% of `allowanceBytes`. No service publishes a Fort's allowance yet, so the page passes `null` and says that none is configured. Don't derive one from a plan's name.
- **Cleanup.** The page deletes nothing. "Open service" goes to the start of the service's own app, because neither the contract nor discovery says where its cleanup is. That cleanup must show a preview before it deletes anything.
