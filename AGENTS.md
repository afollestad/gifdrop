# gifdrop.af.codes

A video-to-GIF site that does everything in the browser. `main` is the published site: GitHub Pages serves the repo root through Jekyll, so anything pushed here goes live once the tests pass, unless `_config.yml` excludes it. There's no build step. Preview with a local static server rather than opening the file directly, since module scripts and workers need one. Safari can keep using old files from a server that sends no cache headers, so have it send `Cache-Control: no-store`.

## Keep this file and the README up to date

After changing files, architecture, conventions or behavior, check whether this file or `README.md` needs updating. The README is for people: what GifDrop does and how to work on it. Measured behavior, rules for agents and change history don't belong there.

## Commits

- Use the trailer `Co-authored-by: Claude <noreply@anthropic.com>`, or `Co-authored-by: Codex <noreply@openai.com>` for Codex.
- No conventional prefixes like `feat:`. Put ticks around code names, and keep bodies short.
- Run `/self-review-diff` before committing.

## Publishing

`ci.yml` publishes a push to `main` once the unit, Chrome and Firefox tests pass. Safari's and iOS's can fail after that, so wait for them before calling a push done. This needs the source in GitHub's Pages settings to stay GitHub Actions: with a branch there, every push goes live untested. The domain is set there too, since `CNAME` only counts for a branch.

`_config.yml` names root files outright, because Jekyll's `**/*.md` doesn't match the repo root. `LICENSE.md` must never be published, while `vendor/gifenc/LICENSE.txt` must be, since the MIT license requires it, which is why that one isn't Markdown. When adding anything at the root that isn't part of the site, add it to `exclude`.

## Look and theming

- Colors are teal, built from the app icon's cyan, so the site doesn't look like af.codes' navy and blue. Keep it that way. The stylesheets are hand-written on the same base as af.codes and the app sites (`gh-pages` on Alveary, Chromahora and Carouline), so carry layout changes across from them rather than letting them drift. The exception is `.skills`, which here stays three short columns on phones so it doesn't take up their height, stacking only when enlarged text wouldn't fit.
- `styles/index-light.css` and `index-dark.css` hold the color tokens and the hero's glow, and `index-common.css` holds everything theme-independent. Both theme sheets ship on every load, media-scoped to `prefers-color-scheme`, so the page follows the OS with no JavaScript. `scripts/dark-mode.js` only steps in when the toggle stores an override. Keep its colors in step with each sheet's `--bg`, and with `index.html`'s `theme-color` metas.
- Text tokens hold at least 4.5:1 on `--bg` and on the glow's strongest point, and the title gradient holds 3:1. Re-check these when changing colors.
- Keep the GitHub source link in the header in place of a footer. Account for enlarged text with container queries, and enlarge the editor in the `ui` suite only after opening a video, since Chrome can reuse the empty screen's query result.
- At 860px and narrower, `.action-bar` is pinned to the screen's bottom, and its backdrop, `.action-backdrop`, reaches the screen's edges, so the card's side borders don't show beside it. A sticky element can't leave its parent, and the card alone would hold the bar below the screen while the card's top is near the screen's bottom, as under a portrait video, so the bar's parent is `.action-track`, which runs 500rem up from the card's end with `pointer-events: none`. `scripts/ui/action-bar.js` adds `is-docked` to the backdrop while `#controls-end`, the card's bottom edge, is on screen, and over half a second the backdrop draws in to lie over the card's bottom edge, losing the shadow it casts while pinned. It carries the card's border itself, shown early, so the outline is seen moving in: while it only covered the card's own, the border appeared at once at the very end, which looked sudden. Following the scroll instead looked like no change at all on a phone, since a flick to the page's end covers the last stretch within a frame or two. The backdrop is an element rather than the bar's `::before`: in Safari on CI, a `::before` kept its old style after a custom property it inherited from the bar had changed. Its distances repeat `.container`'s padding, so change them together. The bar keeps its own background under the backdrop's, since Safari on iOS fills the space behind its toolbar with a stuck element's own background color, and didn't use a `::before` backdrop's: a red one on the bar turned that space red.

## Architecture

