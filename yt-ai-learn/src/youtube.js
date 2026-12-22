(function () {
  if (window.__YT_AI_LEARN_CONTENT__) return;
  window.__YT_AI_LEARN_CONTENT__ = true;

  const state = {
    videoId: null,
    targetLang: 'ไทย',
    title: '',
    segments: [],
    translations: {}, // index -> translated text
    inFlightBatches: new Set(),
    batchCooldowns: new Map(), // batchKey -> timestamp ms when retry is allowed
    lastError: null,
    seekTimer: null,
    dualSubEnabled: false,
    voiceEnabled: false,
    ttsVoice: 'th-TH-NiwatNeural', // 'th-TH-NiwatNeural' (male) | 'th-TH-PremwadeeNeural' (female)
    currentAudio: null,
    ttsRequestSeq: 0,
    ttsAudioCache: new Map(), // key -> dataUrl
    ttsInFlightPromises: new Map(), // key -> Promise<dataUrl|null>
    ttsPrefetchToken: 0,
    ttsPlayQueue: [], // max 1 item: [{ segIndex, segDur, audioUrl }]
    lastSpokenIndex: -1,
    savedVolume: null,
    activeTab: 'summary', // 'summary' | 'explain' | 'ask'
    loadingVideoId: null,
    transcriptError: null,
    aiCache: {}, // `${videoId}:${targetLang}:${mode}` -> markdown
    chatHistory: []
  };

  let pendingRequests = new Map();
  let reqCounter = 0;

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== 'YT_AI_LEARN_BRIDGE' || data.type !== 'TRANSCRIPT_RESULT') {
      return;
    }
    const resolver = pendingRequests.get(data.requestId);
    if (resolver) {
      pendingRequests.delete(data.requestId);
      resolver(data.payload);
    }
  });

  function requestTranscriptFromBridge(videoId) {
    return new Promise((resolve) => {
      const requestId = ++reqCounter;
      const timer = setTimeout(() => {
        if (pendingRequests.has(requestId)) {
          pendingRequests.delete(requestId);
          resolve({ ok: false, error: 'หมดเวลาดึงซับไตเติลจากหน้า YouTube' });
        }
      }, 8000);

      pendingRequests.set(requestId, (payload) => {
        clearTimeout(timer);
        resolve(payload);
      });

      window.postMessage(
        {
          source: 'YT_AI_LEARN_CONTENT',
          type: 'REQUEST_TRANSCRIPT',
          requestId,
          videoId
        },
        '*'
      );
    });
  }

  function getVideoIdFromUrl() {
    try {
      const url = new URL(window.location.href);
      if (url.pathname === '/watch') {
        return url.searchParams.get('v');
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(rem).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function parseTimeToSeconds(label) {
    const parts = label.split(':').map((n) => parseInt(n, 10));
    if (parts.some((n) => Number.isNaN(n))) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return 0;
  }

  function getVideoElement() {
    return document.querySelector('video.html5-main-video') || document.querySelector('video');
  }

  function escapeHtml(str) {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  /**
   * Lightweight Markdown renderer with clickable [MM:SS] timestamps
   */
  function renderMarkdown(md) {
    const lines = escapeHtml(md || '').split('\n');
    const html = [];
    let inList = false;

    const formatInline = (text) =>
      text
        .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g, (_, ts) => {
          const secs = parseTimeToSeconds(ts);
          return `<button class="ytal-ts-btn" data-seconds="${secs}" title="ข้ามไปที่ ${ts}">${ts}</button>`;
        });

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        if (inList) {
          html.push('</ul>');
          inList = false;
        }
        continue;
      }

      if (line.startsWith('### ')) {
        if (inList) { html.push('</ul>'); inList = false; }
        html.push(`<h4>${formatInline(line.slice(4))}</h4>`);
      } else if (line.startsWith('## ')) {
        if (inList) { html.push('</ul>'); inList = false; }
        html.push(`<h3>${formatInline(line.slice(3))}</h3>`);
      } else if (line.startsWith('# ')) {
        if (inList) { html.push('</ul>'); inList = false; }
        html.push(`<h3>${formatInline(line.slice(2))}</h3>`);
      } else if (/^[-*•]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
        if (!inList) {
          html.push('<ul>');
          inList = true;
        }
        const content = line.replace(/^([-*•]|\d+\.)\s+/, '');
        html.push(`<li>${formatInline(content)}</li>`);
      } else {
        if (inList) { html.push('</ul>'); inList = false; }
        html.push(`<p>${formatInline(line)}</p>`);
      }
    }

    if (inList) html.push('</ul>');
    return html.join('');
  }

  function buildTimestampedTranscript(segments) {
    return segments.map((s) => `[${formatTime(s.start)}] ${s.text}`).join('\n');
  }

  function getLocalContextAround(currentTime, windowSec = 45) {
    const near = state.segments.filter(
      (s) => s.start >= currentTime - windowSec && s.start <= currentTime + windowSec
    );
    return buildTimestampedTranscript(near);
  }

  async function sendRuntimeMessage(msg) {
    if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
      throw new Error('ส่วนขยายถูกอัปเดต/รีโหลดแล้ว กรุณากดรีเฟรชหน้าเว็บ (F5) 1 ครั้งครับ');
    }
    const delays = [300, 600];
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        return await chrome.runtime.sendMessage(msg);
      } catch (err) {
        const m = err?.message || String(err);
        if (/Receiving end does not exist/i.test(m) && attempt < delays.length) {
          await new Promise((r) => setTimeout(r, delays[attempt]));
          continue;
        }
        if (/Receiving end does not exist/i.test(m)) {
          throw new Error('ขาดการเชื่อมต่อกับ Service Worker — กรุณาไปที่ chrome://extensions/ กดรีโหลด (↻) ที่ YT AI Learn แล้วรีเฟรชหน้านี้ครับ');
        }
        throw err;
      }
    }
  }

  async function syncTargetLang() {
    try {
      const resp = await sendRuntimeMessage({ type: 'GET_SETTINGS' });
      const newLang = resp?.settings?.targetLang || 'ไทย';
      if (newLang !== state.targetLang) {
        state.targetLang = newLang;
        state.translations = {};
        state.inFlightBatches.clear();
      }
    } catch (_) {}
    return state.targetLang;
  }

  async function ensureTranscriptLoaded(force = false) {
    const requestedVideoId = state.videoId;
    if (!requestedVideoId) return false;
    if (!force && state.segments.length > 0) return true;
    if (state.loadingVideoId === requestedVideoId) return false;

    state.loadingVideoId = requestedVideoId;
    state.transcriptError = null;
    updateStatusBadge('กำลังดึงซับไตเติล...');

    const result = await requestTranscriptFromBridge(requestedVideoId);
    if (state.loadingVideoId === requestedVideoId) {
      state.loadingVideoId = null;
    }

    // Ignore stale response if user navigated to another video
    if (state.videoId !== requestedVideoId) return false;

    if (!result.ok) {
      state.transcriptError = result.error || 'ดึงซับไตเติลไม่สำเร็จ';
      updateStatusBadge(state.transcriptError, true);
      return false;
    }

    state.title = result.title || document.title.replace(/ - YouTube$/, '');
    state.segments = result.segments || [];
    updateStatusBadge(`พร้อมใช้งาน (${state.segments.length} ประโยค)`);
    return true;
  }

  // =========================================================================
  // Dual Subtitle Overlay
  // =========================================================================
  function ensureSubtitleOverlay() {
    const player = document.getElementById('movie_player');
    if (!player) return null;

    let overlay = document.getElementById('ytal-sub-overlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'ytal-sub-overlay';
      overlay.innerHTML = `
        <div class="ytal-sub-box" style="display:none;">
          <div class="ytal-sub-orig"></div>
          <div class="ytal-sub-trans"></div>
        </div>
      `;
      player.appendChild(overlay);
    }
    return overlay;
  }

  async function translateBatchAround(startIndex, forceSingleRetry = false) {
    const requestedVideoId = state.videoId;
    const requestedLang = state.targetLang;
    const BATCH_SIZE = 15;
    const batchStart = Math.floor(startIndex / BATCH_SIZE) * BATCH_SIZE;
    const batchKey = `${requestedVideoId}:${requestedLang}:${batchStart}`;

    if (state.inFlightBatches.has(batchKey)) return;

    const now = Date.now();
    const cooldownUntil = state.batchCooldowns.get(batchKey) || 0;
    if (!forceSingleRetry && now < cooldownUntil) return;

    const slice = state.segments.slice(batchStart, batchStart + BATCH_SIZE);
    const missing = slice.filter((s) => !state.translations[s.index]);
    if (!missing.length) return;

    state.inFlightBatches.add(batchKey);
    try {
      const resp = await sendRuntimeMessage({
        type: 'TRANSLATE_SUBTITLE_BATCH',
        videoId: requestedVideoId,
        lines: missing.map((s) => ({ index: s.index, text: s.text }))
      });

      if (state.videoId !== requestedVideoId || state.targetLang !== requestedLang) return;

      if (resp?.ok && resp.translations) {
        Object.assign(state.translations, resp.translations);
        state.lastError = null;
        // Pre-fetch Edge TTS audio for the upcoming lines immediately
        if (state.voiceEnabled) {
          prefetchTtsAround(Math.max(0, startIndex - 1));
        }
        // If AI skipped some line(s) in this batch, wait 4s before retrying them
        const stillMissing = missing.some((s) => !state.translations[s.index]);
        if (stillMissing) {
          state.batchCooldowns.set(batchKey, Date.now() + 4000);
        } else {
          state.batchCooldowns.delete(batchKey);
        }
        renderCurrentSubtitle();
      } else if (resp?.error) {
        const isRateLimit = /429|quota|exhausted|rate/i.test(resp.error);
        state.lastError = isRateLimit
          ? 'ชนลิมิตต่อนาที (429) — รอสักครู่แล้วจะแปลต่อให้อัตโนมัติ'
          : resp.error;
        state.batchCooldowns.set(batchKey, Date.now() + (isRateLimit ? 12000 : 5000));
        updateStatusBadge(state.lastError, true);
        renderCurrentSubtitle();
      }
    } catch (err) {
      if (state.videoId === requestedVideoId) {
        state.lastError = err?.message || 'แปลซับไม่สำเร็จ';
        state.batchCooldowns.set(batchKey, Date.now() + 5000);
        updateStatusBadge(state.lastError, true);
        renderCurrentSubtitle();
      }
    } finally {
      state.inFlightBatches.delete(batchKey);
    }
  }

  function findSegmentAtTime(t) {
    // Prefer the most recently started segment that still covers t (handles overlapping ASR cues cleanly)
    let match = null;
    for (let i = 0; i < state.segments.length; i++) {
      const seg = state.segments[i];
      if (seg.start > t + 0.05) break;
      if (t >= seg.start && t <= seg.end + 0.25) {
        match = seg;
      }
    }
    return match;
  }

  function ensureYouTubeCaptionsOn() {
    try {
      const ccBtn = document.querySelector('.ytp-subtitles-button');
      if (ccBtn && ccBtn.getAttribute('aria-pressed') === 'false') {
        ccBtn.click();
      }
    } catch (_) {}
  }

  function syncNativeCaptionVisibility() {
    const player = document.getElementById('movie_player');
    if (!player) return;
    player.classList.toggle('ytal-hide-native-cc', Boolean(state.dualSubEnabled && state.segments.length > 0));
  }

  function renderCurrentSubtitle() {
    const overlay = document.getElementById('ytal-sub-overlay');
    syncNativeCaptionVisibility();
    if (!overlay) return;
    const box = overlay.querySelector('.ytal-sub-box');
    const origEl = overlay.querySelector('.ytal-sub-orig');
    const transEl = overlay.querySelector('.ytal-sub-trans');

    if (!state.dualSubEnabled || !state.segments.length) {
      box.style.display = 'none';
      return;
    }

    const video = getVideoElement();
    if (!video) return;

    const seg = findSegmentAtTime(video.currentTime);
    if (!seg) {
      box.style.display = 'none';
      return;
    }

    box.style.display = 'inline-flex';
    origEl.textContent = seg.text;

    const translated = state.translations[seg.index];
    if (translated) {
      transEl.textContent = translated;
      transEl.classList.remove('ytal-sub-loading');
      speakSubtitle(seg.index, translated);
    } else {
      const batchStart = Math.floor(seg.index / 15) * 15;
      const batchKey = `${state.videoId}:${state.targetLang}:${batchStart}`;
      const inCooldown = Date.now() < (state.batchCooldowns.get(batchKey) || 0);
      if (inCooldown && state.lastError) {
        transEl.textContent = `⚠️ ${state.lastError}`;
      } else {
        transEl.textContent = 'กำลังแปล...';
      }
      transEl.classList.add('ytal-sub-loading');
      translateBatchAround(seg.index);
    }

    // Pre-fetch next batch smoothly before reaching the end of current batch
    if ((seg.index + 5) % 15 === 0 && seg.index + 5 < state.segments.length) {
      translateBatchAround(seg.index + 5);
    }
  }

  function handleSeeked() {
    state.lastSpokenIndex = -1;
    stopVoice(state.voiceEnabled);
    if (state.seekTimer) clearTimeout(state.seekTimer);
    // Debounce rapid scrubbing so we don't burn RPM quota mid-drag
    state.seekTimer = setTimeout(() => {
      state.seekTimer = null;
      renderCurrentSubtitle();
    }, 300);
  }

  function handlePause() {
    stopVoice(false);
  }

  function handlePlay() {
    applyVoiceDucking();
    renderCurrentSubtitle();
  }

  function attachVideoListener() {
    const video = getVideoElement();
    if (!video || video.__ytalBound) return;
    video.__ytalBound = true;
    video.addEventListener('timeupdate', renderCurrentSubtitle);
    video.addEventListener('seeked', handleSeeked);
    video.addEventListener('pause', handlePause);
    video.addEventListener('play', handlePlay);
    video.addEventListener('playing', handlePlay);
  }

  // =========================================================================
  // Voice Dubbing (Web Speech API — free, zero extra API key)
  // =========================================================================
  function targetLangToBcp47(targetLang) {
    if (targetLang === 'ไทย') return 'th';
    if (targetLang === '日本語') return 'ja';
    if (targetLang === '中文') return 'zh';
    if (targetLang === '한국어') return 'ko';
    return 'en';
  }

  function pickVoiceForLang(targetLang) {
    if (!('speechSynthesis' in window)) return null;
    const voices = window.speechSynthesis.getVoices() || [];
    const prefix = targetLangToBcp47(targetLang);
    return (
      voices.find((v) => v.lang && v.lang.toLowerCase().startsWith(prefix)) ||
      null
    );
  }

  function getActiveTtsVoice() {
    if (state.targetLang === 'ไทย') return state.ttsVoice;
    if (state.targetLang === '日本語') return 'ja-JP-KeitaNeural';
    return 'en-US-AndrewNeural';
  }

  function applyVoiceDucking() {
    const video = getVideoElement();
    if (!video) return;
    if (state.voiceEnabled && !video.paused) {
      if (state.savedVolume === null) {
        state.savedVolume = video.volume;
      }
      // Keep original video audio softly at 6% continuously (no pumping or clashing!)
      video.volume = Math.min(state.savedVolume, 0.06);
    } else {
      restoreVideoVolume();
    }
  }

  function restoreVideoVolume() {
    const video = getVideoElement();
    if (video && state.savedVolume !== null) {
      try {
        video.volume = state.savedVolume;
      } catch (_) {}
      state.savedVolume = null;
    }
  }

  function stopVoice(keepDucking = false) {
    state.ttsRequestSeq++;
    state.ttsPrefetchToken++;
    state.ttsPlayQueue = [];
    if (state.currentAudio) {
      try {
        state.currentAudio.pause();
        state.currentAudio.src = '';
      } catch (_) {}
      state.currentAudio = null;
    }
    if ('speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch (_) {}
    }
    if (!keepDucking) {
      restoreVideoVolume();
    }
  }

  function fetchTtsAudioUrl(text, voice) {
    const cacheKey = `${voice}|${text}`;
    if (state.ttsAudioCache.has(cacheKey)) {
      return Promise.resolve(state.ttsAudioCache.get(cacheKey));
    }
    if (state.ttsInFlightPromises.has(cacheKey)) {
      return state.ttsInFlightPromises.get(cacheKey);
    }

    const promise = sendRuntimeMessage({
      type: 'SYNTHESIZE_TTS',
      text,
      voice,
      rate: '+8%',
      volume: '+20%'
    })
      .then((resp) => {
        if (resp?.ok && resp.audioUrl) {
          if (state.ttsAudioCache.size >= 100) {
            const oldest = state.ttsAudioCache.keys().next().value;
            state.ttsAudioCache.delete(oldest);
          }
          state.ttsAudioCache.set(cacheKey, resp.audioUrl);
          return resp.audioUrl;
        }
        return null;
      })
      .finally(() => {
        state.ttsInFlightPromises.delete(cacheKey);
      });

    state.ttsInFlightPromises.set(cacheKey, promise);
    return promise;
  }

  async function prefetchTtsAround(segIndex) {
    if (!state.voiceEnabled) return;
    const myToken = ++state.ttsPrefetchToken;
    const requestedVideoId = state.videoId;
    const voice = getActiveTtsVoice();
    // Sequential prefetch (1 at a time), cancelled immediately on seek/stop via myToken
    for (let offset = 1; offset <= 4; offset++) {
      if (!state.voiceEnabled || state.videoId !== requestedVideoId || myToken !== state.ttsPrefetchToken) {
        break;
      }
      const nextIdx = segIndex + offset;
      const tr = state.translations[nextIdx];
      if (!tr) continue;
      const cacheKey = `${voice}|${tr}`;
      if (state.ttsAudioCache.has(cacheKey)) continue;
      try {
        await fetchTtsAudioUrl(tr, voice);
      } catch (_) {
        break;
      }
    }
  }

  function playNextFromQueue() {
    const video = getVideoElement();
    if (!state.voiceEnabled || !video || video.paused) {
      state.ttsPlayQueue = [];
      return;
    }
    if (state.currentAudio || state.ttsPlayQueue.length === 0) return;

    const next = state.ttsPlayQueue.shift();
    if (!next?.audioUrl) return;

    const audio = new Audio(next.audioUrl);
    audio.playbackRate = 1.1;
    // Auto-speed fit: match audio length to the clip's cue window (1.05x - 1.55x) so fast videos stay synced!
    audio.onloadedmetadata = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0 && next.segDur > 0) {
        const targetDur = Math.max(1.2, next.segDur * 0.95);
        const ratio = audio.duration / targetDur;
        audio.playbackRate = Math.min(1.55, Math.max(1.05, ratio));
      }
    };
    state.currentAudio = audio;
    applyVoiceDucking();

    audio.onended = () => {
      if (state.currentAudio === audio) state.currentAudio = null;
      if (state.ttsPlayQueue.length > 0) {
        playNextFromQueue();
      } else {
        applyVoiceDucking();
      }
    };
    audio.onerror = () => {
      if (state.currentAudio === audio) state.currentAudio = null;
      playNextFromQueue();
    };
    audio.play().catch(() => {
      if (state.currentAudio === audio) state.currentAudio = null;
    });
  }

  function enqueueAndPlayAudio(segIndex, segDur, audioUrl) {
    // Keep only the latest upcoming cue (max 1) so dubbing never drifts behind fast speakers
    state.ttsPlayQueue = [{ segIndex, segDur, audioUrl }];
    playNextFromQueue();
  }

  function speakWithBrowserFallback(text, video) {
    if (!('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      const voice = pickVoiceForLang(state.targetLang);
      utter.lang = voice?.lang || (state.targetLang === 'ไทย' ? 'th-TH' : targetLangToBcp47(state.targetLang));
      if (voice) utter.voice = voice;
      utter.rate = 1.1;
      utter.pitch = 1.0;

      applyVoiceDucking();
      utter.onend = () => applyVoiceDucking();
      utter.onerror = () => applyVoiceDucking();

      window.speechSynthesis.speak(utter);
    } catch (_) {}
  }

  async function speakSubtitle(segIndex, text) {
    if (!state.voiceEnabled || !text) return;
    if (segIndex === state.lastSpokenIndex) return;

    const video = getVideoElement();
    if (!video || video.paused) return;

    state.lastSpokenIndex = segIndex;
    applyVoiceDucking();

    const requestedVideoId = state.videoId;
    const voice = getActiveTtsVoice();

    // 1. Prioritize current line FIRST (reusing in-flight prefetch promise if already running!)
    try {
      const audioUrl = await fetchTtsAudioUrl(text, voice);
      if (!state.voiceEnabled || state.videoId !== requestedVideoId || video.paused) return;

      if (audioUrl) {
        // Ignore if user has already moved past this segment (> 1 line behind)
        const curSeg = findSegmentAtTime(video.currentTime);
        if (!curSeg || curSeg.index - segIndex <= 1) {
          const segObj = state.segments[segIndex];
          const nextSegObj = state.segments[segIndex + 1];
          const segDur = nextSegObj
            ? Math.max(1.2, nextSegObj.start - segObj.start)
            : (segObj?.dur || 3.0);
          enqueueAndPlayAudio(segIndex, segDur, audioUrl);
        }
        // After current line is ready, sequentially prefetch upcoming lines
        prefetchTtsAround(segIndex);
        return;
      }
    } catch (_) {
      // Colab & Rust server offline -> fall back smoothly to browser speechSynthesis
    }

    if (!state.voiceEnabled || state.videoId !== requestedVideoId || video.paused) return;
    speakWithBrowserFallback(text, video);
  }

  // =========================================================================
  // In-Page AI Learning Panel
  // =========================================================================
  function updateStatusBadge(text, isError = false) {
    const el = document.getElementById('ytal-status');
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('ytal-status-error', Boolean(isError));
  }

  async function showTranscriptView() {
    const outputEl = document.getElementById('ytal-output');
    if (!outputEl) return;

    const requestedVideoId = state.videoId;
    outputEl.innerHTML = `<div class="ytal-loading">กำลังดึง Transcript จากคลิป...</div>`;

    const ok = await ensureTranscriptLoaded();
    if (state.videoId !== requestedVideoId) return;
    if (!ok) {
      outputEl.innerHTML = `<div class="ytal-error-box">${escapeHtml(state.transcriptError || 'ไม่พบคำบรรยาย (CC) ของคลิปนี้')}</div>`;
      return;
    }

    const renderRows = (query = '') => {
      const q = query.trim().toLowerCase();
      const filtered = q
        ? state.segments.filter((s) => s.text.toLowerCase().includes(q) || (state.translations[s.index] || '').toLowerCase().includes(q))
        : state.segments;

      if (!filtered.length) {
        return `<div class="ytal-placeholder">ไม่พบข้อความที่ตรงกับ "${escapeHtml(query)}"</div>`;
      }

      return filtered
        .map((s) => {
          const ts = formatTime(s.start);
          const tr = state.translations[s.index];
          return `
            <div class="ytal-tr-row">
              <button class="ytal-ts-btn ytal-tr-ts" data-seconds="${Math.floor(s.start)}" title="ข้ามไปที่ ${ts}">${ts}</button>
              <div class="ytal-tr-body">
                <div class="ytal-tr-text">${escapeHtml(s.text)}</div>
                ${tr ? `<div class="ytal-tr-trans">${escapeHtml(tr)}</div>` : ''}
              </div>
            </div>
          `;
        })
        .join('');
    };

    outputEl.innerHTML = `
      <div class="ytal-tr-toolbar">
        <input id="ytal-tr-search" type="text" placeholder="ค้นหาใน Transcript..." autocomplete="off" />
        <button id="ytal-tr-copy" class="ytal-chip" type="button">คัดลอก</button>
      </div>
      <div id="ytal-tr-list" class="ytal-tr-list">${renderRows()}</div>
    `;

    const searchInput = outputEl.querySelector('#ytal-tr-search');
    const listEl = outputEl.querySelector('#ytal-tr-list');
    const copyBtn = outputEl.querySelector('#ytal-tr-copy');

    searchInput.addEventListener('input', () => {
      listEl.innerHTML = renderRows(searchInput.value);
    });

    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(buildTimestampedTranscript(state.segments));
        copyBtn.textContent = 'คัดลอกแล้ว ✓';
        setTimeout(() => { copyBtn.textContent = 'คัดลอก'; }, 1500);
      } catch (_) {
        copyBtn.textContent = 'คัดลอกไม่ได้';
      }
    });
  }

  async function runAIMode(mode, customQuestion = '') {
    const outputEl = document.getElementById('ytal-output');
    if (!outputEl) return;

    const requestedVideoId = state.videoId;
    const targetLang = await syncTargetLang();

    const ok = await ensureTranscriptLoaded();
    if (state.videoId !== requestedVideoId) return;
    if (!ok) {
      outputEl.innerHTML = `<div class="ytal-error-box">${escapeHtml(state.transcriptError || 'ไม่พบซับไตเติลของคลิปนี้')}</div>`;
      return;
    }

    const cacheKey = `${requestedVideoId}:${targetLang}:${mode}`;
    if ((mode === 'summary' || mode === 'explain') && state.aiCache[cacheKey]) {
      outputEl.innerHTML = renderMarkdown(state.aiCache[cacheKey]);
      return;
    }

    const video = getVideoElement();
    const currentTime = video ? video.currentTime : 0;
    const currentTimeLabel = formatTime(currentTime);

    outputEl.innerHTML = `<div class="ytal-loading">✨ AI กำลังวิเคราะห์เนื้อหาคลิป...</div>`;

    try {
      const resp = await sendRuntimeMessage({
        type: 'VIDEO_AI',
        videoId: requestedVideoId,
        mode,
        title: state.title,
        transcriptText: buildTimestampedTranscript(state.segments),
        question: customQuestion,
        currentTimeLabel,
        localContext: mode === 'explain_now' ? getLocalContextAround(currentTime, 45) : ''
      });

      if (state.videoId !== requestedVideoId) return;

      if (!resp?.ok) {
        outputEl.innerHTML = `<div class="ytal-error-box">${escapeHtml(resp?.error || 'เกิดข้อผิดพลาด')}</div>`;
        return;
      }

      if (mode === 'summary' || mode === 'explain') {
        state.aiCache[cacheKey] = resp.answer;
      }
      outputEl.innerHTML = renderMarkdown(resp.answer);
    } catch (err) {
      if (state.videoId !== requestedVideoId) return;
      outputEl.innerHTML = `<div class="ytal-error-box">${escapeHtml(err?.message || String(err))}</div>`;
    }
  }

  function injectPanel() {
    const secondary = document.querySelector('#secondary-inner') || document.querySelector('#secondary');
    if (!secondary) return false;

    let panel = document.getElementById('ytal-panel');
    if (panel) return true;

    panel = document.createElement('div');
    panel.id = 'ytal-panel';
    panel.innerHTML = `
      <div class="ytal-header">
        <div class="ytal-brand">
          <span class="ytal-logo">✨</span>
          <span class="ytal-title">YT AI Learn</span>
          <span id="ytal-status" class="ytal-status">พร้อมเรียนรู้</span>
        </div>
        <div class="ytal-header-actions">
          <button id="ytal-voice-actor" class="ytal-chip" title="สลับเสียงนักพากย์ Microsoft Edge TTS (ชาย: นิวัฒน์ / หญิง: เปรมวดี)">ชาย</button>
          <button id="ytal-voice-toggle" class="ytal-chip" title="พากย์เสียงคำแปลไทยด้วย Microsoft Edge TTS (อัตโนมัติ fallback เบราว์เซอร์)">🔊 พากย์: ปิด</button>
          <button id="ytal-sub-toggle" class="ytal-chip" title="เปิด/ปิดซับสองภาษาบนวิดีโอ">ซับคู่: ปิด</button>
          <button id="ytal-collapse-btn" class="ytal-icon-btn" title="พับ/กางแผง">▾</button>
        </div>
      </div>

      <div id="ytal-body" class="ytal-body">
        <div class="ytal-primary-actions">
          <button id="ytal-gen-summary" class="ytal-btn-primary ytal-tab" data-mode="summary" type="button">
            <span>☰</span>
            <span>Generate Summary</span>
          </button>
          <button id="ytal-gen-transcript" class="ytal-btn-outline ytal-tab" data-mode="transcript" type="button">
            <span class="ytal-cc-badge">CC</span>
            <span>Generate Transcript</span>
          </button>
        </div>

        <div class="ytal-tabs ytal-tabs-secondary">
          <button class="ytal-tab" data-mode="explain" type="button">💡 อธิบายให้ง่าย</button>
          <button class="ytal-tab" data-mode="explain_now" type="button">⏱️ อธิบายช่วงนี้</button>
        </div>

        <div id="ytal-output" class="ytal-output">
          <div class="ytal-placeholder">
            กด <strong>Generate Summary</strong> เพื่อสรุปคลิปด้วย AI หรือ <strong>Generate Transcript</strong> เพื่อดูบทพูดทั้งหมดพร้อมไทม์สแตมป์ (ไม่ต้องใช้ API Key)
          </div>
        </div>

        <form id="ytal-ask-form" class="ytal-ask-form">
          <input id="ytal-ask-input" type="text" placeholder="ถาม AI เกี่ยวกับคลิปนี้ได้เลย..." autocomplete="off" />
          <button type="submit" class="ytal-send-btn">ถาม</button>
        </form>
      </div>
    `;

    secondary.prepend(panel);

    // Event: Collapse/Expand
    const bodyEl = panel.querySelector('#ytal-body');
    const collapseBtn = panel.querySelector('#ytal-collapse-btn');
    collapseBtn.addEventListener('click', () => {
      const collapsed = bodyEl.classList.toggle('ytal-hidden');
      collapseBtn.textContent = collapsed ? '▸' : '▾';
    });

    // Event: Voice Actor Toggle (Male: Niwat / Female: Premwadee)
    const actorBtn = panel.querySelector('#ytal-voice-actor');
    actorBtn.addEventListener('click', () => {
      if (state.ttsVoice === 'th-TH-NiwatNeural') {
        state.ttsVoice = 'th-TH-PremwadeeNeural';
        actorBtn.textContent = 'หญิง';
      } else {
        state.ttsVoice = 'th-TH-NiwatNeural';
        actorBtn.textContent = 'ชาย';
      }
      state.lastSpokenIndex = -1;
    });

    // Event: Voice Dubbing Toggle
    const voiceBtn = panel.querySelector('#ytal-voice-toggle');
    const subBtn = panel.querySelector('#ytal-sub-toggle');

    voiceBtn.addEventListener('click', async () => {
      state.voiceEnabled = !state.voiceEnabled;
      voiceBtn.textContent = state.voiceEnabled ? '🔊 พากย์: เปิด' : '🔊 พากย์: ปิด';
      voiceBtn.classList.toggle('active', state.voiceEnabled);

      if (state.voiceEnabled) {
        if (!('speechSynthesis' in window)) {
          updateStatusBadge('เบราว์เซอร์นี้ไม่รองรับการอ่านออกเสียง', true);
          state.voiceEnabled = false;
          voiceBtn.textContent = '🔊 พากย์: ปิด';
          voiceBtn.classList.remove('active');
          return;
        }
        // Automatically enable dual subtitles & YouTube CC when turning on voice dubbing
        if (!state.dualSubEnabled) {
          state.dualSubEnabled = true;
          subBtn.textContent = 'ซับคู่: เปิด';
          subBtn.classList.add('active');
        }
        ensureYouTubeCaptionsOn();
        state.lastSpokenIndex = -1;
        await syncTargetLang();
        ensureSubtitleOverlay();
        attachVideoListener();
        const ok = await ensureTranscriptLoaded();
        if (ok) renderCurrentSubtitle();
      } else {
        stopVoice();
      }
    });

    // Event: Dual Subtitle Toggle
    subBtn.addEventListener('click', async () => {
      state.dualSubEnabled = !state.dualSubEnabled;
      subBtn.textContent = state.dualSubEnabled ? 'ซับคู่: เปิด' : 'ซับคู่: ปิด';
      subBtn.classList.toggle('active', state.dualSubEnabled);

      if (!state.dualSubEnabled && state.voiceEnabled) {
        state.voiceEnabled = false;
        voiceBtn.textContent = '🔊 พากย์: ปิด';
        voiceBtn.classList.remove('active');
        stopVoice();
      }

      if (state.dualSubEnabled) {
        ensureYouTubeCaptionsOn();
        await syncTargetLang();
        ensureSubtitleOverlay();
        attachVideoListener();
        const ok = await ensureTranscriptLoaded();
        if (ok) {
          renderCurrentSubtitle();
        }
      } else {
        renderCurrentSubtitle();
      }
    });

    // Event: Mode tabs (including NoteGPT-style Generate Summary & Generate Transcript)
    const tabs = panel.querySelectorAll('.ytal-tab');
    tabs.forEach((btn) => {
      btn.addEventListener('click', () => {
        tabs.forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        if (btn.dataset.mode === 'transcript') {
          showTranscriptView();
        } else {
          runAIMode(btn.dataset.mode);
        }
      });
    });

    // Event: Clickable timestamps inside AI output
    const outputEl = panel.querySelector('#ytal-output');
    outputEl.addEventListener('click', (e) => {
      const btn = e.target.closest('.ytal-ts-btn');
      if (!btn) return;
      const secs = parseInt(btn.dataset.seconds || '0', 10);
      const video = getVideoElement();
      if (video) {
        video.currentTime = secs;
        video.play().catch(() => {});
      }
    });

    // Event: Ask AI form
    const form = panel.querySelector('#ytal-ask-form');
    const input = panel.querySelector('#ytal-ask-input');
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const q = input.value.trim();
      if (!q) return;
      input.value = '';
      tabs.forEach((b) => b.classList.remove('active'));
      runAIMode('ask', q);
    });

    return true;
  }

  function resetForNewVideo(newVideoId) {
    stopVoice();
    state.lastSpokenIndex = -1;
    state.videoId = newVideoId;
    state.title = '';
    state.segments = [];
    state.translations = {};
    state.inFlightBatches.clear();
    state.batchCooldowns.clear();
    state.lastError = null;
    state.loadingVideoId = null;
    state.transcriptError = null;

    // Immediately hide stale subtitle box from previous video & restore native CC until ready
    const subBox = document.querySelector('#ytal-sub-overlay .ytal-sub-box');
    if (subBox) {
      subBox.style.display = 'none';
    }
    syncNativeCaptionVisibility();

    const outputEl = document.getElementById('ytal-output');
    if (outputEl) {
      outputEl.innerHTML = `
        <div class="ytal-placeholder">
          กด <strong>Generate Summary</strong> เพื่อสรุปคลิปด้วย AI หรือ <strong>Generate Transcript</strong> เพื่อดูบทพูดทั้งหมดพร้อมไทม์สแตมป์ (ไม่ต้องใช้ API Key)
        </div>
      `;
    }
    updateStatusBadge('พร้อมเรียนรู้');

    if (state.dualSubEnabled) {
      setTimeout(async () => {
        if (state.videoId !== newVideoId) return;
        ensureYouTubeCaptionsOn();
        ensureSubtitleOverlay();
        attachVideoListener();
        const ok = await ensureTranscriptLoaded(true);
        if (ok) renderCurrentSubtitle();
      }, 1200);
    }
  }

  function bootOnWatchPage() {
    const vid = getVideoIdFromUrl();
    if (!vid) {
      const existing = document.getElementById('ytal-panel');
      if (existing) existing.remove();
      return;
    }

    // Retry injecting until YouTube renders #secondary-inner
    let tries = 0;
    const timer = setInterval(() => {
      tries++;
      if (injectPanel() || tries > 25) {
        clearInterval(timer);
        if (state.videoId !== vid) {
          resetForNewVideo(vid);
        }
      }
    }, 400);
  }

  // Handle YouTube SPA navigation
  window.addEventListener('yt-navigate-finish', bootOnWatchPage);
  bootOnWatchPage();
})();
