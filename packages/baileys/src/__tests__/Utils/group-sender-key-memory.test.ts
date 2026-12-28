import { jest } from '@jest/globals'
import type { SignalDataTypeMap, SignalKeyStore } from '../../Types'
import { invalidateGroupSenderKeyMemoryForIdentities } from '../../Utils/group-sender-key-memory'

describe('invalidateGroupSenderKeyMemoryForIdentities', () => {
	it('removes PN and LID device entries only for the changed identity', async () => {
		const set = jest.fn<SignalKeyStore['set']>()
		const senderKeyMemory = {
			'group-1@g.us': {
				'5511999999999:0@s.whatsapp.net': true,
				'5511999999999:4@s.whatsapp.net': true,
				'777777777777777:0@lid': true,
				'5511888888888:0@s.whatsapp.net': true
			},
			'group-2@g.us': {
				'777777777777777:2@lid': true,
				'5511777777777:0@s.whatsapp.net': true
			}
		}
		const get: SignalKeyStore['get'] = async <T extends keyof SignalDataTypeMap>() =>
			senderKeyMemory as unknown as Record<string, SignalDataTypeMap[T]>
		const keys: SignalKeyStore = {
			get,
			set
		}

		const result = await invalidateGroupSenderKeyMemoryForIdentities(
			keys,
			['group-1@g.us', 'group-2@g.us'],
			['5511999999999@s.whatsapp.net', '777777777777777@lid']
		)

		expect(result).toEqual({ groupsChecked: 2, groupsUpdated: 2, deviceEntriesRemoved: 4 })
		expect(set).toHaveBeenCalledWith({
			'sender-key-memory': {
				'group-1@g.us': { '5511888888888:0@s.whatsapp.net': true },
				'group-2@g.us': { '5511777777777:0@s.whatsapp.net': true }
			}
		})
	})

	it('does not write when no stored device entry matches', async () => {
		const set = jest.fn<SignalKeyStore['set']>()
		const senderKeyMemory = {
			'group-1@g.us': { '5511888888888:0@s.whatsapp.net': true }
		}
		const get: SignalKeyStore['get'] = async <T extends keyof SignalDataTypeMap>() =>
			senderKeyMemory as unknown as Record<string, SignalDataTypeMap[T]>
		const keys: SignalKeyStore = {
			get,
			set
		}

		const result = await invalidateGroupSenderKeyMemoryForIdentities(
			keys,
			['group-1@g.us'],
			['5511999999999@s.whatsapp.net']
		)

		expect(result).toEqual({ groupsChecked: 1, groupsUpdated: 0, deviceEntriesRemoved: 0 })
		expect(set).not.toHaveBeenCalled()
	})

	it('with a group lock, reads each affected group again and writes it while the lock is held', async () => {
		const senderKeyMemory: Record<string, Record<string, boolean>> = {
			'group-1@g.us': { '777777777777777:0@lid': true, '5511888888888:0@s.whatsapp.net': true },
			'group-2@g.us': { '5511777777777:0@s.whatsapp.net': true },
			'group-3@g.us': { '777777777777777:2@lid': true }
		}
		const events: string[] = []
		const get: SignalKeyStore['get'] = async <T extends keyof SignalDataTypeMap>(_: T, ids: string[]) => {
			events.push(`get:${ids.join(',')}`)
			return Object.fromEntries(
				ids.filter(id => senderKeyMemory[id]).map(id => [id, { ...senderKeyMemory[id] }])
			) as unknown as Record<string, SignalDataTypeMap[T]>
		}

		const set = jest.fn<SignalKeyStore['set']>(async data => {
			for (const [groupJid, memory] of Object.entries(data['sender-key-memory'] ?? {})) {
				events.push(`set:${groupJid}`)
				senderKeyMemory[groupJid] = memory as Record<string, boolean>
			}
		})
		const locked: string[] = []
		const withGroupLock = async <T>(groupJid: string, work: () => Promise<T>) => {
			events.push(`lock:${groupJid}`)
			locked.push(groupJid)
			// a send that finished while we waited for the lock saved a new device marker
			if (groupJid === 'group-1@g.us') {
				senderKeyMemory[groupJid] = { ...senderKeyMemory[groupJid], '5511666666666:0@s.whatsapp.net': true }
			}

			// the changed identity got the sender key again in the meantime: nothing left to remove
			if (groupJid === 'group-3@g.us') {
				senderKeyMemory[groupJid] = {}
			}

			try {
				return await work()
			} finally {
				events.push(`unlock:${groupJid}`)
			}
		}

		const result = await invalidateGroupSenderKeyMemoryForIdentities(
			{ get, set },
			['group-1@g.us', 'group-2@g.us', 'group-3@g.us'],
			['777777777777777@lid'],
			withGroupLock
		)

		expect(locked).toEqual(['group-1@g.us', 'group-3@g.us'])
		expect(result).toEqual({ groupsChecked: 3, groupsUpdated: 1, deviceEntriesRemoved: 1 })
		expect(senderKeyMemory['group-1@g.us']).toEqual({
			'5511888888888:0@s.whatsapp.net': true,
			'5511666666666:0@s.whatsapp.net': true
		})
		expect(set).toHaveBeenCalledTimes(1)
		expect(events).toEqual([
			'get:group-1@g.us,group-2@g.us,group-3@g.us',
			'lock:group-1@g.us',
			'get:group-1@g.us',
			'set:group-1@g.us',
			'unlock:group-1@g.us',
			'lock:group-3@g.us',
			'get:group-3@g.us',
			'unlock:group-3@g.us'
		])
	})
})
