import './style.css'
import { connect, configured, connectionHelp } from './firebase'
import { admissionStatus, CHAT_TEXT_LIMIT, ID_PATTERN, positionAt, ROOM_RETENTION_MS, SEATS, type Video } from './model'
import { newId, Room } from './room'
import { enablePlaylistDrag } from './reorder'
import { lookupVideo, RoomPlayer, searchYouTube, videoIdFromUrl, type SearchResult } from './youtube'

const app = document.querySelector<HTMLElement>('#app')!
app.innerHTML = `
  <header class="topbar">
    <a class="brand" href="#" aria-label="YT Jam home"><span class="brand-icon" aria-hidden="true">▶</span><span>YT<span class="brand-accent"> Jam</span></span></a>
    <div id="header-actions" class="header-actions"></div>
  </header>
  <main id="main"></main>
  <div id="toast" class="toast" role="status" hidden></div>
  <dialog class="card invite-dialog" id="share-dialog" aria-labelledby="share-heading">
    <h2 id="share-heading">Share your room</h2>
    <p>Copy this link and send it to a friend.</p>
    <input id="share-link" aria-label="Invite link" readonly />
    <form method="dialog"><button class="secondary">Done</button></form>
  </dialog>
`
const main = app.querySelector<HTMLElement>('#main')!
const toast = app.querySelector<HTMLElement>('#toast')!
let firebaseConnection: ReturnType<typeof connect> | undefined
let room: Room | undefined
let player: RoomPlayer | undefined
let screen = ''
let queuedActions = 0
let actionTail = Promise.resolve()
let wantSeat = false
let attempted = ''
let changingRoute = 0
let toastTimeout = 0
let moderationOpen = false
let videoNotice = ''
let videoAction: 'retry' | 'join' | undefined
const regions = new Map<string, string>()
let searchRequest: AbortController | undefined
let lastSearch = ''
let searchResults = new Map<string, Video>()
const chatTime = new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' })
const namePrefixes = ['Apple', 'Apricot', 'Blueberry', 'Cherry', 'Clover', 'Cocoa', 'Kiwi', 'Lemon', 'Mango',
  'Maple', 'Mint', 'Peach', 'Pear', 'Pepper', 'Plum', 'Tangerine']
const nameAnimals = ['Badger', 'Bear', 'Bunny', 'Deer', 'Dove', 'Fox', 'Heron', 'Koala', 'Lynx',
  'Moth', 'Otter', 'Owl', 'Panda', 'Robin', 'Seal', 'Wren']
const [prefixIndex, animalIndex] = crypto.getRandomValues(new Uint8Array(2))
let nickname = `${namePrefixes[prefixIndex % namePrefixes.length]} ${nameAnimals[animalIndex % nameAnimals.length]}`
try {
  const saved = localStorage.getItem('yt-jam-nickname')
  if (saved && !/^Guest [A-Z0-9_-]{5}$/.test(saved)) nickname = saved
  else localStorage.setItem('yt-jam-nickname', nickname)
} catch { /* Storage may be unavailable. */ }

function rememberNickname(name: string) {
  nickname = name
  try { localStorage.setItem('yt-jam-nickname', name) } catch { /* The name still works in this tab. */ }
}

function byId<T extends HTMLElement = HTMLElement>(id: string) {
  return document.getElementById(id) as T | null
}

function useFirebase() {
  firebaseConnection ??= connect().catch((error) => {
    firebaseConnection = undefined
    throw error
  })
  return firebaseConnection
}

function escape(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character] ?? character)
}

function region(id: string, content: string) {
  if (regions.get(id) === content) return
  const element = byId(id)
  if (!element) return
  element.innerHTML = content
  regions.set(id, content)
}

function message(value: string) {
  toast.textContent = value
  toast.hidden = false
  window.clearTimeout(toastTimeout)
  toastTimeout = window.setTimeout(() => { toast.hidden = true }, 4800)
}

function displayTime(ms: number) {
  const seconds = Math.floor(ms / 1000)
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
    : `${minutes}:${String(seconds % 60).padStart(2, '0')}`
}

function mount(next: string, html: string) {
  if (screen === next) return
  searchRequest?.abort()
  searchRequest = undefined
  lastSearch = ''
  searchResults.clear()
  player?.destroy()
  player = undefined
  videoNotice = ''
  videoAction = undefined
  regions.clear()
  screen = next
  main.innerHTML = html
}

