# Connecting Protocols

## 1. Bluesky (ATProto)
1. In Bluesky, go to Settings -> Privacy and Security -> App Passwords.
2. Create an App Password labeled Pennant.
3. In Pennant Hoist, click Config -> Connect Account -> ATProto and paste your password.

## 2. Mastodon (ActivityPub)
1. On your instance, go to Preferences -> Development -> New Application.
2. Grant read/write scopes, submit, and copy your Access Token.
3. In Pennant Hoist, select ActivityPub and paste your token.

## 3. Nostr
1. In the composer, toggle NOSTR to arm it.
2. Paste your nsec1 private key or 32-byte hex key.
3. Notes sign locally in the memory enclave and publish to relays.

## 4. Matrix
1. On your homeserver, create an access token for the account that should post.
2. Set `MATRIX_HOMESERVER`, `MATRIX_ROOM_ID`, and `MATRIX_TOKEN` for the profile.
3. Pennant sends `m.room.message` to that room with the bearer token. The token stays in local memory.