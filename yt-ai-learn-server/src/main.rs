mod config;
mod llm;
mod storage;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::{
    Json, Router,
    extract::State,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tower_http::cors::{Any, CorsLayer};

use crate::config::AppConfig;

#[derive(Clone)]
struct AppState {
    config: AppConfig,
    client: Client,
}

#[derive(Deserialize)]
struct SubtitleLine {
    index: usize,
    text: String,
}

#[derive(Deserialize)]
struct TranslateBatchRequest {
    #[serde(rename = "videoId")]
    video_id: String,
    #[serde(rename = "targetLang", default = "default_lang")]
    target_lang: String,
    lines: Vec<SubtitleLine>,
}

#[derive(Deserialize)]
struct WebItem {
    id: String,
    text: String,
}

#[derive(Deserialize)]
struct TranslateWebRequest {
    #[serde(rename = "siteKey", default = "default_site")]
    site_key: String,
    #[serde(rename = "targetLang", default = "default_lang")]
    target_lang: String,
    #[serde(default)]
    context: String, // e.g. "social" | "article"
    items: Vec<WebItem>,
}

#[derive(Deserialize)]
struct VideoAiRequest {
    #[serde(rename = "videoId", default)]
    video_id: String,
    mode: String,
    title: String,
    #[serde(rename = "transcriptText")]
    transcript_text: String,
    #[serde(default)]
    question: String,
    #[serde(rename = "currentTimeLabel", default)]
    current_time_label: String,
    #[serde(rename = "localContext", default)]
    local_context: String,
    #[serde(rename = "targetLang", default = "default_lang")]
    target_lang: String,
    #[serde(default)]
    refresh: bool,
}

#[derive(Serialize)]
struct ApiResponse<T: Serialize> {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(flatten)]
    data: Option<T>,
}

fn default_lang() -> String {
    "ไทย".to_string()
}

fn default_site() -> String {
    "web".to_string()
}

async fn health(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "provider": state.config.provider,
        "model": state.config.active_model(),
        "notes_dir": state.config.notes_dir
    }))
}

async fn test_connection(State(state): State<Arc<AppState>>) -> (StatusCode, Json<Value>) {
    match llm::call_llm(
        &state.client,
        &state.config,
        "ตอบสั้นๆ ว่า \"เชื่อมต่อ Rust Server สำเร็จ\"",
        "ทดสอบการเชื่อมต่อ",
        0.0,
    )
    .await
    {
        Ok(reply) => (StatusCode::OK, Json(json!({ "ok": true, "reply": reply }))),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": err })),
        ),
    }
}

