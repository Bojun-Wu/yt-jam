import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  admissionStatus, mediaTarget, moveEntry, orderedEntries, positionAt, presenceAt, roomState, LEASE_MS, ROOM_RETENTION_MS,
} from '../src/model.ts'

const seat = (uid, joined) => ({ uid, name: uid, session: uid, joined })
const settings = { memberReview: true, memberEpoch: 2 }

test('ended or timed-out host immediately yields to the oldest remaining seat', () => {
  const time = 1_000_000
  const seats = { 0: seat('host', 1), 1: seat('next', 3), 2: seat('third', 9) }
  const leases = { host: { heartbeatAt: time - LEASE_MS }, next: { heartbeatAt: time }, third: { heartbeatAt: time } }
  assert.equal(presenceAt(seats, leases, time).online[0][1].uid, 'next')
  seats[0] = { ...seat('host', 21), session: 'new-host-session' }
  leases['new-host-session'] = { heartbeatAt: time + 1 }
  leases.host.endedAt = time + 1
  assert.deepEqual(presenceAt(seats, leases, time + 1).online.map(([, entry]) => entry.uid), ['next', 'third', 'host'])
})

test('the seven-day cutoff uses the last ended seat and elapsed content is clamped', () => {
  const last = 100_000_000
  const seats = { 0: seat('earlier', 1), 1: seat('last', 2) }
  const leases = {
    earlier: { heartbeatAt: last - 1000, endedAt: last - 500 },
    last: { heartbeatAt: last - LEASE_MS, endedAt: last + 1000 },
  }
  const presence = presenceAt(seats, leases, last)
  assert.equal(presence.emptyAt, last)
  assert.equal(presence.lastSlot, '1')
  assert.equal(roomState({ started: true }, presence, last + ROOM_RETENTION_MS - 1), 'dormant')
  assert.equal(roomState({ started: true }, presence, last + ROOM_RETENTION_MS), 'expired')
  const playback = { entryId: 'current', anchor: last - 1000, duration: 3000, playing: true, position: 700 }
  assert.equal(positionAt(playback, last), 1700)
  assert.equal(positionAt(playback, last + 100_000), 3000)
  assert.deepEqual(mediaTarget(playback, last, true), { playing: false, seconds: 1.7 })
})

test('re-enabling review preserves prior releases but never grants rejected or blocked users', () => {
  const member = { status: 'pending', epoch: 1, blocked: false }
  assert.equal(admissionStatus(member, settings), 'approved')
  assert.equal(admissionStatus({ ...member, blocked: true }, settings), 'blocked')
  assert.equal(admissionStatus({ ...member, status: 'rejected' }, settings), 'rejected')
  assert.equal(admissionStatus({ ...member, epoch: 2 }, settings), 'pending')
})

test('released videos append in submission order after ranked items', () => {
  const items = {
    previousA: { status: 'approved', accepted: 2, submitted: 2 },
    previousB: { status: 'approved', accepted: 3, submitted: 3 },
    pendingB: { status: 'pending', epoch: 1, submitted: 6 },
    pendingA: { status: 'pending', epoch: 1, submitted: 5 },
    direct: { status: 'approved', accepted: 10, submitted: 10 },
    held: { status: 'pending', epoch: 2, submitted: 12 },
  }
  const keys = orderedEntries(items, { previousB: 0, previousA: 1 }, { 1: 9 }, '').map(([key]) => key)
  assert.deepEqual(keys, ['previousB', 'previousA', 'pendingA', 'pendingB', 'direct'])
})

test('legacy playback remains at the head until ranked, while drag preserves the complete playlist', () => {
  const items = {
    current: { status: 'approved', accepted: 1 },
    next: { status: 'approved', accepted: 2 },
    last: { status: 'approved', accepted: 3 },
  }
  const keys = orderedEntries(items, { next: 0, last: 1 }, {}, 'current').map(([key]) => key)
  assert.deepEqual(keys, ['current', 'next', 'last'])
  assert.deepEqual(moveEntry(keys, 'current', 'last', true), ['next', 'last', 'current'])
  assert.deepEqual(moveEntry(keys, 'last', 'next', false), ['current', 'last', 'next'])
  assert.equal(moveEntry(keys, 'next', 'current', true), null)
  assert.equal(moveEntry(keys, 'next', 'missing', false), null)
})
