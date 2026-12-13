import { get, limitToLast, onValue, onDisconnect, orderByChild, query, ref, serverTimestamp, set, update } from 'firebase/database'
import type { Firebase } from './firebase'
import {
  admissionStatus, acceptedAt, HEARTBEAT_MS, leaseEnd, moveEntry, orderedEntries, positionAt, presenceAt, roomState, SEATS,
  CHAT_MESSAGE_LIMIT, CHAT_TEXT_LIMIT,
  type Admission, type ById, type ChatMessage, type Command, type Item, type Lease, type Meta, type Playback, type Seat, type Settings, type Video,
} from './model'

type Patch = Record<string, unknown>
type Claim = 'start' | 'join' | 'reopen'
type Unsubscribe = () => void

export function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

export class Room {
  meta: Meta | null = null
  admission: Admission | null = null
  seats: ById<Seat> = {}
  leases: ById<Lease> = {}
  admissions: ById<Admission> = {}
  items: ById<Item> = {}
  ranks: ById<number> = {}
  playback: Playback | null = null
  messages: [id: string, message: ChatMessage][] = []
  chatStatus: 'loading' | 'ready' | 'unavailable' = 'loading'
  connected = false
  unavailable = false
  guestOpen: boolean | null = null
  seatsLoaded = false
  session: { slot: string; id: string; joined: number } | null = null

  private subscriptions: Unsubscribe[] = []
  private shared: Unsubscribe[] = []
  private content: Unsubscribe[] = []
  private leasesBySession = new Map<string, Unsubscribe>()
  private rosterSubscription?: Unsubscribe
  private metaSubscription?: Unsubscribe
  private settingsSubscription?: Unsubscribe
  private publicSettings: Settings | null = null
  private nextProbe = 0
  private changeQueued = false
  private heartbeat?: number
  private closed = false

  constructor(readonly firebase: Firebase, readonly id: string, private notify: () => void) {}

  get uid() { return this.firebase.user.uid }
  get now() { return this.firebase.clock.now() }
  get presence() { return presenceAt(this.seats, this.leases, this.now) }
  get state() {
    if (!this.meta) return 'loading'
    if (this.meta.started && !this.seatsLoaded) return 'loading'
    return roomState(this.meta, this.presence, this.now)
  }
  get status() { return this.publicSettings ? admissionStatus(this.admission, this.publicSettings) : 'none' }
  get mySeat() {
    const session = this.session
    return this.presence.online.find(([slot, seat]) => slot === session?.slot && seat.session === session.id)
  }
  get host() {
    return Boolean(this.mySeat && this.seatsLoaded && Object.values(this.seats).every((seat) => this.leases[seat.session]) &&
      this.presence.online[0]?.[1].session === this.mySeat[1].session)
  }
  get queue() {
    return orderedEntries(this.items, this.ranks, this.meta?.videoReleases ?? {}, this.playback?.playlist ? '' : this.playback?.entryId)
  }
  get pending() {
    return Object.entries(this.items).filter(([, item]) => !acceptedAt(item, this.meta?.videoReleases ?? {}))
      .sort(([, first], [, second]) => first.submitted - second.submitted)
  }

  private path(path = '') {
    return ref(this.firebase.database, `rooms/${this.id}${path ? '/' + path : ''}`)
  }

  private async read<T>(path: string) {
    const snapshot = await get(this.path(path))
    return snapshot.val() as T | null
  }

  async create(name: string) {
    const command: Command = {
      revision: 0, type: 'create', actor: this.uid, session: '_', slot: '_', target: '_', lastSlot: '_',
    }
    await set(this.path(), {
      meta: { creator: this.uid, createdAt: serverTimestamp(), started: false, command,
        settings: { memberReview: false, videoReview: false, memberEpoch: 0, videoEpoch: 0 } },
      admissions: { [this.uid]: { name, status: 'approved', epoch: 0, requestedAt: serverTimestamp(),
        everEntered: false, blocked: false, slot: '_' } },
    })
  }

