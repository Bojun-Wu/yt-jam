import { mediaTarget, type Playback, type Video } from './model.ts'

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/
const YOUTUBE = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'])

export function videoIdFromUrl(input: string) {
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    throw new Error('Enter a link to a single YouTube video.')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Enter a YouTube link.')
  const segments = url.pathname.split('/').filter(Boolean)
  let id: string | null = null
  if (url.hostname === 'youtu.be' && segments.length === 1) id = segments[0]
  if (YOUTUBE.has(url.hostname)) {
    if (url.pathname === '/watch') id = url.searchParams.get('v')
    if (segments.length === 2 && ['shorts', 'embed'].includes(segments[0])) id = segments[1]
  }
  if (!id || !VIDEO_ID.test(id)) throw new Error('Use a YouTube watch, youtu.be, Shorts, or embed link.')
  return id
}

interface VideoResponse {
  id: string
  status?: { embeddable?: boolean; privacyStatus?: string; madeForKids?: boolean }
  snippet?: { title?: string; liveBroadcastContent?: string; channelTitle?: string; thumbnails?: { medium?: { url?: string } } }
  contentDetails?: { duration?: string }
  liveStreamingDetails?: Record<string, unknown>
}

export function verifiedVideo(item: VideoResponse | undefined): Video {
  if (!item || !VIDEO_ID.test(item.id) || !item.status?.embeddable ||
      !['public', 'unlisted'].includes(item.status.privacyStatus ?? '')) {
    throw new Error('This video could not be found or does not allow embeds.')
  }
  if (item.status.madeForKids === true) throw new Error('Videos marked Made for Kids aren’t supported.')
  if (item.status.madeForKids !== false) throw new Error('The Made for Kids setting could not be verified.')
  if (item.snippet?.liveBroadcastContent !== 'none' || item.liveStreamingDetails) {
    throw new Error('The playlist supports prerecorded videos.')
  }
  const parts = /^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(item.contentDetails?.duration ?? '')
  const duration = parts ? (Number(parts[1] ?? 0) * 86400 + Number(parts[2] ?? 0) * 3600
    + Number(parts[3] ?? 0) * 60 + Number(parts[4] ?? 0)) * 1000 : 0
  if (!duration || duration > 8640000000) throw new Error('The video duration could not be verified.')
  return { videoId: item.id, title: item.snippet?.title?.slice(0, 150) || item.id, duration }
}

const recentlyVerified = new Map<string, { time: number; video: Video }>()

async function requestYouTube<T>(resource: 'search' | 'videos', options: Record<string, string>, signal?: AbortSignal) {
  const env = import.meta.env
  const key = env.VITE_YOUTUBE_API_KEY || (env.DEV && env.VITE_USE_EMULATORS === 'true' ? 'demo-key' : '')
  if (!key) throw new Error('Configure a YouTube Data API key to add videos.')
  const timeout = AbortSignal.timeout(12_000)
  const parameters = new URLSearchParams({ key, ...options })
  const response = await fetch(`https://www.googleapis.com/youtube/v3/${resource}?${parameters}`, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }).catch((error: unknown) => {
    if (signal?.aborted) throw error
    throw new Error('The YouTube request could not finish. Try again shortly.')
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    if (body?.error?.errors?.some((item: { reason?: string }) => /quota|dailyLimit/i.test(item.reason ?? ''))) {
      throw new Error(resource === 'search'
        ? 'YouTube search has reached its quota. Try adding the video by link.'
        : 'YouTube video lookups have reached their quota. Try again later.')
    }
    throw new Error(resource === 'search' ? 'YouTube search is unavailable. Try again or add a video by link.'
      : 'YouTube couldn’t verify this video. Try again shortly.')
  }
  return response.json() as Promise<T>
}

function videoDetails(ids: string[], signal?: AbortSignal) {
  return requestYouTube<{ items?: VideoResponse[] }>('videos', {
    id: ids.join(','), part: 'id,status,snippet,contentDetails,liveStreamingDetails',
    fields: 'items(id,status(embeddable,privacyStatus,madeForKids),snippet(title,liveBroadcastContent,channelTitle,thumbnails(medium(url))),contentDetails(duration),liveStreamingDetails)',
  }, signal)
}

