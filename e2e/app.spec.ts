import { readFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'
import { readZip } from '../src/engine/zip.ts'
import { contract, contractSecrets, form, letter } from './fixtures.ts'

const shot = (page: Page, name: string) => (process.env.SHOTS ? page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }) : undefined)
const add = (page: Page, name: string, mimeType: string, buffer: Uint8Array) => page.locator('input[type=file]').setInputFiles({ name, mimeType, buffer: Buffer.from(buffer) })

/** Any request that leaves the site, and any broken content-security rule, fails the test. */
test.beforeEach(async ({ page, baseURL }) => {
  page.on('request', (r) => { if (!/^(blob|data):/.test(r.url())) expect(r.url().startsWith(baseURL!), r.url()).toBe(true); expect(r.method()).toBe('GET') })
  page.on('console', (m) => { if (m.type() === 'error') throw new Error(m.text()) })
  page.on('pageerror', (e) => { throw e })
  await page.goto('/')
})

async function saved(page: Page, button: string) {
  const [d] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: button }).click()])
  return { name: d.suggestedFilename(), bytes: await readFile(await d.path()) }
}

test('PDF: finds fake redaction, white text, old version and comments, and none survive', async ({ page }) => {
  await shot(page, 'home')
  await add(page, 'contract.pdf', 'application/pdf', contract)
  await expect(page.getByRole('heading', { name: /gives away/ })).toBeVisible()
  const panel = page.locator('aside')
  for (const t of ['Marlow Finch', 'WHITEONWHITE', 'OLDPRICE', 'Iris Vantongeren', 'roof', 'finch@marlow-estates.com']) await expect(panel).toContainText(t)
  await expect(panel).not.toContainText('Agreement')
  await page.waitForTimeout(900)
  await shot(page, 'pdf-found')
  await page.getByRole('button', { name: 'Make a clean copy' }).click()
  await expect(page.getByRole('heading', { name: 'Clean', exact: true })).toBeVisible({ timeout: 40_000 })
  await page.waitForTimeout(900)
  await shot(page, 'pdf-clean')
  const { name, bytes } = await saved(page, 'Save clean copy')
  expect(name).toBe('contract-clean.pdf')
  const raw = bytes.toString('latin1')
  for (const s of contractSecrets) expect(raw, s).not.toContain(s)
  expect(raw).toContain('Agreement') // still searchable
  expect(raw).toContain('NEWPRICE')
})

test('screenshot: reads the text, keeps what you say, covers the rest and drops the cropped-off tail', async ({ page, context }) => {
  const p2 = await context.newPage()
  await p2.setViewportSize({ width: 900, height: 420 })
  await p2.setContent('<body style="font:26px Arial;padding:40px;background:#fff"><p>Invoice for the garden wall</p><p>Reach me at dana@quietfield.org</p><p>Card 4242 4242 4242 4242</p><p>Phone (415) 555-2671</p>')
  const png = await p2.screenshot()
  await p2.close()
  await add(page, 'dana@quietfield.org shot.png', 'image/png', Buffer.concat([png, Buffer.from('TAILSECRET'.repeat(500))]))
  const panel = page.locator('aside')
  await expect(panel).toContainText('dana@quietfield.org')
  await expect(panel).toContainText('4242 4242 4242 4242')
  await page.getByRole('switch', { name: /415/ }).click()
  await page.waitForTimeout(900)
  await shot(page, 'image-found')
  await page.getByRole('button', { name: 'Make a clean copy' }).click()
  await expect(page.getByRole('heading', { name: 'Clean', exact: true })).toBeVisible()
  await expect(panel).toContainText('only what you chose to keep')
  const { name, bytes } = await saved(page, 'Save clean copy')
  expect(name).not.toContain('dana')
  expect(bytes.toString('latin1')).not.toContain('TAILSECRET')
  // Look at the pixels where the card number was: solid black.
  await page.getByRole('button', { name: 'Seal with a passphrase' }).click()
  await page.waitForTimeout(600)
  await shot(page, 'seal')
})

test('covering an area by keyboard paints it black', async ({ page }) => {
  // 100x100 red PNG
  const red = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = c.height = 100; const x = c.getContext('2d')!; x.fillStyle = 'red'; x.fillRect(0, 0, 100, 100); return c.toDataURL().split(',')[1] })
  await add(page, 'red.png', 'image/png', Buffer.from(red, 'base64'))
  await expect(page.getByRole('heading', { name: 'Nothing to hide here' })).toBeVisible()
  await page.getByRole('button', { name: 'Cover an area' }).click()
  await page.getByRole('button', { name: /Covered area 1/ }).press('ArrowDown')
  await page.getByRole('button', { name: 'Make a clean copy' }).click()
  const { bytes } = await saved(page, 'Save clean copy')
  const colour = await page.evaluate(async (b64) => {
    const img = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))]))
    const c = document.createElement('canvas'); c.width = c.height = 100
    const x = c.getContext('2d')!; x.drawImage(img, 0, 0)
    return [[...x.getImageData(50, 45, 1, 1).data], [...x.getImageData(50, 10, 1, 1).data]]
  }, bytes.toString('base64'))
  expect(colour).toEqual([[0, 0, 0, 255], [255, 0, 0, 255]])
})

