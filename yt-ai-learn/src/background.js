const DEFAULT_SETTINGS = {
  provider: 'rust_server', // 'rust_server' | 'gemini' | 'openai_compat'
  rustServerUrl: 'http://127.0.0.1:8787',
  colabTtsUrl: '', // optional https://xxx.trycloudflare.com for F5-TTS Thai on Google Colab
  apiKey: '',
  model: 'gemini-3.5-flash-lite',
  baseUrl: 'http://localhost:11434/v1',
  targetLang: 'ไทย'
};

// In-memory cache for translated subtitle, web batches, & TTS audio data URLs
const translationCache = new Map();
const webTranslationCache = new Map();
const ttsCache = new Map();

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function synthesizeTts({ text, voice = 'th-TH-NiwatNeural', rate = '+5%', volume = '+15%' }) {
  const settings = await getSettings();
  const colabUrl = (settings.colabTtsUrl || '').trim().replace(/\/+$/, '');

  // 1. If Google Colab F5-TTS URL is configured, try it first!
  if (colabUrl) {
    const colabCacheKey = `colab|${colabUrl}|${text}`;
    if (ttsCache.has(colabCacheKey)) {
      return ttsCache.get(colabCacheKey);
    }
    try {
      const res = await fetch(`${colabUrl}/tts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, step: 20, speed: 1.08 })
      });
      if (res.ok) {
        const buf = await res.arrayBuffer();
        const ctype = res.headers.get('Content-Type') || 'audio/wav';
        const dataUrl = `data:${ctype};base64,${arrayBufferToBase64(buf)}`;
        if (ttsCache.size >= 60) {
          ttsCache.delete(ttsCache.keys().next().value);
        }
        ttsCache.set(colabCacheKey, dataUrl);
        return dataUrl;
      }
    } catch (_) {
      // Colab tunnel offline -> fall back smoothly to local Rust Edge TTS
    }
  }

  // 2. Fallback: local Rust Server (Microsoft Edge TTS)
  const baseUrl = (settings.rustServerUrl || 'http://127.0.0.1:8787').trim().replace(/\/+$/, '');
  const cacheKey = `${voice}|${rate}|${volume}|${text}`;
  if (ttsCache.has(cacheKey)) {
    return ttsCache.get(cacheKey);
  }

  const res = await fetch(`${baseUrl}/api/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, voice, rate, volume })
  });

  if (!res.ok) {
    throw new Error(`TTS Server HTTP ${res.status}`);
  }

  const buf = await res.arrayBuffer();
  const dataUrl = `data:audio/mpeg;base64,${arrayBufferToBase64(buf)}`;
  if (ttsCache.size >= 60) {
    const firstKey = ttsCache.keys().next().value;
    ttsCache.delete(firstKey);
  }
  ttsCache.set(cacheKey, dataUrl);
  return dataUrl;
}

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

/**
 * Call Gemini Native REST API (supports both AQ.* Auth keys and AIza* keys via x-goog-api-key header)
 */
