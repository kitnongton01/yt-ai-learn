/**
 * Runs in YouTube MAIN world to read fresh playerResponse, capture signed /api/timedtext
 * URLs (with `pot=` Proof-of-Origin tokens), and parse json3 / srv3 / legacy XML captions.
 */
(function () {
  if (window.__YT_AI_LEARN_BRIDGE__) return;
  window.__YT_AI_LEARN_BRIDGE__ = true;

  // Cache captured timedtext responses & URLs per videoId
  const capturedUrls = new Map(); // videoId -> string[]
  const capturedBodies = new Map(); // videoId -> string

  function extractVideoIdFromUrl(urlStr) {
    try {
      const u = new URL(urlStr, window.location.origin);
      return u.searchParams.get('v') || '';
    } catch (_) {
      return '';
    }
  }

  function recordTimedTextUrl(urlStr, bodyText) {
    if (!urlStr || !urlStr.includes('/api/timedtext')) return;
    const vid = extractVideoIdFromUrl(urlStr);
    if (!vid) return;

    const list = capturedUrls.get(vid) || [];
    if (!list.includes(urlStr)) {
      list.unshift(urlStr);
      capturedUrls.set(vid, list.slice(0, 6));
    }
    if (bodyText && bodyText.trim().length > 20) {
      capturedBodies.set(vid, bodyText);
    }
  }

  // Intercept window.fetch for YouTube's own timedtext requests (has valid `pot=` token)
  try {
    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = async function (...args) {
        const res = await origFetch.apply(this, args);
        try {
          const reqUrl = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
          if (reqUrl.includes('/api/timedtext')) {
            res
              .clone()
              .text()
              .then((txt) => recordTimedTextUrl(reqUrl, txt))
              .catch(() => {});
          }
        } catch (_) {}
        return res;
      };
    }
  } catch (_) {}

  // Intercept XMLHttpRequest for YouTube's own timedtext requests
  try {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      try {
        this.__ytalUrl = typeof url === 'string' ? url : String(url);
      } catch (_) {}
      return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (...args) {
      if (this.__ytalUrl && this.__ytalUrl.includes('/api/timedtext')) {
        this.addEventListener('load', () => {
          try {
            recordTimedTextUrl(this.__ytalUrl, this.responseText || '');
          } catch (_) {}
        });
      }
      return origSend.apply(this, args);
    };
  } catch (_) {}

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
    const segments = [];

    // Format 1: Legacy <text start="sec" dur="sec">...</text>
    const textNodes = Array.from(doc.querySelectorAll('text'));
    if (textNodes.length > 0) {
      for (const node of textNodes) {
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

    // Format 2: SRV3 <p t="ms" d="ms"><s>word</s>...</p>
    const pNodes = Array.from(doc.querySelectorAll('p'));
    for (const node of pNodes) {
      const tAttr = node.getAttribute('t');
      if (tAttr === null) continue;
      const start = parseFloat(tAttr || '0') / 1000;
      const dur = parseFloat(node.getAttribute('d') || '2500') / 1000;
      const sNodes = node.querySelectorAll('s');
      const raw =
        sNodes.length > 0
          ? Array.from(sNodes)
              .map((s) => s.textContent || '')
              .join('')
          : node.textContent || '';
      const text = decodeHtmlEntities(raw).replace(/\s+/g, ' ').trim();
      if (!text) continue;
      segments.push({ start, dur, text });
    }
    return segments;
  }

  function parseAnyCaptionText(text) {
    if (!text) return [];
    const trimmed = text.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('{')) {
      try {
        return parseJson3(JSON.parse(trimmed));
      } catch (_) {
        return [];
      }
    }
    if (trimmed.includes('<text') || trimmed.includes('<p ')) {
      return parseXmlTranscript(trimmed);
    }
    return [];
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
    const manualEn = tracks.find((t) => t.languageCode?.startsWith('en') && t.kind !== 'asr');
    if (manualEn) return manualEn;
    const autoEn = tracks.find((t) => t.languageCode?.startsWith('en'));
    if (autoEn) return autoEn;
    const manualAny = tracks.find((t) => t.kind !== 'asr');
    if (manualAny) return manualAny;
    return tracks[0];
  }

  function findTimedTextUrlsFromPerformance(videoId) {
    const urls = [];
    try {
      const entries = performance.getEntriesByType('resource') || [];
      for (let i = entries.length - 1; i >= 0; i--) {
        const name = entries[i].name || '';
        if (name.includes('/api/timedtext') && (!videoId || name.includes(`v=${videoId}`))) {
          if (!urls.includes(name)) urls.push(name);
        }
      }
    } catch (_) {}
    return urls;
  }

  function withFmt(urlStr, fmt) {
    try {
      const u = new URL(urlStr, window.location.origin);
      u.searchParams.set('fmt', fmt);
      return u.toString();
    } catch (_) {
      return urlStr;
    }
  }

  function normalizeSegments(segments) {
    return segments.map((s, idx) => ({
      index: idx,
      start: s.start,
      dur: s.dur,
      end: s.start + s.dur,
      text: s.text
    }));
  }

  async function tryFetchSegments(url) {
    try {
      const r = await fetch(url, { credentials: 'include' });
      if (!r.ok) return [];
      const text = await r.text();
      return parseAnyCaptionText(text);
    } catch (_) {
      return [];
    }
  }

  async function fetchTranscriptForVideo(expectedVideoId) {
    const resp = getPlayerResponse();
    const videoId = resp?.videoDetails?.videoId || expectedVideoId;
    const title = resp?.videoDetails?.title || document.title.replace(/ - YouTube$/, '');
    const tracks = resp?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];

    // Strategy 1: Already captured live response body for this videoId
    const cachedBody = capturedBodies.get(videoId);
    if (cachedBody) {
      const segs = parseAnyCaptionText(cachedBody);
      if (segs.length) {
        return { ok: true, videoId, title, language: 'captured', segments: normalizeSegments(segs) };
      }
    }

    // Strategy 2: Build candidate URLs (captured + performance entries + playerResponse baseUrl)
    const candidateUrls = [];
    const addCandidate = (u) => {
      if (u && !candidateUrls.includes(u)) candidateUrls.push(u);
    };

    for (const u of capturedUrls.get(videoId) || []) {
      addCandidate(withFmt(u, 'json3'));
      addCandidate(u);
    }
    for (const u of findTimedTextUrlsFromPerformance(videoId)) {
      addCandidate(withFmt(u, 'json3'));
      addCandidate(withFmt(u, 'srv3'));
      addCandidate(u);
    }

    const track = pickBestTrack(tracks);
    if (track?.baseUrl) {
      addCandidate(withFmt(track.baseUrl, 'json3'));
      addCandidate(withFmt(track.baseUrl, 'srv3'));
      addCandidate(track.baseUrl);
    }

    for (const url of candidateUrls) {
      const segs = await tryFetchSegments(url);
      if (segs.length) {
        return {
          ok: true,
          videoId,
          title,
          language: track?.languageCode || 'auto',
          segments: normalizeSegments(segs)
        };
      }
    }

    // Strategy 3: Auto-trigger YouTube's native CC button so the player itself requests
    // /api/timedtext with a valid `pot=` Proof-of-Origin token, then capture it!
    const ccBtn = document.querySelector('.ytp-subtitles-button');
    if (ccBtn && (tracks.length > 0 || ccBtn.style.display !== 'none')) {
      try {
        const isPressed = ccBtn.getAttribute('aria-pressed') === 'true';
        if (isPressed) {
          ccBtn.click();
          await new Promise((r) => setTimeout(r, 180));
          ccBtn.click();
        } else {
          ccBtn.click();
        }

        // Poll up to 2.7s for the player's own timedtext response to be captured
        for (let attempt = 0; attempt < 18; attempt++) {
          await new Promise((r) => setTimeout(r, 150));
          const liveBody = capturedBodies.get(videoId);
          if (liveBody) {
            const segs = parseAnyCaptionText(liveBody);
            if (segs.length) {
              return {
                ok: true,
                videoId,
                title,
                language: track?.languageCode || 'captured',
                segments: normalizeSegments(segs)
              };
            }
          }
          const freshUrls = [
            ...(capturedUrls.get(videoId) || []),
            ...findTimedTextUrlsFromPerformance(videoId)
          ];
          for (const u of freshUrls) {
            const segs = await tryFetchSegments(withFmt(u, 'json3'));
            if (segs.length) {
              return {
                ok: true,
                videoId,
                title,
                language: track?.languageCode || 'captured',
                segments: normalizeSegments(segs)
              };
            }
          }
        }
      } catch (_) {}
    }

    if (!tracks.length && !candidateUrls.length) {
      return {
        ok: false,
        videoId,
        title,
        error: 'คลิปนี้ไม่มีคำบรรยาย (Captions/CC) ให้ดึงข้อมูล'
      };
    }

    return {
      ok: false,
      videoId,
      title,
      error: 'YouTube บล็อกการดึงซับตรงๆ — กรุณากดปิด/เปิดปุ่ม CC บนคลิป 1 ครั้งแล้วลองใหม่'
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