function home() {
  mount('home', `
    <div class="home">
      <section class="intro">
        <div class="intro-mark" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></div>
        <h1>Watch with friends<span>on YouTube</span></h1>
        <p>Share a link, build a playlist, and watch in sync.</p>
      </section>
      <div class="home-cards">
        <section class="card setup-card">
          <h2>Create a room</h2>
          <form id="create-form">
            <label for="creator-name">Your nickname</label>
            <input id="creator-name" name="name" autocomplete="nickname" maxlength="32" required value="${escape(nickname)}" />
            <button class="primary" type="submit">Create a room <span aria-hidden="true">→</span></button>
          </form>
        </section>
        <section class="card setup-card">
          <h2>Join a friend</h2>
          <form id="invite-form">
            <label for="invite-url">Invite link</label>
            <input id="invite-url" name="invite" type="url" autocomplete="off" required placeholder="Paste an invite link" />
            <button class="secondary" type="submit">Open invite <span aria-hidden="true">↗</span></button>
          </form>
        </section>
      </div>
      ${configured ? '' : '<p class="setup-note">Set up Firebase to get started. See the README for local emulator and Spark setup.</p>'}
    </div>
  `)
}

function gateway(state: string, title: string, details: string, content = '') {
  mount('gateway-' + state, `
    <div class="gateway"><section class="card gateway-card">
      <h1>${escape(title)}</h1><p>${escape(details)}</p>
      ${content}
      <a class="text-link" href="#">Back to home</a>
    </section></div>
  `)
}

function roomShell(active: Room) {
  if (screen === 'room') return
  mount('room', `
    <div class="room-layout">
      <section class="watch">
        <div class="room-heading"><h1>Watch room</h1><span class="presence" id="presence"></span></div>
        <div class="player-frame">
          <div id="player-mount"></div>
          <div id="player-empty" class="player-empty"><span class="stage-icon" aria-hidden="true">▶</span><p>${escape('Ready to watch')}</p></div>
        </div>
        <div class="player-controls" aria-label="Room playback controls">
          <div id="now-playing"></div>
          <label class="seek-label" for="seek">Playback position</label>
          <input id="seek" type="range" min="0" max="0" value="0" aria-label="Playback position" />
          <div class="control-row">
            <span id="timecode" class="timecode"></span>
            <div id="play-buttons" class="play-buttons"></div>
            <button class="quiet sync-button" data-action="sync">Sync to room</button>
          </div>
        </div>
        <div id="player-notice" class="player-notice" aria-live="polite"></div>
        <section class="card people-panel"><h2>People online</h2><div id="people" class="people"></div></section>
      </section>
      <aside class="sidebar">
        <section class="card chat-panel" aria-labelledby="chat-heading">
          <h2 id="chat-heading">Room chat</h2>
          <div id="chat-log" class="chat-log" role="log" aria-labelledby="chat-heading" tabindex="0"></div>
          <form id="chat-form" class="add-fields">
            <input id="chat-message" name="message" aria-label="Message" maxlength="${CHAT_TEXT_LIMIT}" required
              autocomplete="off" placeholder="Write a message" />
            <button id="send-message" class="primary" type="submit">Send</button>
          </form>
        </section>
        <section class="card search-panel">
          <form id="search-form">
            <label for="search-query">Search YouTube</label>
            <div class="add-fields">
              <input id="search-query" name="query" type="search" required maxlength="120" placeholder="Song, artist, or video title" />
              <button class="primary" type="submit">Search</button>
            </div>
          </form>
          <p id="search-status" class="search-status" role="status" hidden></p>
          <div id="search-results"></div>
          <details id="add-by-link">
            <summary>Add by link</summary>
            <form id="add-form" class="add-form">
              <label for="video-url">YouTube video link</label>
              <div class="add-fields">
                <input id="video-url" name="video" type="url" autocomplete="off" required placeholder="Paste a YouTube link" />
                <button class="secondary" type="submit">Add</button>
              </div>
            </form>
          </details>
        </section>
        <section class="card queue-panel">
          <div class="section-heading"><h2>Playlist</h2><span id="queue-count" class="count"></span></div>
          <div id="queue" aria-label="Playlist tracks" tabindex="0"></div>
          <div id="my-pending"></div>
        </section>
        <div id="moderation"></div>
      </aside>
    </div>
  `)
  player = new RoomPlayer(byId('player-mount')!, () => active.now, (notice, action) => {
    videoNotice = notice
    videoAction = action
    showPlayerNotice()
  }, () => {
    const version = active.playback?.version
    if (active.connected && active.mySeat && active.playback?.playing) {
      void act(async () => {
        if (room === active && active.playback?.version === version) {
          await active.control('advance', undefined, true).catch(() => undefined)
        }
      })
    }
  }, (action, position, version) => {
    if (!active.connected || !active.mySeat) return
    void act(async () => {
      if (room === active && active.playback?.version === version) await active.control(action, position)
    })
  })
}

