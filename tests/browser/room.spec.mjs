import { test, expect } from '@playwright/test'

const videos = {
  M7lc1UVf_VE: 'First song',
  abcDEfgHIjk: 'Second song',
}

async function stubYouTube(context, mode = '') {
  await context.addInitScript((initialMode) => { window.testMode = initialMode }, mode)
  await context.route('https://www.googleapis.com/youtube/v3/search?*', async (route) => {
    const query = new URL(route.request().url()).searchParams.get('q')
    const items = query === 'Second song' ? [
      { id: { videoId: 'abcDEfgHIjk' } }, { id: { videoId: 'CHILDsVideo' } },
    ] : []
    await route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { items } })
  })
  await context.route('https://www.googleapis.com/youtube/v3/videos?*', async (route) => {
    const ids = new URL(route.request().url()).searchParams.get('id').split(',')
    await route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { items: ids.map((id) => ({
      id,
      status: { madeForKids: id === 'CHILDsVideo', privacyStatus: 'public', embeddable: true },
      snippet: { title: videos[id] ?? 'Kids video', liveBroadcastContent: 'none', channelTitle: 'Sample Channel' },
      contentDetails: { duration: 'PT2M' },
    })) } })
  })
  await context.route('https://www.youtube.com/iframe_api', (route) => route.fulfill({
    contentType: 'text/javascript',
    body: `
      window.testPlayer = { state: -1, position: 0, seekCount: 0, playCount: 0, video: '', started: 0 };
      window.YT = { Player: class {
        constructor(mount, options) {
          this.options = options;
          this.mount = mount;
          window.testFinishAd = () => {
            window.testMode = '';
            this.start(0);
          };
          window.testFinishVideo = () => options.events.onStateChange({ data: 0 });
          window.testNativePause = () => this.pauseVideo();
          window.testNativePlay = () => this.playVideo();
          window.testNativeSeek = (time) => this.seekTo(time);
          setTimeout(() => options.events.onReady(), 0);
        }
        start(position) {
          window.testPlayer.position = position;
          window.testPlayer.started = performance.now();
          window.testPlayer.state = 1;
          this.options.events.onStateChange({ data: 1 });
        }
        loadVideoById(options) {
          window.testPlayer.video = options.videoId;
          window.testPlayer.position = options.startSeconds;
          this.playVideo();
        }
        cueVideoById(options) {
          window.testPlayer.video = options.videoId;
          window.testPlayer.position = options.startSeconds;
          window.testPlayer.state = 5;
        }
        getCurrentTime() {
          if (window.testMode === 'ad') return 0;
          return window.testPlayer.position + (window.testPlayer.state === 1 ? (performance.now() - window.testPlayer.started) / 1000 : 0);
        }
        getPlayerState() { return window.testPlayer.state; }
        playVideo() {
          window.testPlayer.playCount++;
          if (window.testMode === 'blocked') { this.options.events.onAutoplayBlocked(); return; }
          if (window.testMode === 'ad') { this.options.events.onStateChange({ data: 3 }); return; }
          this.start(window.testPlayer.position);
        }
        pauseVideo() {
          window.testPlayer.position = this.getCurrentTime();
          window.testPlayer.state = 2;
          this.options.events.onStateChange({ data: 2 });
        }
        seekTo(position) {
          window.testPlayer.position = position;
          window.testPlayer.started = performance.now();
          window.testPlayer.seekCount++;
        }
        destroy() { this.mount.remove(); }
      } };
      window.onYouTubeIframeAPIReady();
    `,
  }))
}

async function enter(page, link, name) {
  await page.goto(link)
  await expect(page.getByLabel('Your nickname')).toHaveValue(/^[A-Z][a-z]+ [A-Z][a-z]+$/)
  await page.getByLabel('Your nickname').fill(name)
  await page.getByRole('button', { name: 'Continue' }).click()
}

