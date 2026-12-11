# Remaining Work — Scope

Tracks known bugs and follow-ups. Items are roughly priority-ordered within each section.

---

## Open

### Bugs
- [x] **Local-fort discovery ignores Pylon** — Fixed via `ServiceDiscovery::probe_and_merge_pylon` in `scope-core` and `scope-server/src/main.rs` (`local && pylon.is_some()` now probes `fort.services` and merges Pylon's catalog).
