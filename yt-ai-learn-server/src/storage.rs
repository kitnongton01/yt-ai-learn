use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

fn sanitize_id(input: &str) -> String {
    input
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// Stable, collision-free ASCII key for any language name (including Thai, Japanese, Chinese, etc.)
fn lang_cache_key(lang: &str) -> String {
    let trimmed = lang.trim();
    match trimmed {
        "ไทย" => "th".to_string(),
        "日本語" => "ja".to_string(),
        "中文" => "zh".to_string(),
        "한국어" => "ko".to_string(),
        _ if !trimmed.is_empty() && trimmed.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') => {
            trimmed.to_ascii_lowercase()
        }
        _ => {
            // FNV-1a 64-bit hash so arbitrary Unicode labels never collide
            let mut hash: u64 = 0xcbf29ce484222325;
            for b in trimmed.as_bytes() {
                hash ^= *b as u64;
                hash = hash.wrapping_mul(0x100000001b3);
            }
            format!("u_{hash:016x}")
        }
    }
}

fn subtitle_cache_path(cache_dir: &Path, video_id: &str, target_lang: &str) -> PathBuf {
    let fname = format!(
        "sub_{}_{}.json",
        sanitize_id(video_id),
        lang_cache_key(target_lang)
    );
    cache_dir.join(fname)
}

pub fn ensure_dirs(notes_dir: &Path, cache_dir: &Path) -> Result<(), String> {
    fs::create_dir_all(notes_dir).map_err(|e| format!("สร้างโฟลเดอร์ notes ไม่ได้: {e}"))?;
    fs::create_dir_all(cache_dir).map_err(|e| format!("สร้างโฟลเดอร์ cache ไม่ได้: {e}"))?;
    Ok(())
}

pub fn load_subtitle_cache(
    cache_dir: &Path,
    video_id: &str,
    target_lang: &str,
) -> HashMap<usize, String> {
    let path = subtitle_cache_path(cache_dir, video_id, target_lang);
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub fn save_subtitle_cache(
    cache_dir: &Path,
    video_id: &str,
    target_lang: &str,
    map: &HashMap<usize, String>,
) {
    let path = subtitle_cache_path(cache_dir, video_id, target_lang);
    if let Ok(json) = serde_json::to_string_pretty(map) {
        let _ = fs::write(path, json);
    }
}

pub fn text_hash_key(text: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in text.trim().as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

fn web_cache_path(cache_dir: &Path, site_key: &str, target_lang: &str) -> PathBuf {
    let fname = format!(
        "web_{}_{}.json",
        sanitize_id(site_key),
        lang_cache_key(target_lang)
    );
    cache_dir.join(fname)
}

pub fn load_web_cache(
    cache_dir: &Path,
    site_key: &str,
    target_lang: &str,
) -> HashMap<String, String> {
    let path = web_cache_path(cache_dir, site_key, target_lang);
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub fn save_web_cache(
    cache_dir: &Path,
    site_key: &str,
    target_lang: &str,
    map: &HashMap<String, String>,
) {
    let path = web_cache_path(cache_dir, site_key, target_lang);
    if let Ok(json) = serde_json::to_string_pretty(map) {
        let _ = fs::write(path, json);
    }
}

pub fn tts_cache_path(cache_dir: &Path, voice: &str, rate: &str, volume: &str, text: &str) -> PathBuf {
    let dir = cache_dir.join("tts");
    let _ = fs::create_dir_all(&dir);
    let key = text_hash_key(&format!("{voice}|{rate}|{volume}|{text}"));
    dir.join(format!("tts_{key}.mp3"))
}

fn note_path(notes_dir: &Path, video_id: &str, mode: &str) -> PathBuf {
    let fname = format!("{}_{}.md", sanitize_id(video_id), sanitize_id(mode));
    notes_dir.join(fname)
}

pub fn load_note(notes_dir: &Path, video_id: &str, mode: &str) -> Option<String> {
    let path = note_path(notes_dir, video_id, mode);
    let raw = fs::read_to_string(path).ok()?;
    // Strip YAML frontmatter when returning to the YouTube panel
    if let Some(rest) = raw.strip_prefix("---\n") {
        if let Some((_, body)) = rest.split_once("\n---\n") {
            return Some(body.trim().to_string());
        }
    }
    Some(raw.trim().to_string())
}

pub fn save_note(
    notes_dir: &Path,
    video_id: &str,
    title: &str,
    mode: &str,
    markdown_body: &str,
) -> Result<PathBuf, String> {
    let path = note_path(notes_dir, video_id, mode);
    let single_line_title = title.replace(['\r', '\n'], " ");
    let yaml_title = serde_json::to_string(&single_line_title)
        .unwrap_or_else(|_| "\"Untitled\"".to_string());
    let yaml_video_id = serde_json::to_string(&sanitize_id(video_id))
        .unwrap_or_else(|_| "\"unknown\"".to_string());
    let content = format!(
        "---\ntitle: {yaml_title}\nvideo_id: {yaml_video_id}\nurl: \"https://www.youtube.com/watch?v={video_id}\"\nmode: \"{mode}\"\n---\n\n{markdown_body}\n"
    );
    fs::write(&path, content).map_err(|e| format!("บันทึกโน้ตไม่สำเร็จ: {e}"))?;
    Ok(path)
}

pub fn list_notes(notes_dir: &Path) -> Vec<String> {
    let mut files = Vec::new();
    if let Ok(entries) = fs::read_dir(notes_dir) {
        for entry in entries.flatten() {
            if let Some(name) = entry.file_name().to_str() {
                if name.ends_with(".md") {
                    files.push(name.to_string());
                }
            }
        }
    }
    files.sort();
    files
}