async function paste(page, id) {
  await page.locator('#add-by-link summary').click()
  const field = page.getByLabel('YouTube video link')
  const url = 'https://youtu.be/' + id
  const allowed = await field.evaluate((input, value) => {
    const clipboard = new DataTransfer()
    clipboard.setData('text/plain', value)
    const allowed = input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }))
    if (allowed) input.value = value // Synthetic clipboard events have no default insertion.
    return allowed
  }, url)
  expect(allowed).toBe(true)
  await expect(field).toHaveValue(url)
}

async function seek(page, position) {
  await page.locator('#seek').evaluate((input, value) => {
    input.value = String(value)
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }, position)
}

async function dragBefore(page, title, anchor) {
  const handle = await page.getByRole('button', { name: 'Reorder ' + title }).boundingBox()
  const target = await page.locator('.queue-item').filter({ hasText: anchor }).boundingBox()
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2)
  await page.mouse.down()
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 4, { steps: 8 })
  await page.mouse.up()
}

test('three browsers share approvals, control playback and reopen after going offline', async ({ browser }) => {
  const [aliceContext, bobContext, chloeContext] = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext()])
  try {
    await Promise.all([stubYouTube(aliceContext), stubYouTube(bobContext, 'blocked'), stubYouTube(chloeContext, 'ad')])
    const [alice, bob, chloe] = await Promise.all([aliceContext.newPage(), bobContext.newPage(), chloeContext.newPage()])
    await alice.goto('/')
    await expect(alice.getByLabel('Your nickname')).toHaveValue(/^[A-Z][a-z]+ [A-Z][a-z]+$/)
    await alice.getByLabel('Your nickname').fill('Alice')
    await alice.getByRole('button', { name: 'Create a room' }).click()
    await expect(alice.getByRole('heading', { name: 'Watch room' })).toBeVisible()
    const invite = alice.url()
    await alice.getByRole('button', { name: 'Host settings' }).click()
    await alice.getByRole('switch', { name: 'Approve new members' }).click()
    await expect(alice.getByRole('switch', { name: 'Approve new members' })).toHaveAttribute('aria-checked', 'true')
    await Promise.all([enter(bob, invite, 'Bob'), enter(chloe, invite, 'Chloe')])
    await expect(bob.getByRole('heading', { name: 'Waiting for approval' })).toBeVisible()
    await expect(chloe.getByRole('heading', { name: 'Waiting for approval' })).toBeVisible()
    await alice.getByRole('switch', { name: 'Approve new members' }).click()
    await expect(bob.getByRole('heading', { name: 'Watch room' })).toBeVisible()
    await expect(chloe.getByRole('heading', { name: 'Watch room' })).toBeVisible()

    const chat = '<b>Hello, room!</b>'
    await bob.getByRole('textbox', { name: 'Message' }).fill(chat)
    await bob.getByRole('button', { name: 'Send' }).click()
    await expect(chloe.getByRole('log')).toContainText(chat)
    await expect(chloe.getByRole('log').locator('b')).toHaveCount(0)
    await expect(bob.getByRole('textbox', { name: 'Message' })).toHaveValue('')

    await alice.getByRole('switch', { name: 'Approve new videos' }).click()
    await expect(alice.getByRole('switch', { name: 'Approve new videos' })).toHaveAttribute('aria-checked', 'true')
    await paste(bob, 'M7lc1UVf_VE')
    await expect(alice.getByRole('heading', { name: 'Video requests' })).toHaveCount(0)
    await expect(bob.getByRole('button', { name: 'Play for everyone' })).toBeDisabled()
    await bob.getByRole('button', { name: 'Add', exact: true }).click()
    await expect(alice.getByRole('heading', { name: 'Video requests' })).toBeVisible()
    await alice.getByRole('switch', { name: 'Approve new videos' }).click()
    await expect(bob.locator('.queue-item[aria-current=true]')).toContainText('First song')
    await expect(alice.getByRole('button', { name: 'Pause for everyone' })).toBeEnabled()
    await expect(bob.getByRole('button', { name: 'Join playback' })).toBeVisible()
    await bob.evaluate(() => { window.testMode = '' })
    await bob.getByRole('button', { name: 'Join playback' }).click()
    await expect.poll(() => bob.evaluate(() => window.testPlayer?.state)).toBe(1)
    await expect.poll(() => chloe.evaluate(() => typeof window.testFinishAd)).toBe('function')
    await chloe.evaluate(() => window.testFinishAd())

    await alice.getByRole('switch', { name: 'Approve new videos' }).click()
    await expect(alice.getByRole('switch', { name: 'Approve new videos' })).toHaveAttribute('aria-checked', 'true')
    await alice.getByRole('searchbox', { name: 'Search YouTube' }).fill('Second song')
    await alice.getByRole('button', { name: 'Search', exact: true }).click()
    await expect(alice.getByRole('list', { name: 'YouTube search results' })).toContainText('Sample Channel')
    await expect(alice.getByRole('button', { name: 'Add Kids video' })).toHaveCount(0)
    await alice.getByRole('button', { name: 'Add Second song' }).click()
    await expect(chloe.getByRole('button', { name: /^Second song/ })).toBeVisible()
    await expect(alice.getByRole('heading', { name: 'Video requests' })).toHaveCount(0)
    await alice.evaluate(() => window.testNativePause())
    await expect(bob.getByRole('button', { name: 'Play for everyone' })).toBeEnabled()
    await expect(chloe.getByRole('button', { name: 'Play for everyone' })).toBeEnabled()
    await alice.evaluate(() => window.testNativeSeek(18))
    await expect(bob.locator('#timecode')).toContainText('0:18')
    await alice.evaluate(() => window.testNativePlay())
    await expect(bob.getByRole('button', { name: 'Pause for everyone' })).toBeEnabled()
    await chloe.getByRole('button', { name: 'Pause for everyone' }).click()
    await expect(alice.getByRole('button', { name: 'Play for everyone' })).toBeEnabled()

    const external = bob.getByRole('link', { name: 'Open Second song on YouTube' })
    await expect(external).toHaveAttribute('href', 'https://www.youtube.com/watch?v=abcDEfgHIjk')
    await expect(external).toHaveAttribute('target', '_blank')
    await bob.getByRole('button', { name: /^Second song/ }).click()
    await expect(alice.locator('.queue-item[aria-current=true]')).toContainText('Second song')
    await bob.getByRole('button', { name: /^First song/ }).click()
    await expect(chloe.locator('.queue-item[aria-current=true]')).toContainText('First song')
    await chloe.getByRole('button', { name: 'Pause for everyone' }).click()
    await expect(alice.getByRole('button', { name: 'Play for everyone' })).toBeEnabled()

    await dragBefore(alice, 'Second song', 'First song')
    await expect(bob.locator('.queue-item').first()).toContainText('Second song')
    await expect(bob.locator('.queue-item[aria-current=true]')).toContainText('First song')
    await bob.getByRole('button', { name: 'Previous track' }).click()
    await expect(alice.locator('.queue-item[aria-current=true]')).toContainText('Second song')
    await expect(alice.getByRole('button', { name: 'Pause for everyone' })).toBeEnabled()
    await chloe.getByRole('button', { name: 'Pause for everyone' }).click()
    await expect(alice.getByRole('button', { name: 'Play for everyone' })).toBeEnabled()
    await bob.getByRole('button', { name: 'Next track' }).click()
    await expect(alice.locator('.queue-item[aria-current=true]')).toContainText('First song')
    await expect(alice.getByRole('button', { name: 'Pause for everyone' })).toBeEnabled()
    await bob.getByRole('button', { name: 'Previous track' }).click()
    await expect(alice.locator('.queue-item[aria-current=true]')).toContainText('Second song')
    await expect.poll(() => alice.evaluate(() => window.testPlayer?.video)).toBe('abcDEfgHIjk')
    await seek(alice, 119200)
    await expect(alice.locator('#timecode')).toContainText('1:59')
    await alice.evaluate(() => window.testFinishVideo())
    await expect(chloe.locator('.queue-item[aria-current=true]')).toContainText('First song')
    await expect(chloe.locator('.queue-item')).toHaveCount(2)
    await expect.poll(() => chloe.evaluate(() => window.testPlayer?.video)).toBe('M7lc1UVf_VE')
    await seek(chloe, 119200)
    await expect(chloe.locator('#timecode')).toContainText('1:59')
    await chloe.evaluate(() => window.testFinishVideo())
    await expect(alice.getByRole('button', { name: 'Play for everyone' })).toBeEnabled()
    await expect(alice.locator('.queue-item[aria-current=true]')).toContainText('First song')
    await seek(alice, 8000)
    await expect(bob.locator('#timecode')).toContainText('0:08')

    const nextName = await alice.locator('.person').nth(1).innerText()
    const [newHost, other] = nextName.includes('Bob') ? [bob, chloe] : [chloe, bob]
    await alice.close()
    await expect(newHost.locator('.person').filter({ hasText: 'Host' })).toContainText('(you)')
    await newHost.getByRole('button', { name: 'Host settings' }).click()
    await newHost.getByRole('button', { name: 'Remove member' }).click()
    await expect(other.getByRole('heading', { name: 'You were removed' })).toBeVisible()
    await newHost.getByRole('button', { name: 'Unblock' }).click()
    await newHost.getByRole('button', { name: 'Leave' }).click()
    await expect(newHost.getByRole('heading', { name: 'Create a room' })).toBeVisible()
    const returning = await aliceContext.newPage()
    await returning.goto(invite)
    await expect(returning.getByRole('heading', { name: 'Room is paused' })).toBeVisible()
    await returning.getByRole('button', { name: 'Reopen room' }).click()
    await expect(returning.getByRole('heading', { name: 'Watch room' })).toBeVisible()
    await expect(returning.getByRole('log')).toContainText(chat)
    await expect(returning.locator('#now-playing')).toContainText('First song')
    await expect(returning.getByRole('button', { name: 'Pause for everyone' })).toBeEnabled()
    await expect.poll(() => returning.evaluate(() => window.testPlayer?.position)).toBeGreaterThanOrEqual(8)
    const calls = await returning.evaluate(() => {
      const player = window.testPlayer
      const { seekCount, playCount } = player
      player.position -= 1.5
      document.dispatchEvent(new Event('visibilitychange'))
      const inSync = { seeks: player.seekCount - seekCount, plays: player.playCount - playCount }
      player.position -= 10
      document.dispatchEvent(new Event('visibilitychange'))
      return { inSync, behind: { seeks: player.seekCount - seekCount, plays: player.playCount - playCount } }
    })
    expect(calls).toEqual({ inSync: { seeks: 0, plays: 0 }, behind: { seeks: 1, plays: 0 } })
  } finally {
    await Promise.all([aliceContext.close(), bobContext.close(), chloeContext.close()])
  }
})