function showPlayerNotice() {
  region('player-notice', videoNotice ? `<span>${escape(videoNotice)}</span>${videoAction
    ? `<button class="quiet" data-action="${videoAction === 'join' ? 'sync' : 'retry'}">${videoAction === 'join' ? 'Join playback' : 'Retry player'}</button>` : ''}` : '')
}

function showRoom(active: Room) {
  roomShell(active)
  const playback = active.playback
  const item = playback?.entryId ? active.items[playback.entryId] : undefined
  const duration = playback?.duration ?? 0
  const position = playback ? positionAt(playback, active.now) : 0
  const queue = active.queue
  const currentIndex = queue.findIndex(([id]) => id === playback?.entryId)
  const disabled = active.connected ? '' : ' disabled'
  const pending = active.pending
  region('presence', `<i></i> ${active.connected ? `${active.presence.online.length} / ${SEATS} online` : 'Reconnecting'}`)
  const placeholder = byId('player-empty')!
  placeholder.hidden = Boolean(item)
  if (!item) placeholder.querySelector('p')!.textContent = queue.length ? 'Press play to start' : 'Search YouTube to start'
  const playerStatus = playback?.playing ? 'Now playing' : duration > 0 && position >= duration ? 'Finished' : 'Paused'
  region('now-playing', item && playback ? `<div><h2>${escape(item.title)}</h2><span>${playerStatus}</span></div>`
    : queue.length ? `<h2>${escape(queue[0][1].title)}</h2><span>Up next</span>` : '<h2>Nothing playing</h2>')
  const seek = byId<HTMLInputElement>('seek')!
  seek.disabled = !item || !active.connected
  seek.max = String(duration)
  if (document.activeElement !== seek) seek.value = String(position)
  region('timecode', `${displayTime(position)} <span> / </span> ${displayTime(duration)}`)
  region('play-buttons', `
    <button class="secondary media-button" data-action="previous" aria-label="Previous track"${currentIndex > 0 ? disabled : ' disabled'}><span class="transport-icon icon-previous" aria-hidden="true"></span></button>
    <button class="primary media-button" data-action="${playback?.playing ? 'pause' : 'play'}"
      aria-label="${playback?.playing ? 'Pause for everyone' : 'Play for everyone'}"${!item && !queue.length ? ' disabled' : disabled}>
      <span class="transport-icon ${playback?.playing ? 'icon-pause' : 'icon-play'}" aria-hidden="true"></span>
    </button>
    <button class="secondary media-button" data-action="advance" aria-label="Next track"${currentIndex >= 0 && currentIndex < queue.length - 1 ? disabled : ' disabled'}><span class="transport-icon icon-next" aria-hidden="true"></span></button>`)
  region('people', active.presence.online.map(([, seat], index) => `
    <div class="person"><span class="avatar" aria-hidden="true">${escape(Array.from(seat.name)[0] ?? '・')}</span>
      <span>${escape(seat.name)}${seat.uid === active.uid ? ' (you)' : ''}</span>
      ${index === 0 ? '<span class="host-label">Host</span>' : ''}
      ${active.host && seat.uid !== active.uid ? `<button class="quiet danger" data-action="kick" data-id="${escape(seat.uid)}">Remove member</button>` : ''}
    </div>`).join(''))
  region('queue-count', String(queue.length))
  const queuePanel = byId('queue')!
  const previousTrack = queuePanel.querySelector<HTMLElement>('.queue-item[aria-current="true"]')?.dataset.entry
  const previousScroll = queuePanel.scrollTop
  const focusedEntry = document.activeElement?.closest<HTMLElement>('.drag-handle')?.closest<HTMLElement>('.queue-item')?.dataset.entry
  region('queue', queue.length ? `<ol class="queue-list">${queue.map(([id, video], index) => `
    <li class="queue-item" data-entry="${id}"${index === currentIndex ? ' aria-current="true"' : ''}>
      <button class="quiet drag-handle" title="Drag or use the arrow keys" aria-label="Reorder ${escape(video.title)}"${queue.length > 1 ? disabled : ' disabled'}>⠿</button>
      <span class="queue-index">${index + 1}</span><button type="button" class="queue-title" data-action="play-entry" data-id="${id}"${disabled}>
      <strong>${escape(video.title)}</strong>
      <span>${displayTime(video.duration)}${index === currentIndex ? ' · Current track' : ''}</span></button>
      <div class="queue-actions">
        <a class="quiet queue-link" href="https://www.youtube.com/watch?v=${escape(video.videoId)}" target="_blank" rel="noopener noreferrer"
          aria-label="Open ${escape(video.title)} on YouTube" title="Open on YouTube"><span aria-hidden="true">↗</span></a>
        <button class="quiet danger" data-action="remove" data-id="${id}" aria-label="Remove ${escape(video.title)}"${disabled}>×</button>
      </div>
    </li>`).join('')}</ol>` : '<p class="empty-state">No videos in the playlist yet.</p>')
  if (focusedEntry && document.activeElement === document.body) {
    queuePanel.querySelector<HTMLButtonElement>(`[data-entry="${focusedEntry}"] .drag-handle`)?.focus({ preventScroll: true })
  }
  if (queuePanel.scrollHeight > queuePanel.clientHeight) {
    const currentTrack = queuePanel.querySelector<HTMLElement>('.queue-item[aria-current="true"]')
    if (currentTrack && currentTrack.dataset.entry !== previousTrack) {
      const row = currentTrack.getBoundingClientRect()
      const list = queuePanel.getBoundingClientRect()
      queuePanel.scrollTop += row.top - list.top + (row.height - queuePanel.clientHeight) / 2
    } else if (queuePanel.scrollTop !== previousScroll) {
      queuePanel.scrollTop = previousScroll
    }
  }
  const ownPending = active.host ? [] : pending.filter(([, entry]) => entry.requester === active.uid)
  region('my-pending', ownPending.length ? `<div class="proposals"><h3>Awaiting approval</h3>
    <ul>${ownPending.map(([, entry]) => `<li>${escape(entry.title)}</li>`).join('')}</ul></div>` : '')
  showModeration(active)
  showChat(active)
  player?.update(playback, item?.videoId ?? '', !active.connected)
  showPlayerNotice()
}

