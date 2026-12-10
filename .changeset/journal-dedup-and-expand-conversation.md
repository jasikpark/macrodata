---
"macrodata": patch
---

Fix incremental journal indexing to use the same canonical item IDs and file sources as `rebuildIndex` (and reload via `AtomicLocalIndex` when another process updates the index) so `log_journal` and `save_conversation_summary` entries are not duplicated on rebuild or clobbered across processes. Include transcript `Path` and `Message` UUID in `search_conversations` output, allow `expand_conversation` to resolve bare session IDs with fallback on corrupt index/broken symlinks, and fix `expand_conversation` window edge cases.