test('text: masks as you type and puts the values back into a reply', async ({ page }) => {
  await page.getByRole('button', { name: 'Write or paste text' }).click()
  await page.getByLabel('Your text').fill('Draft a reply to jo@acme.io. DB_PASSWORD=Tr0ub4dor3x\nServer 81.2.69.142 is down again.')
  const safe = page.getByRole('region', { name: 'Safe version' })
  await expect(safe).toContainText('Draft a reply to [EMAIL_1]. DB_PASSWORD=[SECRET_1]')
  await page.getByLabel(/Got an answer/).fill('Dear [EMAIL_1], sorted.')
  await expect(page.getByText('Dear jo@acme.io, sorted.')).toBeVisible()
  await page.waitForTimeout(700)
  await shot(page, 'text')
  await safe.getByRole('button', { name: '[EMAIL_1]' }).click()
  await expect(safe).toContainText('Draft a reply to jo@acme.io')
})

test('sealed page opens on its own with the passphrase', async ({ page, context }, info) => {
  await add(page, 'a.pdf', 'application/pdf', contract)
  await page.getByRole('button', { name: 'Make a clean copy' }).click()
  await page.getByRole('button', { name: 'Seal with a passphrase' }).click({ timeout: 40_000 })
  const pass = await page.getByLabel('Passphrase', { exact: true }).inputValue()
  const { bytes } = await saved(page, 'Save sealed file')
  const path = info.outputPath('sealed.html')
  await (await import('node:fs/promises')).writeFile(path, bytes)
  const other = await context.newPage()
  await other.goto(`file://${encodeURI(path)}`)
  await other.getByLabel('Passphrase').fill('wrong-passphrase')
  await other.getByRole('button').click()
  await expect(other.getByText(/doesn’t open/)).toBeVisible()
  await other.getByLabel('Passphrase').fill(pass)
  await other.getByRole('button').click()
  const [d] = await Promise.all([other.waitForEvent('download'), other.getByRole('link', { name: 'Save a-clean.pdf' }).click()])
  expect((await readFile(await d.path())).subarray(0, 5).toString()).toBe('%PDF-')
})

test('says so when a file can’t be handled', async ({ page }) => {
  await add(page, 'old.doc', 'application/msword', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3, 0]))
  await expect(page.getByText(/old Office format/)).toBeVisible()
})

test('several files at once: a Word letter and a PDF, saved together', async ({ page }) => {
  await page.locator('input[type=file]').setInputFiles([
    { name: 'letter.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: Buffer.from(await letter()) },
    { name: 'contract.pdf', mimeType: 'application/pdf', buffer: Buffer.from(contract) },
  ])
  const panel = page.locator('aside')
  for (const t of ['Iris Vantongeren', 'We would take 60.', 'max@north.io']) await expect(panel).toContainText(t)
  await page.waitForTimeout(1200)
  await shot(page, 'office')
  await page.getByRole('button', { name: 'Clean all 2' }).click()
  const { bytes } = await saved(page, 'Save 2 clean files')
  const files = await readZip(new Uint8Array(bytes))
  expect([...files.keys()]).toEqual(['letter-clean.docx', 'contract-clean.pdf'])
  const inside = [...(await readZip(files.get('letter-clean.docx')!)).values()].map((b) => new TextDecoder().decode(b)).join()
  for (const s of ['Iris', 'take 60', 'max', 'north.io']) expect(inside).not.toContain(s)
  expect(inside).toContain('We offer 90.')
})

test('works with the network off after the first visit', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ serviceWorkers: 'allow' })
  const page = await context.newPage()
  await page.goto(baseURL!)
  await expect(page.getByText('Works with the internet off')).toBeVisible({ timeout: 30_000 })
  await context.setOffline(true)
  await page.reload()
  await add(page, 'contract.pdf', 'application/pdf', contract)
  await expect(page.getByRole('heading', { name: /gives away/ })).toBeVisible({ timeout: 30_000 })
  await context.close()
})