async function callGemini({ apiKey, model, systemPrompt, userPrompt, temperature = 0.3 }) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('ยังไม่ได้ใส่ Gemini API Key (กดที่ไอคอนส่วนขยายเพื่อตั้งค่า)');
  }

  const primaryModel = (model || 'gemini-3.5-flash-lite').trim().replace(/^models\//, '');
  // On temporary 503 / high-demand spikes, retry once then fall back to gemini-3.1-flash-lite
  const attempts =
    primaryModel === 'gemini-3.5-flash-lite'
      ? [
          { m: primaryModel, waitMs: 0 },
          { m: primaryModel, waitMs: 1200 },
          { m: 'gemini-3.1-flash-lite', waitMs: 0 }
        ]
      : [
          { m: primaryModel, waitMs: 0 },
          { m: primaryModel, waitMs: 1200 }
        ];

  const body = {
    contents: [
      {
        role: 'user',
        parts: [{ text: userPrompt }]
      }
    ],
    generationConfig: {
      temperature
    }
  };

  if (systemPrompt) {
    body.systemInstruction = {
      parts: [{ text: systemPrompt }]
    };
  }

  let lastErr = null;
  for (const step of attempts) {
    if (step.waitMs > 0) {
      await new Promise((r) => setTimeout(r, step.waitMs));
    }
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(step.m)}:generateContent`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey.trim()
      },
      body: JSON.stringify(body)
    });

    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
      if (!text.trim()) {
        throw new Error('Gemini ไม่ได้ส่งข้อความกลับมา (อาจติด safety filter หรือโมเดลไม่รองรับ)');
      }
      return text.trim();
    }

    const errMsg = data?.error?.message || `HTTP ${res.status} ${res.statusText}`;
    lastErr = new Error(`Gemini API Error: ${errMsg}`);
    const isTransient = res.status === 503 || res.status === 500 || /high demand|overloaded|unavailable/i.test(errMsg);
    if (!isTransient) {
      throw lastErr;
    }
  }

  throw lastErr || new Error('Gemini API Error: เซิร์ฟเวอร์กำลังใช้งานหนาแน่น กรุณาลองใหม่');
}

/**
 * Call OpenAI-Compatible API (Ollama, OpenRouter, DeepSeek, OpenAI, LM Studio)
 */
async function callOpenAICompat({ apiKey, model, baseUrl, systemPrompt, userPrompt, temperature = 0.3 }) {
  const cleanBase = (baseUrl || 'http://localhost:11434/v1').trim().replace(/\/+$/, '');
  const url = `${cleanBase}/chat/completions`;

  const messages = [];
  if (systemPrompt) {
    messages.push({ role: 'system', content: systemPrompt });
  }
  messages.push({ role: 'user', content: userPrompt });

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey && apiKey.trim()) {
    headers['Authorization'] = `Bearer ${apiKey.trim()}`;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: (model || 'qwen2.5:7b').trim(),
      messages,
      temperature
    })
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errMsg = data?.error?.message || `HTTP ${res.status} ${res.statusText}`;
    throw new Error(`API Error: ${errMsg}`);
  }

  const text = data?.choices?.[0]?.message?.content || '';
  if (!text.trim()) {
    throw new Error('ไม่ได้รับข้อความตอบกลับจากโมเดล');
  }
  return text.trim();
}

async function callLLM({ systemPrompt, userPrompt, temperature = 0.3, overrideSettings = null }) {
  const settings = overrideSettings ? { ...(await getSettings()), ...overrideSettings } : await getSettings();
  if (settings.provider === 'openai_compat') {
    return callOpenAICompat({
      apiKey: settings.apiKey,
      model: settings.model,
      baseUrl: settings.baseUrl,
      systemPrompt,
      userPrompt,
      temperature
    });
  }
  return callGemini({
    apiKey: settings.apiKey,
    model: settings.model,
    systemPrompt,
    userPrompt,
    temperature
  });
}

async function callRustServer(baseUrl, path, payload) {
  const cleanBase = (baseUrl || 'http://127.0.0.1:8787').trim().replace(/\/+$/, '');
  const res = await fetch(`${cleanBase}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {})
  }).catch(() => {
    throw new Error(`ติดต่อ Rust Server (${cleanBase}) ไม่ได้ — กรุณารัน cargo run ใน yt-ai-learn-server ก่อน`);
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error || `Rust Server Error (HTTP ${res.status})`);
  }
  return data;
}

function extractJsonArray(raw) {
  const trimmed = (raw || '').trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed;
    } catch (_) {}
  }

  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '[') continue;
    let depth = 0;
    let inStr = false;
    let escaped = false;
    for (let j = i; j < raw.length; j++) {
      const ch = raw[j];
      if (inStr) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inStr = false;
        }
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === '[') {
        depth++;
      } else if (ch === ']') {
        depth--;
        if (depth === 0) {
          const candidate = raw.slice(i, j + 1);
          try {
            const parsed = JSON.parse(candidate);
            if (Array.isArray(parsed)) return parsed;
          } catch (_) {}
          break;
        }
      }
    }
  }
  return null;
}

const FOREIGN_SE_ASIA_RE = /[\u1000-\u109F\uAA60-\uAA7F\uA9E0-\uA9FF\u0E80-\u0EFF\u1780-\u17FF]+/g;

function sanitizeThaiLeak(text, targetLang) {
  if (targetLang !== 'ไทย' || typeof text !== 'string') return text;
  // Strip accidental Burmese / Lao / Khmer script leaks sometimes emitted by lite LLMs
  return text.replace(FOREIGN_SE_ASIA_RE, '').replace(/\s{2,}/g, ' ').trim();
}

