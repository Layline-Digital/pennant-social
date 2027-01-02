---
name: pennant-creator-archive
description: Search, read, and cite a creator's public and supporter-unlocked notes on a Pennant MCP node using Streamable HTTP JSON-RPC tools.
---

# Pennant Creator Archive

Use this skill when exploring or citing a creator's published notes, decision logs, or supporter-gated archive on a Pennant MCP node.

## Rules

1. **No external URL fetching.** Never fetch external web pages, feeds, or URLs directly. Read only what the Pennant MCP node returns via JSON-RPC.
2. **Follow progressive disclosure.** Inspect index cards before loading full note bodies.
3. **Cite exact identifiers.** Always include the note `id`, `title`, and `updatedAt` or `source` when quoting a note.
4. **Report gaps honestly.** If a topic is absent from the node's FTS5 index, state that it is not in the shipped corpus rather than guessing.

## Workflow

1. **Index (`start_here`)**
   - Call `start_here` first to retrieve public cards (`id`, `title`, `tags`, `headings`, `teaser`, `visibility`).
   - Use these cards to narrow down relevant note IDs before reading full text.

2. **Search (`search`)**
   - Call `search` with concise keywords (`{ "query": "..." }`).
   - The node queries SQLite FTS5 (`notes_fts`, `porter unicode61` tokenizer). Strip punctuation and use root terms.

3. **Read (`read_note`)**
   - Call `read_note` with `{ "id": "<note-id>" }` for public notes.
   - For supporter-gated notes, first unlock via `pair` with a `v1.*` supporter key, then call `read_note`.

4. **Inbox and Support (`leave_note`, `check_reply`, `boost_creator`)**
   - Use `leave_note` with a `pairingCode`, `turnstileToken`, or `l402` proof to leave a message.
   - Use `check_reply` with the returned note `id` to check status.
   - Use `boost_creator` to inspect Value-for-Value / Lightning boost details (0% platform fee).
