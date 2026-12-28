import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalDataTypeMap, SignalKeyStore } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects, hands every outgoing frame to `onSend` */
class FakeSocketClient extends AbstractSocketClient {
	onSend?: (frame: Uint8Array) => void
	get isOpen() {
		return true
	}
	get isClosed() {
		return false
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.onSend?.(typeof data === 'string' ? Buffer.from(data) : Uint8Array.from(data))
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { Curve, generateSignalPubKey } = await import('../../Utils/crypto')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren } = await import('../../WABinary')

const ME_PN = '5511999999999:4@s.whatsapp.net'
const ME_LID = '123456789012345:4@lid'
const CONTACT_PN = '5511888888888@s.whatsapp.net'
const CONTACT_LID = '222222222222222@lid'

/** The Noise handshake never runs, so a frame is [intro on the first frame][3-byte length][node] */
const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode | undefined> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}
}

const makeMemoryKeys = (): SignalKeyStore => {
	const data: Record<string, Record<string, unknown>> = {}
	return {
		get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
			const out: { [id: string]: SignalDataTypeMap[T] } = {}
			for (const id of ids) {
				const value = data[type]?.[id]
				if (value !== undefined) out[id] = value as SignalDataTypeMap[T]
			}

			return out
		},
		set: async values => {
			for (const [type, entries] of Object.entries(values)) {
				data[type] ||= {}
				for (const [id, value] of Object.entries(entries || {})) {
					if (value === null) delete data[type][id]
					else data[type][id] = value
				}
			}
		}
	}
}


const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** A phone refuses our message twice, without a key bundle; the session with it is stored under its LID */
const refuseTwice = async (from: string) => {
	const fetched: string[] = []
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
	const keys = makeMemoryKeys()
	const user = jidUser(CONTACT_PN)
	const lidUser = jidUser(CONTACT_LID)
	await keys.set({ 'lid-mapping': { [user]: lidUser, [`${lidUser}_reverse`]: user } })
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		auth: { creds, keys },
		getMessage: async () => ({ conversation: 'hello' })
	})
	const ws = sock.ws as unknown as FakeSocketClient
	ws.onSend = frame => {
		void decodeSentFrame(frame).then(node => {
			if (node?.tag !== 'iq' || node.attrs.xmlns !== 'encrypt') return
			for (const target of getBinaryNodeChildren(getBinaryNodeChild(node, 'key'), 'user')) {
				fetched.push(target.attrs.jid!)
			}
		})
	}

	try {
		const identity = Curve.generateKeyPair()
		const signed = Curve.generateKeyPair()
		const publicKey = generateSignalPubKey(signed.public)
		await sock.signalRepository.injectE2ESession({
			jid: from,
			session: {
				registrationId: 1,
				identityKey: generateSignalPubKey(identity.public),
				signedPreKey: { keyId: 1, publicKey, signature: Curve.sign(identity.private, publicKey) }
			}
		})
		expect(await sock.signalRepository.validateSession(from)).toEqual({ exists: true })

		for (const count of ['1', '2']) {
			ws.emit('CB:receipt', {
				tag: 'receipt',
				attrs: { id: 'WD1', from, type: 'retry', t: '1' },
				content: [{ tag: 'retry', attrs: { count, id: 'WD1', t: '1', v: '1' } }]
			} satisfies BinaryNode)
			await delay(300)
		}

		return fetched
	} finally {
		await sock.end(undefined)
	}
}

const jidUser = (jid: string) => jid.split('@')[0]!

describe('a phone that keeps refusing our session', () => {
	it.each([
		['its phone number', CONTACT_PN],
		['its LID', CONTACT_LID]
	])('gets new keys when it asks from %s', async (_, from) => {
		expect(await refuseTwice(from)).toEqual([CONTACT_LID])
	})
})