```
scripts/app/main.js          Page start: screen state, focus, file intake. Loads editor.js separately.
scripts/app/editor.js        Everything after a file is chosen, wiring the modules below
scripts/app/state.js         Pure reducer for which screen is showing
scripts/app/settings.js      Pure: what's chosen, and what it works out to
scripts/app/plan.js          Pure: frame times, delays and output size
scripts/app/limits.js        Pure: control options, presets, limits and warnings
scripts/app/crop-math.js     Pure: crop rectangles
scripts/app/format.js        Pure: times and sizes as people read and hear them
scripts/app/messages.js      Pure: what to say when things go wrong
scripts/app/file-check.js    Pure: whether a file could be a video
scripts/app/estimate-math.js Pure: predicting a GIF's size from a sample
scripts/app/time-left.js     Pure: how long a conversion has left
scripts/app/seek-policy.js   Pure: deciding when a seek has landed
scripts/app/video-source.js  Loading a video until its frames can be captured
scripts/app/first-frame.js   When a video's first frame is
scripts/app/video-seeker.js  Seeking until the new frame is showing
scripts/app/frame-reader.js  Reading a frame as pixels
scripts/app/frame-grabber.js Seek plus read, waiting out hidden tabs
scripts/app/video-session.js One opened file, with its preview and capture elements
scripts/app/encoder-client.js The main thread's side of the worker, with backpressure
scripts/app/converter.js     Video and settings to GIF
scripts/app/estimator.js     Encoding a sample with the real pipeline
scripts/ui/                  One module per control, taking elements and callbacks
scripts/worker/encoder-*.js  The worker's message loop, and EncoderJob with no worker dependency
scripts/worker/alpha.js      Pure: which pixels count as transparent, shared with the page
scripts/worker/palette.js    Global palette: histogram, variance-minimising split, k-means
scripts/worker/remap.js      Ordered dither, skipped pixels and transparency
scripts/worker/gif-writer.js Writes through gifenc, merging repeats, disposal, and the boomerang's return
vendor/gifenc/               gifenc 1.0.3, unmodified
```

Keep browser-free logic in pure modules so Node can test it, one responsibility per module. Feature-detect rather than sniffing user agents, and give a missing API a tested fallback.

`index.html`'s Content-Security-Policy has the browser refuse uploads by the page and the encoder, so keep its `connect-src 'none'`. It's a safety net rather than a guarantee, since navigation and image URLs, for two, can still carry data out. Start any worker from a `blob:`, as `encoder-client.js` does. `worker-src` still needs `'self'`, since browsers check that worker's import against it. The policy is a `<meta>` because GitHub Pages can't send headers.

## Hard-won behavior

Each of these was measured, and the code's comments say why. Don't simplify them away without rerunning the capture suite in every browser.

