# Unsaid

Your files say more than you do. Unsaid shows you what a file gives away, removes it, and then reads the new copy from scratch to check that it's gone. It runs entirely in the browser: no server, no account, no upload, and it works with the internet off.

| You're about to… | What Unsaid finds and removes |
|---|---|
| post a photo or video | GPS position, device and serial numbers, dates, embedded thumbnails, AI prompts, and data after the end of the picture (motion-photo clips, or the uncropped original of a "cropped" screenshot) |
| send a PDF | text still sitting under black bars, white or invisible text, comments, attachments, author, and **earlier versions still inside the file** |
| send a Word, Excel or PowerPoint file | deleted text, comments, speaker notes, hidden text, author, template paths, tracking pictures. Hidden sheets, macros and embedded files are pointed out for you to deal with |
| share a screenshot or a scan | emails, phone numbers, cards, keys and codes in the picture, read on your device and painted over |
| paste something into an AI chat | secrets and personal details become `[EMAIL_1]`, `[SECRET_1]`… Paste the answer back and the real values return. Invisible instructions hidden in copied text are shown and removed |
| send something confidential | seals the clean file into a web page that only opens with a passphrase, offline, in any browser |

Add your own words (names, projects, clients) and they're covered everywhere.

**Use it: [square-diff.github.io/unsaid](https://square-diff.github.io/unsaid/)**

## Run it

Needs Node 22.18 or newer.

```bash
npm install
npm run dev
```

`npm run build` writes a static site to `dist/`. Any static host works. `_headers` adds extra protection on Netlify and Cloudflare Pages; on GitHub Pages, turn Pages on (source: GitHub Actions) and set the repository variable `DEPLOY_PAGES` to `true`.

## Command line

The same checks for git hooks, CI and folders. It doesn't handle PDFs or read text inside pictures.

```bash
node bin/unsaid.ts check --staged
```

Exits 1 when something serious or personal is about to be committed. As a hook: put that line in `.git/hooks/pre-commit`. `node bin/unsaid.ts clean *.jpg` writes `*-clean.jpg` next to each file.

## How it stays private

- A content security policy built into the page only allows it to talk to the place it was loaded from, and there is nothing there to receive anything. The PDF and text-recognition engines are served with the app, not from a CDN. A browser test fails if any request goes elsewhere.
- Files live in the tab's memory. The only thing that can be stored is your own word list, and only if you tick "Remember".
- Clean PDFs are built from pictures of the pages; nothing from the original file is copied. The searchable text is read back from the finished picture, so it can only hold what is still visible.
- Photos and videos are cleaned without re-encoding, unless you cover something.
- Sealed files use AES-256-GCM with a key from PBKDF2-SHA-256 (1,000,000 rounds).

## What it can't do

- It doesn't recognise faces, places, handwriting or voices. Draw a box over what you want covered; video pictures and sound aren't checked at all.
- It finds patterns, not meaning. A name it doesn't know stays, unless you add it to your words.
- Text recognition reads Latin letters and is tuned for English. Small or blurry text can be missed, so look at the result.
- Chrome and Firefox can't display HEIC, so there only the hidden data of a HEIC photo is checked. Safari does both. QR codes and barcodes are found only where the browser has a barcode reader.
- It can't find watermarks, or data someone deliberately hid inside pixels, sound or compressed picture data.
- Cleaned Office files are tested for structure, not opened in Microsoft Office. Check the copy before you send it.

## Work on it

`src/engine` has one module per file type; each exports a `scan` and a `clean` with the contract in `src/engine/types.ts`. The rule every module is tested against: scanning a cleaned file finds nothing except what you kept or what only you can fix.

```bash
npm run check
npm run build && npm run test:e2e
```

MIT licensed. Built on Svelte, Vite, PDF.js, Tesseract.js, Schibsted Grotesk and Martian Mono.
