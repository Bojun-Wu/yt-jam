import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verifiedVideo, videoIdFromUrl } from '../src/youtube.ts'

const id = 'M7lc1UVf-VE'
const metadata = {
  id,
  status: { embeddable: true, privacyStatus: 'unlisted', madeForKids: false },
  snippet: { title: 'Test', liveBroadcastContent: 'none' },
  contentDetails: { duration: 'PT1H2M3S' },
}

test('all supported single-video URLs normalize to the same video ID', () => {
  for (const url of [
    'https://www.youtube.com/watch?v=' + id + '&t=12',
    'https://youtu.be/' + id,
    'https://www.youtube.com/shorts/' + id,
    'https://www.youtube.com/embed/' + id,
    'https://music.youtube.com/watch?v=' + id,
  ]) assert.equal(videoIdFromUrl(url), id)
  assert.throws(() => videoIdFromUrl('https://example.com/watch?v=' + id))
  assert.throws(() => videoIdFromUrl('https://www.youtube.com/playlist?list=' + id))
})

test('metadata gates playback and supplies an integral duration', () => {
  assert.deepEqual(verifiedVideo(metadata), { videoId: id, title: 'Test', duration: 3_723_000 })
  assert.throws(() => verifiedVideo({ ...metadata, status: { ...metadata.status, madeForKids: true } }))
  assert.throws(() => verifiedVideo({ ...metadata, status: { ...metadata.status, embeddable: false } }))
  assert.throws(() => verifiedVideo({ ...metadata, liveStreamingDetails: {} }))
  assert.throws(() => verifiedVideo({ ...metadata, status: { ...metadata.status, madeForKids: undefined } }))
})