- **Seeking:** `seeked` can come before the paint in Safari and iOS, and a frame callback may describe an older frame, so a capture waits for both, judged by `seek-policy.js`. Same-frame seeks get no callback in Safari, hence the fallback, and Chrome can repeat the old frame just before a new one, so that only shortens the wait. That wait scales with recent seeks, so the stall watchdog stops once it starts, or one slow seek makes the next look stalled.
- **Late first frames:** a video's first frame can come after 0, and nothing may seek to before it, for the reasons `first-frame.js` gives. Its time is the first frame callback's, asked for before the video loads. iOS gives none for any video until it plays, and nor does Safari for an MP4 that starts late, so a video that shows nothing is played until one comes.
- **iOS:** frame data is held back until a video has played, so `video-source.js` plays and pauses it. The first seek after that never paints, and repeating the position or seeking to 0 doesn't help, so a seek near the start is spent first. Low Power Mode refuses the play, which needs a tap.
- **Silent freezes:** a file cut off partway, or WebM with no seek index in Firefox, reports success and its full length as seekable while repeating an earlier frame. Only `canSeekNearEnd` notices. Playing it through first doesn't help Firefox.
- **Damaged video:** a video with a decode error never seeks again until it's reloaded, and Chrome's error can come late, after the seek that caused it was cancelled, or early, from decoding ahead of a good frame. So the next seek gets the blame, and both `FrameGrabber` and the preview reload and try again before believing it.
- **`willReadFrequently`** stays off unless a read is refused, as every read from an accelerated canvas is in Safari 27.2 on GitHub's macOS 26 runners. It sounds right, but made reads of HDR video about 40 times slower in Chrome.
- **gifenc** needs an explicit `dispose` on every frame, since transparency defaults to clearing the canvas, and a palette only on the first frame, since later ones would each write a local table.
- **Transparency:** index 0 means "unchanged" in a later frame, so a pixel showing a color can only turn transparent by clearing the canvas. The frame before gets `dispose: 2`, and the clearing frame is written whole. gifenc writes every frame over the whole canvas, so this clears everything. `GifWriter` holds each frame until the next is known, so it knows which disposal to use. Looping back to a first frame with transparency also clears. Opaque videos take none of this: an opaque first frame and `dispose: 1` throughout, byte for byte as before transparency was added.
- **Alpha reads:** frames are read with `alpha: true` only when the palette samples had transparency, so opaque videos keep the measured opaque canvas. An alpha canvas must be cleared before each draw, or a frame's transparent areas show the frame before. The preview `<video>` has an opaque background, or the capture video shows through its transparent areas. Safari and iOS decode VP9's color but not its alpha, so that comes out opaque.
- **Size changes:** a recording's frames can change size partway, so crops are in pixels of `session.source`, never of the video's current size. `FrameReader` stretches later frames to that shape, and the preview's `object-fit: fill` has to match it.
- **Tests use object URLs**, as the app does, since browsers can load those differently from a server's.
- **Each session gets new `<video>` elements.** An earlier session's unfinished seek would otherwise land on the next video while it loads, which hung it on iOS.
- **Drops:** `dragenter` must be cancelled as well as `dragover`. WebKit goes by the last one it fired, and showing the overlay changes the target, so otherwise a quick drop navigates to the file. Synthetic events can't show this, since they skip the browser's decision.
- **Photos picker:** on iPhone and iPad, a video from Photos is converted before the page gets it, and the picker stays open meanwhile. In iOS 27 it shows a small progress ring when picked from the main grid and nothing at all from inside a collection. A 1:02 video took 20 to 30 seconds on an iPhone 18 Pro Max. Closing the picker then cancels, and the page only hears `cancel`, so that's when it explains (`PICKER_CLOSED_MESSAGE`). Dismissing the menu of sources fires `cancel` too, so it explains then as well. The page can't avoid the conversion: WebKit asks for a compatible copy unless an internal flag is on, and adding `image/*` to `accept` only added photos to the picker. The person can, by setting Format to Current in the picker's Options, which its ⋯ menu has in both iOS 26.5 and 27.0: a 90-second 4K HEVC video then arrived in under 3 seconds rather than over a minute, in both Simulators. That choice lasted through a relaunch, and is kept apart for Safari and a home screen web app, so the message points to it. These devices are told apart by `-webkit-touch-callout`, since Safari on a Mac has `navigator.standalone` too.
- **Static video:** a jump inside one long frame gets no callback, so long seeks wait less after each miss (`presentFallbackMs`). The first is never shortened, since that's how a cut-off file looks, and it alone gets a retry by way of a nearby position.
- **Palette and dither:** judged by SSIM against an ffmpeg Lanczos reference, on a Retina screen recording and an inverted copy for dark mode. Dithering colors the palette already has was the most visible error on flat UI, and near black a lookup cell's center was nearer a dark gray than pure black, so a cell holding palette colors maps to one of them undithered. SSIM went from 0.93 to 0.99 on the recording and from 0.96 to 0.996 on the dark copy, with files about 10% smaller. Skipping dither by Oklab distance instead, or a 7-bit histogram, made Safari's estimates miss by more (see Known limits).

## Testing

- `npm test` runs the unit tests with Node's runner.
- `npm run fixtures` generates videos into `tests/fixtures/`, which is ignored, using `ffmpeg`. On a Mac, it also runs `tests/make-apple-fixtures.sh`, which makes `barcode-alpha.mov`, HEVC with alpha, with `avconvert` from a ProRes 4444 source. CI makes fixtures on Linux, so its macOS jobs run that script themselves.
- The alpha fixtures repeat the frame number in alpha alone. A browser in a case's `opaqueIn` decodes the format's color but not its alpha, so there the case counts as unsupported, but a run fails if no format kept alpha.
- `npm run test:e2e -- <browser> [suite]` runs the `capture`, `convert` and `ui` suites in `chrome`, `firefox`, `safari` or `ios` (or `ios=<udid>`). Set `CHROME_PATH` or `FIREFOX_PATH` for a specific binary. Barcode fixtures encode each frame's number, so a wrong frame fails by name. A failing `ui` test adds the page's console warnings, such as a failed estimate's error. Safari's tab must stay visible, since capture pauses while hidden. Safari's and iOS's tabs close themselves once a suite passes, and stay open when it fails, since the runner tells each page its verdict in reply to its final report. WebKit only lets a page close a tab whose history has one entry, which is why `ui` replaces its frame's location rather than setting `src`. An `IntersectionObserver` in the `ui` suite's frame judges what's on screen against the top window, so a test of one keeps the frame no taller than the window: Chrome's on CI is 437px tall, and a 480px frame there left the card's end off screen however far the frame scrolled.
- `.github/workflows/ci.yml` runs all of it, and the `Main` ruleset requires its test jobs by name. macOS minutes cost 10x on a private repo.
- `tests/e2e/screenshots.mjs` captures every screen at each width and theme, using generated footage.
- `npm run test:footage -- <browser> <path>` tries a real video and leaves GIFs in `tests/e2e/out/`, which is ignored. Someone's own videos may be private, so read its numbers rather than opening frames, delete the output afterward, and never commit or upload any of it.

