# we:Digital Baileys compatibility fork

This branch is a narrow production compatibility fork of upstream tag `v7.0.0-rc14`
(previously `wdgtl-v7.0.0-rc.9.4` on top of `v7.0.0-rc.9`).
It exists to prevent group messages from remaining at `Waiting for this message`
after a participant changes phones, Signal identity, PN/LID mapping, or device list.

## What upstream rc14 already covers

- Identity-change handling lives in `src/Utils/identity-change-handler.ts`:
  per-JID debounce, companion-device skip, self-primary skip, no-session skip,
  offline-notification skip, and an `onBeforeSessionRefresh` hook that reissues
  tctokens before the forced session refresh (`reason=identity`).
- `lid-mapping.update` is emitted for app-state `contactAction` and
  `pnForLidChatAction` mutations and for linked-profile notifications.
  History sync returns `lidPnMappings` in `messaging-history.set` and stores them.
- `libsignal` moved to the npm package `libsignal@6.0.0`.

## Local behavior (still ours)

- Identity change is still routed through upstream `handleIdentityChange`; its
  skips (debounce, companion, self, offline, no session) and tctoken reissue are kept.
  The `assertSessions` passed to it is widened: it resolves both PN and LID aliases,
  bypasses the user-device cache, enumerates the devices again through USync and
  force-refreshes every device session (`reason=identity`), not only the notifying JID.
- After `session_refreshed`, `session_refresh_failed`, `skipped_offline` or
  `skipped_no_session`, matching `sender-key-memory` entries are removed from every
  participating group, so each group redistributes its own Sender Key Distribution
  Message on its next send. Upstream still does not do this.
- The identity scan reads participating group IDs with
  `groupFetchAllParticipating(false)`, which does not emit `groups.update`; this
  prevents consumers from issuing a metadata request for every group and hitting
  WhatsApp rate limits during reconnect. The group ID list is shared for 60 seconds
  so offline identity-change bursts cost one query.
- The socket emits an `identity-change` event with the handler `action` and recovery
  counters for operations.
- `repairGroupSenderKeyDistribution(groupJid)` performs an explicit full repair:
  fresh group metadata, uncached USync device enumeration, forced pairwise session
  refresh, and reset of the target group's sender-key delivery memory.
- Group sends carry a `phash` attribute, like whatsmeow: sha256 over the sorted
  `user.0:device@server` addresses of every participant device, our own sending device
  included and hosted devices excluded, first 6 bytes, unpadded base64 (`2:` + 8 chars).
  Upstream sent no group phash and cut the base64 string to 6 chars, so the server
  answered every group ack with its own phash and the recovery below ran on every send.
  Checked on 2026-11-12 against a live group: the computed value equals the server's,
  and with it on the stanza the ack comes back without `phash`.
- An ack `phash` that differs from the hash we sent triggers at most one full repair and
  resend per message during a 10-minute window. Upstream still has this resend commented
  out; the bound prevents the loop it warns about. An ack `phash` for a message without a
  recorded hash (sent before a restart) only repairs, so the next send redistributes the
  sender key; missed devices recover through retry receipts.
- The group fan-out skips our exact sending device, as the 1:1 path already did
  (`extractDeviceJids` compares the full `me.lid` JID with a bare user, so it never
  filtered our own LID device). The device still counts in the `phash`.
- libsignal 6.0.0 still dumps whole SessionEntry objects (key material) via
  `console.info`/`console.warn` in `openSession`, `closeSession` and
  `removeOldSessions`. Baileys replaces those three methods with the same state
  transitions without logging.
- Newly learned PN/LID pairs are emitted as `lid-mapping.update` right after they are
  stored from history sync, LID migration sync, and message alt JIDs (upstream stores
  these silently). Emitted JIDs are user-level (device suffix stripped). LID migration
  sync skips entries whose LID or PN is missing or `0` instead of storing `0@lid`.
- The two Signal LRU caches (`LIDMappingStore.mappingCache`, `migratedSessionCache`)
  are bounded (`max: 10000`) and run without `ttlAutopurge` timers. Both hold data
  derived from persistent keys, so eviction is only a cache miss. Until rc.9.4 this was
  a hash-checked postinstall patch in `wdgtl-evo-api`; it now lives here.
- A failed participant-hash repair is logged and no longer swallows the error-ack
  `messages.update` (status ERROR) that consumers forward to Chatwoot.
- `whatsapp-rust-bridge` is pinned to 0.5.5: 0.5.4 exports only the ESM `import`
  condition, so CommonJS consumers such as `wdgtl-evo-api` fail at `require` time.
