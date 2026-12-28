import type { LIDMapping } from '../Types'
import { isLidUser, isPnUser, jidDecode, jidNormalizedUser } from '../WABinary'

/** WhatsApp writes an unassigned user as `0` (e.g. `0@lid`); such a side is no mapping */
const hasUser = (jid: string) => {
	const user = jidDecode(jid)?.user
	return !!user && user !== '0'
}

/** The pair as user-level JIDs, or undefined when either side is missing, `0` or of the wrong kind. */
export const toLidPnMapping = (lid: string | null | undefined, pn: string | null | undefined) => {
	if (!lid || !pn || !isLidUser(lid) || !isPnUser(pn) || !hasUser(lid) || !hasUser(pn)) {
		return undefined
	}

	return { lid: jidNormalizedUser(lid), pn: jidNormalizedUser(pn) } satisfies LIDMapping
}

export const getLidPnMappingFromAlt = (primaryJid: string, altJid: string) =>
	toLidPnMapping(altJid, primaryJid) || toLidPnMapping(primaryJid, altJid)

/** anything that can emit `lid-mapping.update`: the socket's event emitter or a narrower sink */
export type LidMappingEventSink = { emit(event: 'lid-mapping.update', mapping: LIDMapping): unknown }

/** Emits `lid-mapping.update` once per valid pair, as user-level JIDs (device suffix dropped). */
export const emitLidPnMappings = (ev: LidMappingEventSink, mappings: LIDMapping[]) => {
	const emitted = new Set<string>()
	for (const mapping of mappings) {
		const validMapping = toLidPnMapping(mapping.lid, mapping.pn)
		if (!validMapping) {
			continue
		}

		const key = `${validMapping.lid}\u0000${validMapping.pn}`
		if (emitted.has(key)) {
			continue
		}

		emitted.add(key)
		ev.emit('lid-mapping.update', validMapping)
	}
}
