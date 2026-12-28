# we:Digital Baileys compatibility fork

This branch (`wdgtl/7.3.1`) is a narrow production compatibility fork of upstream tag
`v7.3.1` (commit `0a8550e566`). The previous fork branch was `wdgtl/rc14` on top of
`v7.0.0-rc14` (last version `7.0.0-rc14-wdgtl.7`).

It exists to prevent group messages from remaining at `Waiting for this message`
after a participant changes phones, Signal identity, PN/LID mapping, or device list,
and to tell the consumer (`we-digital/wdgtl-evo-api`) about it.

The package lives in `packages/baileys` (pnpm monorepo). Its version is `7.3.1-wdgtl.N`.

## What upstream 7.3.1 covers (dropped from the fork)

These were fork patches on rc14 and are not carried any more:

- Our own sending device is left out of the group fan-out (`messages-send.ts`, the
  `senderDevice` / `isOwnDevice` filter after `getUSyncDevices`).
- libsignal no longer dumps session objects to the console: `libsignal` is the workspace
  package `packages/libsignal` (7.0.1), not the npm `libsignal@6.0.0` we patched.
- `whatsapp-rust-bridge` is gone; the WASM core is `baileys-core` (`packages/core`), which
  ships both `import` and `require` builds.
- Offline stanzas are requested batch after batch (`offline_batch` in `socket.ts`).
- An ignored chat gets a plain ack instead of a NACK, and `<status>` stanzas have a
  `CB:status` handler that acks them (`messages-recv.ts`).
- Message-secret add-ons (encrypted edits, reactions, poll votes, event responses,
  comments) are decrypted on receive, with the message-secret key store
  (`Utils/message-addon.ts`, `Utils/message-secret-store.ts`).
- The pairing QR follows `companion_reg_refresh` (`socket.ts`).
- LID migration sync (`LID_MIGRATION_MAPPING_SYNC`) is ignored by upstream, as WhatsApp Web
  does, so the fork's handling of it (and of its `0` entries) is not ported.
- Identity-change basics stay upstream's: `Utils/identity-change-handler.ts` with per-JID
  debounce, in-flight guard, companion/self/offline/no-session skips and tctoken reissue.
- `forgetGroupSenderKey` / `resetGroupSenderKeyMemory` and the per-group relay lock
  (`groupRelayMutex` + `keys.transaction(..., 'sender-key-memory:<jid>')`).
