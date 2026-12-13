import { writeFileSync, readFileSync } from 'node:fs'
import { SEATS, LEASE_MS, ROOM_RETENTION_MS, DRAFT_MS, CHAT_MESSAGE_LIMIT, CHAT_TEXT_LIMIT } from '../src/model.ts'

const all = (...conditions) => '(' + conditions.join(' && ') + ')'
const any = (...conditions) => '(' + conditions.join(' || ') + ')'
const not = (condition) => '!(' + condition + ')'
const eq = (left, right) => `${left} === ${right}`
const literal = (value) => "'" + value + "'"
const child = (base, path) => `${base}.child(${literal(path)})`
const dynamic = (base, expression) => `${base}.child(${expression})`
const val = (base, key) => `${child(base, key)}.val()`
const exists = (base) => `${base}.exists()`
const same = (keys) => all(...keys.map((key) => eq(val('newData', key), val('data', key))))
const id = (expression) => `${expression}.matches(/^[A-Za-z0-9_-]{22}$/)`
const integer = (expression) => all(`${expression}.isNumber()`, `${expression}.val() >= 0`, `${expression}.val() % 1 === 0`)
const numberField = { '.validate': integer('newData') }
const booleanField = { '.validate': 'newData.isBoolean()' }
const nameField = { '.validate': "newData.isString() && newData.val().length > 0 && newData.val().length <= 32" }
const uidField = { '.validate': "newData.isString() && newData.val().matches(/^[A-Za-z0-9_-]{1,128}$/)" }
const idField = { '.validate': id('newData.val()') }
const slotField = { '.validate': "newData.val().matches(/^[0-7_]$/)" }
const schema = (fields, optional = [], extra = {}) => ({
  '.validate': `newData.hasChildren(${JSON.stringify(Object.keys(fields).filter((key) => !optional.includes(key)))})`,
  ...fields,
  '$other': { '.validate': false },
  ...extra,
})

const room = "root.child('rooms').child($roomId)"
const member = (base, uid = 'auth.uid') => dynamic(child(base, 'admissions'), uid)
const me = member(room)
const settings = child(room, 'meta/settings')
const started = (base) => eq(val(base, 'meta/started'), 'true')
const unblocked = all('auth !== null', `${val(me, 'blocked')} !== true`)
const draft = all(not(started(room)), eq(val(room, 'meta/creator'), 'auth.uid'),
  `now < ${val(room, 'meta/createdAt')} + ${DRAFT_MS}`)
const approved = (entry) => all(eq(val(entry, 'blocked'), 'false'), any(
  eq(val(entry, 'status'), "'approved'"),
  all(eq(val(entry, 'status'), "'pending'"), `${val(entry, 'epoch')} < ${val(settings, 'memberEpoch')}`),
))

const seats = Array.from({ length: SEATS }, (_, index) => literal(index))
const seat = (base, key) => dynamic(child(base, 'seats'), key)
const connection = (base, uid, session) => dynamic(dynamic(child(base, 'connections'), uid), session)
const seatConnection = (base, key) => connection(base, val(seat(base, key), 'uid'), val(seat(base, key), 'session'))
const live = (key) => {
  const lease = seatConnection(room, key)
  return all(exists(seat(room, key)), not(exists(child(lease, 'endedAt'))), `${val(lease, 'heartbeatAt')} > now - ${LEASE_MS}`)
}
const recent = (key) => {
  const lease = seatConnection(room, key)
  return all(exists(seat(room, key)), `${val(lease, 'heartbeatAt')} > now - ${ROOM_RETENTION_MS + LEASE_MS}`,
    any(not(exists(child(lease, 'endedAt'))), `${val(lease, 'endedAt')} > now - ${ROOM_RETENTION_MS}`))
}
const departed = (key) => {
  const lease = seatConnection(room, key)
  const deadline = `(${val(lease, 'heartbeatAt')} + ${LEASE_MS})`
  const end = val(lease, 'endedAt')
  return `(!${exists(seat(room, key))} ? 0 : (!${exists(child(lease, 'endedAt'))} || ${end} > ${deadline} ? ${deadline} : ${end}))`
}
const mine = val(me, 'slot')
const isMine = eq(val(seat(room, mine), 'uid'), 'auth.uid')
const online = any(...seats.map(live))
const retained = any(...seats.map(recent))
const activeMember = all(unblocked, exists(me), isMine, live(mine))
const host = all(activeMember, ...seats.map((key) => any(
  eq(key, mine), not(live(key)), `${val(seat(room, key), 'joined')} > ${val(seat(room, mine), 'joined')}`,
)))
const hasInvite = all(unblocked, any(draft, all(started(room), retained)))
const participant = all(hasInvite, approved(me))
const sharedContent = all(participant, any(activeMember, all(eq(val(me, 'everEntered'), 'true'), not(online))))

