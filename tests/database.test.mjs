import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { after, before, test } from 'node:test'
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing'
import { get, goOffline, limitToLast, onDisconnect, orderByChild, query, ref, serverTimestamp, set, update } from 'firebase/database'
import { CHAT_MESSAGE_LIMIT, CHAT_TEXT_LIMIT, LEASE_MS, ROOM_RETENTION_MS } from '../src/model.ts'

let env
const unique = () => randomBytes(16).toString('base64url')
const defaultSettings = { memberReview: false, videoReview: false, memberEpoch: 0, videoEpoch: 0 }
const command = (actor, revision, type, options = {}) => ({
  actor, revision, type, slot: '_', session: '_', target: '_', lastSlot: '_', ...options,
})
const admission = (name, options = {}) => ({
  name, status: 'approved', epoch: 0, requestedAt: serverTimestamp(), slot: '_', everEntered: false, blocked: false, ...options,
})
const account = (uid) => ({ uid, db: env.authenticatedContext(uid).database() })
const at = (user, id, path = '') => ref(user.db, 'rooms/' + id + (path ? '/' + path : ''))
const read = async (user, id, path) => (await get(at(user, id, path))).val()
const commit = (user, id, data, changes) => update(at(user, id), { 'meta/command': data, ...changes })

before(async () => {
  const address = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '127.0.0.1:9000'
  const [host, port] = address.split(':')
  env = await initializeTestEnvironment({ projectId: 'yt-jam', database: {
    host, port: Number(port), rules: readFileSync(new URL('../database.rules.json', import.meta.url), 'utf8'),
  } })
})

after(async () => { await env?.cleanup() })

async function create(user, id) {
  await set(at(user, id), {
    meta: { creator: user.uid, createdAt: serverTimestamp(), started: false,
      command: command(user.uid, 0, 'create'), settings: defaultSettings },
    admissions: { [user.uid]: admission(user.uid) },
  })
}

async function apply(user, id, revision, status = 'approved', epoch = 0) {
  return commit(user, id, command(user.uid, revision, 'apply'), {
    [`admissions/${user.uid}`]: admission(user.uid, { status, epoch }),
  })
}

async function seatPatch(user, id, revision, type, slot, options = {}) {
  const session = unique()
  const path = `connections/${user.uid}/${session}`
  await onDisconnect(at(user, id, path + '/endedAt')).set(serverTimestamp())
  const previous = await read(user, id, 'admissions/' + user.uid)
  const data = command(user.uid, revision, type, { session, slot, lastSlot: options.lastSlot ?? '_' })
  return { session, data, changes: {
    [`seats/${slot}`]: { uid: user.uid, name: previous.name, session, joined: revision },
    [`admissions/${user.uid}`]: { ...previous, everEntered: true, slot },
    [path + '/heartbeatAt']: serverTimestamp(),
    ...(type === 'start' ? { 'meta/started': true } : {}),
    ...(options.playback ? { playback: options.playback } : {}),
  } }
}

async function join(user, id, revision, type, slot, options) {
  const claim = await seatPatch(user, id, revision, type, slot, options)
  await commit(user, id, claim.data, claim.changes)
  return claim.session
}

const leave = (user, id, session) =>
  set(at(user, id, `connections/${user.uid}/${session}/endedAt`), serverTimestamp())