test('a scrolling playlist centers track changes and keeps its action hover states visible', async ({ page }) => {
  await stubYouTube(page.context())
  await page.goto('/')
  await page.getByRole('button', { name: 'Create a room' }).click()
  await expect(page.getByRole('heading', { name: 'Watch room' })).toBeVisible()
  await page.getByRole('searchbox', { name: 'Search YouTube' }).fill('Second song')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  const addTrack = page.getByRole('button', { name: 'Add Second song' })
  const list = page.locator('#queue')
  const rows = list.locator('.queue-item')
  for (let count = 1; count <= 16; count++) {
    await addTrack.click()
    await expect(rows).toHaveCount(count)
  }
  expect(await list.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true)

  async function expectCentered(index) {
    await expect(rows.nth(index)).toHaveAttribute('aria-current', 'true')
    await expect.poll(() => list.evaluate((element) => {
      const row = element.querySelector('[aria-current="true"]').getBoundingClientRect()
      const viewport = element.getBoundingClientRect()
      return Math.abs(row.top + row.height / 2 - (viewport.top + element.clientHeight / 2))
    })).toBeLessThan(2)
  }

  await rows.nth(7).getByRole('button', { name: /^Second song/ }).click()
  await expectCentered(7)
  await page.getByRole('button', { name: 'Next track' }).click()
  await expectCentered(8)
  await page.getByRole('button', { name: 'Previous track' }).click()
  await expectCentered(7)

  await list.evaluate((element) => { element.scrollTop = 0 })
  await page.getByRole('button', { name: 'Pause for everyone' }).click()
  await expect(page.getByRole('button', { name: 'Play for everyone' })).toBeEnabled()
  expect(await list.evaluate((element) => element.scrollTop)).toBe(0)
  await page.getByRole('button', { name: 'Play for everyone' }).click()
  await seek(page, 119200)
  await expect(page.locator('#timecode')).toContainText('1:59')
  await page.evaluate(() => window.testFinishVideo())
  await expectCentered(8)

  for (const row of [rows.nth(7), rows.nth(8)]) {
    for (const selector of ['.drag-handle', '.queue-link', '.danger']) {
      const action = row.locator(selector)
      await action.hover()
      const backgrounds = await action.evaluate((element) => [getComputedStyle(element).backgroundColor,
        getComputedStyle(element.closest('.queue-item')).backgroundColor])
      expect(backgrounds[0]).not.toBe('rgba(0, 0, 0, 0)')
      expect(backgrounds[0]).not.toBe(backgrounds[1])
    }
  }
})