  connect() {
    this.subscriptions.push(
      onValue(ref(this.firebase.database, '.info/connected'), (snapshot) => {
        this.connected = snapshot.val() === true
        if (this.connected && this.session) {
          const path = this.path(`connections/${this.uid}/${this.session.id}/endedAt`)
          void onDisconnect(path).set(serverTimestamp()).catch(() => undefined)
        }
        this.changed()
      }),
      onValue(this.path(`admissions/${this.uid}`), (snapshot) => {
        const wasBlocked = this.admission?.blocked
        this.admission = snapshot.val()
        if (this.admission?.blocked) this.session = null
        if (wasBlocked && !this.admission?.blocked) this.watchSettings()
        this.changed()
      }, () => this.changed()),
    )
    this.watchSettings()
    this.heartbeat = window.setInterval(() => {
      if (!this.mySeat || !this.session || !this.connected) return
      void set(this.path(`connections/${this.uid}/${this.session.id}/heartbeatAt`), serverTimestamp())
        .catch(() => undefined)
    }, HEARTBEAT_MS)
  }

  private watchMeta() {
    this.metaSubscription = onValue(this.path('meta'), (snapshot) => {
      this.meta = snapshot.val()
      this.changed()
    }, () => {
      this.meta = null
      this.changed()
    })
  }

  private watchSettings() {
    this.settingsSubscription?.()
    this.settingsSubscription = onValue(this.path('meta/settings'), (snapshot) => {
      this.publicSettings = snapshot.val()
      this.unavailable = !this.publicSettings
      this.nextProbe = 0
      this.changed()
    }, () => {
      this.publicSettings = null
      this.unavailable = true
      this.changed()
    })
  }

  private checkGuestAvailability() {
    if (!this.connected || !this.publicSettings || this.status === 'approved' || this.now < this.nextProbe) return
    this.nextProbe = this.now + 15_000
    void this.read<number>('meta/createdAt').then((value) => { this.guestOpen = value !== null }, () => {
      this.guestOpen = false
    }).finally(() => this.changed())
  }

  private watchShared() {
    if (!this.meta?.started || this.status !== 'approved') {
      if (this.shared.length) {
        this.shared.forEach((unsubscribe) => unsubscribe())
        this.shared = []
        this.seats = {}
        this.seatsLoaded = false
        this.watchLeases()
      }
      return
    }
    if (this.shared.length) return
    this.shared = [
      onValue(this.path('seats'), (snapshot) => {
        this.seats = snapshot.val() ?? {}
        this.seatsLoaded = true
        this.watchLeases()
        this.changed()
      }, () => { this.seatsLoaded = false; this.changed() }),
    ]
  }

  private watchContent() {
    if (!this.mySeat) {
      if (!this.content.length) return
      this.content.forEach((unsubscribe) => unsubscribe())
      this.content = []
      this.items = {}
      this.ranks = {}
      this.playback = null
      this.messages = []
      this.chatStatus = 'loading'
      return
    }
    if (this.content.length) return
    this.content = [
      onValue(this.path('items'), (snapshot) => { this.items = snapshot.val() ?? {}; this.changed() }, () => undefined),
      onValue(this.path('queueOrder'), (snapshot) => { this.ranks = snapshot.val() ?? {}; this.changed() }, () => undefined),
      onValue(this.path('playback'), (snapshot) => { this.playback = snapshot.val(); this.changed() }, () => undefined),
      onValue(query(this.path('chat'), orderByChild('sentAt'), limitToLast(CHAT_MESSAGE_LIMIT)), (snapshot) => {
        const messages: Room['messages'] = []
        snapshot.forEach((entry) => { messages.push([entry.key, entry.val() as ChatMessage]) })
        this.messages = messages
        this.chatStatus = 'ready'
        this.changed()
      }, () => {
        this.messages = []
        this.chatStatus = 'unavailable'
        this.changed()
      }),
    ]
  }