/**
 * Batch translate subtitle lines using JSON array output for reliable 1:1 mapping
 */
async function translateSubtitleBatch({ videoId, lines }) {
  const settings = await getSettings();
  const targetLang = settings.targetLang || 'ไทย';

  if (settings.provider === 'rust_server') {
    const data = await callRustServer(settings.rustServerUrl, '/api/translate-batch', {
      videoId,
      targetLang,
      lines
    });
    return data.translations || {};
  }

  const result = {};
  const toTranslate = [];

  for (const item of lines) {
    const cacheKey = `${videoId}:${targetLang}:${item.index}`;
    if (translationCache.has(cacheKey)) {
      result[item.index] = translationCache.get(cacheKey);
    } else {
      toTranslate.push(item);
    }
  }

  if (toTranslate.length === 0) {
    return result;
  }

  const payload = toTranslate.map((x) => ({ i: x.index, t: x.text }));
  const systemPrompt = `คุณคือนักแปลซับไตเติลวิดีโอมืออาชีพ แปลข้อความแต่ละรายการเป็นภาษา${targetLang}แบบตรงต่อรายการ (1:1)
กฎสำคัญ:
- แต่ละรายการ "i" ต้องแปลเฉพาะข้อความ "t" ของตัวเองเท่านั้น ห้ามนำความหมายจากบรรทัดก่อนหน้าหรือถัดไปมาสลับ/ย้ายข้ามบรรทัด
- เมื่อแปลเป็นภาษาไทย ต้องใช้ตัวอักษรไทยเท่านั้น ห้ามมีตัวอักษรพม่า ลาว เขมร หรือภาษาอื่นปนเด็ดขาด (ยกเว้นชื่อเฉพาะภาษาอังกฤษ)
- แปลให้เป็นธรรมชาติ กระชับ อ่านง่าย
- ตอบกลับเป็น JSON Array เท่านั้น ห้ามมีข้อความอื่นนอก JSON รูปแบบ: [{"i": หมายเลขเดิม, "tr": "คำแปล"}]`;

  const raw = await callLLM({
    systemPrompt,
    userPrompt: JSON.stringify(payload),
    temperature: 0.2
  });

  // Extract first valid balanced JSON array (handles markdown fences & trailing notes)
  const parsed = extractJsonArray(raw);
  if (!parsed) {
    throw new Error('AI ตอบกลับรูปแบบซับไตเติลไม่ถูกต้อง กรุณาลองใหม่');
  }
  for (const row of parsed) {
    if (typeof row?.i === 'number' && typeof row?.tr === 'string') {
      const cleanTr = sanitizeThaiLeak(row.tr, targetLang);
      const cacheKey = `${videoId}:${targetLang}:${row.i}`;
      translationCache.set(cacheKey, cleanTr);
      result[row.i] = cleanTr;
    }
  }

  return result;
}

/**
 * Batch translate web article / social media blocks (Phase 2 & 3)
 */
async function translateWebBatch({ siteKey, context, items }) {
  const settings = await getSettings();
  const targetLang = settings.targetLang || 'ไทย';

  if (settings.provider === 'rust_server') {
    const data = await callRustServer(settings.rustServerUrl, '/api/translate-web', {
      siteKey: siteKey || 'web',
      targetLang,
      context: context || 'article',
      items: items || []
    });
    return data.translations || {};
  }

  const result = {};
  const toTranslate = [];
  const idToCacheKey = new Map();

  for (const item of items || []) {
    const cacheKey = `${siteKey || 'web'}:${targetLang}:${item.text.trim()}`;
    if (webTranslationCache.has(cacheKey)) {
      result[item.id] = webTranslationCache.get(cacheKey);
    } else {
      idToCacheKey.set(item.id, cacheKey);
      toTranslate.push({ id: item.id, t: item.text });
    }
  }

  if (toTranslate.length === 0) {
    return result;
  }

  const styleHint =
    context === 'social'
      ? 'แปลโพสต์/คอมเมนต์โซเชียลให้เป็นธรรมชาติ อ่านลื่น เข้าใจบริบทและศัพท์แสลง คงชื่อเฉพาะ/@handle/#hashtag และศัพท์เทคนิคไว้ตามความเหมาะสม'
      : 'แปลบทความ/ข่าวให้อ่านเข้าใจง่าย กระชับ เป็นธรรมชาติ คงศัพท์เทคนิคหรือชื่อเฉพาะที่ควรทับศัพท์ไว้ตามความเหมาะสม';

  const systemPrompt = `คุณคือนักแปลมืออาชีพ ${styleHint} แปลข้อความแต่ละรายการเป็นภาษา${targetLang}
ตอบกลับเป็น JSON Array เท่านั้น ห้ามมีข้อความอื่นนอก JSON รูปแบบ: [{"id": "id เดิม", "tr": "คำแปล"}]`;

  const raw = await callLLM({
    systemPrompt,
    userPrompt: JSON.stringify(toTranslate),
    temperature: 0.2
  });

  const parsed = extractJsonArray(raw);
  if (!parsed) {
    throw new Error('AI ตอบกลับรูปแบบคำแปลเว็บไม่ถูกต้อง กรุณาลองใหม่');
  }

  for (const row of parsed) {
    if (typeof row?.id === 'string' && typeof row?.tr === 'string') {
      const cleanTr = sanitizeThaiLeak(row.tr, targetLang);
      const ck = idToCacheKey.get(row.id);
      if (ck) webTranslationCache.set(ck, cleanTr);
      result[row.id] = cleanTr;
    }
  }

  return result;
}