// The revision authorizes sibling writes only when this same atomic update advances it.
const command = (base) => child(base, 'meta/command')
const field = (base, name) => val(command(base), name)
const revision = (base) => field(base, 'revision')
const type = (base, ...types) => any(...types.map((value) => eq(field(base, 'type'), literal(value))))
const fresh = (base) => all('auth !== null', eq(field(base, 'actor'), 'auth.uid'), eq(revision(base), `${revision(room)} + 1`))
const action = (base, ...types) => all(fresh(base), type(base, ...types))
const target = (base, value) => eq(field(base, 'target'), value)
const item = (base, key) => dynamic(child(base, 'items'), key)
const release = (base, entry) => exists(dynamic(child(base, 'meta/videoReleases'), `'' + ${val(entry, 'epoch')}`))
const accepted = (base, entry) => all(exists(entry), any(eq(val(entry, 'status'), "'approved'"), release(base, entry)))
const pending = (base, entry) => all(eq(val(entry, 'status'), "'pending'"), not(release(base, entry)))
const ownSeatCommand = () => all(eq(val('newData', 'session'), val(seat(room, mine), 'session')), eq(val('newData', 'slot'), mine))

const nextRoom = 'newData.parent().parent()'
const targetUid = val('newData', 'target')
const targetMember = member(room, targetUid)
const targetSeat = val(targetMember, 'slot')
const newSlot = val('newData', 'slot')
const oldPlayback = child(room, 'playback')
const nextPlayback = child(nextRoom, 'playback')
const current = val(room, 'playback/entryId')
const selectedDeparture = departed(val('newData', 'lastSlot'))
const cutoff = `${selectedDeparture} > now - ${ROOM_RETENTION_MS}`
const mostRecent = all(...seats.map((key) => any(eq(key, val('newData', 'lastSlot')), `${departed(key)} <= ${selectedDeparture}`)))
const rawFrozen = `(${eq(val(oldPlayback, 'playing'), 'true')} && ${selectedDeparture} > ${val(oldPlayback, 'anchor')} ? ${val(oldPlayback, 'position')} + ${selectedDeparture} - ${val(oldPlayback, 'anchor')} : ${val(oldPlayback, 'position')})`
const frozen = `(${rawFrozen} > ${val(oldPlayback, 'duration')} ? ${val(oldPlayback, 'duration')} : ${rawFrozen})`

const claimed = all(
  eq(val(seat(nextRoom, newSlot), 'uid'), 'auth.uid'),
  eq(val(seat(nextRoom, newSlot), 'joined'), val('newData', 'revision')),
  eq(val(member(nextRoom), 'everEntered'), 'true'),
  eq(val(member(nextRoom), 'slot'), newSlot),
  eq(val(seatConnection(nextRoom, newSlot), 'heartbeatAt'), 'now'),
  not(exists(child(connection(room, 'auth.uid', val('newData', 'session')), 'endedAt'))),
)
const resume = any(not(exists(oldPlayback)), all(
  eq(val(nextPlayback, 'anchor'), 'now'),
  eq(val(nextPlayback, 'entryId'), current),
  eq(val(nextPlayback, 'position'), frozen),
  eq(val(nextPlayback, 'duration'), val(oldPlayback, 'duration')),
  eq(val(nextPlayback, 'playlist'), val(oldPlayback, 'playlist')),
  eq(val(nextPlayback, 'version'), `${val(oldPlayback, 'version')} + 1`),
  eq(val(nextPlayback, 'playing'), `(${current} !== '' && ${frozen} < ${val(oldPlayback, 'duration')})`),
))
const isClaim = all(
  approved(me), any(not(isMine), not(live(mine))), not(live(newSlot)), claimed,
  any(
    all(type(nextRoom, 'start'), draft, started(nextRoom)),
    all(type(nextRoom, 'join'), started(room), online),
    all(type(nextRoom, 'reopen'), started(room), not(online), eq(val(me, 'everEntered'), 'true'),
      cutoff, mostRecent, resume),
  ),
)
const navigation = ['advance', 'previous']
const transport = ['play', 'pause', 'seek', 'play-entry', ...navigation, 'finish']
const memberOps = ['add', 'remove', 'reorder', ...transport]
const hostOps = ['member-mode', 'video-mode', 'approve-member', 'reject-member', 'kick', 'unblock', 'approve-video', 'reject-video', 'add-host']
const requestOp = all(type(nextRoom, 'apply'), online, unblocked, not(approved(me)),
  any(not(exists(me)), eq(val(me, 'status'), "'rejected'")))