/// Extracts the first balanced JSON array from LLM output, ignoring markdown fences and trailing prose.
fn extract_json_array(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.starts_with('[') && trimmed.ends_with(']') && serde_json::from_str::<Value>(trimmed).is_ok() {
        return Some(trimmed);
    }

    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'[' {
            let start = i;
            let mut depth = 0usize;
            let mut in_str = false;
            let mut escaped = false;
            let mut j = i;
            while j < bytes.len() {
                let b = bytes[j];
                if in_str {
                    if escaped {
                        escaped = false;
                    } else if b == b'\\' {
                        escaped = true;
                    } else if b == b'"' {
                        in_str = false;
                    }
                } else {
                    match b {
                        b'"' => in_str = true,
                        b'[' => depth += 1,
                        b']' => {
                            depth -= 1;
                            if depth == 0 {
                                let candidate = &raw[start..=j];
                                if serde_json::from_str::<Value>(candidate).is_ok() {
                                    return Some(candidate);
                                }
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                j += 1;
            }
        }
        i += 1;
    }
    None
}

fn sanitize_thai_leak(text: &str, target_lang: &str) -> String {
    if target_lang != "ไทย" {
        return text.to_string();
    }
    text.chars()
        .filter(|&c| {
            let code = c as u32;
            // Remove stray Myanmar, Myanmar Extended, Lao, and Khmer script leaks
            !((0x1000..=0x109F).contains(&code)
                || (0xAA60..=0xAA7F).contains(&code)
                || (0xA9E0..=0xA9FF).contains(&code)
                || (0x0E80..=0x0EFF).contains(&code)
                || (0x1780..=0x17FF).contains(&code))
        })
        .collect::<String>()
        .trim()
        .to_string()
}

async fn translate_batch(
    State(state): State<Arc<AppState>>,
    Json(req): Json<TranslateBatchRequest>,
) -> (StatusCode, Json<Value>) {
    let mut cached =
        storage::load_subtitle_cache(&state.config.cache_dir, &req.video_id, &req.target_lang);

    let mut result: HashMap<usize, String> = HashMap::new();
    let mut missing: Vec<Value> = Vec::new();

    for line in &req.lines {
        if let Some(tr) = cached.get(&line.index) {
            result.insert(line.index, tr.clone());
        } else {
            missing.push(json!({ "i": line.index, "t": line.text }));
        }
    }

    if missing.is_empty() {
        return (
            StatusCode::OK,
            Json(json!({ "ok": true, "translations": result, "cached": true })),
        );
    }

    let system_prompt = format!(
        "คุณคือนักแปลซับไตเติลวิดีโอมืออาชีพ แปลข้อความแต่ละรายการเป็นภาษา{}แบบตรงต่อรายการ (1:1)\nกฎสำคัญ:\n- แต่ละรายการ \"i\" ต้องแปลเฉพาะข้อความ \"t\" ของตัวเองเท่านั้น ห้ามนำความหมายจากบรรทัดก่อนหน้าหรือถัดไปมาสลับ/ย้ายข้ามบรรทัด\n- เมื่อแปลเป็นภาษาไทย ต้องใช้ตัวอักษรไทยเท่านั้น ห้ามมีตัวอักษรพม่า ลาว เขมร หรือภาษาอื่นปนเด็ดขาด (ยกเว้นชื่อเฉพาะภาษาอังกฤษ)\n- แปลให้เป็นธรรมชาติ กระชับ อ่านง่าย\n- ตอบกลับเป็น JSON Array เท่านั้น ห้ามมีข้อความอื่นนอก JSON รูปแบบ: [{{\"i\": หมายเลขเดิม, \"tr\": \"คำแปล\"}}]",
        req.target_lang
    );
    let user_prompt = serde_json::to_string(&missing).unwrap_or_else(|_| "[]".to_string());

    let raw = match llm::call_llm(&state.client, &state.config, &system_prompt, &user_prompt, 0.2)
        .await
    {
        Ok(text) => text,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "error": err })),
            );
        }
    };

    let json_slice = match extract_json_array(&raw) {
        Some(slice) => slice,
        None => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "ok": false, "error": "AI ตอบกลับรูปแบบซับไตเติลไม่ถูกต้อง" })),
            );
        }
    };

    #[derive(Deserialize)]
    struct Row {
        i: usize,
        tr: String,
    }

    match serde_json::from_str::<Vec<Row>>(json_slice) {
        Ok(rows) => {
            for row in rows {
                let clean_tr = sanitize_thai_leak(&row.tr, &req.target_lang);
                cached.insert(row.i, clean_tr.clone());
                result.insert(row.i, clean_tr);
            }
            storage::save_subtitle_cache(
                &state.config.cache_dir,
                &req.video_id,
                &req.target_lang,
                &cached,
            );
            (
                StatusCode::OK,
                Json(json!({ "ok": true, "translations": result, "cached": false })),
            )
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "ok": false, "error": format!("แปลง JSON คำแปลไม่สำเร็จ: {e}") })),
        ),
    }
}