  async sendMessage(input: string) {
    const text = input.trim()
    if (!text || text.length > CHAT_TEXT_LIMIT) throw new Error(`Enter a message of 1–${CHAT_TEXT_LIMIT} characters.`)
    const seat = this.mySeat?.[1]
    if (!seat || !this.connected || this.closed || this.chatStatus !== 'ready') throw new Error('Chat is unavailable right now.')
    await set(this.path('chat/' + newId()), { uid: this.uid, name: seat.name, text, sentAt: serverTimestamp() })
  }

  private watchLeases() {
    const entries = Object.values(this.seats)
    for (const [id, unsubscribe] of this.leasesBySession) {
      if (entries.some((seat) => seat.session === id)) continue
      unsubscribe()
      this.leasesBySession.delete(id)
      delete this.leases[id]
    }
    for (const { session, uid } of entries) {
      if (this.leasesBySession.has(session)) continue
      const unsubscribe = onValue(this.path(`connections/${uid}/${session}`), (snapshot) => {
        this.leases[session] = snapshot.val() ?? {}
        this.changed()
      }, () => this.changed())
      this.leasesBySession.set(session, unsubscribe)
    }
  }

  tick() { this.changed() }

  private changed() {
    if (this.closed || this.changeQueued) return
    this.changeQueued = true
    queueMicrotask(() => {
      this.changeQueued = false
      if (this.closed) return
      if (this.status === 'approved' && !this.metaSubscription) this.watchMeta()
      if (this.status !== 'approved' && this.metaSubscription) {
        this.metaSubscription()
        this.metaSubscription = undefined
        this.meta = null
      }
      this.checkGuestAvailability()
      this.watchShared()
      this.watchContent()
      if (this.host && !this.rosterSubscription) {
        this.rosterSubscription = onValue(this.path('admissions'), (snapshot) => {
          this.admissions = snapshot.val() ?? {}
          this.changed()
        }, () => { this.admissions = {}; this.changed() })
      } else if (!this.host && this.rosterSubscription) {
        this.rosterSubscription()
        this.rosterSubscription = undefined
        this.admissions = {}
      }
      this.notify()
    })
  }

  close() {
    this.closed = true
    this.metaSubscription?.()
    this.settingsSubscription?.()
    this.rosterSubscription?.()
    for (const unsubscribe of [...this.subscriptions, ...this.shared, ...this.content, ...this.leasesBySession.values()]) unsubscribe()
    window.clearInterval(this.heartbeat)
  }

  private async commit(type: string, build: (meta: Meta, command: Command) => Promise<Patch | null> | Patch | null, target = '_') {
    if (!this.connected || this.closed) throw new Error('You\'re offline. Reconnect and try again.')
    for (let attempt = 0; attempt < 3; attempt++) {
      const meta = type === 'apply' ? await this.readGuestMeta() : await this.read<Meta>('meta')
      if (!meta) throw new Error('This room could not be found or the invite has expired.')
      const command: Command = {
        revision: meta.command.revision + 1, type, target, actor: this.uid,
        slot: this.session?.slot ?? '_', session: this.session?.id ?? '_', lastSlot: '_',
      }
      try {
        const changes = await build(meta, command)
        if (!changes) return false
        await update(this.path(), { 'meta/command': command, ...changes })
        return true
      } catch (error) {
        const revision = await this.read<number>('meta/command/revision').catch(() => null)
        if (revision === null || revision === meta.command.revision || attempt === 2) throw error
      }
    }
    return false
  }

  private async readGuestMeta(): Promise<Meta | null> {
    const [settings, revision] = await Promise.all([
      this.read<Settings>('meta/settings'), this.read<number>('meta/command/revision'),
    ])
    if (!settings || revision === null) return null
    return { settings, createdAt: 0, creator: '', started: true,
      command: { revision, actor: '_', type: '_', session: '_', slot: '_', target: '_', lastSlot: '_' } }
  }