function showChat(active: Room) {
  const log = byId('chat-log')!
  const form = byId<HTMLFormElement>('chat-form')!
  const available = active.chatStatus === 'ready'
  const nearEnd = log.scrollHeight - log.clientHeight - log.scrollTop < 32
  byId<HTMLInputElement>('chat-message')!.disabled = !available || !active.connected
  byId<HTMLButtonElement>('send-message')!.disabled = !available || !active.connected || form.dataset.sending === 'true'
  const empty = active.chatStatus === 'unavailable' ? 'Chat is unavailable in this room.'
    : available ? 'No messages yet.' : 'Loading chat…'
  const html = active.messages.length ? `<ol>${active.messages.map(([, entry]) => `
    <li class="chat-entry${entry.uid === active.uid ? ' own-message' : ''}">
      <span class="chat-name">${escape(entry.name)}</span>
      <time datetime="${new Date(entry.sentAt).toISOString()}">${chatTime.format(entry.sentAt)}</time>
      <p>${escape(entry.text)}</p>
    </li>`).join('')}</ol>` : `<p class="empty-state">${empty}</p>`
  if (regions.get('chat-log') !== html) {
    region('chat-log', html)
    if (nearEnd) log.scrollTop = log.scrollHeight
  }
}

function showSearchResults(results: SearchResult[]) {
  searchResults = new Map(results.map(({ video }) => [video.videoId, video]))
  region('search-results', results.length ? `<ul class="search-list" aria-label="YouTube search results">
    ${results.map(({ video, channel, thumbnail }) => `<li class="search-result">
      ${thumbnail ? `<img src="${escape(thumbnail)}" alt="" width="88" height="50" loading="lazy" />` : ''}
      <div class="search-result-title">
        <strong>${escape(video.title)}</strong><span>${channel ? escape(channel) + ' · ' : ''}${displayTime(video.duration)}</span>
      </div>
      <button class="secondary search-add" data-action="add-result" data-id="${video.videoId}"
        aria-label="Add ${escape(video.title)}">Add</button>
    </li>`).join('')}
  </ul>` : '')
}