test('private rooms, simultaneous admissions, release epochs, host handoff and kicks', async () => {
  const id = unique()
  const owner = account('owner')
  const next = account('next')
  const guest = account('guest')
  await assertSucceeds(create(owner, id))
  const hostSession = await join(owner, id, 1, 'start', '0')
  const host = { session: hostSession, slot: '0' }
  await assertFails(get(ref(guest.db, 'rooms')))
  await assertFails(get(at(guest, id, 'meta')))
  await assertFails(get(at(guest, id, 'items')))
  await assertFails(get(at(guest, id, 'admissions/owner')))
  await assertSucceeds(get(at(guest, id, 'meta/settings')))
  await assertSucceeds(apply(next, id, 2))
  const nextSession = await join(next, id, 3, 'join', '1')
  const nextSeat = { session: nextSession, slot: '1' }
  assert.equal(await read(next, id, 'admissions/next/everEntered'), true)
  await assertFails(join(next, id, 4, 'join', '2'))
  await assertFails(commit(next, id, command(next.uid, 4, 'member-mode', nextSeat), {
    'meta/settings': { ...defaultSettings, memberReview: true },
  }))
  await assertSucceeds(commit(owner, id, command(owner.uid, 4, 'member-mode', host), {
    'meta/settings': { ...defaultSettings, memberReview: true },
  }))
  await assertFails(apply(guest, id, 5, 'approved'))
  await assertSucceeds(apply(guest, id, 5, 'pending'))
  await assertFails(set(at(guest, id, 'seats/2'), { uid: guest.uid, session: unique(), joined: 6, name: guest.uid }))
  await assertFails(get(at(guest, id, 'playback')))
  await assertFails(set(at(guest, id, 'admissions/guest/status'), 'approved'))
  await assertSucceeds(leave(owner, id, hostSession))
  await assertFails(commit(owner, id, command(owner.uid, 6, 'member-mode', host), {
    'meta/settings': { ...defaultSettings, memberEpoch: 1 },
  }))
  await assertSucceeds(commit(next, id, command(next.uid, 6, 'member-mode', nextSeat), {
    'meta/settings': { ...defaultSettings, memberEpoch: 1 },
  }))
  await assertSucceeds(commit(next, id, command(next.uid, 7, 'member-mode', nextSeat), {
    'meta/settings': { ...defaultSettings, memberEpoch: 1, memberReview: true },
  }))
  await assertSucceeds(get(at(guest, id, 'seats')))
  await assertFails(get(at(guest, id, 'items')))
  const guestSession = await join(guest, id, 8, 'join', '0')
  const activeGuest = await read(guest, id, 'admissions/guest')
  await assertFails(commit(next, id, command(next.uid, 9, 'kick', { ...nextSeat, target: guest.uid }), {
    'admissions/guest': { ...activeGuest, blocked: true },
  }))
  await assertSucceeds(commit(next, id, command(next.uid, 9, 'kick', { ...nextSeat, target: guest.uid }), {
    'admissions/guest': { ...activeGuest, blocked: true },
    [`connections/guest/${guestSession}/endedAt`]: serverTimestamp(),
  }))
  await assertFails(get(at(guest, id, 'items')))
  await assertFails(set(at(guest, id, `connections/guest/${guestSession}/heartbeatAt`), serverTimestamp()))
  await assertSucceeds(commit(next, id, command(next.uid, 10, 'unblock', { ...nextSeat, target: guest.uid }), {
    'admissions/guest': { ...activeGuest, blocked: false },
  }))
  await assertSucceeds(get(at(guest, id, 'seats')))
})

test('video releases, simultaneous final-seat claims and a versioned shared playback', async () => {
  const id = unique()
  const host = account('dj')
  await create(host, id)
  const session = await join(host, id, 1, 'start', '0')
  const stamp = { session, slot: '0' }
  const item = unique()
  await assertSucceeds(commit(host, id, command(host.uid, 2, 'video-mode', stamp), {
    'meta/settings': { ...defaultSettings, videoReview: true },
  }))
  const proposal = { videoId: 'M7lc1UVf-VE', title: 'Song', duration: 120_000, requester: host.uid,
    submitted: 3, status: 'pending', accepted: 0, epoch: 0 }
  await assertSucceeds(commit(host, id, command(host.uid, 3, 'add', { ...stamp, target: item }), {
    ['items/' + item]: proposal,
  }))
  const playback = { entryId: item, playing: true, position: 0, anchor: serverTimestamp(), duration: 120_000, version: 1, playlist: true }
  await assertFails(commit(host, id, command(host.uid, 4, 'play', stamp), { playback }))
  await assertSucceeds(commit(host, id, command(host.uid, 4, 'video-mode', stamp), {
    'meta/settings': { ...defaultSettings, videoEpoch: 1 }, 'meta/videoReleases/0': 4,
  }))
  await assertSucceeds(commit(host, id, command(host.uid, 5, 'video-mode', stamp), {
    'meta/settings': { ...defaultSettings, videoReview: true, videoEpoch: 1 },
  }))
  await assertSucceeds(commit(host, id, command(host.uid, 6, 'play', stamp), { playback }))

  let revision = 6
  for (let index = 1; index < 7; index++) {
    const listener = account('listener-' + index)
    await apply(listener, id, ++revision)
    await join(listener, id, ++revision, 'join', String(index))
  }
  const a = account('last-a')
  const b = account('last-b')
  await apply(a, id, ++revision)
  await apply(b, id, ++revision)
  const last = await Promise.all([seatPatch(a, id, revision + 1, 'join', '7'), seatPatch(b, id, revision + 1, 'join', '7')])
  const result = await Promise.allSettled(last.map((claim, index) => commit(index === 0 ? a : b, id, claim.data, claim.changes)))
  assert.equal(result.filter((entry) => entry.status === 'fulfilled').length, 1)
  const listener = result[0].status === 'fulfilled' ? a : b
  const winner = result[0].status === 'fulfilled' ? last[0] : last[1]
  await assertFails(join(listener, id, revision + 2, 'join', '6'))
  const pause = command(listener.uid, revision + 2, 'pause', { session: winner.session, slot: '7' })
  await assertSucceeds(commit(listener, id, pause, { playback: { ...playback, playing: false, position: 4000, version: 2 } }))
  assert.equal((await read(host, id, 'playback')).playing, false)
  await assertFails(commit(listener, id, pause, { playback: { ...playback, version: 2 } }))
})