async fn video_ai(
    State(state): State<Arc<AppState>>,
    Json(req): Json<VideoAiRequest>,
) -> (StatusCode, Json<Value>) {
    let is_cacheable = matches!(req.mode.as_str(), "summary" | "explain") && !req.video_id.is_empty();

    if is_cacheable && !req.refresh {
        if let Some(existing) = storage::load_note(&state.config.notes_dir, &req.video_id, &req.mode)
        {
            return (
                StatusCode::OK,
                Json(json!({ "ok": true, "answer": existing, "fromCache": true })),
            );
        }
    }

    let trimmed: String = req.transcript_text.chars().take(48_000).collect();

    let (system_prompt, user_prompt, temp) = match req.mode.as_str() {
        "summary" => (
            format!(
                "คุณคือผู้ช่วยการเรียนรู้บน YouTube ตอบเป็นภาษา{}เสมอ ใช้ Markdown ที่อ่านง่าย กระชับ ชัดเจน\nเวลาอ้างอิงช่วงเวลาในคลิป ให้ใส่รูปแบบ [MM:SS] หรือ [HH:MM:SS] เสมอเพื่อให้ผู้ใช้คลิกข้ามไปช่วงนั้นได้",
                req.target_lang
            ),
            format!(
                "ช่วยสรุปคลิป YouTube นี้ให้เข้าใจง่าย:\nชื่อคลิป: {}\n\nโครงสร้างที่ต้องการ:\n1. **ภาพรวม (TL;DR)** — 2-3 ประโยค\n2. **ประเด็นสำคัญ (Key Takeaways)** — แบ่งเป็นข้อย่อย พร้อมใส่ไทม์สแตมป์ [MM:SS]\n3. **สิ่งที่นำไปใช้ต่อได้** — 2-3 ข้อสั้นๆ\n\nTranscript พร้อมเวลา:\n{}",
                req.title, trimmed
            ),
            0.3,
        ),
        "explain" => (
            format!(
                "คุณคือติวเตอร์ที่เก่งเรื่องอธิบายเรื่องยากให้เข้าใจง่าย ตอบเป็นภาษา{}\nอธิบายคำศัพท์เทคนิค แนวคิดหลัก และเปรียบเทียบกับตัวอย่างในชีวิตจริง ใส่ไทม์สแตมป์ [MM:SS] ประกอบเมื่ออ้างอิงช่วงในคลิป",
                req.target_lang
            ),
            format!(
                "ช่วยอธิบายเนื้อหาและแนวคิดสำคัญในคลิปนี้ให้เข้าใจง่ายเหมือนติวเตอร์สอนตัวต่อตัว:\nชื่อคลิป: {}\n\nโครงสร้างที่ต้องการ:\n1. **แก่นหลักที่คลิปนี้กำลังสอนคืออะไร**\n2. **อธิบายศัพท์เทคนิค / แนวคิดยากๆ** (อธิบายภาษาคนทั่วไป + ยกตัวอย่างประกอบ)\n3. **จุดที่คนมักเข้าใจผิด หรือควรสังเกตเป็นพิเศษ**\n\nTranscript พร้อมเวลา:\n{}",
                req.title, trimmed
            ),
            0.4,
        ),
        "explain_now" => {
            let ctx = if req.local_context.trim().is_empty() {
                trimmed.chars().take(4000).collect()
            } else {
                req.local_context.clone()
            };
            (
                format!("คุณคือติวเตอร์ส่วนตัว ตอบเป็นภาษา{}ให้กระชับ ชัดเจน และเข้าใจง่าย", req.target_lang),
                format!(
                    "ผู้ใช้กำลังดูคลิป \"{}\" อยู่ที่เวลา [{}] และอยากให้ช่วยอธิบายช่วงนี้ให้เข้าใจง่ายขึ้น\n\nบทพูดรอบๆ ช่วงเวลาที่กำลังดู:\n{}\n\nช่วยอธิบายว่าผู้พูดกำลังสื่อถึงอะไรในจังหวะนี้ แปลศัพท์ยาก/บริบท และยกตัวอย่างสั้นๆ ให้เห็นภาพ",
                    req.title, req.current_time_label, ctx
                ),
                0.4,
            )
        }
        _ => (
            format!(
                "คุณคือติวเตอร์ผู้ช่วยตอบคำถามจากคลิป YouTube ตอบเป็นภาษา{}โดยอ้างอิงจาก Transcript ของคลิปเป็นหลัก และใส่ไทม์สแตมป์ [MM:SS] เมื่ออ้างถึงช่วงในคลิป",
                req.target_lang
            ),
            format!(
                "ชื่อคลิป: {}\nเวลาที่ผู้ใช้กำลังดู: [{}]\n\nคำถามของผู้ใช้:\n{}\n\nTranscript ของคลิป:\n{}",
                req.title, req.current_time_label, req.question, trimmed
            ),
            0.3,
        ),
    };

    match llm::call_llm(&state.client, &state.config, &system_prompt, &user_prompt, temp).await {
        Ok(answer) => {
            let mut saved_file = None;
            if is_cacheable {
                if let Ok(path) = storage::save_note(
                    &state.config.notes_dir,
                    &req.video_id,
                    &req.title,
                    &req.mode,
                    &answer,
                ) {
                    saved_file = Some(path.display().to_string());
                }
            }
            (
                StatusCode::OK,
                Json(json!({
                    "ok": true,
                    "answer": answer,
                    "savedNote": saved_file,
                    "fromCache": false
                })),
            )
        }
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": err })),
        ),
    }
}

