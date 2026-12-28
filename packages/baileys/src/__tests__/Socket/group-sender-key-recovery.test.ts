import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import type { proto } from 'protococktail'
import type { BaileysEventMap, GroupMetadata } from '../../Types'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren } from '../../WABinary'
import type { USyncQuery } from '../../WAUSync'

const ME = '11111:1@s.whatsapp.net'
const ME_LID = '91111:1@lid'
const GROUP = '120363000000000000@g.us'
const OTHER_GROUP = '120363000000000001@g.us'
const PEER_LID = '92222@lid'
const PEER_PN = '22222@s.whatsapp.net'
const THIRD_LID = '93333@lid'

/** devices WhatsApp reports per user (USync), by user JID */
const deviceIds: Record<string, number[]> = {
	'91111@lid': [0, 1],
	[PEER_LID]: [0, 3],
	[PEER_PN]: [0, 3],
	[THIRD_LID]: [0]
}
/** what every device of the group hashes to, our own sending device included */
const GROUP_DEVICES = ['91111@lid', '92222@lid', '92222:3@lid', '93333@lid'].sort()

/** the peer's PN device JID as its LID device JID */
const toPeerLid = (pn: string) => pn.replace('22222', '92222').replace('s.whatsapp.net', 'lid')

const keyStore: Record<string, Record<string, unknown>> = {}
const keys = {
	get: async (type: string, ids: string[]) =>
		Object.fromEntries(ids.filter(id => keyStore[type]?.[id] !== undefined).map(id => [id, keyStore[type]![id]])),
	set: async (data: Record<string, Record<string, unknown>>) => {
		for (const [type, entries] of Object.entries(data)) {
			const bucket = (keyStore[type] ??= {})
			for (const [id, value] of Object.entries(entries)) {
				if (value === null || value === undefined) delete bucket[id]
				else bucket[id] = value
			}
		}
	},
	transaction: jest.fn(<T>(...[work]: [work: () => Promise<T>, key: string]) => work())
}

const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const groupMetadata = jest.fn<(jid: string) => Promise<Partial<GroupMetadata>>>()
const groupFetchAllParticipating = jest.fn<(emitUpdate?: boolean) => Promise<Record<string, unknown>>>()
const executeUSyncQuery = jest.fn(async (query: USyncQuery) => ({
	list: query.users.map(user => ({
		id: user.id!,
		devices: { deviceList: (deviceIds[user.id!] || []).map(id => ({ id, keyIndex: id ? 1 : 0 })) }
	})),
	sideList: []
}))
/** every pre-key fetch gets an empty list: no session is injected, the request is what the tests read */
const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>(async () => ({
	tag: 'iq',
	attrs: {},
	content: [{ tag: 'list', attrs: {}, content: [] }]
}))
const ev = Object.assign(new EventEmitter(), {
	createBufferedFunction: <T>(fn: T) => fn,
	buffer: () => {},
	flush: () => {}
})
const unexpectedErrors: unknown[] = []
const endHandlers: (() => void)[] = []

jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		authState: { creds: { me: { id: ME, lid: ME_LID } }, keys },
		groupMetadata,
		groupFetchAllParticipating,
		executeUSyncQuery,
		query,
		signalRepository: {
			lidMapping: {
				getLIDForPN: async (pn: string) => (pn === PEER_PN ? PEER_LID : null),
				getPNForLID: async (lid: string) => (lid === PEER_LID ? PEER_PN : null),
				getLIDsForPNs: async (pns: string[]) =>
					pns.filter(pn => pn.startsWith('22222')).map(pn => ({ pn, lid: toPeerLid(pn) })),
				storeLIDPNMappings: async () => {}
			},
			jidToSignalProtocolAddress: (jid: string) => jid,
			getSessionInfo: async () => undefined,
			injectE2ESession: async () => {},
			hasSenderKey: async () => true,
			validateSession: async () => ({ exists: true }),
			encryptMessage: async ({ data }: { data: Uint8Array }) => ({ type: 'msg', ciphertext: data }),
			encryptGroupMessage: async ({ data }: { data: Uint8Array }) => ({
				ciphertext: data,
				senderKeyDistributionMessage: Buffer.from('skdm')
			})
		},
		serverProps: {},
		ev,
		// open, so offline notifications are processed
		ws: Object.assign(new EventEmitter(), { isOpen: true }),
		registerSocketEndHandler: (handler: () => void) => endHandlers.push(handler),
		registerConnectionEndHandler: () => {},
		sendNode,
		receiptMutex: { mutex: async (_key: string, task: () => Promise<unknown>) => task() },
		notificationMutex: { mutex: <T>(fn: () => Promise<T>) => fn() },
		onUnexpectedError: (err: unknown) => unexpectedErrors.push(err),
		messageSecretStore: { remember: jest.fn(), get: async () => undefined, forget: jest.fn() },
		learnUsernames: () => {}
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')
const { groupParticipantHash } = await import('../../Utils/participant-hash')
const { WAMessageStatus } = await import('../../Types')

