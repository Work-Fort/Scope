# Storage page

`/forts/<fort>/storage`, opened with **Storage** in the app launcher, adds up what the Fort stores. It asks each service that owns stored objects for `GET /v1/storage/usage` (`workfort.common.v1.StorageUsage`; the rules are in Proto's `storage_usage.proto`) and changes nothing.

- **Who is asked.** `STORAGE_OWNERS` in `web/shell/src/storage/model.ts`: Sharkfin, Factory, Nexus, Flow, Combine and Starport. To add a service, add it there. A service reports only objects that it owns, so that each one counts once.
- **Incomplete, never 0.** Live usage, estimated reclaimable, pending GC and locked backups are four separate sums. The page names each service that a sum lacks: one that isn't in the Fort's list, can't be reached, doesn't have the route, refuses, withholds its totals, breaks the contract, says that it is incomplete, or has counts older than 24 hours. An unknown count reads "Unknown".
- **What the viewer may see.** The lists of the largest entries hold only what the service sends this user. They can overlap, so they are never added up and never change the Fort's sums.
- **Allowance.** Warnings show from 80% and from 95% of `allowanceBytes`. No service publishes a Fort's allowance yet, so the page passes `null` and says that none is configured. Don't derive one from a plan's name.
- **Cleanup.** The page deletes nothing. "Open service" goes to the start of the service's own app, because neither the contract nor discovery says where its cleanup is. That cleanup must show a preview before it deletes anything.
