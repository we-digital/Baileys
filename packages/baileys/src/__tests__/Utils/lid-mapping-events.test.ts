import { jest } from '@jest/globals'
import { proto } from 'protococktail'
import { processSyncAction } from '../../Utils/chat-utils'
import { processHistoryMessage } from '../../Utils/history'
import { emitLidPnMappings, getLidPnMappingFromAlt, toLidPnMapping } from '../../Utils/lid-mapping-events'

describe('LID mapping events', () => {
	it('normalizes either PN/LID alt direction', () => {
		expect(getLidPnMappingFromAlt('628123@s.whatsapp.net', '111@lid')).toEqual({
			lid: '111@lid',
			pn: '628123@s.whatsapp.net'
		})
		expect(getLidPnMappingFromAlt('111@lid', '628123@s.whatsapp.net')).toEqual({
			lid: '111@lid',
			pn: '628123@s.whatsapp.net'
		})
	})

	it('rejects invalid pairs', () => {
		expect(toLidPnMapping('111@lid', '222@lid')).toBeUndefined()
		expect(toLidPnMapping('628123@s.whatsapp.net', '111@lid')).toBeUndefined()
		expect(toLidPnMapping(undefined, '628123@s.whatsapp.net')).toBeUndefined()
		expect(toLidPnMapping('111@lid', null)).toBeUndefined()
		expect(toLidPnMapping('0@lid', '628123@s.whatsapp.net')).toBeUndefined()
		expect(toLidPnMapping('111@lid', '0@s.whatsapp.net')).toBeUndefined()
		expect(toLidPnMapping('@lid', '628123@s.whatsapp.net')).toBeUndefined()
	})

	it('emits each valid mapping once', () => {
		const emit = jest.fn()
		emitLidPnMappings({ emit }, [
			{ lid: '111@lid', pn: '628123@s.whatsapp.net' },
			{ lid: '111@lid', pn: '628123@s.whatsapp.net' },
			{ lid: 'bad@s.whatsapp.net', pn: '628123@s.whatsapp.net' }
		])

		expect(emit).toHaveBeenCalledTimes(1)
		expect(emit).toHaveBeenCalledWith('lid-mapping.update', {
			lid: '111@lid',
			pn: '628123@s.whatsapp.net'
		})
	})

	it('emits history sync mappings as user-level JIDs and skips invalid ones', () => {
		const result = processHistoryMessage({
			syncType: proto.HistorySync.HistorySyncType.PUSH_NAME,
			pushnames: [],
			phoneNumberToLidMappings: [
				{ lidJid: '111@lid', pnJid: '628123@s.whatsapp.net' },
				{ lidJid: '222:4@lid', pnJid: '628456:4@s.whatsapp.net' },
				{ lidJid: 'bad@s.whatsapp.net', pnJid: '628456@s.whatsapp.net' }
			]
		})

		expect(result.lidPnMappings).toContainEqual({ lid: '111@lid', pn: '628123@s.whatsapp.net' })

		const emit = jest.fn()
		emitLidPnMappings({ emit }, result.lidPnMappings)
		expect(emit.mock.calls).toEqual([
			['lid-mapping.update', { lid: '111@lid', pn: '628123@s.whatsapp.net' }],
			['lid-mapping.update', { lid: '222@lid', pn: '628456@s.whatsapp.net' }]
		])
	})

	it('strips device suffixes from emitted mappings', () => {
		expect(getLidPnMappingFromAlt('628123:3@s.whatsapp.net', '111:3@lid')).toEqual({
			lid: '111@lid',
			pn: '628123@s.whatsapp.net'
		})
	})

	it('emits a mapping from app-state contact actions (upstream behaviour we rely on)', () => {
		const emit = jest.fn(() => true)
		processSyncAction(
			{
				syncAction: {
					value: { contactAction: { fullName: 'Contact', lidJid: '111@lid' } }
				},
				index: ['contact', '628123@s.whatsapp.net']
			},
			{ emit },
			{ id: 'me@s.whatsapp.net' }
		)

		expect(emit).toHaveBeenCalledWith('lid-mapping.update', {
			lid: '111@lid',
			pn: '628123@s.whatsapp.net'
		})
	})
})
