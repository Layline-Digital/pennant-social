---
name: pennant-club-rulebook
description: Look up club bylaws, governance decisions, ADRs, and operational guardrails hosted on a Pennant MCP node.
---

# Pennant Club Rulebook

Use this skill when answering questions about club rules, governance policies, architecture decision records (ADRs), or operational guardrails stored on a Pennant MCP node.

## Rules

1. **No external URL fetching.** Do not fetch external websites or documents. All rulebook lookups must go through the Pennant MCP node.
2. **Read the full clause before advising.** Teasers are for discovery only; call `read_note` on the matching rule `id` before stating a rule as authoritative.
3. **Respect hosted write isolation.** Hosted Pennant MCP nodes reject private vault writes. Never attempt to mutate rulebook state from a public client.
4. **Flag missing rules.** If FTS5 search returns no matching rule, report the gap clearly and suggest contacting maintainers via `leave_note`.

## Workflow

1. **Survey the rulebook (`start_here`)**
   - Call `start_here` to list rulebook sections, ADR tags, and headings.

2. **Search clauses (`search`)**
   - Call `search` with policy or topic terms (e.g., `quorum`, `bylaws`, `adr`, `guardrail`).
   - Combine `start_here` tags with `search` results to avoid missing related clauses.

3. **Inspect full text (`read_note`)**
   - Call `read_note` with `{ "id": "<rule-id>" }` to read the complete rule text and verify constraints.

4. **Escalate gaps (`leave_note`)**
   - When a rulebook gap is found, state what is missing and optionally submit a question via `leave_note` (requires `pairingCode`, `turnstileToken`, or `l402`).