const roster = (id: string): Partial<GroupMetadata> => ({
	id,
	addressingMode: 'lid' as GroupMetadata['addressingMode'],
	participants: [{ id: '91111@lid', admin: 'admin' }, { id: PEER_LID, phoneNumber: PEER_PN }, { id: THIRD_LID }]
})

const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms))
const waitFor = async (check: () => boolean) => {
	for (let waited = 0; !check() && waited < 5_000; waited += 10) {
		await tick(10)
	}
}

const groupSends = () => sendNode.mock.calls.map(([node]) => node).filter(node => node.tag === 'message')
const skdmRecipients = (node: BinaryNode) =>
	getBinaryNodeChildren(getBinaryNodeChild(node, 'participants'), 'to')
		.map(to => to.attrs.jid!)
		.sort()
const senderKeyMemory = (group: string) => keyStore['sender-key-memory']?.[group] as Record<string, boolean> | undefined

describe('group sender-key recovery', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>
	const stored = new Map<string, proto.IMessage>()

	const ack = (id: string, attrs: Record<string, string> = {}) =>
		sock.ws.emit('CB:ack,class:message', { tag: 'ack', attrs: { from: GROUP, id, class: 'message', ...attrs } })

	const sendToGroup = async (text: string) => {
		const sent = await sock.sendMessage(GROUP, { text })
		stored.set(sent!.key.id!, sent!.message!)
		return sent!.key.id!
	}

	beforeEach(() => {
		for (const type of Object.keys(keyStore)) delete keyStore[type]
		stored.clear()
		unexpectedErrors.length = 0
		ev.removeAllListeners()
		sendNode.mockResolvedValue(undefined)
		groupMetadata.mockImplementation(async jid => roster(jid))
		groupFetchAllParticipating.mockImplementation(async () => ({ [GROUP]: {}, [OTHER_GROUP]: {} }))
		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' }),
			getMessage: async key => stored.get(key.id!)
		})
	})

	afterEach(() => {
		// stops the cache timers of this socket
		for (const handler of endHandlers.splice(0)) handler()
		// clear, not reset: the shared mock implementations above must survive
		jest.clearAllMocks()
	})

	describe('participant hash', () => {
		it('sends phash on a group message and remembers it for the ack', async () => {
			const id = await sendToGroup('hello')

			const [node] = groupSends()
			const expected = groupParticipantHash(GROUP_DEVICES, ME_LID)
			expect(node!.attrs).toMatchObject({ to: GROUP, id, phash: expected })
			expect(sock.getSentGroupParticipantHash(GROUP, id)).toBe(expected)
			expect(sock.getSentGroupParticipantHash(GROUP, 'UNKNOWN')).toBeUndefined()
			// our own sending device is hashed, but it gets no sender key from itself
			expect(skdmRecipients(node!)).toEqual(GROUP_DEVICES)
		})

		it('does nothing when the ack carries the hash we sent', async () => {
			const id = await sendToGroup('hello')
			const usyncCalls = executeUSyncQuery.mock.calls.length

			ack(id, { phash: sock.getSentGroupParticipantHash(GROUP, id)! })
			await tick()

			expect(groupSends()).toHaveLength(1)
			expect(executeUSyncQuery).toHaveBeenCalledTimes(usyncCalls)
			expect(Object.keys(senderKeyMemory(GROUP)!).sort()).toEqual(GROUP_DEVICES)
			expect(unexpectedErrors).toEqual([])
		})

		it('repairs sender keys and resends once when the ack carries a different hash', async () => {
			const id = await sendToGroup('hello')
			// a device joined after our device list was fetched
			deviceIds[THIRD_LID] = [0, 5]
			try {
				ack(id, { phash: '2:different' })
				await waitFor(() => groupSends().length === 2)

				const [first, resend] = groupSends()
				expect(resend!.attrs.id).toBe(first!.attrs.id)
				// forced sessions for every device, then the sender key goes to all of them again
				const refreshed = query.mock.calls
					.map(([node]) => node)
					.filter(node => node.attrs.xmlns === 'encrypt')
					.flatMap(node => getBinaryNodeChildren(getBinaryNodeChild(node, 'key'), 'user'))
					.filter(user => user.attrs.reason === 'identity')
					.map(user => user.attrs.jid)
				expect(refreshed).toEqual(expect.arrayContaining([...GROUP_DEVICES, '93333:5@lid']))
				expect(skdmRecipients(resend!)).toEqual([...GROUP_DEVICES, '93333:5@lid'].sort())
				expect(resend!.attrs.phash).toBe(groupParticipantHash([...GROUP_DEVICES, '93333:5@lid'], ME_LID))

				// a second mismatch for the same message must not start a loop
				ack(id, { phash: '2:different' })
				await tick(100)
				expect(groupSends()).toHaveLength(2)
				expect(unexpectedErrors).toEqual([])
			} finally {
				deviceIds[THIRD_LID] = [0]
			}
		})

		it('only repairs when no hash was recorded for the message', async () => {
			await sendToGroup('hello')
			expect(senderKeyMemory(GROUP)).toBeDefined()

			ack('SENT_BEFORE_RESTART', { phash: '2:whatever' })
			await waitFor(() => senderKeyMemory(GROUP) === undefined)

			expect(senderKeyMemory(GROUP)).toBeUndefined()
			expect(groupSends()).toHaveLength(1)

			// and only once per message
			await sendToGroup('again')
			ack('SENT_BEFORE_RESTART', { phash: '2:whatever' })
			await tick(100)
			expect(senderKeyMemory(GROUP)).toBeDefined()
		})

		it('still reports an error ack when the repair fails', async () => {
			const id = await sendToGroup('hello')
			const updates: BaileysEventMap['messages.update'][] = []
			ev.on('messages.update', update => updates.push(update))
			groupMetadata.mockRejectedValue(new Error('rate-overlimit'))

			ack(id, { phash: '2:different', error: '500' })
			await waitFor(() => updates.length > 0)

			expect(updates).toEqual([
				[
					{
						key: { remoteJid: GROUP, fromMe: true, id },
						update: { status: WAMessageStatus.ERROR, messageStubParameters: ['500'] }
					}
				]
			])
			expect(groupSends()).toHaveLength(1)
			expect(unexpectedErrors).toEqual([])
		})
	})

	describe('repairGroupSenderKeyDistribution', () => {
		it('refreshes every device session without the device cache and clears the delivery memory', async () => {
			await sendToGroup('hello')
			const usyncCalls = executeUSyncQuery.mock.calls.length

			const result = await sock.repairGroupSenderKeyDistribution(GROUP)

			expect(result).toEqual({ groupJid: GROUP, participantCount: 3, deviceCount: 4, sessionCount: 4 })
			expect(executeUSyncQuery).toHaveBeenCalledTimes(usyncCalls + 1)
			expect(senderKeyMemory(GROUP)).toBeUndefined()
			expect(keys.transaction).toHaveBeenLastCalledWith(expect.any(Function), `sender-key-memory:${GROUP}`)
		})

		it('rejects a non-group JID', async () => {
			await expect(sock.repairGroupSenderKeyDistribution(PEER_LID)).rejects.toMatchObject({
				output: { statusCode: 400 }
			})
		})
	})

	describe('identity change', () => {
		const identityChange = (from: string, id: string, offline?: boolean): BinaryNode => ({
			tag: 'notification',
			attrs: { from, type: 'encrypt', id, t: '1700000000', ...(offline ? { offline: '1' } : {}) },
			content: [{ tag: 'identity', attrs: {}, content: Buffer.from('new-identity') }]
		})

		const nextIdentityChange = () =>
			new Promise<BaileysEventMap['identity-change']>(resolve => ev.once('identity-change', resolve))

		beforeEach(async () => {
			await keys.set({
				'sender-key-memory': {
					[GROUP]: { '92222:0@lid': true, '92222:3@lid': true, '93333:0@lid': true },
					[OTHER_GROUP]: { '22222:0@s.whatsapp.net': true, '93333:0@lid': true }
				}
			})
		})

		it('refreshes all PN and LID devices and drops their sender-key markers in every group', async () => {
			await sock.userDevicesCache.set(PEER_LID, [{ user: '92222', server: 'lid', device: 0 }])
			const event = nextIdentityChange()

			sock.ws.emit('CB:notification', identityChange(PEER_PN, 'n1'))

			expect(await event).toEqual({
				jid: PEER_PN,
				aliases: [PEER_PN, PEER_LID],
				action: 'session_refreshed',
				groupsChecked: 2,
				groupsUpdated: 2,
				deviceEntriesRemoved: 3,
				refreshedSessions: 4
			})
			// the device list comes from WhatsApp, not from the cache
			expect(executeUSyncQuery.mock.calls.at(-1)![0].users.map(user => user.id)).toEqual([PEER_PN, PEER_LID])
			expect(await sock.userDevicesCache.get(PEER_LID)).toHaveLength(2)
			const refreshed = query.mock.calls
				.map(([node]) => node)
				.flatMap(node => getBinaryNodeChildren(getBinaryNodeChild(node, 'key'), 'user'))
				.map(user => `${user.attrs.jid}|${user.attrs.reason}`)
			expect(refreshed).toEqual(expect.arrayContaining(['92222@lid|identity', '92222:3@lid|identity']))
			expect(senderKeyMemory(GROUP)).toEqual({ '93333:0@lid': true })
			expect(senderKeyMemory(OTHER_GROUP)).toEqual({ '93333:0@lid': true })
			// each affected group is written under its own lock
			const lockKeys = keys.transaction.mock.calls.map(([, key]) => key)
			expect(lockKeys).toEqual(
				expect.arrayContaining([`sender-key-memory:${GROUP}`, `sender-key-memory:${OTHER_GROUP}`])
			)
			expect(groupFetchAllParticipating).toHaveBeenCalledTimes(1)
			expect(groupFetchAllParticipating).toHaveBeenCalledWith(false)
			expect(unexpectedErrors).toEqual([])
		})

		it('shares one group list between notifications and skips the refresh while offline', async () => {
			const first = nextIdentityChange()
			sock.ws.emit('CB:notification', identityChange(PEER_PN, 'n1'))
			await first

			const second = nextIdentityChange()
			const usyncCalls = executeUSyncQuery.mock.calls.length
			const sessionFetches = query.mock.calls.length
			sock.ws.emit('CB:notification', identityChange(THIRD_LID, 'n2', true))

			// no session refresh while the offline backlog is delivered; the sender-key markers still go
			expect(await second).toEqual({
				jid: THIRD_LID,
				aliases: [THIRD_LID],
				action: 'skipped_offline',
				groupsChecked: 2,
				groupsUpdated: 2,
				deviceEntriesRemoved: 2,
				refreshedSessions: 0
			})
			expect(executeUSyncQuery).toHaveBeenCalledTimes(usyncCalls)
			expect(query).toHaveBeenCalledTimes(sessionFetches)
			expect(senderKeyMemory(GROUP)).toEqual({})
			expect(senderKeyMemory(OTHER_GROUP)).toEqual({})
			expect(groupFetchAllParticipating).toHaveBeenCalledTimes(1)
		})

		it('emits nothing for a companion device or an encrypt notification without identity', async () => {
			const seen: unknown[] = []
			ev.on('identity-change', event => seen.push(event))

			sock.ws.emit('CB:notification', identityChange('22222:3@s.whatsapp.net', 'n1'))
			sock.ws.emit('CB:notification', {
				tag: 'notification',
				attrs: { from: PEER_PN, type: 'encrypt', id: 'n2', t: '1700000000' },
				content: [{ tag: 'other', attrs: {} }]
			})
			await tick(100)

			expect(seen).toEqual([])
			expect(groupFetchAllParticipating).not.toHaveBeenCalled()
			expect(senderKeyMemory(GROUP)).toEqual({ '92222:0@lid': true, '92222:3@lid': true, '93333:0@lid': true })
		})
	})
})
