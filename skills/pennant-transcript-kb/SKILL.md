---
name: pennant-transcript-kb
description: Query and cite podcast, video, and meeting transcript knowledge bases indexed in SQLite FTS5 on a Pennant MCP node.
---

# Pennant Transcript Knowledge Base

Use this skill when searching spoken-word archives, episode transcripts, or recorded session notes hosted on a Pennant MCP node.

## Rules

1. **No external URL fetching.** Never download audio, video, or external transcript pages. Query only the pre-indexed notes on the Pennant MCP node.
2. **Use FTS5-friendly queries.** Pennant MCP uses SQLite FTS5 (`porter unicode61`). Use plain keywords and speaker or topic names without punctuation.
3. **Verify quotes in full notes.** Never extrapolate from a short teaser; call `read_note` and cite the exact note `id` and `title`.
4. **Flag knowledge-base gaps.** If a question has no FTS5 match, state that the topic is not present in the indexed transcripts.

## Workflow

1. **List indexed transcripts (`start_here`)**
   - Call `start_here` to inspect available episode/session titles, tags, and headings.

2. **Keyword search (`search`)**
   - Call `search` with 1-4 focused keywords (`{ "query": "sqlite fts5" }`).
   - If the first query returns no hits, retry once with broader root terms before reporting a miss.

3. **Retrieve transcript (`read_note`)**
   - Call `read_note` with `{ "id": "<transcript-id>" }` to read the full transcript excerpt or cue block.

4. **Synthesize with citations**
   - Answer using only verified transcript text and cite `[<title>] (<id>)`.