const moderation = all(host, ownSeatCommand(), type(nextRoom, ...hostOps), any(
  not(type(nextRoom, 'kick')),
  all(`${targetUid} !== auth.uid`, live(targetSeat), eq(val(seat(room, targetSeat), 'uid'), targetUid),
    eq(val(member(nextRoom, targetUid), 'blocked'), 'true'),
    eq(val(seatConnection(nextRoom, targetSeat), 'endedAt'), 'now')),
))
const playbackCommands = [...transport, 'reopen', 'add', 'add-host', 'approve-video', 'video-mode', 'remove', 'reorder']
const oldVersion = `(${exists(oldPlayback)} ? ${val(oldPlayback, 'version')} : 0)`
const playbackRoom = 'newData.parent()'
const selection = val('newData', 'entryId')
const selectedItem = item(playbackRoom, selection)
const initialPlay = all(
  any(not(exists(oldPlayback)), eq(current, "''")),
  `${selection} !== ''`, eq(val('newData', 'position'), '0'), eq(val('newData', 'playing'), 'true'),
  any(
    all(type(playbackRoom, 'add', 'add-host', 'approve-video'), target(playbackRoom, selection)),
    all(type(playbackRoom, 'video-mode'), eq(val(playbackRoom, 'meta/settings/videoReview'), 'false'),
      pending(room, item(room, selection))),
  ),
)
const needsVideoReview = all(type(nextRoom, 'add'), eq(val(settings, 'videoReview'), 'true'))
const chatText = [' ', '\t', '\r', '\n'].reduce((value, character) => `${value}.replace(${JSON.stringify(character)}, '')`, 'newData.val()')
const rules = {
  rules: {
    '.read': false,
    '.write': false,
    rooms: {
      $roomId: {
        '.write': all('auth !== null', id('$roomId'), '!data.exists()', 'newData.exists()',
          eq(val('newData', 'meta/creator'), 'auth.uid'), eq(val('newData', 'meta/createdAt'), 'now'),
          eq(val('newData', 'meta/started'), 'false'), eq(revision('newData'), '0'),
          type('newData', 'create'), eq(field('newData', 'actor'), 'auth.uid'),
          eq(val('newData', 'meta/settings/memberReview'), 'false'), eq(val('newData', 'meta/settings/videoReview'), 'false'),
          eq(val('newData', 'meta/settings/memberEpoch'), '0'), eq(val('newData', 'meta/settings/videoEpoch'), '0'),
          not(exists(child('newData', 'meta/videoReleases'))),
          ...['seats', 'connections', 'items', 'queueOrder', 'playback', 'chat'].map((key) => not(exists(child('newData', key))))),
        '.validate': 'newData.hasChild("meta")',
        meta: {
          '.read': participant,
          '.validate': 'newData.hasChildren(["creator", "createdAt", "started", "command", "settings"])',
          creator: uidField,
          createdAt: { ...numberField, '.read': all(unblocked, started(room), online) },
          started: { ...booleanField, '.write': all(action(nextRoom, 'start'), 'data.val() === false', 'newData.val() === true') },
          command: schema({
            revision: { ...numberField, '.read': hasInvite },
            type: { '.validate': 'newData.isString() && newData.val().length <= 20' },
            actor: uidField,
            session: { '.validate': any("newData.val() === '_'", id('newData.val()')) },
            slot: slotField,
            target: uidField,
            lastSlot: slotField,
          }, [], {
            '.write': all(fresh(nextRoom), 'newData.exists()', any(
              isClaim, requestOp, moderation, all(activeMember, ownSeatCommand(), type(nextRoom, ...memberOps)),
            )),
          }),
          settings: schema({
            memberReview: booleanField, videoReview: booleanField, memberEpoch: numberField, videoEpoch: numberField,
          }, [], {
            '.read': hasInvite,
            '.write': all('newData.exists()', any(
              all(action(nextRoom, 'member-mode'), same(['videoReview', 'videoEpoch']),
                `${val('newData', 'memberReview')} !== ${val('data', 'memberReview')}`,
                eq(val('newData', 'memberEpoch'), `${val('data', 'memberEpoch')} + (${eq(val('data', 'memberReview'), 'true')} ? 1 : 0)`)),
              all(action(nextRoom, 'video-mode'), same(['memberReview', 'memberEpoch']),
                `${val('newData', 'videoReview')} !== ${val('data', 'videoReview')}`,
                eq(val('newData', 'videoEpoch'), `${val('data', 'videoEpoch')} + (${eq(val('data', 'videoReview'), 'true')} ? 1 : 0)`),
                any(eq(val('newData', 'videoReview'), 'true'),
                  eq(val(dynamic(child(nextRoom, 'meta/videoReleases'), `'' + ${val('data', 'videoEpoch')}`), ''), revision(nextRoom)))),
            )),
          }),
          videoReleases: {
            $epoch: {
              ...numberField,
              '.write': all(action('newData.parent().parent().parent()', 'video-mode'), '!data.exists()',
                eq('$epoch', `'' + ${val(settings, 'videoEpoch')}`), eq(val(settings, 'videoReview'), 'true'),
                eq(val('newData.parent().parent()', 'settings/videoReview'), 'false'),
                eq('newData.val()', revision('newData.parent().parent().parent()'))),
            },
          },
          $other: { '.validate': false },
        },
        admissions: {
          '.read': host,
          $uid: schema({
            name: nameField,
            status: { '.validate': "newData.val() === 'approved' || newData.val() === 'pending' || newData.val() === 'rejected'" },
            epoch: numberField, requestedAt: numberField, slot: slotField, everEntered: booleanField, blocked: booleanField,
          }, [], {
            '.read': all('auth !== null', 'auth.uid === $uid', any(draft, all(started(room), retained))),
            '.validate': all('newData.hasChildren(["name","status","epoch","requestedAt","slot","everEntered","blocked"])',
              any(exists(room), all('$uid === auth.uid', eq(val('newData', 'slot'), "'_'"),
                eq(val('newData', 'everEntered'), 'false'), eq(val('newData', 'blocked'), 'false'),
                eq(val('newData', 'status'), "'approved'"), eq(val('newData', 'epoch'), '0'),
                eq(val('newData', 'requestedAt'), 'now')))),
            '.write': all('newData.exists()', any(
              all('auth.uid === $uid', action(nextRoom, 'apply'), eq(val('newData', 'blocked'), 'false'),
                eq(val('newData', 'everEntered'), `(${exists('data')} ? ${val('data', 'everEntered')} : false)`),
                eq(val('newData', 'slot'), `(${exists('data')} ? ${val('data', 'slot')} : '_')`),
                eq(val('newData', 'requestedAt'), 'now'), eq(val('newData', 'epoch'), val(settings, 'memberEpoch')),
                eq(val('newData', 'status'), `(${eq(val(settings, 'memberReview'), 'true')} ? 'pending' : 'approved')`)),
              all('auth.uid === $uid', action(nextRoom, 'start', 'join', 'reopen'),
                same(['name', 'status', 'epoch', 'requestedAt', 'blocked']),
                eq(val('newData', 'slot'), field(nextRoom, 'slot')), eq(val('newData', 'everEntered'), 'true')),
              all(action(nextRoom, 'approve-member', 'reject-member'), target(nextRoom, '$uid'),
                eq(val('data', 'status'), "'pending'"), `${val('data', 'epoch')} >= ${val(settings, 'memberEpoch')}`,
                eq(val('data', 'blocked'), 'false'), same(['name', 'epoch', 'requestedAt', 'slot', 'everEntered', 'blocked']),
                eq(val('newData', 'status'), `(${type(nextRoom, 'approve-member')} ? 'approved' : 'rejected')`)),
              all(action(nextRoom, 'kick', 'unblock'), target(nextRoom, '$uid'),
                same(['name', 'status', 'epoch', 'requestedAt', 'slot', 'everEntered']),
                eq(val('newData', 'blocked'), type(nextRoom, 'kick'))),
            )),
          }),
        },
        seats: {
          '.read': participant,
          $slot: schema({ uid: uidField, session: idField, name: nameField, joined: numberField }, [], {
            '.write': all("$slot.matches(/^[0-7]$/)", 'newData.exists()', action(nextRoom, 'start', 'join', 'reopen'),
              eq('$slot', field(nextRoom, 'slot')), eq(val('newData', 'uid'), 'auth.uid'),
              eq(val('newData', 'session'), field(nextRoom, 'session')), eq(val('newData', 'joined'), revision(nextRoom)),
              eq(val('newData', 'name'), val(me, 'name'))),
          }),
        },
        connections: {
          $uid: {
            $session: {
              '.read': all(participant, any(...seats.map((key) => all(
                eq(val(seat(room, key), 'uid'), '$uid'), eq(val(seat(room, key), 'session'), '$session'),
              )))),
              heartbeatAt: {
                ...numberField,
                '.write': all('auth !== null', 'auth.uid === $uid', 'newData.val() === now',
                  not(exists(child('data.parent()', 'endedAt'))), any(
                    all(action('newData.parent().parent().parent().parent()', 'start', 'join', 'reopen'),
                      eq('$session', field('newData.parent().parent().parent().parent()', 'session')), '!data.exists()'),
                    all(activeMember, eq(val(seat(room, mine), 'session'), '$session'), 'data.val() <= now - 30000'),
                  )),
              },
              endedAt: {
                ...numberField,
                '.write': all('auth !== null', id('$session'), '!data.exists()', 'newData.val() === now', any(
                  all('auth.uid === $uid', approved(me), any(draft, retained)),
                  all(action('newData.parent().parent().parent().parent()', 'kick'),
                    target('newData.parent().parent().parent().parent()', '$uid'),
                    eq(val(seat(room, val(member(room, '$uid'), 'slot')), 'session'), '$session')),
                )),
              },
              $other: { '.validate': false },
            },
          },
        },
        chat: {
          '.indexOn': 'sentAt',
          '.read': all(activeMember, "query.orderByChild === 'sentAt'", 'query.limitToLast > 0',
            `query.limitToLast <= ${CHAT_MESSAGE_LIMIT}`),
          $messageId: schema({
            uid: uidField,
            name: nameField,
            sentAt: numberField,
            text: { '.validate': `newData.isString() && newData.val().length <= ${CHAT_TEXT_LIMIT} && ${chatText}.length > 0` },
          }, [], {
            '.write': all(activeMember, id('$messageId'), '!data.exists()', 'newData.exists()',
              eq(val('newData', 'uid'), 'auth.uid'), eq(val('newData', 'name'), val(seat(room, mine), 'name')),
              eq(val('newData', 'sentAt'), 'now')),
          }),
        },
        items: {
          '.read': sharedContent,
          $entryId: schema({
            videoId: { '.validate': 'newData.val().matches(/^[A-Za-z0-9_-]{11}$/)' },
            title: { '.validate': 'newData.isString() && newData.val().length > 0 && newData.val().length <= 150' },
            duration: { '.validate': all(integer('newData'), 'newData.val() > 0', 'newData.val() <= 8640000000') },
            requester: uidField, submitted: numberField, epoch: numberField, accepted: numberField,
            status: { '.validate': "newData.val() === 'pending' || newData.val() === 'approved'" },
          }, [], {
            '.write': all(id('$entryId'), target(nextRoom, '$entryId'), any(
              all(action(nextRoom, 'add', 'add-host'), '!data.exists()', 'newData.exists()',
                eq(val('newData', 'requester'), 'auth.uid'), eq(val('newData', 'submitted'), revision(nextRoom)),
                eq(val('newData', 'epoch'), val(settings, 'videoEpoch')),
                eq(val('newData', 'status'), `(${needsVideoReview} ? 'pending' : 'approved')`),
                eq(val('newData', 'accepted'), `(${needsVideoReview} ? 0 : ${revision(nextRoom)})`)),
              all(action(nextRoom, 'approve-video'), pending(room, 'data'), 'newData.exists()',
                same(['videoId', 'title', 'duration', 'requester', 'submitted', 'epoch']),
                eq(val('newData', 'status'), "'approved'"), eq(val('newData', 'accepted'), revision(nextRoom))),
              all('!newData.exists()', any(
                all(action(nextRoom, 'reject-video'), pending(room, 'data')),
                all(action(nextRoom, 'remove'), accepted(room, 'data'), any(
                  `${current} !== $entryId`,
                  all(`${val(nextRoom, 'playback/entryId')} !== $entryId`,
                    eq(val(nextRoom, 'playback/version'), `${oldVersion} + 1`)),
                )),
              )),
            )),
          }),
        },
        queueOrder: {
          '.read': sharedContent,
          $entryId: {
            '.validate': all(integer('newData'), 'newData.val() < 100000'),
            '.write': all(id('$entryId'), any(
              all(action(nextRoom, 'reorder'), any('!newData.exists()', accepted(room, item(room, '$entryId')))),
              all(action(nextRoom, 'remove'), target(nextRoom, '$entryId'), '!newData.exists()'),
              all(action(nextRoom, ...transport, 'remove'), exists(oldPlayback), not(exists(child(oldPlayback, 'playlist'))),
                eq(val(nextRoom, 'playback/playlist'), 'true'),
                eq(val(nextRoom, 'playback/version'), `${oldVersion} + 1`),
                'newData.exists()', accepted(nextRoom, item(nextRoom, '$entryId'))),
            )),
          },
        },
        playback: schema({ entryId: { '.validate': any("newData.val() === ''", id('newData.val()')) },
          playing: booleanField, position: numberField, anchor: numberField, duration: numberField, version: numberField,
          playlist: { '.validate': 'newData.val() === true' },
        }, ['playlist'], {
          '.read': sharedContent,
          '.write': all(action('newData.parent()', ...playbackCommands), 'newData.exists()',
            eq(val('newData', 'version'), `${oldVersion} + 1`), eq(val('newData', 'anchor'), 'now'),
            `${val('newData', 'position')} <= ${val('newData', 'duration')}`,
            any(
              all(eq(val('newData', 'entryId'), "''"), eq(val('newData', 'duration'), '0'), eq(val('newData', 'playing'), 'false')),
              all(accepted('newData.parent()', selectedItem), eq(val('newData', 'duration'), val(selectedItem, 'duration'))),
            ),
            any(
              all(type(playbackRoom, 'reopen'), eq(selection, current)),
              all(eq(val('newData', 'playlist'), 'true'), any(
                initialPlay,
                all(type(playbackRoom, 'play-entry'), target(playbackRoom, selection),
                  eq(val('newData', 'position'), '0'), eq(val('newData', 'playing'), 'true')),
                all(type(playbackRoom, ...navigation), target(playbackRoom, current),
                  `${selection} !== ${current}`, eq(val('newData', 'position'), '0'), eq(val('newData', 'playing'), 'true')),
                all(type(playbackRoom, 'finish'), target(playbackRoom, current), eq(selection, current),
                  eq(val('newData', 'position'), val(oldPlayback, 'duration')), eq(val('newData', 'playing'), 'false')),
                all(type(playbackRoom, 'remove'), target(playbackRoom, current), `${selection} !== ${current}`,
                  not(exists(item(playbackRoom, current))), eq(val('newData', 'position'), '0')),
                all(type(playbackRoom, 'reorder'), not(exists(child(oldPlayback, 'playlist'))), eq(selection, current),
                  eq(val('newData', 'playing'), val(oldPlayback, 'playing'))),
                all(type(playbackRoom, 'pause', 'seek'), eq(selection, current),
                  eq(val('newData', 'playing'), all(type(playbackRoom, 'seek'), eq(val(oldPlayback, 'playing'), 'true')))),
                all(type(playbackRoom, 'play'), eq(val('newData', 'playing'), 'true'),
                  any(not(exists(oldPlayback)), eq(current, "''"), eq(selection, current))),
              )),
            )),
        }),
        $other: { '.validate': false },
      },
    },
  },
}

const path = new URL('../database.rules.json', import.meta.url)
const output = JSON.stringify(rules, null, 2) + '\n'
if (process.argv.includes('--check')) {
  if (readFileSync(path, 'utf8').replace(/\r\n/g, '\n') !== output) {
    console.error('database.rules.json is out of date. Run npm run rules.')
    process.exitCode = 1
  }
} else {
  writeFileSync(path, output)
}
