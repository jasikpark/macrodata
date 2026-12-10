---
"macrodata": patch
---

Fix ambient-recall entity recency starvation and edit inversion:
- Newly embedded or edited entity sections now record an `"edited"` access event on incremental reconcile, giving edited sections a fresh recency clock instead of falling back to the entity file's original `birthtime` (while cold first-time builds and `--full` rebuilds leave untouched old files at their `birthtime`).
- Direct `Read` tool calls on entity files record `"read"` access events in `access-events.jsonl`, refreshing entity recency independently of recall surfacing (`MACRODATA_RECALL_REFRESH_KINDS` now defaults to `surfaced,read,edited`).
- Floored exponential recency decay at `recencyFloor: 0.2` (`MACRODATA_RECALL_RECENCY_FLOOR`) so older evergreen entities stay eligible for the cross-encoder rerank pool instead of decaying toward 0.