export async function lookupVideo(id: string): Promise<Video> {
  if (!VIDEO_ID.test(id)) throw new Error('Invalid video ID.')
  const cached = recentlyVerified.get(id)
  if (cached && Date.now() - cached.time < 10 * 60 * 1000) return cached.video
  const data = await videoDetails([id])
  const video = verifiedVideo(data.items?.find((item) => item.id === id))
  recentlyVerified.set(id, { time: Date.now(), video })
  return video
}

export interface SearchResult {
  video: Video
  channel: string
  thumbnail?: string
}

export async function searchYouTube(query: string, signal: AbortSignal): Promise<SearchResult[]> {
  const matches = await requestYouTube<{ items?: { id?: { videoId?: string } }[] }>('search', {
    part: 'snippet', q: query, type: 'video', videoEmbeddable: 'true', maxResults: '15', fields: 'items(id(videoId))',
  }, signal)
  const ids = [...new Set((matches.items ?? []).flatMap(({ id }) => id?.videoId && VIDEO_ID.test(id.videoId) ? [id.videoId] : []))]
  if (!ids.length) return []
  const details = await videoDetails(ids, signal)
  const byId = new Map(details.items?.map((entry) => [entry.id, entry]))
  const results: SearchResult[] = []
  for (const id of ids) {
    const entry = byId.get(id)
    try {
      const video = verifiedVideo(entry)
      const url = entry?.snippet?.thumbnails?.medium?.url
      const thumbnail = url?.startsWith('https://i.ytimg.com/') ? url : undefined
      recentlyVerified.set(id, { time: Date.now(), video })
      results.push({ video, channel: entry?.snippet?.channelTitle ?? '', thumbnail })
    } catch {
      // Keep matches that pass the same playback checks as manually added links.
    }
  }
  return results
}

interface YouTubePlayer {
  destroy(): void
  playVideo(): void
  pauseVideo(): void
  cueVideoById(options: { videoId: string; startSeconds: number }): void
  loadVideoById(options: { videoId: string; startSeconds: number }): void
  seekTo(seconds: number, allowSeekAhead: boolean): void
  getCurrentTime(): number
  getPlayerState(): number
}

interface YouTubeAPI {
  Player: new (element: HTMLElement, options: {
    videoId: string
    width: string
    height: string
    playerVars: { playsinline: number; origin: string; autoplay: number; hl: string }
    events: {
      onReady: () => void
      onStateChange: (event: { data: number }) => void
      onError: () => void
      onAutoplayBlocked: () => void
    }
  }) => YouTubePlayer
}

const browser = () => window as Window & { YT?: YouTubeAPI; onYouTubeIframeAPIReady?: () => void }
let scriptPromise: Promise<YouTubeAPI> | undefined

interface Sample {
  time: number
  at: number
  state: number
}

type PlayerAction = 'play' | 'pause' | 'seek'
const RECOVERY_DRIFT_SECONDS = 3

function iframeApi(): Promise<YouTubeAPI> {
  const existing = browser().YT
  if (existing?.Player) return Promise.resolve(existing)
  if (scriptPromise) return scriptPromise
  const pending = new Promise<YouTubeAPI>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = 'https://www.youtube.com/iframe_api'
    const fail = () => {
      window.clearTimeout(timer)
      script.remove()
      reject(new Error('The YouTube player couldn’t load. A browser extension may be blocking it.'))
    }
    const timer = window.setTimeout(fail, 12_000)
    browser().onYouTubeIframeAPIReady = () => {
      const api = browser().YT
      if (!api?.Player) return fail()
      window.clearTimeout(timer)
      resolve(api)
    }
    script.addEventListener('error', fail, { once: true })
    document.head.append(script)
  })
  scriptPromise = pending.catch((error) => { scriptPromise = undefined; throw error })
  return scriptPromise
}