  async apply(name: string) {
    await this.commit('apply', async (meta) => {
      const previous = await this.read<Admission>(`admissions/${this.uid}`)
      const status = admissionStatus(previous, meta.settings)
      if (status === 'approved' || status === 'pending') return null
      return { [`admissions/${this.uid}`]: {
        name, status: meta.settings.memberReview ? 'pending' : 'approved', epoch: meta.settings.memberEpoch,
        requestedAt: serverTimestamp(), slot: previous?.slot ?? '_', everEntered: previous?.everEntered ?? false, blocked: false,
      } }
    })
  }

  async claim(type: Claim) {
    const id = newId()
    const path = `connections/${this.uid}/${id}`
    const end = onDisconnect(this.path(path + '/endedAt'))
    await end.set(serverTimestamp())
    let acquired = false
    let claimedSeat: { slot: string; id: string; joined: number } | null = null
    try {
      acquired = await this.commit(type, async (meta, command) => {
        const admission = await this.read<Admission>(`admissions/${this.uid}`)
        if (!admission || admissionStatus(admission, meta.settings) !== 'approved') throw new Error('You don’t have permission to join this room.')
        const seats = meta.started ? await this.read<ById<Seat>>('seats') ?? {} : {}
        const leases: ById<Lease> = {}
        await Promise.all(Object.values(seats).map(async (seat) => {
          leases[seat.session] = await this.read<Lease>(`connections/${seat.uid}/${seat.session}`) ?? {}
        }))
        const presence = presenceAt(seats, leases, this.now)
        const state = roomState(meta, presence, this.now)
        if (presence.online.some(([, seat]) => seat.uid === this.uid)) throw new Error('This room is already open in another tab.')
        if (type === 'join' && state !== 'active') throw new Error('A previous member needs to reopen this room.')
        if (type === 'reopen') {
          if (state === 'active') command.type = 'join'
          else if (state !== 'dormant') throw new Error('The room state changed. Try again.')
        }
        const slot = Array.from({ length: SEATS }, (_, index) => String(index))
          .find((key) => !presence.online.some(([online]) => online === key))
        if (!slot) throw new Error('The room is full. You can join when a spot opens.')
        command.slot = slot
        command.session = id
        command.lastSlot = presence.lastSlot
        claimedSeat = { id, slot, joined: command.revision }
        const changes: Patch = {
          [`seats/${slot}`]: { uid: this.uid, session: id, name: admission.name, joined: command.revision },
          [`admissions/${this.uid}`]: { ...admission, slot, everEntered: true },
          [path + '/heartbeatAt']: serverTimestamp(),
        }
        if (type === 'start') changes['meta/started'] = true
        if (command.type === 'reopen' && presence.emptyAt !== null) {
          const previous = await this.read<Playback>('playback')
          if (previous) {
            const position = positionAt(previous, presence.emptyAt)
            changes.playback = { ...previous, position, playing: Boolean(previous.entryId && position < previous.duration),
              anchor: serverTimestamp(), version: previous.version + 1 }
          }
        }
        return changes
      })
      if (acquired) {
        this.session = claimedSeat
        this.changed()
      }
    } finally {
      if (!acquired) await end.cancel().catch(() => undefined)
    }
  }

  async leave() {
    if (!this.session) return
    const path = this.path(`connections/${this.uid}/${this.session.id}/endedAt`)
    if (this.connected && this.mySeat) await set(path, serverTimestamp())
    this.session = null
    this.changed()
  }

  clearEndedSession() {
    const session = this.session
    if (!session || !this.connected || !this.seatsLoaded) return
    const seat = this.seats[session.slot]
    const lease = this.leases[session.id]
    if ((seat?.session === session.id && lease && leaseEnd(lease) <= this.now) ||
        (seat && seat.session !== session.id && seat.joined > session.joined)) this.session = null
  }