async function runSearch(form: HTMLFormElement, query: string) {
  if (!query || query === lastSearch) return
  searchRequest?.abort()
  const request = new AbortController()
  searchRequest = request
  lastSearch = query
  showSearchResults([])
  const status = byId('search-status')!
  status.hidden = false
  status.textContent = 'Searching YouTube…'
  try {
    const results = await searchYouTube(query, request.signal)
    if (!form.isConnected || request.signal.aborted) return
    showSearchResults(results)
    status.textContent = results.length ? '' : 'No playable results. Try a different title or add by link.'
    status.hidden = results.length > 0
  } catch (error) {
    if (!form.isConnected || request.signal.aborted) return
    lastSearch = ''
    status.textContent = error instanceof Error ? error.message : 'YouTube search is unavailable.'
  } finally {
    if (searchRequest === request) searchRequest = undefined
  }
}

async function addToPlaylist(active: Room, video: Video) {
  if (active !== room) return
  const pending = await active.add(video)
  message(pending ? 'Submitted for host approval.' : 'Added to the playlist.')
}

async function sendChat(active: Room, form: HTMLFormElement) {
  if (form.dataset.sending === 'true') return
  const input = byId<HTMLInputElement>('chat-message')!
  if (!input.value.trim()) return
  const draft = input.value
  form.dataset.sending = 'true'
  showChat(active)
  try {
    await active.sendMessage(draft)
    if (input.value === draft) input.value = ''
    const log = byId('chat-log')
    if (active === room && log) log.scrollTop = log.scrollHeight
  } catch {
    if (active === room) message('The message could not be sent. Try again.')
  } finally {
    delete form.dataset.sending
    if (form.isConnected) showChat(active)
  }
}

function showModeration(active: Room) {
  if (!active.host || !active.meta) {
    region('moderation', '')
    return
  }
  const { settings } = active.meta
  const requests = Object.entries(active.admissions).filter(([, entry]) => admissionStatus(entry, settings) === 'pending')
    .sort(([, a], [, b]) => a.requestedAt - b.requestedAt)
  const pending = active.pending
  const blocked = Object.entries(active.admissions).filter(([, entry]) => entry.blocked)
  const count = requests.length + pending.length
  region('moderation', `
    <section class="card moderator-panel">
      <button class="moderator-toggle" data-action="moderation" aria-expanded="${moderationOpen}">
        <span>Host settings ${count ? `<span class="count">${count}</span>` : ''}</span><span aria-hidden="true">${moderationOpen ? '−' : '+'}</span>
      </button>
      ${moderationOpen ? `
        <div class="moderator-body">
          <div class="mode"><span>Approve new members</span><button role="switch" aria-label="Approve new members" aria-checked="${settings.memberReview}" data-action="member-mode" class="switch"><i></i></button></div>
          <div class="mode"><span>Approve new videos</span><button role="switch" aria-label="Approve new videos" aria-checked="${settings.videoReview}" data-action="video-mode" class="switch"><i></i></button></div>
          ${requests.length ? `<div class="proposals"><h3>Member requests</h3>${requests.map(([id, entry]) =>
            moderationRow(entry.name, id, 'approve-member', 'reject-member')).join('')}</div>` : ''}
          ${pending.length ? `<div class="proposals"><h3>Video requests</h3>${pending.map(([id, entry]) =>
            moderationRow(entry.title, id, 'approve-video', 'reject-video')).join('')}</div>` : ''}
          ${blocked.length ? `<div class="proposals"><h3>Blocked members</h3>${blocked.map(([id, entry]) => `<div class="review-row">
            <span>${escape(entry.name)}</span><button class="quiet" data-id="${escape(id)}" data-action="unblock">Unblock</button></div>`).join('')}</div>` : ''}
        </div>` : ''}
    </section>`)
}

function moderationRow(label: string, id: string, approve: string, reject: string) {
  return `<div class="review-row"><span>${escape(label)}</span><div>
    <button class="quiet" data-id="${escape(id)}" data-action="${approve}">Approve</button>
    <button class="quiet danger" data-id="${escape(id)}" data-action="${reject}">Decline</button>
  </div></div>`
}