test('official YouTube embed is reachable', async ({ page }) => {
  test.skip(process.env.YT_JAM_LIVE_YOUTUBE !== 'true', 'Requires network access to YouTube')
  const id = 'M7lc1UVf-VE'
  await page.route('https://www.googleapis.com/youtube/v3/videos?*', (route) => route.fulfill({
    headers: { 'access-control-allow-origin': '*' },
    json: { items: [{ id, status: { madeForKids: false, privacyStatus: 'public', embeddable: true },
      snippet: { title: 'YouTube embed smoke test', liveBroadcastContent: 'none' },
      contentDetails: { duration: 'PT2M' } }] },
  }))
  await page.goto('/')
  await page.getByRole('button', { name: 'Create a room' }).click()
  await expect(page.getByRole('heading', { name: 'Watch room' })).toBeVisible()
  await paste(page, id)
  await expect(page.getByRole('button', { name: 'Play for everyone' })).toBeDisabled()
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(page.getByRole('button', { name: /^YouTube embed smoke test/ })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Pause for everyone' })).toBeEnabled()
  const player = page.locator('iframe[src^="https://www.youtube.com/embed/"]')
  await expect(player).toBeVisible({ timeout: 15_000 })
  const content = player.contentFrame()
  await expect(content.locator('.html5-video-player')).toBeVisible({ timeout: 15_000 })
  await expect(page.locator('#player-notice')).not.toContainText(/couldn’t load|couldn’t play|didn’t respond/)
})

test('a mobile-sized browser joins through the local network address', async ({ browser, page }) => {
  const address = process.env.YT_JAM_LAN_HOST
  test.skip(!address, 'Requires a local network address')
  await page.goto('/')
  await page.getByRole('button', { name: 'Create a room' }).click()
  await expect(page.getByRole('heading', { name: 'Watch room' })).toBeVisible()
  const mobile = await browser.newContext({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } })
  try {
    const phone = await mobile.newPage()
    const invite = new URL(page.url())
    invite.hostname = address
    const auth = phone.waitForResponse((response) => response.url().includes('/identitytoolkit.googleapis.com/v1/accounts:signUp'))
    await phone.goto(invite.href)
    await expect(phone.getByLabel('Your nickname')).toHaveValue(/^[A-Z][a-z]+ [A-Z][a-z]+$/)
    expect(new URL((await auth).url()).origin).toBe(invite.origin)
    await phone.getByRole('button', { name: 'Continue' }).click()
    await expect(phone.getByRole('heading', { name: 'Watch room' })).toBeVisible()
    await expect(page.locator('#presence')).toContainText('2 / 8 online')
    await phone.getByRole('button', { name: 'Copy invite' }).click()
    await expect(phone.getByRole('dialog')).toBeVisible()
    await expect(phone.locator('#share-link')).toHaveValue(invite.href)
  } finally {
    await mobile.close()
  }
})