- The rc14-wdgtl.8 fixes for "Waiting for this message" (2026-12-28) are all upstream:
  `getUSyncDevices` forces new keys only for newly mapped LIDs (d89b37a934, #2901); a retry is
  encrypted once and goes only to the device that asked (#3082, 9cb5a16c60); `deleteSession`
  drops a session at its wire address, so a phone number resolves to its LID; one retry receipt
  counts once. The `decryptWithSessions` wrapper is not needed: libsignal 7 decrypts on a
  snapshot in the core and commits only what a successful decrypt changed. The rc14 check for a
  session damaged before that fix is not ported; such a session recovers through a retry.

## Local behavior (still ours)

Identity change (`Socket/messages-recv.ts`, `processIdentityChangeNotification`):

- The notification still goes through upstream `handleIdentityChange`; all its skips are
  kept. The `assertSessions` passed to it is widened: it resolves both PN and LID aliases
  of the peer, drops their entries from the user-device cache, enumerates the devices
  again through USync (no cache) and force-refreshes every device session
  (`reason=identity`), not only the notifying JID.
- After `session_refreshed`, `session_refresh_failed`, `skipped_offline` or
  `skipped_no_session`, the peer's device entries are removed from `sender-key-memory` of
  every participating group, so each group sends its Sender Key Distribution Message to
  those devices on its next send. Upstream leaves this to the peer's retry receipts.
  Each affected group is read again and written under upstream's group lock
  (`invalidateGroupSenderKeysForIdentities` in `messages-send.ts`), so a send to the same
  group that saves its own markers at the same time is not overwritten.
- The scan reads the participating group IDs with `groupFetchAllParticipating(false)`,
  which does not emit `groups.update` (consumers would otherwise request metadata for
  every group and hit WhatsApp rate limits on reconnect). The ID list is shared for
  60 seconds, so a burst of identity changes costs one query.
- The socket emits `identity-change` with `{ jid, aliases, action, groupsChecked,
  groupsUpdated, deviceEntriesRemoved, refreshedSessions }`.

Group sender-key repair (`Socket/messages-send.ts`):

- `repairGroupSenderKeyDistribution(groupJid)`: fresh group metadata, uncached USync
  device enumeration, forced pairwise session refresh for every non-hosted device, then
  reset of the group's sender-key delivery memory (under the group lock). Returns
  `{ groupJid, participantCount, deviceCount, sessionCount }`. Do not call it from inside
  a send to the same group: it waits for that group's relay lock.

Participant hash (`Utils/generics.ts`, `Utils/participant-hash.ts`):

- Group sends carry `phash`, like whatsmeow: sha256 over the sorted
  `user.0:device@server` addresses of every participant device, our own sending device
  included and hosted devices excluded, first 6 bytes, unpadded base64 (`2:` + 8 chars).
  Upstream sends no group `phash` and its `generateParticipantHashV2` cuts the base64
  string to 6 characters. Checked on 2026-11-12 against a live group (on rc14): the
  computed value equals the server's, and with it on the stanza the ack has no `phash`.
- The hash sent with each group message is kept for 10 minutes
  (`getSentGroupParticipantHash`). An ack `phash` that differs from it triggers at most
  one repair and one resend per message in a 10-minute window. Upstream still has this
  resend commented out; the bound prevents the loop it warns about. An ack `phash` for a
  message without a recorded hash (sent before a restart) only repairs.
- A failed repair is logged and does not swallow the error-ack `messages.update`
  (status ERROR) that consumers forward to Chatwoot.

LID mappings:

- Pairs learned from history sync and from message alt JIDs are emitted as
  `lid-mapping.update` right after they are stored (upstream stores these silently and
  only emits for app-state contact and chat actions). Emitted JIDs are user-level; a pair with a
  missing or `0` side is skipped (`Utils/lid-mapping-events.ts`).
- `LIDMappingStore.mappingCache` is bounded (`max: 10000`) and runs without
  `ttlAutopurge` timers. It mirrors persisted keys, so eviction is only a cache miss.
  The rc14 fork also bounded `migratedSessionCache`; 7.3.1 has no such cache.
  `makeCacheableSignalKeyStore` is left exactly as upstream has it.

## Verification

Run before changing or rebasing this branch, from the repository root, Node 24:

```sh
corepack pnpm install --frozen-lockfile   # root postinstall fetches the prebuilt baileys-core dist
corepack pnpm --filter libsignal build
corepack pnpm --filter baileys lint       # tsc + eslint
corepack pnpm --filter baileys test
corepack pnpm --filter baileys build
```

The Rust core is not rebuilt: `packages/core/scripts/fetch-prebuilt.mjs` downloads
`baileys-core@0.6.1` from npm and checks it against `packages/core/dist.sha256`.

Fork tests: `src/__tests__/Socket/group-sender-key-recovery.test.ts`,
`src/__tests__/Socket/groups-fetch-all-participating.test.ts`,
`src/__tests__/Utils/group-sender-key-memory.test.ts`,
`src/__tests__/Utils/participant-hash.test.ts`,
`src/__tests__/Utils/lid-mapping-events.test.ts`.

To make the tarball a consumer pins:

```sh
cd packages/baileys && corepack pnpm pack --pack-destination <dir>
```

`pnpm pack` rewrites the `workspace:^` ranges of `protococktail`, `baileys-core` and
`libsignal` to the versions of this checkout; check the packed `package.json` has no
`workspace:` left. Those three come from the npm registry at install time.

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
a production build. It uses these fork-only parts: `repairGroupSenderKeyDistribution`,
the `identity-change` event, `groupFetchAllParticipating(false)`, `lid-mapping.update`
for history and alt-JID pairs, `groupParticipantHash`, and the bounded LID cache.