  async changeMode(category: 'member' | 'video') {
    await this.commit(category + '-mode', async (meta, command) => {
      const settings = { ...meta.settings }
      const review = category === 'member' ? 'memberReview' : 'videoReview'
      const epoch = category === 'member' ? 'memberEpoch' : 'videoEpoch'
      settings[review] = !settings[review]
      const changes: Patch = { 'meta/settings': settings }
      if (!settings[review]) {
        if (category === 'video') {
          const epoch = settings.videoEpoch
          changes[`meta/videoReleases/${epoch}`] = command.revision
          const { playback, queue, items } = await this.readQueue(meta)
          const released = Object.entries(items)
            .filter(([, item]) => item.epoch === epoch && !acceptedAt(item, meta.videoReleases ?? {}))
            .sort(([, a], [, b]) => a.submitted - b.submitted)[0]
          if (released && !queue.length && !playback?.entryId) {
            changes.playback = this.playbackAt(playback, released[0], released[1].duration, 0, true)
          }
        }
        settings[epoch]++
      }
      return changes
    })
  }

  async moderateMember(type: 'approve-member' | 'reject-member' | 'kick' | 'unblock', uid: string) {
    await this.commit(type, async (meta) => {
      const member = await this.read<Admission>(`admissions/${uid}`)
      if (!member) return null
      const path = `admissions/${uid}`
      if (type === 'approve-member' || type === 'reject-member') {
        if (admissionStatus(member, meta.settings) !== 'pending') return null
        return { [path]: { ...member, status: type === 'approve-member' ? 'approved' : 'rejected' } }
      }
      if (type === 'unblock') return member.blocked ? { [path]: { ...member, blocked: false } } : null
      const seat = await this.read<Seat>(`seats/${member.slot}`)
      if (seat?.uid !== uid) return null
      return { [path]: { ...member, blocked: true }, [`connections/${uid}/${seat.session}/endedAt`]: serverTimestamp() }
    }, uid)
  }

  async add(video: Video) {
    const id = newId()
    let pending = false
    await this.commit('add', async (meta, command) => {
      pending = meta.settings.videoReview && !this.host
      if (meta.settings.videoReview && !pending) command.type = 'add-host'
      const changes: Patch = { [`items/${id}`]: { ...video, requester: this.uid, submitted: command.revision,
        epoch: meta.settings.videoEpoch, accepted: pending ? 0 : command.revision, status: pending ? 'pending' : 'approved' } }
      if (!pending) {
        const { playback, queue } = await this.readQueue(meta)
        if (!queue.length && !playback?.entryId) changes.playback = this.playbackAt(playback, id, video.duration, 0, true)
      }
      return changes
    }, id)
    return pending
  }

  async moderateVideo(type: 'approve-video' | 'reject-video', id: string) {
    await this.commit(type, async (meta, command) => {
      const { items, playback, queue } = await this.readQueue(meta)
      const item = items[id]
      if (!item || acceptedAt(item, meta.videoReleases ?? {})) return null
      const accepted = type === 'approve-video'
      const changes: Patch = {
        [`items/${id}`]: accepted ? { ...item, status: 'approved', accepted: command.revision } : null,
      }
      if (accepted && !queue.length && !playback?.entryId) changes.playback = this.playbackAt(playback, id, item.duration, 0, true)
      return changes
    }, id)
  }

  async move(id: string, anchor: string, after: boolean) {
    await this.commit('reorder', async (meta) => {
      const { playback, queue } = await this.readQueue(meta)
      const keys = moveEntry(queue.map(([key]) => key), id, anchor, after)
      if (!keys) return null
      const ranks = this.rankEntries(keys)
      if (playback?.entryId && !playback.playlist) {
        ranks.playback = this.playbackAt(playback, playback.entryId, playback.duration, positionAt(playback, this.now), playback.playing)
      }
      return ranks
    })
  }