test('disconnect timestamps freeze progress and concurrent former members cannot both reopen', async () => {
  const id = unique()
  const host = account('former-host')
  const member = account('former-guest')
  const outsider = account('outsider')
  await create(host, id)
  const first = await join(host, id, 1, 'start', '0')
  await apply(member, id, 2)
  const second = await join(member, id, 3, 'join', '1')
  const item = unique()
  const track = { videoId: 'M7lc1UVf-VE', title: 'Track', duration: 120_000, requester: host.uid,
    submitted: 4, status: 'approved', accepted: 4, epoch: 0 }
  const hostSeat = { session: first, slot: '0' }
  await commit(host, id, command(host.uid, 4, 'add', { ...hostSeat, target: item }), { ['items/' + item]: track })
  const playback = { entryId: item, playing: true, position: 8000, anchor: serverTimestamp(), duration: 120_000, version: 1, playlist: true }
  await commit(host, id, command(host.uid, 5, 'play', hostSeat), { playback })
  goOffline(host.db)
  let disconnected
  for (let attempt = 0; attempt < 40; attempt++) {
    disconnected = await read(member, id, `connections/${host.uid}/${first}/endedAt`)
    if (disconnected) break
    await new Promise((resolve) => setTimeout(resolve, 75))
  }
  assert.ok(disconnected, 'onDisconnect should write an immutable server timestamp')
  await leave(member, id, second)
  const last = await read(member, id, `connections/${member.uid}/${second}/endedAt`)
  const base = await read(member, id, 'playback')
  const resume = { ...base, position: base.position + last - base.anchor, anchor: serverTimestamp(), version: 2 }
  await assertFails(apply(outsider, id, 6))
  const former = account(host.uid)
  const claims = await Promise.all([
    seatPatch(former, id, 6, 'reopen', '0', { lastSlot: '1', playback: resume }),
    seatPatch(member, id, 6, 'reopen', '0', { lastSlot: '1', playback: resume }),
  ])
  const outcomes = await Promise.allSettled(claims.map((claim, index) => commit(index ? member : former, id, claim.data, claim.changes)))
  assert.equal(outcomes.filter((entry) => entry.status === 'fulfilled').length, 1)
  const winner = outcomes[0].status === 'fulfilled' ? former : member
  assert.equal((await read(winner, id, 'playback')).position, resume.position)
})

