import { jest } from '@jest/globals'
import P from 'pino'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalDataTypeMap, SignalKeyStore, SignalKeyStoreWithTransaction } from '../../Types'
import { addTransactionCapability, Curve, generateSignalPubKey, initAuthCreds } from '../../Utils'

const logger = P({ level: 'silent' })

type StoredSession = {
	_sessions: Record<
		string,
		{
			indexInfo: { closed: number; created: number; used: number }
			pendingPreKey?: unknown
			_chains: Record<string, { chainType: number; chainKey: { counter: number }; messageKeys: object }>
		}
	>
}

const makeParty = (jid: string) => {
	const data: Record<string, Record<string, unknown>> = {}
	const store: SignalKeyStore = {
		get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
			const out: { [id: string]: SignalDataTypeMap[T] } = {}
			for (const id of ids) {
				const value = data[type]?.[id]
				if (value !== undefined) out[id] = structuredClone(value) as SignalDataTypeMap[T]
			}

			return out
		},
		set: async values => {
			for (const [type, entries] of Object.entries(values)) {
				data[type] ||= {}
				for (const [id, value] of Object.entries(entries || {})) {
					if (value === null) delete data[type][id]
					else data[type][id] = structuredClone(value)
				}
			}
		}
	}
	const creds = initAuthCreds()
	const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	const repository = makeLibSignalRepository({ creds, keys: keys as SignalKeyStoreWithTransaction }, logger)
	let nextPreKey = 1
	return {
		jid,
		data,
		repository,
		sessions: () => Object.values(data.session || {}) as StoredSession[],
		/** What the server hands out: a fresh one-time prekey on every fetch */
		bundle: async () => {
			const keyId = nextPreKey++
			const pair = Curve.generateKeyPair()
			await keys.set({ 'pre-key': { [keyId]: pair } })
			return {
				registrationId: creds.registrationId,
				identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
				signedPreKey: {
					keyId: creds.signedPreKey.keyId,
					publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
					signature: creds.signedPreKey.signature
				},
				preKey: { keyId, publicKey: generateSignalPubKey(pair.public) }
			}
		}
	}
}

type Party = ReturnType<typeof makeParty>
type Encrypted = { type: 'pkmsg' | 'msg'; ciphertext: Uint8Array }
const encrypt = (from: Party, to: Party, text: string) =>
	from.repository.encryptMessage({ jid: to.jid, data: Buffer.from(text) })
const decrypt = async (at: Party, from: Party, message: Encrypted) =>
	Buffer.from(await at.repository.decryptMessage({ jid: from.jid, ...message })).toString()

/** We and a phone that already talk on one session; then our side replaces that session */
const replacedSession = async () => {
	const us = makeParty('111111111111111@lid')
	const phone = makeParty('222222222222222@lid')
	await us.repository.injectE2ESession({ jid: phone.jid, session: await phone.bundle() })
	expect(await decrypt(phone, us, await encrypt(us, phone, 'one'))).toBe('one')
	expect(await decrypt(us, phone, await encrypt(phone, us, 'two'))).toBe('two')

	await new Promise(resolve => setTimeout(resolve, 5))
	await us.repository.injectE2ESession({ jid: phone.jid, session: await phone.bundle() })
	return { us, phone }
}

const openSessions = (party: Party) =>
	Object.values(party.sessions()[0]!._sessions).filter(session => session.indexInfo.closed === -1)

describe('session isolation on decrypt', () => {
	beforeAll(() => {
		jest.spyOn(console, 'error').mockImplementation(() => {})
		jest.spyOn(console, 'warn').mockImplementation(() => {})
		jest.spyOn(console, 'info').mockImplementation(() => {})
	})
	afterAll(() => {
		jest.restoreAllMocks()
	})

	it('stays readable for a phone that answers on the older session', async () => {
		const { us, phone } = await replacedSession()

		// the phone never saw the new session and writes on the one it has
		expect(await decrypt(us, phone, await encrypt(phone, us, 'three'))).toBe('three')

		// this is the message that ended as "Waiting for this message"
		expect(await decrypt(phone, us, await encrypt(us, phone, 'four'))).toBe('four')
		expect(await decrypt(us, phone, await encrypt(phone, us, 'five'))).toBe('five')
	})

	it('goes back to the session the peer uses and leaves the other one intact', async () => {
		const { us, phone } = await replacedSession()
		await decrypt(us, phone, await encrypt(phone, us, 'three'))

		const open = openSessions(us)
		expect(open).toHaveLength(1)
		expect(open[0]!.pendingPreKey).toBeUndefined()
		const pending = Object.values(us.sessions()[0]!._sessions).filter(session => session.pendingPreKey)
		expect(pending).toHaveLength(1)
		expect(Object.values(pending[0]!._chains).map(chain => chain.chainType)).toEqual([1])
	})

	it('changes nothing when no session matches', async () => {
		const { us, phone } = await replacedSession()
		const stranger = makeParty(phone.jid)
		await stranger.repository.injectE2ESession({ jid: us.jid, session: await us.bundle() })
		await encrypt(stranger, us, 'x')
		const before = JSON.stringify(us.data.session)

		const { ciphertext } = await encrypt(stranger, us, 'y')
		await expect(us.repository.decryptMessage({ jid: phone.jid, type: 'msg', ciphertext })).rejects.toThrow()
		expect(JSON.stringify(us.data.session)).toBe(before)
	})

	it('reports an already damaged open session as missing, so that new keys are fetched', async () => {
		const { us, phone } = await replacedSession()
		expect(await us.repository.validateSession(phone.jid)).toEqual({ exists: true })

		openSessions(us)[0]!._chains.damaged = { chainType: 2, chainKey: { counter: 0 }, messageKeys: {} }
		expect(await us.repository.validateSession(phone.jid)).toEqual({ exists: false, reason: 'damaged session' })
	})
})