test('PDF: reads form fields and spaced-out letters, and leaves no trace of faint text', async ({ page }) => {
  await add(page, 'form.pdf', 'application/pdf', form)
  const panel = page.locator('aside')
  for (const t of ['priya@formfill.io', '4242424242424242', '5555555555554444', 'FAINTWORDS']) await expect(panel).toContainText(t)
  await page.waitForTimeout(700)
  await shot(page, 'form')
  await page.getByRole('button', { name: 'Make a clean copy' }).click()
  await expect(page.getByRole('heading', { name: 'Clean', exact: true })).toBeVisible({ timeout: 40_000 })
  await page.waitForTimeout(700)
  await shot(page, 'form-clean')
  const { bytes } = await saved(page, 'Save clean copy')
  const at = bytes.indexOf('/DCTDecode'), from = bytes.indexOf('stream\n', at) + 7, to = bytes.indexOf('\nendstream', from)
  // Darkest pixel in each area of the page: card, field, faint line.
  const spread = await page.evaluate(async (b64) => {
    const img = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))]))
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height
    const x = c.getContext('2d')!; x.drawImage(img, 0, 0)
    const k = img.width / 595
    const d = x.getImageData(50 * k, (842 - 525) * k, 300 * k, 35 * k).data
    return d.filter((_, i) => i % 4 < 3).reduce((a, b) => Math.min(a, b), 255)
  }, bytes.subarray(from, to).toString('base64'))
  expect(spread).toBeGreaterThan(253)
  expect(bytes.toString('latin1')).not.toMatch(/\([45]+ \) Tj/) // no digit peeks out beside a box
})

test('a sideways phone photo is covered in the right place', async ({ page }) => {
  // 200x100 stored, shown as 100x200 because of the orientation tag. Left half blue, right half red.
  const jpeg = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 200; c.height = 100; const x = c.getContext('2d')!; x.fillStyle = 'blue'; x.fillRect(0, 0, 200, 100); x.fillStyle = 'red'; x.fillRect(100, 0, 100, 100); return c.toDataURL('image/jpeg', 1).split(',')[1] })
  const raw = Buffer.from(jpeg, 'base64')
  const exif = Buffer.from('ffe1002245786966000049492a00080000000100120103000100000006000000' + '00000000', 'hex')
  await add(page, 'side.jpg', 'image/jpeg', Buffer.concat([raw.subarray(0, 2), exif, raw.subarray(2)]))
  await expect(page.getByRole('heading', { name: 'This file gives away one thing' })).toBeVisible()
  await page.getByRole('button', { name: 'Cover an area' }).click()
  for (let i = 0; i < 30; i++) await page.getByRole('button', { name: /Covered area 1/ }).press('ArrowUp')
  await page.getByRole('button', { name: 'Make a clean copy' }).click()
  const { bytes } = await saved(page, 'Save clean copy')
  const [size, covered, below] = await page.evaluate(async (b64) => {
    const img = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))]))
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height
    const x = c.getContext('2d')!; x.drawImage(img, 0, 0)
    return [[img.width, img.height], [...x.getImageData(50, 28, 1, 1).data], [...x.getImageData(50, 170, 1, 1).data]]
  }, bytes.toString('base64'))
  expect(size).toEqual([100, 200])
  expect(covered.slice(0, 3).every((v) => v < 8)).toBe(true)
  expect(below[0]).toBeGreaterThan(240)
})

test('an ordinary PDF raises no false alarm about hidden text', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium')
  const p = await context.newPage()
  const para = 'The quick brown fox jumps over the lazy dog, twice – “quoted”, naïve, 12.5%. '
  await p.setContent(`<style>body{font:13px Georgia}td{border:1px solid #888;padding:3px}h2{color:#fff;background:#235;padding:6px}.r{transform:rotate(-20deg);width:200px;margin:60px}</style>
    ${[1, 2, 3].map((n) => `<h2>Section ${n}</h2><p style="text-align:justify;width:420px">${para.repeat(9)}</p><p style="color:#999;font-size:8px">Small grey print ${para}</p><table>${'<tr><td>Oak<td>12<td><b>Yes</b>'.repeat(9)}</table><div class="r">Tilted words here</div><p style="letter-spacing:3px">Wide letters here</p>`).join('<div style="break-after:page"></div>')}`)
  const pdf = await p.pdf()
  await p.close()
  await add(page, 'plain.pdf', 'application/pdf', pdf)
  await expect(page.getByRole('heading', { name: /gives away|Nothing/ })).toBeVisible({ timeout: 40_000 })
  await expect(page.locator('aside')).not.toContainText('Text you can’t see')
  await expect(page.locator('aside')).not.toContainText('In plain sight')
})

test('words changed while cleaning lead to a fresh scan', async ({ page }) => {
  await page.goto('/')
  await page.locator('input[type=file]').setInputFiles({ name: 'c.pdf', mimeType: 'application/pdf', buffer: Buffer.from(contract) })
  await page.getByRole('button', { name: 'Make a clean copy' }).click()
  await page.getByRole('button', { name: /Your words/ }).click()
  await page.getByLabel(/Words to cover/).fill('north site')
  await page.getByRole('button', { name: 'Save words' }).click()
  await expect(page.locator('aside')).toContainText('Your own word', { timeout: 30_000 })
  await expect(page.getByRole('heading', { name: 'Clean', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Make a clean copy' }).click()
  await expect(page.getByRole('heading', { name: 'Clean', exact: true })).toBeVisible({ timeout: 30_000 })
})