## Images

- `favicon.ico`, `favicon.png`, `apple-touch-icon.png` and `images/app-icon.png` are as supplied, recolored teal to match the theme sheets. The app icon's 1024x1024 master isn't in the repo. Its plate's edge was already masked clean, so check any replacement for stray alpha specks around the tile.
- `images/app-icon-light.png` and `-dark.png` are identical: `app-icon.png` cropped 11px per side, where its plate stops short of the edges, then scaled back to 256x256 (`sips --cropToHeightWidth 234 234 images/app-icon.png --out images/app-icon-light.png`, then `sips -z 256 256` on that, copied to `-dark.png`). af.codes loads every app site's pair by URL, and `README.md`'s header shows them, so keep the paths and regenerate both whenever the icon changes.
- `images/og-image.png` comes from `og-image/render.sh`. Re-render it when the icon, the name or the dark theme's colors change.
- The header's logo is `https://af.codes/images/af.png`, so there's no copy here. It loads with the page, before any video is picked, so the `ui` suite's check for network requests after load still holds. It sits uncropped on a circle filled with `--logo-circle`, white in the light theme and near-black in the dark one, with a drop shadow in `--icon-shadow`. Its values in the theme sheets match af.codes' and hold at least 3:1 with the logo's main blues, `#0057d5` and `#0186fb`, so change them together.
- In an iOS home screen web app (`navigator.standalone`), nothing links off the site: the inline scripts in `index.html` show `.brand-mark` and leave the logo, source and support controls in their templates. They're inline so the links never paint first, and the logo link is a `<template>` so `af.png` isn't fetched there. `.brand-mark` has no circle, and is sized and tinted like the theme toggle, with `images/af-mask.png` as a mask as tall as the moon icon. The mask is cropped to the logo, and its alpha is `af.png`'s with the lighter blue at 55%, so the two blues stay apart as two shades. To regenerate it from a copy of `af.png`, whose logo spans x 56–966 and y 138–884: `ffmpeg -i af.png -vf "format=rgba,geq=r='0':g='0':b='0':a='alpha(X,Y)*(1-0.45*clip((g(X,Y)-87)/47,0,1))',crop=911:747:56:138,scale=-1:96:flags=lanczos" -frames:v 1 images/af-mask.png`.

## Known limits

- Files the browser can't decode fail with an error, by design.
- One palette covers the whole GIF, a compromise on clips with very different scenes. Per-scene palettes would be the upgrade.
- GIF transparency is all or nothing, so soft edges are cut at half opacity and come out jagged.
- Estimates can be several times too low for very slow fades, more so on clean footage, whose pixels rarely change enough to be written within a run of 7 sampled frames. Longer runs only move this to slower fades.
- A GIF only gets transparency if the palette samples have some, so a video whose transparency appears only between samples comes out opaque, with black there.
- About one in ten iOS Simulator runs on CI, a long first seek got no new-frame callback within its limit and captured an earlier frame, with no warning. The cause is unknown, and it hasn't been seen on a real iPhone, though one wrong frame is easy to miss. `VideoSeeker` seeks away and back after the first such miss, which is what recovers from the iOS first-seek behavior above, but this is too rare to show that it's fixed. Without frame callbacks, which the capture suite's `without frame callbacks` case simulates, every long seek looks like a miss, so the first is always retried. That case once failed on CI before the retry covered it, when its first seek on iOS never painted. If the capture suite fails this way again, its `misses` report whether `seeked` arrived, whether callbacks came with old times or not at all, and whether the page was still rendering. Once it wasn't, for 18 seconds just after the simulator booted, and 59 of 60 frames were wrong. That was likely the runner's fault, and `waitToSettle` in `browsers.mjs` is there for it.
- Once on CI, the iOS Simulator's first capture of `noisy 15fps`, a short seek back from the warm-up position, never painted, and frame 1 was captured for frame 0. In the one local repro, the warm-up seek was slow, the video moved past it and presented a frame afterward, and then the capture seek was the one that never painted. Seeking during playback and then pausing didn't recreate it, and playing until a frame is presented before pausing couldn't be shown to fix it, so the cause is unknown. `misses` include a first seek with no new frame however short, with `shownMediaTime` for a frame presented before it, and the first wrong frame is read again a second later as `later`, to tell a late paint from none.
- Safari can decode the same frame slightly differently from one pass to the next, though always the right frame. The cause is unknown, and the only effect seen is an estimate differing from the GIF. With Safari 27.2, `short clip estimated exactly` missed its 2% in most local runs, by up to 7%.