async fn translate_web(
    State(state): State<Arc<AppState>>,
    Json(req): Json<TranslateWebRequest>,
) -> (StatusCode, Json<Value>) {
    let mut cached =
        storage::load_web_cache(&state.config.cache_dir, &req.site_key, &req.target_lang);

    let mut result: HashMap<String, String> = HashMap::new();
    let mut missing: Vec<Value> = Vec::new();
    let mut id_to_hash: HashMap<String, String> = HashMap::new();

    for item in &req.items {
        let hash = storage::text_hash_key(&item.text);
        if let Some(tr) = cached.get(&hash) {
            result.insert(item.id.clone(), tr.clone());
        } else {
            id_to_hash.insert(item.id.clone(), hash);
            missing.push(json!({ "id": item.id, "t": item.text }));
        }
    }

    if missing.is_empty() {
        return (
            StatusCode::OK,
            Json(json!({ "ok": true, "translations": result, "cached": true })),
        );
    }

    let style_hint = if req.context == "social" {
        "แปลโพสต์/คอมเมนต์โซเชียลให้เป็นธรรมชาติ อ่านลื่น เข้าใจบริบทและศัพท์แสลง คงชื่อเฉพาะ/@handle/#hashtag และศัพท์เทคนิคไว้ตามความเหมาะสม"
    } else {
        "แปลบทความ/ข่าวให้อ่านเข้าใจง่าย กระชับ เป็นธรรมชาติ คงศัพท์เทคนิคหรือชื่อเฉพาะที่ควรทับศัพท์ไว้ตามความเหมาะสม"
    };

    let system_prompt = format!(
        "คุณคือนักแปลมืออาชีพ {style_hint} แปลข้อความแต่ละรายการเป็นภาษา{}\nตอบกลับเป็น JSON Array เท่านั้น ห้ามมีข้อความอื่นนอก JSON รูปแบบ: [{{\"id\": \"id เดิม\", \"tr\": \"คำแปล\"}}]",
        req.target_lang
    );
    let user_prompt = serde_json::to_string(&missing).unwrap_or_else(|_| "[]".to_string());

    let raw = match llm::call_llm(&state.client, &state.config, &system_prompt, &user_prompt, 0.2)
        .await
    {
        Ok(text) => text,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "error": err })),
            );
        }
    };

    let json_slice = match extract_json_array(&raw) {
        Some(slice) => slice,
        None => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "ok": false, "error": "AI ตอบกลับรูปแบบคำแปลเว็บไม่ถูกต้อง" })),
            );
        }
    };

    #[derive(Deserialize)]
    struct Row {
        id: String,
        tr: String,
    }

    match serde_json::from_str::<Vec<Row>>(json_slice) {
        Ok(rows) => {
            for row in rows {
                let clean_tr = sanitize_thai_leak(&row.tr, &req.target_lang);
                if let Some(hash) = id_to_hash.get(&row.id) {
                    cached.insert(hash.clone(), clean_tr.clone());
                }
                result.insert(row.id, clean_tr);
            }
            storage::save_web_cache(
                &state.config.cache_dir,
                &req.site_key,
                &req.target_lang,
                &cached,
            );
            (
                StatusCode::OK,
                Json(json!({ "ok": true, "translations": result, "cached": false })),
            )
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "ok": false, "error": format!("แปลง JSON คำแปลเว็บไม่สำเร็จ: {e}") })),
        ),
    }
}

#[derive(Deserialize)]
struct TtsRequest {
    text: String,
    #[serde(default = "default_voice")]
    voice: String,
    #[serde(default = "default_rate")]
    rate: String,
    #[serde(default = "default_volume")]
    volume: String,
}

fn default_voice() -> String {
    "th-TH-NiwatNeural".to_string()
}

fn default_rate() -> String {
    "+5%".to_string()
}

fn default_volume() -> String {
    "+15%".to_string()
}

