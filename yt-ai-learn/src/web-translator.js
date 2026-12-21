(function () {
  if (window.__YT_AI_LEARN_WEB__) return;
  window.__YT_AI_LEARN_WEB__ = true;

  const SKIP_ANCESTOR_SELECTOR =
    'nav, header, footer, aside, code, pre, script, style, noscript, svg, button, textarea, input, select, [contenteditable="true"], .ytal-web-trans, #ytal-web-toast';

  const state = {
    enabled: false,
    targetLang: 'ไทย',
    siteKey: location.hostname || 'web',
    context: 'article',
    intersectionObserver: null,
    mutationObserver: null,
    queue: [],
    flushTimer: null,
    inFlight: false,
    idSeq: 0,
    translatedCount: 0,
    elementById: new Map(),
    seenElements: new WeakSet()
  };

  function detectSiteConfig() {
    const host = (location.hostname || '').toLowerCase();
    if (host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com')) {
      return {
        siteKey: 'x.com',
        context: 'social',
        selectors: ['[data-testid="tweetText"]', '[data-testid="card.layoutSmall.detail"]']
      };
    }
    if (host === 'reddit.com' || host.endsWith('.reddit.com')) {
      return {
        siteKey: 'reddit.com',
        context: 'social',
        selectors: [
          'h1',
          '[slot="title"]',
          '[slot="text-body"] p',
          '[slot="comment"] p',
          '.md p'
        ]
      };
    }
    if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) {
      return {
        siteKey: 'linkedin.com',
        context: 'social',
        selectors: [
          '.feed-shared-update-v2__description',
          '.update-components-text',
          '.comments-comment-item__main-content',
          'article p'
        ]
      };
    }

    const hasMain = Boolean(document.querySelector('article, main, [role="main"]'));
    return {
      siteKey: host || 'web',
      context: 'article',
      selectors: hasMain
        ? [
            'article p', 'article h1', 'article h2', 'article h3', 'article li', 'article blockquote',
            'main p', 'main h1', 'main h2', 'main h3', 'main blockquote',
            '[role="main"] p', '[role="main"] h1', '[role="main"] h2', '[role="main"] h3'
          ]
        : ['p', 'h1', 'h2', 'h3', 'blockquote']
    };
  }

  function isAlreadyTargetLang(text, targetLang) {
    if (targetLang === 'ไทย') {
      const thaiChars = (text.match(/[\u0E00-\u0E7F]/g) || []).length;
      const letters = (text.match(/[\p{L}]/gu) || []).length;
      return letters > 0 && thaiChars / letters >= 0.4;
    }
    if (targetLang === '日本語') {
      const jpChars = (text.match(/[\u3040-\u30FF\u4E00-\u9FFF]/g) || []).length;
      const letters = (text.match(/[\p{L}]/gu) || []).length;
      return letters > 0 && jpChars / letters >= 0.4;
    }
    return false;
  }

  function extractCleanText(el) {
    // Ignore any previously injected translation child
    const clone = el.cloneNode(true);
    clone.querySelectorAll('.ytal-web-trans').forEach((n) => n.remove());
    return (clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function shouldTranslateElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (state.seenElements.has(el)) return false;
    if (el.dataset.ytalId) return false;
    if (el.closest(SKIP_ANCESTOR_SELECTOR)) return false;
    // Skip if a nested child already has a translation or is a large container
    if (el.querySelector('.ytal-web-trans')) return false;

    const text = extractCleanText(el);
    if (text.length < 12 || text.length > 3500) return false;
    // Skip pure URLs / numbers / punctuation
    if (/^(https?:\/\/\S+|[\d\s.,:%$#@+\-_/]+)$/.test(text)) return false;
    if (isAlreadyTargetLang(text, state.targetLang)) return false;

    return true;
  }

  // =========================================================================
  // Floating status toast
  // =========================================================================
  function showToast(text, isError = false) {
    let toast = document.getElementById('ytal-web-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'ytal-web-toast';
      toast.innerHTML = `
        <span class="ytal-toast-text"></span>
        <button class="ytal-toast-close" title="ปิดการแปลหน้านี้">ปิด</button>
      `;
      toast.querySelector('.ytal-toast-close').addEventListener('click', () => {
        disableTranslation();
      });
      document.body.appendChild(toast);
    }
    const textEl = toast.querySelector('.ytal-toast-text');
    textEl.textContent = text;
    toast.classList.toggle('ytal-toast-error', Boolean(isError));
    toast.style.display = 'flex';
  }

  function hideToast() {
    const toast = document.getElementById('ytal-web-toast');
    if (toast) toast.remove();
  }

  // =========================================================================
  // Inline translation insertion & batch queue
  // =========================================================================
  function insertPlaceholder(el, id) {
    const box = document.createElement('div');
    box.className = 'ytal-web-trans ytal-web-loading';
    box.dataset.ytalFor = id;
    box.textContent = 'กำลังแปล...';
    el.insertAdjacentElement('afterend', box);
    return box;
  }

  function enqueueElement(el) {
    if (!state.enabled || !shouldTranslateElement(el)) return;

    const text = extractCleanText(el);
    const id = `w_${++state.idSeq}`;
    el.dataset.ytalId = id;
    state.seenElements.add(el);

    const box = insertPlaceholder(el, id);
    state.elementById.set(id, { el, box, text });
    state.queue.push({ id, text });

    scheduleFlush();
  }

  function scheduleFlush() {
    if (state.flushTimer) return;
    state.flushTimer = setTimeout(() => {
      state.flushTimer = null;
      flushQueue();
    }, 250);
  }

  function sendRuntimeMessage(msg) {
    if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
      return Promise.reject(new Error('ส่วนขยายถูกอัปเดต/รีโหลดแล้ว กรุณากดรีเฟรชหน้าเว็บ (F5) 1 ครั้งครับ'));
    }
    return chrome.runtime.sendMessage(msg);
  }

  async function flushQueue() {
    if (!state.enabled || state.inFlight || state.queue.length === 0) return;

    state.inFlight = true;
    const batch = state.queue.splice(0, 8);
    showToast(`🌐 กำลังแปล ${batch.length} ย่อหน้า... (แปลแล้ว ${state.translatedCount})`);

    try {
      const resp = await sendRuntimeMessage({
        type: 'TRANSLATE_WEB_BATCH',
        siteKey: state.siteKey,
        context: state.context,
        items: batch
      });

      if (!state.enabled) return;

      if (!resp?.ok) {
        const errMsg = resp?.error || 'แปลไม่สำเร็จ';
        for (const item of batch) {
          const entry = state.elementById.get(item.id);
          if (entry?.box) {
            entry.box.classList.remove('ytal-web-loading');
            entry.box.classList.add('ytal-web-error');
            entry.box.textContent = `⚠️ ${errMsg}`;
          }
        }
        showToast(`⚠️ ${errMsg}`, true);
        return;
      }

      const map = resp.translations || {};
      for (const item of batch) {
        const entry = state.elementById.get(item.id);
        if (!entry?.box) continue;
        const translated = map[item.id];
        entry.box.classList.remove('ytal-web-loading');
        if (translated) {
          entry.box.textContent = translated;
          state.translatedCount++;
        } else {
          entry.box.remove();
        }
      }

      showToast(`🌐 แปลหน้านี้แล้ว (${state.translatedCount} ย่อหน้า)`);
    } catch (err) {
      if (state.enabled) {
        showToast(`⚠️ ${err?.message || 'ติดต่อส่วนขยายไม่ได้'}`, true);
      }
    } finally {
      state.inFlight = false;
      if (state.enabled && state.queue.length > 0) {
        scheduleFlush();
      }
    }
  }

  // =========================================================================
  // Observers: IntersectionObserver (lazy viewport) + MutationObserver (feeds)
  // =========================================================================
  function scanRoot(root, selectors) {
    if (!state.enabled || !root) return;
    const combined = selectors.join(', ');
    let candidates = [];
    try {
      if (root.nodeType === 1 && root.matches && root.matches(combined)) {
        candidates.push(root);
      }
      if (root.querySelectorAll) {
        candidates = candidates.concat(Array.from(root.querySelectorAll(combined)));
      }
    } catch (_) {
      return;
    }

    for (const el of candidates) {
      if (shouldTranslateElement(el)) {
        state.intersectionObserver?.observe(el);
      }
    }
  }

  async function enableTranslation() {
    if (state.enabled) return;

    try {
      const resp = await sendRuntimeMessage({ type: 'GET_SETTINGS' });
      state.targetLang = resp?.settings?.targetLang || 'ไทย';
    } catch (_) {
      state.targetLang = 'ไทย';
    }

    const cfg = detectSiteConfig();
    state.siteKey = cfg.siteKey;
    state.context = cfg.context;
    state.enabled = true;
    state.translatedCount = 0;

    showToast(`🌐 เปิดแปลหน้าเว็บ (${cfg.context === 'social' ? 'โหมดโซเชียล' : 'โหมดบทความ'})...`);

    // 1. Lazy-translate only elements near or inside the viewport
    state.intersectionObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            state.intersectionObserver?.unobserve(entry.target);
            enqueueElement(entry.target);
          }
        }
      },
      { rootMargin: '300px 0px' }
    );

    // 2. Watch for infinite-scroll posts/comments (X, Reddit, LinkedIn)
    state.mutationObserver = new MutationObserver((mutations) => {
      if (!state.enabled) return;
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.classList?.contains('ytal-web-trans') || node.id === 'ytal-web-toast') continue;
          scanRoot(node, cfg.selectors);
        }
      }
    });

    state.mutationObserver.observe(document.body, {
      childList: true,
      subtree: true
    });

    // Initial scan
    scanRoot(document.body, cfg.selectors);
  }

  function disableTranslation() {
    state.enabled = false;
    if (state.flushTimer) {
      clearTimeout(state.flushTimer);
      state.flushTimer = null;
    }
    state.intersectionObserver?.disconnect();
    state.intersectionObserver = null;
    state.mutationObserver?.disconnect();
    state.mutationObserver = null;

    state.queue = [];
    state.elementById.clear();
    state.seenElements = new WeakSet();

    document.querySelectorAll('.ytal-web-trans').forEach((n) => n.remove());
    document.querySelectorAll('[data-ytal-id]').forEach((el) => {
      delete el.dataset.ytalId;
    });
    hideToast();
  }

  function toggleTranslation() {
    if (state.enabled) {
      disableTranslation();
    } else {
      enableTranslation();
    }
    return state.enabled;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'TOGGLE_PAGE_TRANSLATION') {
      const enabled = toggleTranslation();
      sendResponse({ ok: true, enabled });
      return true;
    }
    if (msg?.type === 'GET_PAGE_TRANSLATION_STATE') {
      sendResponse({ ok: true, enabled: state.enabled, count: state.translatedCount });
      return true;
    }
    return false;
  });
})();
