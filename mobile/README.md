<p align="center">
  <img src="assets/hero.png" alt="kAIhoot Mobile - AI Kahoot answer assistant for iOS and Android" width="800">
</p>

# kAIhoot Mobile (userscript)

A userscript port of the kAIhoot Chrome extension that runs in mobile browsers
through a userscript manager. It uses the same answer engine as the extension,
repackaged into a single installable file. No Chrome extension is required.

Not affiliated with Kahoot!. It uses your own OpenAI API key, stored only on your
device.

## Table of Contents

| | |
|---|---|
| [Status](#status) | [Usage](#usage) |
| [Requirements](#requirements) | [Privacy](#privacy) |
| [Install](#install) | [Notes & limitations](#notes-and-limitations) |
| [Building from source](#building-from-source) | |

## Status

Alpha. Runs on iOS Safari (the Userscripts app) and answers text based questions
(multiple choice, true/false, multi-select); end-to-end answer submission on a real
device is still being verified. Android (Firefox with Tampermonkey) and the visual
question types (pin, slider, jumble, image) have not yet been verified on a real
device. Treat it as experimental.

## Requirements

- A userscript manager:
  - iPhone or iPad: the [Userscripts](https://apps.apple.com/app/id1463298887) app for Safari (free, from the App Store).
  - Android: Firefox with [Tampermonkey](https://addons.mozilla.org/firefox/addon/tampermonkey/) or [Violentmonkey](https://addons.mozilla.org/firefox/addon/violentmonkey/). Chrome for Android cannot run userscripts.
- An OpenAI API key ([platform.openai.com/api-keys](https://platform.openai.com/api-keys)).

## Install

Everything is a single file: **[`kAIhoot-mobile.user.js`](https://github.com/Gavri-dev/kAIhoot/releases/latest/download/kAIhoot-mobile.user.js)**, attached to every [release](https://github.com/Gavri-dev/kAIhoot/releases/latest). You just need a userscript manager to run it.

### iPhone / iPad (Safari)

1. Install **[Userscripts](https://apps.apple.com/app/id1463298887)** (free) from the App Store, then turn it on in **Settings > Safari > Extensions**.
2. Open the Userscripts app and allow it to run on **kahoot.it** (or on all sites).
3. Open **[the userscript](https://github.com/Gavri-dev/kAIhoot/releases/latest/download/kAIhoot-mobile.user.js)**, select all, and copy it. In the Userscripts app create a new script, paste it in, and save. *(iOS Safari cannot auto-install a `.user.js` link, so copy/paste is the way.)*
4. Open [kahoot.it](https://kahoot.it), join a game, tap the kAIhoot button in the bottom-right, and paste your OpenAI key.

### Android (Firefox)

1. Install **Firefox for Android**, then add **[Tampermonkey](https://addons.mozilla.org/firefox/addon/tampermonkey/)** or **[Violentmonkey](https://addons.mozilla.org/firefox/addon/violentmonkey/)** from the add-ons menu. *(Chrome for Android cannot run userscripts.)*
2. Tap the download link, **[`kAIhoot-mobile.user.js`](https://github.com/Gavri-dev/kAIhoot/releases/latest/download/kAIhoot-mobile.user.js)**, and the manager opens an install page. Tap **Install**.
3. Open [kahoot.it](https://kahoot.it), join a game, tap the kAIhoot button, and paste your OpenAI key.

### Updating

When a new version ships, install the latest **[`kAIhoot-mobile.user.js`](https://github.com/Gavri-dev/kAIhoot/releases/latest/download/kAIhoot-mobile.user.js)** again. Tampermonkey overwrites the old script; in the Userscripts app, paste over the existing one.

## Usage

- The kAIhoot button sits in the bottom right corner on kahoot.it. Tap it to open
  the panel.
- Enter your OpenAI key once under "API key and models". It is stored on your
  device only.
- With Auto-answer on, the bot selects answers during the game. With it off, the
  answer is shown in the panel for you to pick yourself.
- "Answer now" re-runs the current question on demand.
- The dot on the button shows status: grey for idle, green for ready, amber while
  working.

## Privacy

The API key is stored on the device by the userscript manager and is sent only to
OpenAI. The only data that leaves the device is the question text, the answer
choices, and any question image URL, sent to OpenAI to obtain an answer. There is
no analytics and no third-party server.

## Notes and limitations

- The WebSocket hook must load before Kahoot opens its connection. The script runs
  at document-start to handle this. On iOS, Safari can load extensions slightly
  late on a cold start; if the first question is missed, later questions are still
  handled because Kahoot sends each question over the socket. Opening kahoot.it
  once before joining avoids this.
- The OpenAI request uses GM_xmlhttpRequest with the `@connect api.openai.com`
  grant to bypass the page's CORS policy. Some managers prompt once to allow the
  request. Allow it.
- Pin, slider, and jumble reuse the desktop DOM selectors and are not yet
  confirmed against Kahoot's mobile layout. Text based questions are the most
  reliable.
- This is a personal answer assistant. Keep it as a userscript and do not
  repackage it as an app.

## Building from source

The userscript is generated from the extension source in this repository. From
this folder:

```
node build.mjs
```

The build reads the extension's `scripts` and `icons` from the parent directory,
keeps the userscript version in step with `manifest.json`, writes
`dist/kAIhoot.user.js`, and runs a syntax check on the output.

Source files:

- `src/header.txt` is the userscript metadata block.
- `src/shim.js` maps the extension's storage and messaging to the userscript APIs
  and routes the OpenAI request through GM_xmlhttpRequest.
- `src/panel.js` is the in-page settings panel.
- `build.mjs` is the bundler.

For the Chrome extension and full documentation, see the [main project README](../README.md).