test('only the current host can bypass review, and members can select approved playlist entries', async () => {
  const id = unique()
  const owner = account('review-host')
  const guest = account('review-guest')
  await create(owner, id)
  const hostSeat = { session: await join(owner, id, 1, 'start', '0'), slot: '0' }
  await apply(guest, id, 2)
  const guestSeat = { session: await join(guest, id, 3, 'join', '1'), slot: '1' }
  await commit(owner, id, command(owner.uid, 4, 'video-mode', hostSeat), {
    'meta/settings': { ...defaultSettings, videoReview: true },
  })
  const hostEntry = unique()
  const guestEntry = unique()
  const video = { videoId: 'M7lc1UVf-VE', title: 'Song', duration: 120_000, epoch: 0 }
  const approved = { ...video, status: 'approved', accepted: 5, submitted: 5 }
  const playback = { entryId: hostEntry, playing: true, position: 0, anchor: serverTimestamp(),
    duration: video.duration, version: 1, playlist: true }
  for (const type of ['add', 'add-host']) {
    await assertFails(commit(guest, id, command(guest.uid, 5, type, { ...guestSeat, target: hostEntry }), {
      ['items/' + hostEntry]: { ...approved, requester: guest.uid },
      playback,
    }))
  }
  await assertSucceeds(commit(owner, id, command(owner.uid, 5, 'add-host', { ...hostSeat, target: hostEntry }), {
    ['items/' + hostEntry]: { ...approved, requester: owner.uid },
    playback,
  }))
  const pending = { ...video, status: 'pending', accepted: 0, submitted: 6, requester: guest.uid }
  await assertSucceeds(commit(guest, id, command(guest.uid, 6, 'add', { ...guestSeat, target: guestEntry }), {
    ['items/' + guestEntry]: pending,
  }))
  const selection = { ...playback, entryId: guestEntry, version: 2 }
  await assertFails(commit(guest, id, command(guest.uid, 7, 'play-entry', { ...guestSeat, target: guestEntry }), {
    playback: selection,
  }))
  await assertSucceeds(commit(owner, id, command(owner.uid, 7, 'approve-video', { ...hostSeat, target: guestEntry }), {
    ['items/' + guestEntry]: { ...pending, status: 'approved', accepted: 7 },
  }))
  await assertSucceeds(commit(guest, id, command(guest.uid, 8, 'play-entry', { ...guestSeat, target: guestEntry }), {
    playback: selection,
  }))
  assert.equal((await read(owner, id, 'playback')).entryId, guestEntry)
  assert.equal((await read(owner, id, 'items/' + hostEntry)).status, 'approved')
})

test('room chat is bounded, append-only, and requires a current room seat', async () => {
  const id = unique()
  const owner = account('chat-owner')
  const guest = account('chat-guest')
  const outsider = account('chat-outsider')
  const recent = (user, limit = CHAT_MESSAGE_LIMIT) => query(at(user, id, 'chat'), orderByChild('sentAt'), limitToLast(limit))
  await create(owner, id)
  await join(owner, id, 1, 'start', '0')
  await apply(guest, id, 2)
  await assertFails(get(recent(guest)))
  await assertFails(get(recent(outsider)))
  const guestSession = await join(guest, id, 3, 'join', '1')
  const location = 'chat/' + unique()
  const message = { uid: guest.uid, name: guest.uid, text: 'Hello, room!', sentAt: serverTimestamp() }
  await assertFails(set(at(guest, id, location), { ...message, name: owner.uid }))
  await assertFails(set(at(guest, id, location), { ...message, uid: owner.uid }))
  await assertFails(set(at(guest, id, location), { ...message, text: ' \t\n ' }))
  await assertFails(set(at(guest, id, location), { ...message, text: 'a'.repeat(CHAT_TEXT_LIMIT + 1) }))
  await assertSucceeds(set(at(guest, id, location), message))
  await assertFails(set(at(guest, id, location), null))
  await assertFails(set(at(guest, id, location), { ...message, text: 'Updated' }))
  await assertFails(get(at(owner, id, 'chat')))
  await assertFails(get(recent(owner, CHAT_MESSAGE_LIMIT + 1)))
  const received = (await assertSucceeds(get(recent(owner)))).val()[location.split('/')[1]]
  assert.equal(received.text, message.text)
  assert.equal(typeof received.sentAt, 'number')
  await leave(guest, id, guestSession)
  await assertFails(get(recent(guest)))
  await assertFails(set(at(guest, id, 'chat/' + unique()), message))
})

test('expired links deny settings and reactivation while their identity stays reserved', async () => {
  const id = unique()
  const previous = account('expired-dj')
  const session = unique()
  const old = Date.now() - ROOM_RETENTION_MS - LEASE_MS - 1000
  await env.withSecurityRulesDisabled(async (context) => {
    await set(ref(context.database(), 'rooms/' + id), {
      meta: { creator: previous.uid, createdAt: old, started: true, settings: defaultSettings,
        command: command(previous.uid, 1, 'start', { session, slot: '0' }) },
      admissions: { [previous.uid]: admission(previous.uid, { requestedAt: old, everEntered: true, slot: '0' }) },
      seats: { 0: { uid: previous.uid, name: previous.uid, session, joined: 1 } },
      connections: { [previous.uid]: { [session]: { heartbeatAt: old } } },
    })
  })
  await assertFails(get(at(previous, id, 'meta/settings')))
  await assertFails(get(at(previous, id, 'seats')))
  await assertFails(create(previous, id))
})