function refresh() {
  const active = room
  if (!active) { region('header-actions', ''); return }
  active.clearEndedSession()
  if (active.mySeat) {
    wantSeat = true
    region('header-actions', '<button class="secondary" data-action="copy">Copy invite</button><button class="quiet" data-action="leave">Leave</button>')
    showRoom(active)
    return
  }
  region('header-actions', '')
  if (active.admission?.blocked) {
    wantSeat = false
    gateway('blocked', 'You were removed', 'The host must unblock you before you can rejoin.')
  } else if (active.unavailable || active.state === 'expired') {
    gateway('expired', 'Invite unavailable', 'This room is missing or its seven-day invite has expired.')
  } else if (active.state === 'draft') {
    gateway('draft', 'Opening your room', 'You can copy the invite when the room is ready.')
    automaticClaim(active, 'start')
  } else if (active.state === 'dormant') {
    const eligible = active.admission?.everEntered
    const deadline = new Date((active.presence.emptyAt ?? 0) + ROOM_RETENTION_MS).toLocaleString('en')
    gateway('dormant', 'Room is paused', eligible ? `Reopen by ${deadline} to resume playback.` : 'You can join once a previous member reopens the room.',
      eligible ? '<button class="primary" data-action="reopen">Reopen room →</button>' : '')
  } else if (active.status === 'approved') {
    if (active.state !== 'active') {
      gateway('loading', 'Connecting', 'Getting the room ready.')
      return
    }
    if (active.presence.online.some(([, seat]) => seat.uid === active.uid && seat.session !== active.session?.id)) {
      gateway('duplicate', 'Open in another tab', 'Leave in the other tab before joining here.')
      return
    }
    gateway('approved', 'Ready to join', 'Playback will sync when you join.',
      '<button class="primary" data-action="join">Join room →</button>')
    if (wantSeat || !active.admission?.everEntered) automaticClaim(active, 'join')
  } else if (active.status === 'pending') {
    wantSeat = true
    gateway('pending', 'Waiting for approval', 'You’ll join automatically once the host approves and a spot is available.')
  } else if (active.guestOpen === false) {
    gateway('waiting', 'Nobody is in the room', 'You can join once a previous member reopens the room.')
  } else if (active.guestOpen) {
    const needsReview = active.status === 'rejected'
    gateway(needsReview ? 'rejected' : 'join', needsReview ? 'Request declined' : 'Join the watch room',
      needsReview ? 'You can send another request.' : 'Pick a nickname to join.', `<form id="join-form">
      <label for="guest-name">Your nickname</label><input id="guest-name" name="name" autocomplete="nickname" required maxlength="32"
        value="${escape(active.admission?.name ?? nickname)}" /><button class="primary" type="submit">Continue →</button></form>`)
  } else {
    gateway('loading', 'Connecting', 'Getting the room ready.')
  }
}

function automaticClaim(active: Room, type: 'start' | 'join') {
  if (queuedActions || !active.connected || active.session) return
  const key = `${active.id}/${type}/${active.presence.online.length}/${active.meta?.command.revision}`
  if (key === attempted) return
  attempted = key
  void act(() => active.claim(type))
}

function act(operation: () => unknown | Promise<unknown>) {
  queuedActions++
  const task = actionTail.then(async () => {
    try {
      await operation()
    } catch (error) {
      const text = error instanceof Error ? error.message : ''
      message(/permission.denied/i.test(text) ? 'The room state or your permissions changed. Try again.' : text || 'The action could not be completed. Try again.')
    } finally {
      queuedActions--
      refresh()
    }
  })
  actionTail = task
  return task
}

function idFromHash(hash: string) {
  const candidate = /^#\/room\/([^/?]+)$/.exec(hash)?.[1]
  return candidate && ID_PATTERN.test(candidate) ? candidate : null
}

async function route() {
  const revision = ++changingRoute
  const nextId = idFromHash(location.hash)
  if (room?.id === nextId) return
  const previous = room
  room = undefined
  if (previous) {
    await previous.leave().catch(() => undefined)
    previous.close()
  }
  if (revision !== changingRoute) return
  region('header-actions', '')
  if (!nextId) { home(); return }
  if (!configured) { gateway('configuration', 'Firebase is not configured', 'See the README for Firebase setup.'); return }
  gateway('loading', 'Connecting', 'Getting the room ready.')
  try {
    const connection = await useFirebase()
    if (revision !== changingRoute) return
    wantSeat = false
    attempted = ''
    moderationOpen = false
    room = new Room(connection, nextId, refresh)
    room.connect()
  } catch {
    gateway('firebase', 'Couldn’t connect', connectionHelp())
  }
}