- Offline stanzas are requested batch after batch. After `offline_preview` the server sends
  only as many offline stanzas as the client asks for with `offline_batch`, and nothing live
  until the backlog is delivered (`<ib><offline/>`). Upstream asks once for 100, so a session
  with a bigger backlog got ~100 stanzas (~45 messages plus receipts) per connection and fell
  further behind: on 2026-11-12 instance p-yuli was ~24 hours behind and received no live
  messages at all. `makeOfflineBatchPacer` asks for the next 100 once the previous batch is
  handled, or after a 3 s idle gap, stops at `<ib><offline/>`, on close, once the preview
  `count` has arrived, or after 3 requests that brought nothing.
- An ignored `status@broadcast` message (`shouldIgnoreJid`) gets a plain ACK, not the
  500 NACK upstream sends for every ignored message. WhatsApp redelivers a NACKed status and,
  about 50 minutes later, closes the stream with `<stream:error><ack class="status"/>`.
  On 2026-11-20 this reconnected ~18 of 26 production sessions every 50 minutes, the same
  status ids each time. Other ignored messages keep the NACK (`ignoredStanzaAckError`).
- `<status from="status@broadcast">` stanzas (WhatsApp's status/story delivery, a tag of
  its own, not `<message>`) get a plain ack (`class="status"`) from a `CB:status` handler.
  Upstream has no handler for this tag, so nothing acked them and the server closed the
  stream ~50 minutes later with `<stream:error><ack class="status"/>` (proved 11-20 by an
  EVO stanza trace). Statuses are not decrypted or processed.

## Verification

Run before changing or rebasing this branch:

```sh
corepack yarn install --immutable
corepack yarn test
corepack yarn build
corepack yarn lint
```

The integration acceptance test must use a group with an affected primary mobile
device and a linked device. Re-register or change the primary phone identity, send a
new text and a document, and confirm both devices can decrypt both messages.
Repeat once with the identity change arriving while the socket is offline.

## Upstream tracking and removal

- Root-cause report: https://github.com/WhiskeySockets/Baileys/issues/2704
- Related upstream candidate: https://github.com/WhiskeySockets/Baileys/pull/2711

Do not replace this pinned fork merely because a newer release exists. First identify
the exact upstream commits covering sender-key-memory invalidation on identity change,
PN/LID aliases, uncached device refresh of all alias devices, and bounded
participant-hash recovery. Then run the acceptance test against that candidate.

The production consumer is `we-digital/wdgtl-evo-api`. It pins an immutable release
asset plus lockfile integrity from this fork so branch movement cannot silently alter
a production build.

## Message-secret add-ons (7.0.0-rc14-wdgtl.6)

Ported from upstream `eec783f6db` ("decrypt message secret addons on receive", released
in v7.1.0): `Utils/message-addon.ts`, `Utils/message-secret-crypto.ts` and the
`processMessageAddon` branch of `processMessage`. Encrypted edits
(`secretEncryptedMessage`, MESSAGE_EDIT/EVENT_EDIT/POLL_EDIT) now arrive on
`messages.update` as `editedMessage`; encrypted reactions on `messages.reaction`; poll
votes and event responses on `messages.update`; encrypted comments on `messages.upsert`.
The fork's own `encEventResponseMessage` branch is replaced by the upstream path (same
event shape). Not ported: the message-secret key store (`393b1b18c5`, v7.2.0); parents
are looked up through `getMessage`. The known-answer vectors live in
`src/__tests__/fixtures/message-secret-kat.json` (upstream keeps them in the
whatsapp-rust-bridge package).

## Pairing QR refresh (7.0.0-rc14-wdgtl.7)

Ported from upstream #3020 (released in v7.2.0): before pairing, the server can send
`<notification type="companion_reg_refresh">` to retire the adv secret the QR carries. The
socket now makes a new secret, emits `creds.update`, shows the same ref with it and acks the
notification (the ack used to throw, because `creds.me` is unset before pairing). A paired
session, or a pending pairing code, is left alone.

## Working sessions are kept, resends are readable (7.0.0-rc14-wdgtl.8)

Clients saw "Waiting for this message" (BBC, 2026-12-28). Five changes:

- `getUSyncDevices` forces new keys only for newly mapped LIDs. It used to replace the open session
  with the contact's phone on every device-cache miss (port of upstream d89b37a934, #2901).
- A failed decrypt attempt no longer changes a session (`installLibSignalSessionIsolation`).
  libsignal-node 6 steps the ratchet before it checks the MAC, so an answer on an older session broke
  the open one. The session that decrypts becomes the open one, as in the reference libsignal. An open
  session damaged before it was ever answered counts as missing and gets new keys on the next send; an
  answered one that was damaged recovers when the peer writes, or through a retry.
  Drop this when the fork moves to libsignal 7.
- A retry is encrypted once and sent only to the device that asked, also for a primary phone and for
  our own LID devices (ports of upstream #3082 and 9cb5a16c60). The double encryption was rejected with 479.
- A stale session is dropped under the address it is stored at (`deleteSession` resolves a phone number
  to its LID), so a retry from a phone-number address also ends in new keys.
- One retry receipt counts once against `maxMsgRetryCount`, not twice.
