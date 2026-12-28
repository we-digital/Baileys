import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import type { BinaryNode } from '../../WABinary'

const GROUP = '120363000000000000@g.us'
const ev = Object.assign(new EventEmitter(), { createBufferedFunction: <T>(fn: T) => fn })
const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>(async () => ({
	tag: 'iq',
	attrs: {},
	content: [
		{
			tag: 'groups',
			attrs: {},
			content: [
				{
					tag: 'group',
					attrs: { id: '120363000000000000', subject: 'Team', creation: '1700000000', addressing_mode: 'lid' },
					content: [{ tag: 'participant', attrs: { jid: '92222@lid' } }]
				}
			]
		}
	]
}))

jest.unstable_mockModule('../../Socket/chats', () => ({
	makeChatsSocket: () => ({
		authState: { creds: { me: { id: '11111:1@s.whatsapp.net' } } },
		ev,
		ws: new EventEmitter(),
		query,
		upsertMessage: async () => {},
		learnUsernames: () => {}
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeGroupsSocket } = await import('../../Socket/groups')

describe('groupFetchAllParticipating', () => {
	const groupsUpdate = jest.fn()

	beforeEach(() => {
		groupsUpdate.mockClear()
		ev.removeAllListeners()
		ev.on('groups.update', groupsUpdate)
	})

	const makeSock = () => makeGroupsSocket({ ...DEFAULT_CONNECTION_CONFIG, logger: P({ level: 'silent' }) })

	it('emits groups.update by default', async () => {
		const groups = await makeSock().groupFetchAllParticipating()

		expect(Object.keys(groups)).toEqual([GROUP])
		expect(groupsUpdate).toHaveBeenCalledTimes(1)
		expect(groupsUpdate).toHaveBeenCalledWith([expect.objectContaining({ id: GROUP })])
	})

	it('returns the groups without groups.update when asked not to emit', async () => {
		const groups = await makeSock().groupFetchAllParticipating(false)

		expect(Object.keys(groups)).toEqual([GROUP])
		expect(groupsUpdate).not.toHaveBeenCalled()
	})
})
