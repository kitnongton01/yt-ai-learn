use reqwest::Client;
use serde_json::{Value, json};

use crate::config::AppConfig;

pub async fn call_llm(
    client: &Client,
    config: &AppConfig,
    system_prompt: &str,
    user_prompt: &str,
    temperature: f32,
) -> Result<String, String> {
    if config.provider == "openai_compat" {
        call_openai_compat(client, config, system_prompt, user_prompt, temperature).await
    } else {
        call_gemini(client, config, system_prompt, user_prompt, temperature).await
    }
}

async fn call_gemini(
    client: &Client,
    config: &AppConfig,
    system_prompt: &str,
    user_prompt: &str,
    temperature: f32,
) -> Result<String, String> {
    let api_key = config.gemini_api_key.trim();
    if api_key.is_empty() || api_key == "your_api_key_here" {
        return Err("ยังไม่ได้ตั้งค่า GEMINI_API_KEY ในไฟล์ .env ของ Rust server".to_string());
    }

    let model = config.gemini_model.trim().trim_start_matches("models/");
    let url = format!(
        "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
    );

    let body = json!({
        "systemInstruction": {
            "parts": [{ "text": system_prompt }]
        },
        "contents": [{
            "role": "user",
            "parts": [{ "text": user_prompt }]
        }],
        "generationConfig": {
            "temperature": temperature
        }
    });

    let res = client
        .post(&url)
        .header("x-goog-api-key", api_key)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("เชื่อมต่อ Gemini ไม่สำเร็จ: {e}"))?;

    let status = res.status();
    let data: Value = res
        .json()
        .await
        .map_err(|e| format!("อ่าน JSON จาก Gemini ไม่สำเร็จ: {e}"))?;

    if !status.is_success() {
        let msg = data
            .pointer("/error/message")
            .and_then(|v| v.as_str())
            .unwrap_or("Unknown Gemini error");
        return Err(format!("Gemini API Error ({status}): {msg}"));
    }

    let text = data
        .pointer("/candidates/0/content/parts")
        .and_then(|v| v.as_array())
        .map(|parts| {
            parts
                .iter()
                .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default();

    if text.trim().is_empty() {
        return Err("Gemini ไม่ได้ส่งข้อความกลับมา".to_string());
    }

    Ok(text.trim().to_string())
}

async fn call_openai_compat(
    client: &Client,
    config: &AppConfig,
    system_prompt: &str,
    user_prompt: &str,
    temperature: f32,
) -> Result<String, String> {
    let base = config.openai_base_url.trim().trim_end_matches('/');
    let url = format!("{base}/chat/completions");

    let body = json!({
        "model": config.openai_model.trim(),
        "temperature": temperature,
        "messages": [
            { "role": "system", "content": system_prompt },
            { "role": "user", "content": user_prompt }
        ]
    });

    let mut req = client.post(&url).json(&body);
    let key = config.openai_api_key.trim();
    if !key.is_empty() {
        req = req.bearer_auth(key);
    }

    let res = req
        .send()
        .await
        .map_err(|e| format!("เชื่อมต่อ AI endpoint ไม่สำเร็จ: {e}"))?;

    let status = res.status();
    let data: Value = res
        .json()
        .await
        .map_err(|e| format!("อ่าน JSON ตอบกลับไม่สำเร็จ: {e}"))?;

    if !status.is_success() {
        let msg = data
            .pointer("/error/message")
            .and_then(|v| v.as_str())
            .unwrap_or("Unknown API error");
        return Err(format!("API Error ({status}): {msg}"));
    }

    let text = data
        .pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .unwrap_or_default();

    if text.trim().is_empty() {
        return Err("ไม่ได้รับข้อความตอบกลับจากโมเดล".to_string());
    }

    Ok(text.trim().to_string())
}
