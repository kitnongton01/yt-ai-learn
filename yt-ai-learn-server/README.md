# YT AI Learn Server (Rust Backend)

A fast, minimal local HTTP backend written in **Rust** (`axum` + `tokio` + `reqwest`) that powers the **YT AI Learn** Chrome Extension.

Running this backend locally keeps your API keys out of the browser, persists translated subtitles to disk so you don't pay to re-translate the same video, and automatically saves AI-generated summaries and explanations as **Obsidian-ready Markdown (`.md`) notes** with YAML frontmatter.

---

## Features

- **Unified AI Gateway** — Supports both **Google Gemini** (native REST API via `x-goog-api-key`, compatible with `AQ.*` and `AIza*` keys) and any **OpenAI-compatible endpoint** (Ollama, OpenRouter, LM Studio, OpenAI, DeepSeek).
- **Persistent Subtitle Cache** — Saves batch-translated subtitle lines to `cache/sub_<video_id>_<lang>.json`. Uses collision-free language keys (`th`, `ja`, `zh`, `ko`, and FNV-1a hashes for arbitrary Unicode names).
- **Automatic Markdown Notes** — Saves `summary` and `explain` outputs to `notes/<video_id>_<mode>.md` with YAML frontmatter (`title`, `video_id`, `url`, `mode`). Subsequent requests return instantly from disk unless `refresh: true` is passed.
- **Robust LLM JSON Extraction** — Uses a balanced bracket scanner (respecting JSON strings and escapes) so markdown code fences or trailing notes from an LLM won't break subtitle parsing.
- **Safe Local Defaults** — Binds strictly to `127.0.0.1`, sanitizes file identifiers to prevent path traversal, and safely escapes YAML frontmatter titles.

---

## Project Structure

```text
yt-ai-learn-server/
├── Cargo.toml
├── .env.example
└── src/
    ├── main.rs        # Axum router, HTTP handlers, balanced JSON array extractor
    ├── config.rs      # Environment config loader (.env)
    ├── llm.rs         # Gemini & OpenAI-compatible HTTP clients
    └── storage.rs     # Disk subtitle cache & Markdown note storage
```

---

## API Endpoints

| Method | Path | Description |
| :--- | :--- | :--- |
| `GET` | `/health` | Returns server status, active provider, model, and notes directory. |
| `POST` | `/api/test` | Sends a tiny prompt to verify AI provider connectivity. |
| `POST` | `/api/translate-batch` | Batch-translates YouTube subtitle lines with disk caching. |
| `POST` | `/api/translate-web` | Batch-translates news articles and social media posts with text-hash disk caching. |
| `POST` | `/api/video-ai` | Runs `summary`, `explain`, `explain_now`, or `ask` on a transcript. |
| `GET` | `/api/notes` | Lists saved Markdown note filenames in `NOTES_DIR`. |

---

## Quick Start

### 1. Configure `.env`

```bash
cd yt-ai-learn-server
cp .env.example .env
```

Edit `.env`:

```env
AI_PROVIDER=gemini
GEMINI_API_KEY=your_api_key_here
GEMINI_MODEL=gemini-3.5-flash-lite

# Optional: switch to Ollama / OpenRouter / OpenAI
# AI_PROVIDER=openai_compat
# OPENAI_BASE_URL=http://localhost:11434/v1
# OPENAI_API_KEY=
# OPENAI_MODEL=qwen2.5:7b

PORT=8787
NOTES_DIR=./notes
CACHE_DIR=./cache
```

### 2. Run the Server

```bash
cargo run
```

The server will start at `http://127.0.0.1:8787`.

> **Security Note:** Never commit your `.env` file or share your real API key publicly. Both `.env`, `notes/`, and `cache/` are excluded via `.gitignore`.