app.addEventListener('submit', (event) => {
  if (!(event.target instanceof HTMLFormElement)) return
  event.preventDefault()
  const form = event.target
  const values = new FormData(form)
  const name = String(values.get('name') ?? '').trim()
  const active = room
  if (form.id === 'invite-form') {
    const id = idFromHash(new URL(String(values.get('invite')), location.href).hash)
    if (id) location.hash = '/room/' + id
    else message('Enter a valid room invite.')
  } else if (form.id === 'create-form') {
    if (!name) { message('Enter a nickname.'); return }
    if (!configured) { message('Configure Firebase first.'); return }
    rememberNickname(name)
    void act(async () => {
      const created = new Room(await useFirebase(), newId(), () => undefined)
      await created.create(name)
      location.hash = '/room/' + created.id
    })
  } else if (form.id === 'join-form' && active && name) {
    rememberNickname(name)
    wantSeat = true
    void act(() => active.apply(name))
  } else if (form.id === 'search-form' && active) {
    void runSearch(form, String(values.get('query') ?? '').trim())
  } else if (form.id === 'chat-form' && active) {
    void sendChat(active, form)
  } else if (form.id === 'add-form' && active && form.dataset.submitting !== 'true') {
    form.dataset.submitting = 'true'
    void act(async () => {
      try {
        const id = videoIdFromUrl(String(values.get('video')))
        const video = await lookupVideo(id)
        if (active !== room) return
        await addToPlaylist(active, video)
        form.reset()
      } finally {
        delete form.dataset.submitting
      }
    })
  }
})

enablePlaylistDrag(app, (id, anchor, after) => {
  const active = room
  if (active?.connected) void act(() => active.move(id, anchor, after))
})

app.addEventListener('change', (event) => {
  const active = room
  if (active && event.target instanceof HTMLInputElement && event.target.id === 'seek') {
    const position = Number(event.target.value)
    void act(() => active.control('seek', position))
  }
})

app.addEventListener('click', (event) => {
  const active = room
  if (!active || !(event.target instanceof Element)) return
  const button = event.target.closest<HTMLButtonElement>('button[data-action]')
  if (!button) {
    const entry = event.target.closest<HTMLElement>('.queue-item')?.dataset.entry
    if (entry && active.connected && !event.target.closest('button, a')) void act(() => active.playEntry(entry))
    return
  }
  const action = button.dataset.action
  const id = button.dataset.id ?? ''
  switch (action) {
    case 'moderation':
      moderationOpen = !moderationOpen
      showModeration(active)
      break
    case 'sync': player?.sync(); break
    case 'retry': player?.retry(); break
    case 'copy':
      void copyInvite()
      break
    case 'leave':
      wantSeat = false
      void act(async () => { await active.leave(); location.hash = '' })
      break
    case 'join': case 'reopen':
      wantSeat = true
      void act(() => active.claim(action))
      break
    case 'play': case 'pause': case 'advance': case 'previous': void act(() => active.control(action)); break
    case 'play-entry': void act(() => active.playEntry(id)); break
    case 'add-result': {
      const video = searchResults.get(id)
      if (video && active.connected && !button.disabled) {
        button.disabled = true
        void act(() => addToPlaylist(active, video)).finally(() => { button.disabled = false })
      }
      break
    }
    case 'remove': void act(() => active.remove(id)); break
    case 'member-mode': case 'video-mode': void act(() => active.changeMode(action === 'member-mode' ? 'member' : 'video')); break
    case 'approve-member': case 'reject-member': case 'kick': case 'unblock': void act(() => active.moderateMember(action, id)); break
    case 'approve-video': case 'reject-video': void act(() => active.moderateVideo(action, id)); break
  }
})

async function copyInvite() {
  try {
    await navigator.clipboard.writeText(location.href)
    message('Invite copied.')
  } catch {
    const dialog = byId<HTMLDialogElement>('share-dialog')!
    const input = byId<HTMLInputElement>('share-link')!
    input.value = location.href
    dialog.showModal()
    input.select()
  }
}

window.addEventListener('hashchange', () => void route())
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    room?.tick()
    player?.syncOnReturn()
  }
})
window.setInterval(() => room?.tick(), 1000)
void route()