  private rankEntries(ids: string[]): Patch {
    return Object.fromEntries(ids.map((id, index) => [`queueOrder/${id}`, index]))
  }

  private async readQueue(meta: Meta) {
    const [items, ranks, playback] = await Promise.all([
      this.read<ById<Item>>('items'), this.read<ById<number>>('queueOrder'), this.read<Playback>('playback'),
    ])
    const queue = orderedEntries(items ?? {}, ranks ?? {}, meta.videoReleases ?? {}, playback?.playlist ? '' : playback?.entryId)
    return { playback, queue, items: items ?? {} }
  }

  private playbackAt(previous: Playback | null, entryId: string, duration: number, position: number, playing: boolean) {
    return { entryId, duration, position: Math.min(duration, Math.max(0, Math.round(position))), playing,
      anchor: serverTimestamp(), version: (previous?.version ?? 0) + 1, playlist: true }
  }

  async remove(id: string) {
    await this.commit('remove', async (meta) => {
      const { playback, queue } = await this.readQueue(meta)
      const index = queue.findIndex(([key]) => key === id)
      if (index < 0) return null
      const changes: Patch = { [`items/${id}`]: null, [`queueOrder/${id}`]: null }
      if (playback?.entryId === id) {
        const next = queue[index + 1] ?? queue[index - 1]
        changes.playback = this.playbackAt(playback, next?.[0] ?? '', next?.[1].duration ?? 0, 0, Boolean(next && playback.playing))
        if (!playback.playlist) Object.assign(changes, this.rankEntries(queue.map(([key]) => key).filter((key) => key !== id)))
      }
      return changes
    }, id)
  }

  async playEntry(id: string) {
    await this.commit('play-entry', async (meta) => {
      const { playback, queue } = await this.readQueue(meta)
      const entry = queue.find(([key]) => key === id)
      if (!entry) return null
      const changes = playback?.entryId && !playback.playlist
        ? this.rankEntries(queue.map(([key]) => key))
        : {}
      changes.playback = this.playbackAt(playback, id, entry[1].duration, 0, true)
      return changes
    }, id)
  }

  async control(type: 'play' | 'pause' | 'seek' | 'advance' | 'previous', playerPosition?: number, natural = false) {
    const expected = this.playback
    await this.commit(type, async (meta, command) => {
      const { playback, queue } = await this.readQueue(meta)
      if ((playback?.version ?? 0) !== (expected?.version ?? 0)) return null
      const current = playback?.entryId ?? ''
      let entryId = current
      let duration = playback?.duration ?? 0
      let position = playback ? positionAt(playback, this.now) : 0
      let playing = playback?.playing ?? false
      const changes: Patch = {}
      if (type === 'advance' || type === 'previous') {
        const index = queue.findIndex(([key]) => key === current)
        if (index < 0) return null
        if (natural && (!playing || position < duration - 1000)) return null
        const next = queue[index + (type === 'previous' ? -1 : 1)]
        if (next) {
          entryId = next[0]
          duration = next[1].duration
          position = 0
          playing = true
        } else if (natural) {
          command.type = 'finish'
          position = duration
          playing = false
        } else {
          return null
        }
      }
      if (playerPosition !== undefined && Number.isFinite(playerPosition) && current) position = playerPosition
      if (type === 'pause' || type === 'seek') {
        if (!entryId) return null
        if (type === 'pause') playing = false
      }
      if (type === 'play') {
        if (!current && queue.length) {
          entryId = queue[0][0]
          duration = queue[0][1].duration
          position = 0
        }
        if (!entryId) return null
        if (position >= duration) position = 0
        playing = true
      }
      if (playback?.entryId && !playback.playlist) Object.assign(changes, this.rankEntries(queue.map(([key]) => key)))
      changes.playback = this.playbackAt(playback, entryId, duration, position, playing)
      return changes
    }, expected?.entryId || '_')
  }
}
