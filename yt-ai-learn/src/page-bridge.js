/**
 * Runs in YouTube MAIN world to read fresh playerResponse & fetch timedtext with page cookies.
 */
(function () {
  if (window.__YT_AI_LEARN_BRIDGE__) return;
  window.__YT_AI_LEARN_BRIDGE__ = true;

  function decodeHtmlEntities(str) {
    const txt = document.createElement('textarea');
    txt.innerHTML = str;
    return txt.value;
  }

  function parseJson3(data) {
    const events = data?.events || [];
    const segments = [];
    for (const ev of events) {
      if (!ev.segs || typeof ev.tStartMs !== 'number') continue;
      const text = ev.segs
        .map((s) => s.utf8 || '')
        .join('')
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) continue;
      const start = ev.tStartMs / 1000;
      const dur = (ev.dDurationMs || 2500) / 1000;
      segments.push({ start, dur, text });
    }
    return segments;
  }

  function parseXmlTranscript(xmlText) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, 'text/xml');
    const nodes = Array.from(doc.querySelectorAll('text'));
    const segments = [];
    for (const node of nodes) {
      const start = parseFloat(node.getAttribute('start') || '0');
      const dur = parseFloat(node.getAttribute('dur') || '2.5');
      const text = decodeHtmlEntities(node.textContent || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) continue;
      segments.push({ start, dur, text });
    }
    return segments;
  }

  function getPlayerResponse() {
    try {
      const player = document.getElementById('movie_player');
      if (player && typeof player.getPlayerResponse === 'function') {
        const resp = player.getPlayerResponse();
        if (resp && resp.videoDetails) return resp;
      }
    } catch (_) {}

    try {
      const app = document.querySelector('ytd-app');
      const resp = app?.data?.playerResponse;
      if (resp && resp.videoDetails) return resp;
    } catch (_) {}

    if (window.ytInitialPlayerResponse && window.ytInitialPlayerResponse.videoDetails) {
      return window.ytInitialPlayerResponse;
    }
    return null;
  }

  function pickBestTrack(tracks) {
    if (!Array.isArray(tracks) || tracks.length === 0) return null;
    // Prefer manual English, then auto English, then manual any, then first available
    const manualEn = tracks.find((t) => t.languageCode?.startsWith('en') && t.kind !== 'asr');
    if (manualEn) return manualEn;
    const autoEn = tracks.find((t) => t.languageCode?.startsWith('en'));
    if (autoEn) return autoEn;
    const manualAny = tracks.find((t) => t.kind !== 'asr');
    if (manualAny) return manualAny;
    return tracks[0];
  }

  async function fetchTranscriptForVideo(expectedVideoId) {
    const resp = getPlayerResponse();
    const videoId = resp?.videoDetails?.videoId || expectedVideoId;
    const title = resp?.videoDetails?.title || document.title.replace(/ - YouTube$/, '');
    const tracks = resp?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];

    if (!tracks.length) {
      return {
        ok: false,
        videoId,
        title,
        error: 'คลิปนี้ไม่มีคำบรรยาย (Captions/CC) ให้ดึงข้อมูล'
      };
    }

    const track = pickBestTrack(tracks);
    if (!track || !track.baseUrl) {
      return { ok: false, videoId, title, error: 'ไม่พบลิงก์คำบรรยายของคลิปนี้' };
    }

    // Try json3 first
    let segments = [];
    try {
      const urlJson3 = track.baseUrl.includes('fmt=')
        ? track.baseUrl
        : `${track.baseUrl}&fmt=json3`;
      const r = await fetch(urlJson3, { credentials: 'include' });
      const text = await r.text();
      if (text && text.trim().startsWith('{')) {
        segments = parseJson3(JSON.parse(text));
      } else if (text && text.includes('<text')) {
        segments = parseXmlTranscript(text);
      }
    } catch (_) {}

    // Fallback to raw baseUrl (XML)
    if (!segments.length) {
      try {
        const r2 = await fetch(track.baseUrl, { credentials: 'include' });
        const xml = await r2.text();
        if (xml && xml.includes('<text')) {
          segments = parseXmlTranscript(xml);
        }
      } catch (_) {}
    }

    if (!segments.length) {
      return {
        ok: false,
        videoId,
        title,
        error: 'ไม่สามารถโหลดข้อความซับไตเติลจาก YouTube ได้ (ลองเปิดปุ่ม CC บนคลิปแล้วกดโหลดใหม่)'
      };
    }

    // Merge tiny consecutive fragments slightly for smoother reading
    const normalized = segments.map((s, idx) => ({
      index: idx,
      start: s.start,
      dur: s.dur,
      end: s.start + s.dur,
      text: s.text
    }));

    return {
      ok: true,
      videoId,
      title,
      language: track.languageCode || 'auto',
      segments: normalized
    };
  }

  window.addEventListener('message', async (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== 'YT_AI_LEARN_CONTENT' || data.type !== 'REQUEST_TRANSCRIPT') {
      return;
    }

    const result = await fetchTranscriptForVideo(data.videoId);
    window.postMessage(
      {
        source: 'YT_AI_LEARN_BRIDGE',
        type: 'TRANSCRIPT_RESULT',
        requestId: data.requestId,
        payload: result
      },
      '*'
    );
  });
})();
