export const SEATS = 8
export const HEARTBEAT_MS = 60_000
export const LEASE_MS = 180_000
export const ROOM_RETENTION_MS = 168 * 60 * 60 * 1000
export const DRAFT_MS = 10 * 60 * 1000
export const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/
export const CHAT_MESSAGE_LIMIT = 50
export const CHAT_TEXT_LIMIT = 500

export interface Settings {
  memberReview: boolean
  videoReview: boolean
  memberEpoch: number
  videoEpoch: number
}

export interface Command {
  revision: number
  type: string
  actor: string
  session: string
  slot: string
  target: string
  lastSlot: string
}

export interface Meta {
  creator: string
  createdAt: number
  started: boolean
  command: Command
  settings: Settings
  videoReleases?: Record<string, number>
}

export interface Admission {
  name: string
  status: 'pending' | 'approved' | 'rejected'
  epoch: number
  requestedAt: number
  slot: string
  everEntered: boolean
  blocked: boolean
}

export interface Seat {
  uid: string
  session: string
  name: string
  joined: number
}

export interface Lease {
  heartbeatAt?: number
  endedAt?: number
}

export interface Video {
  videoId: string
  title: string
  duration: number
}

export interface ChatMessage {
  uid: string
  name: string
  text: string
  sentAt: number
}

export interface Item extends Video {
  requester: string
  submitted: number
  epoch: number
  status: 'pending' | 'approved'
  accepted: number
}

export interface Playback {
  entryId: string
  playing: boolean
  position: number
  anchor: number
  duration: number
  version: number
  playlist?: true
}

export type ById<T> = Record<string, T>

export interface Presence {
  online: [slot: string, seat: Seat][]
  emptyAt: number | null
  lastSlot: string
}

export function admissionStatus(admission: Admission | null, settings: Settings) {
  if (!admission) return 'none'
  if (admission.blocked) return 'blocked'
  if (admission.status === 'pending' && admission.epoch < settings.memberEpoch) return 'approved'
  return admission.status
}

export function leaseEnd(lease: Lease) {
  return Math.min(lease.endedAt ?? Infinity, (lease.heartbeatAt ?? 0) + LEASE_MS)
}

export function presenceAt(seats: ById<Seat>, leases: ById<Lease>, now: number): Presence {
  const entries = Object.entries(seats)
  const online = entries.filter(([, seat]) => leases[seat.session] && leaseEnd(leases[seat.session]) > now)
    .sort(([, first], [, second]) => first.joined - second.joined)
  let emptyAt: number | null = null
  let lastSlot = '_'
  if (!online.length && entries.every(([, seat]) => leases[seat.session])) {
    for (const [slot, seat] of entries) {
      const end = leaseEnd(leases[seat.session])
      if (emptyAt === null || end > emptyAt) {
        emptyAt = end
        lastSlot = slot
      }
    }
  }
  return { online, emptyAt, lastSlot }
}

export function roomState(meta: Meta, presence: Presence, now: number) {
  if (!meta.started) return now < meta.createdAt + DRAFT_MS ? 'draft' : 'expired'
  if (presence.online.length) return 'active'
  if (presence.emptyAt === null) return 'loading'
  return now < presence.emptyAt + ROOM_RETENTION_MS ? 'dormant' : 'expired'
}

export function acceptedAt(item: Item, releases: ById<number>) {
  return item.status === 'approved' ? item.accepted : releases[String(item.epoch)] ?? 0
}

export function orderedEntries(items: ById<Item>, order: ById<number>, releases: ById<number>, legacyCurrent = '') {
  return Object.entries(items)
    .filter(([, item]) => acceptedAt(item, releases) > 0)
    .sort(([idA, a], [idB, b]) => {
      // Older rooms put the current item outside their saved queue ranks.
      if (idA === legacyCurrent || idB === legacyCurrent) return idA === legacyCurrent ? -1 : 1
      const rankA = order[idA] ?? Infinity
      const rankB = order[idB] ?? Infinity
      if (rankA !== rankB) return rankA - rankB
      return acceptedAt(a, releases) - acceptedAt(b, releases) || a.submitted - b.submitted || idA.localeCompare(idB)
    })
}

export function moveEntry(ids: string[], id: string, anchor: string, after: boolean) {
  if (id === anchor || !ids.includes(id) || !ids.includes(anchor)) return null
  const result = ids.filter((entry) => entry !== id)
  result.splice(result.indexOf(anchor) + Number(after), 0, id)
  return result.some((entry, index) => entry !== ids[index]) ? result : null
}

export function positionAt(playback: Playback, now: number) {
  const elapsed = playback.playing ? Math.max(0, now - playback.anchor) : 0
  return Math.min(playback.duration, playback.position + elapsed)
}

export function mediaTarget(playback: Playback | null, now: number, locallyPaused: boolean) {
  return {
    seconds: playback ? positionAt(playback, now) / 1000 : 0,
    playing: Boolean(playback?.playing && !locallyPaused),
  }
}