/**
 * Summarize, Explain, or Answer questions about the YouTube video
 */
async function handleVideoAI({ videoId, mode, title, transcriptText, question, currentTimeLabel, localContext }) {
  const settings = await getSettings();
  const targetLang = settings.targetLang || 'ไทย';

  if (settings.provider === 'rust_server') {
    const data = await callRustServer(settings.rustServerUrl, '/api/video-ai', {
      videoId: videoId || '',
      mode,
      title,
      transcriptText,
      question: question || '',
      currentTimeLabel: currentTimeLabel || '',
      localContext: localContext || '',
      targetLang
    });
    return data.answer;
  }

  // Cap transcript length safely for fast & reliable responses
  const maxChars = 48000;
  const trimmedTranscript =
    transcriptText.length > maxChars
      ? transcriptText.slice(0, maxChars) + '\n...[ตัดทอนเนื้อหาส่วนท้ายเนื่องจากคลิปยาวมาก]'
      : transcriptText;

  if (mode === 'summary') {
    const systemPrompt = `คุณคือผู้ช่วยการเรียนรู้บน YouTube ตอบเป็นภาษา${targetLang}เสมอ ใช้ Markdown ที่อ่านง่าย กระชับ ชัดเจน
เวลาอ้างอิงช่วงเวลาในคลิป ให้ใส่รูปแบบ [MM:SS] หรือ [HH:MM:SS] เสมอเพื่อให้ผู้ใช้คลิกข้ามไปช่วงนั้นได้`;
    const userPrompt = `ช่วยสรุปคลิป YouTube นี้ให้เข้าใจง่าย:
ชื่อคลิป: ${title}

โครงสร้างที่ต้องการ:
1. **ภาพรวม (TL;DR)** — 2-3 ประโยค
2. **ประเด็นสำคัญ (Key Takeaways)** — แบ่งเป็นข้อย่อย พร้อมใส่ไทม์สแตมป์ [MM:SS]
3. **สิ่งที่นำไปใช้ต่อได้** — 2-3 ข้อสั้นๆ

Transcript พร้อมเวลา:
${trimmedTranscript}`;

    return callLLM({ systemPrompt, userPrompt, temperature: 0.3 });
  }

  if (mode === 'explain') {
    const systemPrompt = `คุณคือติวเตอร์ที่เก่งเรื่องอธิบายเรื่องยากให้เข้าใจง่าย ตอบเป็นภาษา${targetLang}
อธิบายคำศัพท์เทคนิค แนวคิดหลัก และเปรียบเทียบกับตัวอย่างในชีวิตจริงเพื่อให้ผู้เรียนเข้าใจลึกซึ้ง ใส่ไทม์สแตมป์ [MM:SS] ประกอบเมื่ออ้างอิงช่วงในคลิป`;
    const userPrompt = `ช่วยอธิบายเนื้อหาและแนวคิดสำคัญในคลิปนี้ให้เข้าใจง่ายเหมือนติวเตอร์สอนตัวต่อตัว:
ชื่อคลิป: ${title}

โครงสร้างที่ต้องการ:
1. **แก่นหลักที่คลิปนี้กำลังสอนคืออะไร**
2. **อธิบายศัพท์เทคนิค / แนวคิดยากๆ** (อธิบายภาษาคนทั่วไป + ยกตัวอย่างประกอบ)
3. **จุดที่คนมักเข้าใจผิด หรือควรสังเกตเป็นพิเศษ**

Transcript พร้อมเวลา:
${trimmedTranscript}`;

    return callLLM({ systemPrompt, userPrompt, temperature: 0.4 });
  }

  if (mode === 'explain_now') {
    const systemPrompt = `คุณคือติวเตอร์ส่วนตัว ตอบเป็นภาษา${targetLang}ให้กระชับ ชัดเจน และเข้าใจง่าย`;
    const userPrompt = `ผู้ใช้กำลังดูคลิป "${title}" อยู่ที่เวลา [${currentTimeLabel}] และอยากให้ช่วยอธิบายช่วงนี้ให้เข้าใจง่ายขึ้น

บทพูดรอบๆ ช่วงเวลาที่กำลังดู:
${localContext || trimmedTranscript.slice(0, 4000)}

ช่วยอธิบายว่าผู้พูดกำลังสื่อถึงอะไรในจังหวะนี้ แปลศัพท์ยาก/บริบท และยกตัวอย่างสั้นๆ ให้เห็นภาพครับ`;

    return callLLM({ systemPrompt, userPrompt, temperature: 0.4 });
  }

  // mode === 'ask'
  const systemPrompt = `คุณคือติวเตอร์ผู้ช่วยตอบคำถามจากคลิป YouTube ตอบเป็นภาษา${targetLang}โดยอ้างอิงจาก Transcript ของคลิปเป็นหลัก หากต้องเสริมความรู้พื้นฐานให้บอกชัดเจน และใส่ไทม์สแตมป์ [MM:SS] เมื่ออ้างถึงช่วงในคลิป`;
  const userPrompt = `ชื่อคลิป: ${title}
เวลาที่ผู้ใช้กำลังดู: [${currentTimeLabel || '00:00'}]

คำถามของผู้ใช้:
${question}

Transcript ของคลิป:
${trimmedTranscript}`;

  return callLLM({ systemPrompt, userPrompt, temperature: 0.3 });
}

