# YT AI Learn

> Lightweight YouTube AI learning companion — a zero-build **Chrome Extension (Manifest V3)** paired with an optional **Rust (`axum`) local backend** for dual subtitles, AI summaries, concept explanations, Q&A, disk caching, and Markdown note export.

[![Chrome Extension MV3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)](yt-ai-learn)
[![Rust](https://img.shields.io/badge/Backend-Rust%20%2F%20Axum-000000?logo=rust&logoColor=white)](yt-ai-learn-server)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

---

## Why This Project?

Learning from YouTube videos in another language often means bouncing between tabs, pausing to look up jargon, and pasting long transcripts into chat tools. **YT AI Learn** puts everything directly on the YouTube watch page:

- **Bilingual Dual Subtitles** rendered smoothly over the video player.
- **In-Page AI Tutor Panel** on the right sidebar with:
  - **Summary** — TL;DR, key takeaways with clickable `[MM:SS]` timestamps, and next steps.
  - **Simple Explanation** — Plain-language breakdown of jargon, analogies, and common pitfalls.
  - **Explain This Moment** — Explains the ±45s around your current playback position.
  - **Ask AI** — Ask follow-up questions grounded in the video's transcript.
- **Optional Rust Local Backend** that keeps API keys out of the browser, caches translated subtitles to disk, and saves summaries/explanations as **Obsidian-ready Markdown (`.md`) notes**.

---

## Repository Structure

```text
yt-ai-learn/
├── yt-ai-learn/           # Chrome Extension (Manifest V3, Vanilla JS/HTML/CSS)
└── yt-ai-learn-server/    # Optional Rust backend (Axum, Tokio, Reqwest)
```

- Extension documentation: [`yt-ai-learn/README.md`](yt-ai-learn/README.md)
- Rust backend documentation: [`yt-ai-learn-server/README.md`](yt-ai-learn-server/README.md)

---

## Quick Start

### Option A — Extension Only (Fastest)
1. Open `chrome://extensions/`, enable **Developer mode**, and click **Load unpacked**.
2. Select the [`yt-ai-learn/`](yt-ai-learn) folder.
3. Click the extension icon → switch provider to **Gemini Direct** (or **Ollama / OpenAI-Compatible Direct**), enter your API key from [Google AI Studio](https://aistudio.google.com/apikey), and click **Test Connection**.
4. Open any YouTube video with captions (CC).

### Option B — Extension + Rust Backend (Recommended)
1. Start the Rust server:
   ```bash
   cd yt-ai-learn-server
   cp .env.example .env
   # Add your GEMINI_API_KEY (or configure Ollama) in .env
   cargo run
   ```
2. Load [`yt-ai-learn/`](yt-ai-learn) in Chrome (it defaults to `http://127.0.0.1:8787`).
3. Click the extension icon → **Test Connection**.
4. Open any YouTube video with captions (CC). Generated summaries and explanations are automatically saved to `yt-ai-learn-server/notes/`.

---

## AI Providers Supported

- **Google Gemini** — Native REST API (`x-goog-api-key`), compatible with both `AQ.*` and `AIza*` keys (default model: `gemini-3.5-flash-lite`).
- **OpenAI-Compatible Endpoints** — Ollama, OpenRouter, LM Studio, DeepSeek, OpenAI.

---

## Roadmap

- [x] **Phase 1:** YouTube dual subtitles + in-page AI summary, explain, and Q&A + Rust local server with disk cache & Markdown notes.
- [x] **Phase 2:** Inline bilingual translation for news sites and technical articles (`Alt+Q` or popup toggle).
- [x] **Phase 3:** Lazy, infinite-scroll bilingual translation for social feeds (X, Reddit, LinkedIn) using `IntersectionObserver` and `MutationObserver`.

---

## License

This project is licensed under the [MIT License](LICENSE).
