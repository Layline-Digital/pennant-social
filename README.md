<p align="center">
  <a href="https://pennant.laylinedigital.com" target="_blank" rel="noopener noreferrer">
    <img src=".github/assets/pennant-banner.png" alt="Layline Digital / Pennant" width="100%" style="max-width: 800px; border-radius: 6px;" />
  </a>
</p>

<p align="center">
  <strong>Pennant Hoist: Local-First Command Deck for Bluesky, Mastodon, Nostr, and Matrix</strong>
</p>

<p align="center">
  <a href="https://github.com/Layline-Digital/pennant-social/releases/tag/v0.5.0"><img src="https://img.shields.io/badge/release-v0.5.0-blue.svg" alt="Release v0.5.0" /></a>
  <a href="https://github.com/Layline-Digital/pennant-social/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-green.svg" alt="License: MIT" /></a>
  <a href="https://pennant.laylinedigital.com/releases/"><img src="https://img.shields.io/badge/web_deck-local-success" alt="Web Deck" /></a>
  <a href="https://bsky.app/profile/laylinedigital.com"><img src="https://img.shields.io/badge/bluesky-@laylinedigital.com-0285FF" alt="Bluesky" /></a>
  <a href="https://pennant-social.laylinedigital.com/@pennant"><img src="https://img.shields.io/badge/fediverse-@pennant-563acc" alt="Mastodon" /></a>
</p>

---

# Pennant Hoist

A local-first quad-protocol desktop and web command deck for broadcasting across Bluesky, Mastodon, Nostr, and Matrix at the same time.

Author: Alan Woodyard

## Features
- **Quad-Protocol Dispatch:** Concurrent publishing and media staging for Bluesky, Mastodon, Nostr, and Matrix rooms.
- **Loopback Isolation:** Credential store and HTTP dispatch daemon bound to `127.0.0.1:7420`.
- **Media Airlock:** Client-side SHA-256 hashing and background pre-staging directly to native protocol hosts: PDS, Mastodon, Blossom, and Matrix MXC.
- **SQLite WAL Outbox:** Embedded `better-sqlite3` WAL queue and delivery ledger with T-10m pre-staging and automated retry backoff.
- **2D Virtualized Operations Deck:** Multi-column Svelte and Tauri v2 command deck with per-protocol composer constraints.

## Fleet command

`stax-command` can create drafts, queue a future send, or blast all four protocols without pasting text into the deck. The CLI and the loopback API return one JSON status object. Add `--dry-run` or `"dryRun": true` to validate the payload and skip the queue write.

```bash
pennant draft --profile stax --message "Draft copy" --targets bluesky,mastodon,nostr,matrix
pennant schedule --profile stax --message "Queued copy" --at 2026-12-03T18:00:00.000Z
pennant blast --profile stax --message "Send now" --dry-run
```

HTTP on `127.0.0.1:7420`:

- `POST /api/fleet/draft`
- `POST /api/fleet/schedule`
- `POST /api/fleet/blast`
- `GET /api/fleet/status`

`GET /status` lists `quadProtocols` and these routes. Targets accept `bluesky`, `atproto`, `mastodon`, `activitypub`, `nostr`, and `matrix`.

## Documentation
- **[Quickstart Guide](docs/Quickstart.md):** Desktop installer targets and running from source with `npm run dev`.
- **[Protocol Setup & Key Configuration](docs/Protocols.md):** Credentials for Bluesky app passwords, Mastodon OAuth tokens, Nostr `nsec1` or NIP-46 bunker URIs, and Matrix homeserver, room ID, and access token.
- **[Media Airlock & Storage Engine](docs/Airlock-and-Storage.md):** Client-side SHA-256 pre-staging, direct PDS, Blossom, and MXC dispatch, and SQLite WAL queues.
- **[Troubleshooting & FAQ](docs/Troubleshooting.md):** Local storage, relay retries, and configuration backups.

## Architecture
- **Local-First Runtime:** Dispatch daemon binds strictly to `127.0.0.1:7420`. An optional Tauri v2 desktop shell can sit in front of it.
- **Local Key Custody:** Private signing keys, app passwords, and bearer tokens stay in local memory. SessionVault and SignerEnclave keep NIP-01 and BIP-340 signing on the workstation and zeroize buffers after use.
- **SQLite WAL Durability:** Scheduled dispatches and ledger records persist in a local SQLite WAL database, in `broadcast_queue` and `broadcast_ledger`, without a remote database.
- **Adaptive Constraints:** Real-time grapheme, character, and HTML checks. Bluesky allows 300 graphemes, Mastodon 500 characters, Nostr 1000 characters, and Matrix 4000 characters.

## Broadcast script

`Publish-FleetBroadcast.ps1` can post one message to Mastodon, Bluesky, Nostr, and Matrix. Author: Alan Woodyard.

Pass `-DryRun` to print the prepared payload and skip every network post. Do not run the script without `-DryRun` unless you intend to publish.

- `-Account` selects the credential prefix in `.env.broadcaster`. Default: `pennant`.
- `-Message` is the post text. Required.
- `-Url` appends a link when the message does not already contain it.
- `-ImagePath` attaches a local image on Mastodon.
- `-ScheduledAt` sets a Mastodon schedule time.
- `-Targets` accepts `mastodon`, `bluesky`, `nostr`, and `matrix`. The default list is mastodon, bluesky, and nostr.

## Pricing Readiness
Baseline local posting and self-hosted installs stay free on your workstation. Optional hosted relay and multi-seat plans are Studio ($5/mo or $49/yr) and Agency ($15/mo or $149/yr, 5 seats).

## License
Open Core licensed under the MIT License.