chrome.runtime.onInstalled?.addListener(() => {
  console.log('[YT AI Learn] Service worker installed/updated');
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === 'GET_SETTINGS') {
        const settings = await getSettings();
        sendResponse({ ok: true, settings });
        return;
      }

      if (msg.type === 'TEST_CONNECTION') {
        const merged = { ...(await getSettings()), ...(msg.settings || {}) };
        if (merged.provider === 'rust_server') {
          const data = await callRustServer(merged.rustServerUrl, '/api/test', {});
          sendResponse({ ok: true, reply: data.reply || 'เชื่อมต่อ Rust Server สำเร็จ' });
          return;
        }
        const reply = await callLLM({
          systemPrompt: 'ตอบสั้นๆ ว่า "เชื่อมต่อสำเร็จ"',
          userPrompt: 'ทดสอบการเชื่อมต่อ',
          temperature: 0,
          overrideSettings: msg.settings
        });
        sendResponse({ ok: true, reply });
        return;
      }

      if (msg.type === 'TRANSLATE_SUBTITLE_BATCH') {
        const translations = await translateSubtitleBatch(msg);
        sendResponse({ ok: true, translations });
        return;
      }

      if (msg.type === 'TRANSLATE_WEB_BATCH') {
        const translations = await translateWebBatch(msg);
        sendResponse({ ok: true, translations });
        return;
      }

      if (msg.type === 'SYNTHESIZE_TTS') {
        const audioUrl = await synthesizeTts(msg);
        sendResponse({ ok: true, audioUrl });
        return;
      }

      if (msg.type === 'VIDEO_AI') {
        const answer = await handleVideoAI(msg);
        sendResponse({ ok: true, answer });
        return;
      }

      sendResponse({ ok: false, error: 'Unknown message type' });
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();

  return true; // keep async message channel open
});

chrome.commands?.onCommand.addListener(async (command) => {
  if (command !== 'toggle-page-translation') return;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id) {
      await chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_PAGE_TRANSLATION' });
    }
  } catch (_) {}
});