export class RoomPlayer {
  private player?: YouTubePlayer
  private playback: Playback | null = null
  private id = ''
  private loadedEntry = ''
  private ready = false
  private generation = 0
  private locallyPaused = false
  private blocked = false
  private failed = false
  private buffering = false
  private sample: Sample | null = null
  private guardUntil = 0
  private reportedVersion?: number
  private pausedSince?: number
  private readonly timer: number
  private readonly container: HTMLElement
  private readonly now: () => number
  private readonly notice: (message: string, action?: 'retry' | 'join') => void
  private readonly ended: () => void
  private readonly control: (action: PlayerAction, positionMs: number, version: number) => void

  constructor(
    container: HTMLElement,
    now: () => number,
    notice: (message: string, action?: 'retry' | 'join') => void,
    ended: () => void,
    control: (action: PlayerAction, positionMs: number, version: number) => void,
  ) {
    this.container = container
    this.now = now
    this.notice = notice
    this.ended = ended
    this.control = control
    this.timer = window.setInterval(() => this.poll(), 250)
  }

  update(playback: Playback | null, id: string, disconnected: boolean) {
    const changed = this.playback?.entryId !== playback?.entryId || this.id !== id
    const versionChanged = this.playback?.version !== playback?.version
    const sync = changed || versionChanged || this.locallyPaused !== disconnected
    if (versionChanged && this.reportedVersion !== undefined) {
      this.reportedVersion = undefined
      this.guardUntil = 0
    }
    this.playback = playback
    this.id = id
    this.locallyPaused = disconnected
    if (changed) {
      this.reset()
      this.failed = false
      this.blocked = false
      this.notice('')
    }
    if (!playback?.entryId || !id) {
      if (this.player || this.loadedEntry) this.reset()
      return
    }
    if (changed || (!this.player && !this.failed)) {
      if (this.loadedEntry === playback.entryId) return
      this.loadedEntry = playback.entryId
      void this.load(playback.entryId, id)
    } else if (sync && this.ready) this.apply()
  }

  private async load(entry: string, id: string) {
    const generation = ++this.generation
    this.ready = false
    try {
      await lookupVideo(id)
      const api = await iframeApi()
      if (generation !== this.generation || this.playback?.entryId !== entry) return
      const mount = document.createElement('div')
      this.container.replaceChildren(mount)
      const timeout = window.setTimeout(() => {
        if (generation === this.generation && !this.ready) {
          this.failed = true
          this.notice('The YouTube player didn’t respond. Check your browser extensions and try again.', 'retry')
        }
      }, 12_000)
      this.player = new api.Player(mount, {
        videoId: id, width: '100%', height: '100%',
        playerVars: { autoplay: 0, playsinline: 1, origin: window.location.origin, hl: 'en' },
        events: {
          onReady: () => {
            window.clearTimeout(timeout)
            if (generation !== this.generation || !this.player) return
            this.ready = true
            this.failed = false
            this.loadCurrent()
          },
          onStateChange: ({ data }) => {
            if (generation !== this.generation) return
            if (data === 3) {
              this.buffering = true
              this.pausedSince = undefined
            }
            if (data === 1 && this.blocked) { this.blocked = false; this.notice('') }
            if (data === 1 || data === 2) this.poll()
            if (data === 0) this.ended()
          },
          onError: () => {
            if (generation !== this.generation) return
            this.failed = true
            this.notice('This video couldn’t play in your YouTube player.', 'retry')
          },
          onAutoplayBlocked: () => {
            if (generation !== this.generation) return
            this.blocked = true
            this.notice('Tap to start playback in your browser.', 'join')
          },
        },
      })
    } catch (error) {
      if (generation !== this.generation) return
      this.failed = true
      this.notice(error instanceof Error ? error.message : 'The YouTube player couldn’t play this video.', 'retry')
    }
  }

  private loadCurrent() {
    if (!this.player || !this.id || !this.playback?.entryId) return
    const target = mediaTarget(this.playback, this.now(), this.locallyPaused)
    const options = { videoId: this.id, startSeconds: target.seconds }
    this.guardUntil = performance.now() + 750
    if (target.playing) this.player.loadVideoById(options)
    else this.player.cueVideoById(options)
  }

