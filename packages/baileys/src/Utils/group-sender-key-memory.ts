import type { SignalDataTypeMap, SignalKeyStore } from '../Types'
import { jidNormalizedUser } from '../WABinary'

export type GroupSenderKeyInvalidationResult = {
	groupsChecked: number
	groupsUpdated: number
	deviceEntriesRemoved: number
}

/** runs `work` while holding whatever serializes sender-key-memory writes of one group */
export type GroupSenderKeyMemoryLock = <T>(groupJid: string, work: () => Promise<T>) => Promise<T>

type SenderKeyMemory = SignalDataTypeMap['sender-key-memory']

/** the memory without the device entries of the given identities, or undefined when nothing matches */
const withoutIdentities = (senderKeyMemory: SenderKeyMemory | undefined, identities: Set<string>) => {
	if (!senderKeyMemory) {
		return undefined
	}

	const nextMemory = { ...senderKeyMemory }
	let removed = 0
	for (const deviceJid of Object.keys(nextMemory)) {
		if (identities.has(jidNormalizedUser(deviceJid))) {
			delete nextMemory[deviceJid]
			removed += 1
		}
	}

	return removed ? { nextMemory, removed } : undefined
}

/**
 * Remove stale per-device sender-key delivery markers for an identity from all
 * known groups. The next send to each affected group will include a fresh SKDM.
 *
 * Without `withGroupLock` all groups are read and written in one `get` and one `set`.
 * With it, groups are scanned unlocked first, and each group that holds a matching
 * entry is read again and written while its lock is held, so a send to that group
 * that saves its own delivery markers at the same time is not overwritten.
 */
export const invalidateGroupSenderKeyMemoryForIdentities = async (
	keys: SignalKeyStore,
	groupJids: string[],
	identityJids: string[],
	withGroupLock?: GroupSenderKeyMemoryLock
): Promise<GroupSenderKeyInvalidationResult> => {
	const normalizedIdentities = new Set(identityJids.filter(Boolean).map(jidNormalizedUser))
	const uniqueGroupJids = [...new Set(groupJids.filter(Boolean))]

	if (!uniqueGroupJids.length || !normalizedIdentities.size) {
		return { groupsChecked: uniqueGroupJids.length, groupsUpdated: 0, deviceEntriesRemoved: 0 }
	}

	const storedMemory = await keys.get('sender-key-memory', uniqueGroupJids)
	const updates: Record<string, SenderKeyMemory> = {}
	let deviceEntriesRemoved = 0
	let groupsUpdated = 0

	for (const groupJid of uniqueGroupJids) {
		const scanned = withoutIdentities(storedMemory[groupJid], normalizedIdentities)
		if (!scanned) {
			continue
		}

		if (!withGroupLock) {
			updates[groupJid] = scanned.nextMemory
			deviceEntriesRemoved += scanned.removed
			groupsUpdated += 1
			continue
		}

		await withGroupLock(groupJid, async () => {
			const { [groupJid]: current } = await keys.get('sender-key-memory', [groupJid])
			const fresh = withoutIdentities(current, normalizedIdentities)
			if (fresh) {
				await keys.set({ 'sender-key-memory': { [groupJid]: fresh.nextMemory } })
				deviceEntriesRemoved += fresh.removed
				groupsUpdated += 1
			}
		})
	}

	if (Object.keys(updates).length) {
		await keys.set({ 'sender-key-memory': updates })
	}

	return {
		groupsChecked: uniqueGroupJids.length,
		groupsUpdated,
		deviceEntriesRemoved
	}
}
