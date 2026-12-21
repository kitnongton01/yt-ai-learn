# YT AI Learn — Chrome Extension

A lightweight, zero-build **Chrome Extension (Manifest V3)** built with Vanilla JS, HTML, and CSS that turns YouTube into an interactive AI-assisted learning environment.

Instead of switching tabs to translate subtitles or paste transcripts into a chatbot, **YT AI Learn** sits directly on the YouTube watch page: it shows bilingual subtitles on the video player and gives you an in-page AI tutor panel with clickable `[MM:SS]` timestamps.

> Companion Rust backend: [`../yt-ai-learn-server`](../yt-ai-learn-server) (optional, recommended for disk caching, Markdown note export, and keeping API keys out of the browser).

---

## Features

- **📝 Video Summary (`summary`)** — Concise TL;DR, key takeaways with clickable `[MM:SS]` timestamps that seek the video player, and actionable next steps.
- **💡 Simple Explanation (`explain`)** — Tutor-style breakdown of core concepts, technical jargon, analogies, and common misconceptions.
- **⏱️ Explain This Moment (`explain_now`)** — Sends ±45 seconds of transcript around your current playback timestamp to the AI for quick clarification.
- **💬 Q&A with the Video (`ask`)** — Ask follow-up questions grounded in the video's transcript.
- **🌐 Dual Subtitles** — Translates YouTube captions in batches ahead of playback and displays original + translated subtitles side by side over the video player.
- **Flexible AI Providers** — Switch easily from the popup between:
  1. **Rust Local Server** (`http://127.0.0.1:8787`, default & recommended)
  2. **Gemini Direct** (Google AI Studio native REST API — supports both `AQ.*` and `AIza*` keys via `x-goog-api-key`)
  3. **Ollama / OpenAI-Compatible Direct** (Ollama, OpenRouter, LM Studio, OpenAI, etc.)

---

## Project Structure

```text
yt-ai-learn/
├── manifest.json          # Chrome Extension Manifest V3
└── src/
    ├── background.js      # Service worker (API calls, caching, balanced JSON parser)
    ├── page-bridge.js     # MAIN-world bridge reading YouTube captions (json3 / XML)
    ├── youtube.js         # Dual-subtitle overlay & in-page AI learning panel
    ├── youtube.css        # Styling matching YouTube dark mode
    ├── popup.html         # Extension settings popup
    ├── popup.js           # Settings persistence & connection test
    └── popup.css          # Popup styling
```

---

## Installation (Load Unpacked)

1. Open `chrome://extensions/` in Google Chrome.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the `yt-ai-learn/` folder.
4. Click the **YT AI Learn** toolbar icon:
   - Use **Rust Local Server** (if running `yt-ai-learn-server` locally), **or**
   - Switch to **Gemini Direct** and paste your API key from [Google AI Studio](https://aistudio.google.com/apikey).
5. Click **ทดสอบเชื่อมต่อ (Test Connection)** to verify, then open any YouTube video with captions (CC) and use the panel on the right sidebar.

---

## Roadmap

- [x] **Phase 1:** YouTube dual subtitles + in-page AI summary, explain, and Q&A + Rust local backend.
- [x] **Phase 2:** Inline bilingual translation for news sites and technical articles (`Alt+Q` or popup toggle).
- [x] **Phase 3:** Lazy, infinite-scroll bilingual translation for social feeds (X, Reddit, LinkedIn) using `IntersectionObserver` and `MutationObserver`.

---

## License

MIT