fn is_safe_voice(v: &str) -> bool {
    !v.is_empty() && v.len() <= 64 && v.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn is_safe_percent(v: &str) -> bool {
    let Some(num_str) = v.strip_suffix('%') else {
        return false;
    };
    let signed = num_str.strip_prefix('+').or_else(|| num_str.strip_prefix('-')).unwrap_or(num_str);
    !signed.is_empty() && signed.len() <= 3 && signed.chars().all(|c| c.is_ascii_digit())
}

async fn synthesize_tts(
    State(state): State<Arc<AppState>>,
    Json(req): Json<TtsRequest>,
) -> Response {
    let clean_text = req.text.trim();
    if clean_text.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "ข้อความว่างเปล่า" })),
        )
            .into_response();
    }

    let voice = if is_safe_voice(&req.voice) {
        req.voice.as_str()
    } else {
        "th-TH-NiwatNeural"
    };
    let rate = if is_safe_percent(&req.rate) {
        req.rate.as_str()
    } else {
        "+5%"
    };
    let volume = if is_safe_percent(&req.volume) {
        req.volume.as_str()
    } else {
        "+15%"
    };

    let mp3_path = storage::tts_cache_path(&state.config.cache_dir, voice, rate, volume, clean_text);

    // Return cached MP3 immediately if available
    if let Ok(bytes) = std::fs::read(&mp3_path) {
        if !bytes.is_empty() {
            return (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "audio/mpeg"), (header::CACHE_CONTROL, "public, max-age=86400")],
                bytes,
            )
                .into_response();
        }
    }

    // Use `edge-tts` from PATH (or fallback to ~/.local/bin/edge-tts)
    let bin = if std::path::Path::new("/home/liella/.local/bin/edge-tts").exists() {
        "/home/liella/.local/bin/edge-tts"
    } else {
        "edge-tts"
    };

    let output = tokio::process::Command::new(bin)
        .arg("--voice")
        .arg(voice)
        .arg("--rate")
        .arg(rate)
        .arg("--volume")
        .arg(volume)
        .arg("--text")
        .arg(clean_text)
        .arg("--write-media")
        .arg(&mp3_path)
        .output()
        .await;

    match output {
        Ok(out) if out.status.success() => match std::fs::read(&mp3_path) {
            Ok(bytes) if !bytes.is_empty() => (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "audio/mpeg"), (header::CACHE_CONTROL, "public, max-age=86400")],
                bytes,
            )
                .into_response(),
            _ => (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "ok": false, "error": "edge-tts ไม่ได้สร้างไฟล์เสียง" })),
            )
                .into_response(),
        },
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "ok": false, "error": format!("edge-tts error: {stderr}") })),
            )
                .into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": format!("เรียก edge-tts ไม่ได้: {e}") })),
        )
            .into_response(),
    }
}

async fn get_notes(State(state): State<Arc<AppState>>) -> Json<ApiResponse<Value>> {
    let notes = storage::list_notes(&state.config.notes_dir);
    Json(ApiResponse {
        ok: true,
        error: None,
        data: Some(json!({ "notes": notes })),
    })
}

#[tokio::main]
async fn main() {
    let config = AppConfig::from_env();
    if let Err(e) = storage::ensure_dirs(&config.notes_dir, &config.cache_dir) {
        eprintln!("Error initializing directories: {e}");
        std::process::exit(1);
    }

    let addr = SocketAddr::from(([127, 0, 0, 1], config.port));
    println!(
        "🚀 YT AI Learn Rust Server running at http://{addr} (provider: {}, model: {})",
        config.provider,
        config.active_model()
    );
    println!("📝 Notes directory: {}", config.notes_dir.display());
    println!("💾 Cache directory: {}", config.cache_dir.display());

    let state = Arc::new(AppState {
        config,
        client: Client::new(),
    });

    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);

    let app = Router::new()
        .route("/health", get(health))
        .route("/api/test", post(test_connection))
        .route("/api/translate-batch", post(translate_batch))
        .route("/api/translate-web", post(translate_web))
        .route("/api/tts", post(synthesize_tts))
        .route("/api/video-ai", post(video_ai))
        .route("/api/notes", get(get_notes))
        .layer(cors)
        .with_state(state);

    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("Failed to bind port");
    axum::serve(listener, app).await.expect("Server error");
}