  private apply(manual = false, tolerance = 0.75) {
    if (!this.player || !this.ready || !this.playback?.entryId || this.failed) return
    const target = mediaTarget(this.playback, this.now(), this.locallyPaused)
    const state = this.player.getPlayerState()
    const drift = Math.abs(this.player.getCurrentTime() - target.seconds)
    if (!target.playing) {
      if ((state === 2 || state === 5) && drift < tolerance) return
      this.guardUntil = performance.now() + 750
      if (state !== 2 && state !== 5) this.player.pauseVideo()
      if (state === 2 && drift >= tolerance) this.player.seekTo(target.seconds, true)
      else if (drift >= tolerance) this.player.cueVideoById({ videoId: this.id, startSeconds: target.seconds })
      return
    }
    if (!manual && this.blocked) return
    if (manual || drift > tolerance || state !== 1) this.guardUntil = performance.now() + 750
    if (manual || drift > tolerance) {
      this.player.seekTo(target.seconds, true)
    }
    if (state !== 1 || manual) this.player.playVideo()
  }

  private poll() {
    const playback = this.playback
    if (!this.ready || !this.player || !playback?.entryId || this.locallyPaused || this.blocked || this.failed) return
    const state = this.player.getPlayerState()
    if (state !== 1 && state !== 2 && state !== 5) return
    if (state !== 2 || !playback.playing) this.pausedSince = undefined
    const time = this.player.getCurrentTime()
    if (!Number.isFinite(time)) return
    const at = performance.now()
    const previous = this.sample
    this.sample = { time, at, state }
    if (at < this.guardUntil) {
      // A pause can arrive before a player command's events settle. Keep the playing
      // sample so the next poll can still confirm the pause.
      if (state === 2 && playback.playing && previous?.state === 1 && !this.buffering) this.sample = previous
      return
    }

    const expected = mediaTarget(playback, this.now(), false).seconds
    if (!playback.playing && state === 1) {
      this.report('play', time, playback.version)
      return
    }
    if (playback.playing && state === 2 && !this.buffering) {
      if (previous?.state === 1) this.pausedSince ??= at
      if (this.pausedSince !== undefined && at - this.pausedSince >= 200) {
        this.pausedSince = undefined
        this.report('pause', time, playback.version)
      }
      return
    }
    if (!previous || at - previous.at > 1250) return
    const elapsed = (at - previous.at) / 1000
    const observedDelta = time - previous.time
    const jump = Math.abs(observedDelta - (previous.state === 1 ? elapsed : 0))
    const previousExpected = expected - (playback.playing ? elapsed : 0)
    const trackingRoom = Math.abs(previous.time - previousExpected) < 2
    if (jump > 1 && trackingRoom && (state === 1 || !playback.playing)) {
      // Ads and loading can reset the reported clock to zero. Wait for content when
      // a buffer/reset cannot be distinguished from a native seek.
      if (!(this.buffering && time < 2 && playback.playing)) {
        this.buffering = false
        this.report('seek', time, playback.version)
      }
    } else if (state === 1 && observedDelta > 0 && observedDelta < elapsed + 0.5) {
      const recovering = this.buffering
      this.buffering = false
      if (recovering && Math.abs(time - expected) > RECOVERY_DRIFT_SECONDS) this.apply()
    }
  }

  private report(action: PlayerAction, seconds: number, version: number) {
    this.reportedVersion = version
    this.guardUntil = performance.now() + 1250
    this.control(action, Math.round(seconds * 1000), version)
  }

  sync() { this.apply(true) }

  syncOnReturn() {
    this.sample = null
    this.pausedSince = undefined
    if (!this.player || this.locallyPaused || this.blocked) return
    if (this.player.getPlayerState() === 3) {
      this.buffering = true
      return
    }
    this.apply(false, RECOVERY_DRIFT_SECONDS)
  }

  retry() {
    if (!this.playback?.entryId || !this.id) return
    this.reset()
    this.failed = false
    this.blocked = false
    this.notice('')
    this.loadedEntry = this.playback.entryId
    void this.load(this.loadedEntry, this.id)
  }

  private reset() {
    this.generation++
    this.player?.destroy()
    this.player = undefined
    this.ready = false
    this.loadedEntry = ''
    this.sample = null
    this.buffering = false
    this.pausedSince = undefined
    this.reportedVersion = undefined
    this.container.replaceChildren()
  }

  destroy() {
    window.clearInterval(this.timer)
    this.reset()
  }
}
