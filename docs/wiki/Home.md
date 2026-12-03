# Pennant Hoist // Operations Deck Documentation

Operations guide for **Pennant Hoist**, a local-first command deck for Bluesky, Mastodon, Nostr, and Matrix.

Author: Alan Woodyard

┌────────────────────────────────────────────────────────────────────────┐
│                      PENNANT PROTOCOL REACH MAP                        │
├─────────────────┬──────────────────────────────────────────────────────┤
│ AT Protocol     │ • Bluesky                                            │
│                 │ • Custom Personal Data Servers (PDS)                 │
├─────────────────┼──────────────────────────────────────────────────────┤
│ ActivityPub     │ • Mastodon instances                                 │
│ Fediverse       │ • Threads, Pixelfed, Lemmy                           │
├─────────────────┼──────────────────────────────────────────────────────┤
│ Nostr           │ • Primal, Damus, Amethyst, Snort                     │
│                 │ • Any decentralized relay pool                       │
├─────────────────┼──────────────────────────────────────────────────────┤
│ Matrix          │ • Matrix rooms                                       │
│                 │ • Homeserver, room ID, and access token              │
└─────────────────┴──────────────────────────────────────────────────────┘


## Why Pennant Hoist?

Traditional social management suites operate as centralized cloud aggregators: they charge monthly SaaS fees to store your private credentials, app passwords, and cryptographic keys on their servers.

Pennant runs on a **local-first model**:
- **Loopback Isolation:** The background dispatch daemon binds strictly to `127.0.0.1:7420`.
- **Cryptographic Memory Enclave:** Nostr private keys (`nsec`) and Mastodon tokens are handled in a memory-scrubbed vault and are never transmitted to external telemetry servers.
- **SQLite WAL Durability:** Queued posts and scheduled broadcasts persist across machine reboots with zero loss.
- **Zero Cloud Bandwidth Overhead:** Image and video attachments are pre-staged directly to Bluesky PDS, Mastodon media endpoints, Blossom relays, or Matrix MXC.

## Documentation Index

- [Quickstart Guide](Quickstart-Guide): Download, install, and run in under 2 minutes.
- [Protocol Configuration](Protocol-Configuration): Connection steps for Bluesky, Mastodon, Nostr, and Matrix.
- [Media Airlock & Architecture](Media-Airlock-Engine): Client-side SHA-256 staging and WAL queues.
- [FAQ & Troubleshooting](FAQ-and-Troubleshooting): Common operational questions and solutions.
