# Zhu fixtures

Real Zhu session logs, copied unchanged from the Zhu repository at
`crates/agent/fixtures/session-logs/`. Do not hand-edit them; regenerate the
Zhu format fixture there and copy it here.

| File | Zhu fixture | Covers |
|---|---|---|
| `compaction-alias.jsonl` | `feat-582-compaction-cut` | Compaction summary, alias, image-only prompt, usage |
| `session-title.jsonl` | `feat-645-session-title` | `title` line |
| `subagent-child.jsonl` | `feat-581-subagent-child` | Subagent metadata and synthetic task prompt |
| `tool-write.jsonl` | `pre-feat-402-tool-output` | Tool call, legacy `ui_content` result |
| `tool-edit-legacy.jsonl` | `pre-bug-489-edit-copies` | Structured edit payload |
