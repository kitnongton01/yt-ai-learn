const togglePageBtn = document.getElementById('togglePageBtn');
const providerEl = document.getElementById('provider');
const rustUrlFieldEl = document.getElementById('rustUrlField');
const rustServerUrlEl = document.getElementById('rustServerUrl');
const baseUrlFieldEl = document.getElementById('baseUrlField');
const baseUrlEl = document.getElementById('baseUrl');
const apiKeyFieldEl = document.getElementById('apiKeyField');
const apiKeyEl = document.getElementById('apiKey');
const apiKeyHintEl = document.getElementById('apiKeyHint');
const modelFieldEl = document.getElementById('modelField');
const modelEl = document.getElementById('model');
const colabTtsUrlEl = document.getElementById('colabTtsUrl');
const targetLangEl = document.getElementById('targetLang');
const testBtn = document.getElementById('testBtn');
const saveBtn = document.getElementById('saveBtn');
const statusEl = document.getElementById('status');

function setStatus(text, type = '') {
  statusEl.textContent = text;
  statusEl.className = `status ${type}`.trim();
}

function updateProviderUI() {
  const isRust = providerEl.value === 'rust_server';
  const isCompat = providerEl.value === 'openai_compat';

  rustUrlFieldEl.style.display = isRust ? 'flex' : 'none';
  baseUrlFieldEl.style.display = isCompat ? 'flex' : 'none';
  apiKeyFieldEl.style.display = isRust ? 'none' : 'flex';
  modelFieldEl.style.display = isRust ? 'none' : 'flex';

  apiKeyHintEl.textContent = isCompat ? '(เว้นว่างได้ถ้าใช้ Ollama)' : '(รองรับทั้ง AQ.* และ AIza*)';
  if (isCompat && (!modelEl.value || modelEl.value.startsWith('gemini'))) {
    modelEl.value = 'qwen2.5:7b';
  } else if (providerEl.value === 'gemini' && (!modelEl.value || !modelEl.value.startsWith('gemini') || modelEl.value === 'gemini-2.5-flash')) {
    modelEl.value = 'gemini-3.5-flash-lite';
  }
}

function readForm() {
  return {
    provider: providerEl.value,
    rustServerUrl: rustServerUrlEl.value.trim() || 'http://127.0.0.1:8787',
    colabTtsUrl: colabTtsUrlEl.value.trim().replace(/\/+$/, ''),
    baseUrl: baseUrlEl.value.trim() || 'http://localhost:11434/v1',
    apiKey: apiKeyEl.value.trim(),
    model: modelEl.value.trim() || (providerEl.value === 'gemini' ? 'gemini-3.5-flash-lite' : 'qwen2.5:7b'),
    targetLang: targetLangEl.value
  };
}

async function init() {
  const resp = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
  if (resp?.ok && resp.settings) {
    providerEl.value = resp.settings.provider || 'rust_server';
    rustServerUrlEl.value = resp.settings.rustServerUrl || 'http://127.0.0.1:8787';
    colabTtsUrlEl.value = resp.settings.colabTtsUrl || '';
    baseUrlEl.value = resp.settings.baseUrl || 'http://localhost:11434/v1';
    apiKeyEl.value = resp.settings.apiKey || '';
    const savedModel = resp.settings.model || 'gemini-3.5-flash-lite';
    modelEl.value = savedModel === 'gemini-2.5-flash' ? 'gemini-3.5-flash-lite' : savedModel;
    targetLangEl.value = resp.settings.targetLang || 'ไทย';
    updateProviderUI();
  }
}

providerEl.addEventListener('change', updateProviderUI);

saveBtn.addEventListener('click', async () => {
  const data = readForm();
  await chrome.storage.local.set(data);
  setStatus('บันทึกการตั้งค่าเรียบร้อยแล้ว ✅', 'ok');
});

testBtn.addEventListener('click', async () => {
  const data = readForm();
  setStatus('กำลังทดสอบการเชื่อมต่อ...');
  testBtn.disabled = true;
  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'TEST_CONNECTION',
      settings: data
    });
    if (resp?.ok) {
      await chrome.storage.local.set(data);
      setStatus(`เชื่อมต่อสำเร็จและบันทึกแล้ว ✅ (${resp.reply})`, 'ok');
    } else {
      setStatus(`เชื่อมต่อไม่สำเร็จ: ${resp?.error || 'Unknown error'}`, 'err');
    }
  } catch (err) {
    setStatus(`เกิดข้อผิดพลาด: ${err?.message || String(err)}`, 'err');
  } finally {
    testBtn.disabled = false;
  }
});

async function syncPageButton() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url || tab.url.startsWith('chrome://') || tab.url.includes('youtube.com/')) {
      togglePageBtn.textContent = tab?.url?.includes('youtube.com/')
        ? '🎬 บน YouTube ใช้แผงด้านขวาได้เลย'
        : '🌐 เปิดเว็บข่าว / X / Reddit เพื่อแปล';
      togglePageBtn.disabled = true;
      togglePageBtn.style.opacity = '0.6';
      return;
    }
    const resp = await chrome.tabs.sendMessage(tab.id, { type: 'GET_PAGE_TRANSLATION_STATE' }).catch(() => null);
    if (resp?.enabled) {
      togglePageBtn.textContent = `🛑 ปิดการแปลหน้านี้ (แปลแล้ว ${resp.count || 0})`;
      togglePageBtn.classList.add('active');
    } else {
      togglePageBtn.textContent = '🌐 แปลหน้าเว็บนี้ (Alt+Q)';
      togglePageBtn.classList.remove('active');
    }
  } catch (_) {}
}

togglePageBtn.addEventListener('click', async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    const resp = await chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_PAGE_TRANSLATION' });
    if (resp?.ok) {
      if (resp.enabled) {
        togglePageBtn.textContent = '🛑 ปิดการแปลหน้านี้';
        togglePageBtn.classList.add('active');
        setStatus('เปิดการแปลหน้าเว็บแล้ว ✅', 'ok');
      } else {
        togglePageBtn.textContent = '🌐 แปลหน้าเว็บนี้ (Alt+Q)';
        togglePageBtn.classList.remove('active');
        setStatus('ปิดการแปลหน้าเว็บแล้ว', '');
      }
    }
  } catch (_) {
    setStatus('กรุณารีเฟรชหน้าเว็บ (F5) 1 ครั้งก่อนกดแปลครับ', 'err');
  }
});

init();
syncPageButton();
