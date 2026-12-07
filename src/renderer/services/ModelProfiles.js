// =============================================================================
// Model profiles
//
// Multi-model profile list, editor, placeholders, thinking-level persistence
// and the model selector.
//
// Classic script, extracted verbatim from app.js. Top-level declarations land
// in the global lexical environment, so app.js and the other services keep
// calling these by bare name. index.html fixes the load order; nothing here
// touches the DOM at load time.
// =============================================================================
const MODEL_PLACEHOLDERS = {
  anthropic: 'claude-sonnet-4-20250514', openai: 'gpt-4o', gemini: 'gemini-2.5-flash',
  deepseek: 'deepseek-chat', openrouter: 'openai/gpt-4o', xai: 'grok-3', custom: 'your-model-id',
};

const BASE_URL_HINTS = {
  anthropic: 'https://api.anthropic.com', openai: 'https://api.openai.com', gemini: '',
  deepseek: 'https://api.deepseek.com', openrouter: 'https://openrouter.ai/api',
  xai: 'https://api.x.ai', custom: 'https://your-api-endpoint.com/v1',
};

let profilesCache = [];
let activeProfileId = '';

async function fetchProfiles() {
  const resp = await fetch(`${API_BASE}/api/profiles`);
  if (resp.ok === false) throw new Error(IexaI18n.t('model.refreshFailed'));
  const data = await resp.json();
  profilesCache = data.profiles || [];
  const uaInput = document.getElementById('profileEditorUserAgent');
  if (uaInput && data.defaultUserAgent) uaInput.placeholder = data.defaultUserAgent;
  activeProfileId = data.activeProfileId || '';
  if (data.thinkingLevel) {
    currentThinkingLevel = normalizeThinkingLevel(data.thinkingLevel);
    try { localStorage.setItem('iexa-thinking-level', currentThinkingLevel); } catch (e) {}
    applyThinkingLevelUI(currentThinkingLevel);
  }
  applyContextCompactionUI(normalizeContextCompactionLimit(data.contextCompactionLimit));
  return data;
}

// ---- Thinking Level (iOS-style capsule) ----
let modelSelectorProfiles = [];
let modelSelectorProvider = '';
let modelSelectorAccount = '';
let modelSelectorAccountProfile = '';
let modelSelectorAccountPage = false;
let modelSelectorSessionId = '';
let modelSelectorFeedback = null;
let modelSelectorSelectionBusy = false;
let modelSelectorSyncAttempted = false;
let modelSelectorSyncBusy = false;
let modelSelectorSyncFeedback = null;

function normalizeThinkingLevel(v) {
  const id = String(v || '').toLowerCase();
  return THINKING_LEVELS[id] ? id : 'medium';
}

const THINKING_LEVEL_ORDER = ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
let thinkingLevelSaveQueue = Promise.resolve();
let thinkingLevelSaveRevision = 0;

function thinkingMaxLevelForModel(profile) {
  if (!profile || !profile.model) return 'xhigh';
  const model = String(profile.model).toLowerCase().replace(/[._]/g, '-');
  // Resolve GPT family locally before trusting cached/server capability metadata;
  // older running backends may still report "off" for newly supported GPT-6 ids.
  if (/(?:^|[/:-])gpt-(?:6|[7-9]|[1-9][0-9]+)(?:-[a-z0-9]+)*(?:$|[/:-])/.test(model) && !/(?:^|[/:-])gpt-6-(?:chat|mini|nano|codex)(?:$|[/:-])/.test(model)) return 'max';
  if (/(?:^|[/:-])gpt-5(?:-[0-9]+)?(?:$|[/:-])/.test(model) && !/(?:^|[/:-])gpt-5-(?:chat|mini|nano|codex|1|2)(?:$|[/:-])/.test(model)) return 'xhigh';
  // DeepSeek V4 is the only DeepSeek generation whose gateway takes a level
  // (low/medium collapse to high, everything above to max), so an older
  // running backend cannot hide the top steps behind its own cap.
  if (model.includes('deepseek-v4')) return 'max';
  if (profile && THINKING_LEVEL_ORDER.includes(profile.maxThinkingLevel)) return profile.maxThinkingLevel;
  const provider = String(profile.provider || '').toLowerCase();
  if (/mimo|agnes|seed-|bytedance-seed|doubao/.test(model)) return 'high';
  if (/claude-opus-4/.test(model)) return 'max';
  if (/(?:^|[/:-])gpt-(?:6|[7-9]|[1-9][0-9]+)(?:-[a-z0-9]+)*(?:$|[/:-])/.test(model) && !/(?:^|[/:-])gpt-(?:6)-(?:chat|mini|nano|codex)(?:$|[/:-])/.test(model)) return 'max';
  if (/(?:^|[/:-])gpt-5(?:-[0-9]+)?(?:$|[/:-])/.test(model) && !/(?:^|[/:-])gpt-5-(?:chat|mini|nano|codex|1|2)(?:$|[/:-])/.test(model)) return 'xhigh';
  if (/(?:^|[/:-])glm-5-3-(?:flash|falsh)(?:$|[/:-])/.test(model)) return 'high';
  if (/(?:^|[/:-])gpt-(?:5|6|[7-9]|[1-9][0-9]+)(?:-[a-z0-9]+)*(?:$|[/:-])/.test(model) && !/(?:^|[/:-])gpt-(?:5|6)-(?:chat|mini|nano|codex)(?:$|[/:-])/.test(model)) return /(?:^|[/:-])gpt-6(?:-|$)/.test(model) ? 'max' : 'xhigh';
  if (/o[1-9]|deepseek|reason|thinking|\br1\b|qwq|grok/.test(model) || provider === 'deepseek' || provider === 'xai') return 'xhigh';
  return 'off';
}

/**
 * Mirrors the provider request builders in src/main/providers. A level that is
 * never serialised must not look selectable: 'model-decides' means the model
 * picks its own depth, 'unsupported' means it has no reasoning mode at all.
 */
function thinkingWireForModel(profile) {
  if (!profile || !profile.model) return 'levels';
  const wire = profile.thinkingWire;
  if (wire === 'levels' || wire === 'model-decides' || wire === 'unsupported') return wire;
  const model = String(profile.model).toLowerCase().replace(/[._]/g, '-');
  const provider = String(profile.provider || '').toLowerCase();
  if (provider === 'anthropic' || provider === 'gemini') return 'levels';
  if (model.includes('deepseek-v4')) return 'levels';
  if (/(?:^|[/:-])glm-5-3-(?:flash|falsh)(?:$|[/:-])/.test(model)) return 'levels';
  if (/gpt-[5-9]|o[1-9]|reason|thinking|qwq|grok|(?:^|[/:-])r1(?:$|[/:-])/.test(model) || provider === 'xai') return 'levels';
  if (/(^|[/:-])deepseek-(?:chat|reasoner|r1)(?:[/:-]|$)/.test(model) || model.includes('deepseek') || provider === 'deepseek') return 'model-decides';
  return 'unsupported';
}

function applyThinkingLevelUI(level) {
  currentThinkingLevel = normalizeThinkingLevel(level);
  const activeProfile = activeSessionProfile();
  const maxLevel = thinkingMaxLevelForModel(activeProfile);
  const wire = thinkingWireForModel(activeProfile);
  const levelLabel = wire === 'model-decides' ? IexaI18n.t('think.auto')
    : wire === 'unsupported' ? IexaI18n.t('think.na')
      : IexaI18n.t(THINKING_LEVELS[currentThinkingLevel].labelKey);
  const maxIndex = THINKING_LEVEL_ORDER.indexOf(maxLevel);
  const currentIndex = THINKING_LEVEL_ORDER.indexOf(currentThinkingLevel);
  if (currentIndex > maxIndex) currentThinkingLevel = maxLevel;
  const btn = document.getElementById('thinkingLevelBtn');
  const label = document.getElementById('thinkingLevelLabel');
  const menu = document.getElementById('thinkingLevelMenu');
  if (label) label.textContent = levelLabel;
  if (btn) {
    btn.dataset.level = currentThinkingLevel;
    btn.title = IexaI18n.t('think.levelTitle', { level: IexaI18n.t(THINKING_LEVELS[currentThinkingLevel].labelKey) });
    btn.disabled = wire !== 'levels' || maxLevel === 'off';
  }
  if (menu) {
    const slider = document.getElementById('thinkingLevelSlider');
    const value = document.getElementById('thinkingSliderValue');
    const ticks = document.getElementById('thinkingSliderTicks');
    const track = document.getElementById('thinkingSliderTrack');
    const selected = THINKING_LEVEL_ORDER.indexOf(currentThinkingLevel);
    const note = document.getElementById('thinkingSliderNote');
    if (note) {
      const noteKey = wire === 'model-decides' ? 'think.noteAuto'
        : wire === 'unsupported' ? 'think.noteUnsupported'
          : /deepseek-v4/.test(String(activeProfile && activeProfile.model || '').toLowerCase()) ? 'think.noteV4'
            : '';
      note.textContent = noteKey ? IexaI18n.t(noteKey) : '';
      note.hidden = !noteKey;
    }
    if (slider) {
      slider.max = String(maxIndex); slider.value = String(selected); slider.disabled = maxIndex === 0 || wire !== 'levels';
      slider.setAttribute('aria-valuetext', IexaI18n.t(THINKING_LEVELS[currentThinkingLevel].labelKey));
    }
    if (track) {
      track.dataset.inert = String(wire !== 'levels');
      track.style.setProperty('--thinking-fill', wire === 'levels' && maxIndex ? `${selected / maxIndex * 100}%` : '0%');
    }
    if (value) {
      // The menu header names the same state as the chip: a inert control that
      // still reads "高" would look like a level the provider receives.
      value.textContent = levelLabel;
      const chevron = document.createElement('span'); chevron.setAttribute('aria-hidden', 'true'); chevron.textContent = ' ›'; value.appendChild(chevron);
    }
    if (ticks) {
      ticks.replaceChildren();
      for (let i = 0; i <= maxIndex; i++) { const dot = document.createElement('span'); dot.className = i <= selected ? 'is-filled' : ''; ticks.appendChild(dot); }
    }
    // The top step is a different material: a violet shimmer with travelling
    // sparks. Everything below it stays in the theme accent.
    // Only a real, transmitted level can sit at the top of the scale. An inert
    // control (model decides / no reasoning mode) keeps the plain material.
    const atMax = wire === 'levels' && maxIndex > 0 && selected === maxIndex;
    if (track) track.dataset.atMax = String(atMax);
    menu.dataset.atMax = String(atMax);
    if (btn) btn.dataset.atMax = String(atMax);
    if (maxIndex === 0) setThinkingMenuOpen(false);
  }
}

function setThinkingMenuOpen(open) {
  const btn = document.getElementById('thinkingLevelBtn'), menu = document.getElementById('thinkingLevelMenu');
  if (!btn || !menu) return;
  menu.style.display = open ? 'flex' : 'none';
  btn.classList.toggle('is-open', !!open); btn.setAttribute('aria-expanded', String(!!open));
  if (open) globalThis.IexaComposerMenu?.open('thinkingLevelMenu', 'thinkingLevelBtn');
}

async function setThinkingLevel(level, opts) {
  opts = opts || {};
  applyThinkingLevelUI(normalizeThinkingLevel(level));
  const next = currentThinkingLevel;
  try { localStorage.setItem('iexa-thinking-level', next); } catch { /* keep current UI usable */ }
  if (!opts.keepOpen) setThinkingMenuOpen(false);
  if (opts.skipSave) return;
  const revision = ++thinkingLevelSaveRevision;
  const feedback = document.getElementById('thinkingSliderFeedback');
  if (feedback) { feedback.hidden = true; feedback.textContent = ''; }
  // Serialize rapid commits; the saved value is the model-clamped selection.
  thinkingLevelSaveQueue = thinkingLevelSaveQueue.catch(() => {}).then(async () => {
    const response = await fetch(API_BASE + '/api/thinking-level', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ thinkingLevel: next }),
    });
    if (!response.ok) throw new Error(IexaI18n.t('model.saveFailed', { status: response.status }));
  });
  try { await thinkingLevelSaveQueue; }
  catch (error) {
    if (revision === thinkingLevelSaveRevision && feedback) { feedback.textContent = IexaI18n.t('model.levelSaveFailed'); feedback.hidden = false; }
    console.warn('save thinking level failed', error);
  }
}

function initThinkingLevelControl() {
  const btn = document.getElementById('thinkingLevelBtn'), menu = document.getElementById('thinkingLevelMenu'), wrap = document.getElementById('thinkingLevelWrap');
  if (!btn || !menu || !wrap) return;
  applyThinkingLevelUI(currentThinkingLevel);
  btn.addEventListener('click', event => {
    event.preventDefault(); event.stopPropagation();
    const open = menu.style.display === 'none' || !menu.style.display;
    setThinkingMenuOpen(open);
    if (open) document.getElementById('thinkingLevelSlider')?.focus({ preventScroll: true });
  });
  const slider = document.getElementById('thinkingLevelSlider');
  slider?.addEventListener('input', () => {
    const index = Math.max(0, Math.min(Number(slider.max), Number(slider.value)));
    applyThinkingLevelUI(THINKING_LEVEL_ORDER[index]);
  });
  slider?.addEventListener('change', () => setThinkingLevel(THINKING_LEVEL_ORDER[Number(slider.value)], { keepOpen: true }));
  document.getElementById('thinkingSliderReset')?.addEventListener('click', () => setThinkingLevel('medium', { keepOpen: true }));
  document.addEventListener('click', event => { if (!wrap.contains(event.target)) setThinkingMenuOpen(false); });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && menu.style.display !== 'none') { setThinkingMenuOpen(false); btn.focus({ preventScroll: true }); }
  });
}

// ---- Model Selector (chat bar, same popover pattern as thinking level) ----

function activeSessionProfile() {
  const session = sessionsCache.find((item) => item.id === visibleSessionId);
  if (session?.modelSelectionRequired) return null;
  const boundId = session?.modelBinding?.profileId;
  return modelSelectorProfiles.find((profile) => profile.id === boundId) || null;
}
function syncFastModeUI() {
  const button = document.getElementById('fastModeBtn');
  if (!button) return;
  const session = sessionsCache.find((item) => item.id === currentSessionId);
  const profile = activeSessionProfile();
  const supported = !!profile?.supportsFastMode;
  const enabled = supported && session?.fastModeEnabled === true;
  button.style.display = supported ? 'inline-flex' : 'none';
  button.classList.toggle('is-enabled', enabled);
  button.setAttribute('aria-pressed', String(enabled));
  button.title = enabled
    ? IexaI18n.t('model.fastOn')
    : IexaI18n.t('model.fastOff');
}
async function toggleFastMode() {
  const session = sessionsCache.find((item) => item.id === currentSessionId);
  const profile = activeSessionProfile();
  if (!session || !profile?.supportsFastMode) return;
  if (isProcessing) { addError(IexaI18n.t('model.fastBusy')); return; }
  const enabled = session.fastModeEnabled !== true;
  const response = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(currentSessionId)}/fast`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) { addError(data.error || IexaI18n.t('model.fastFailed')); return; }
  const index = sessionsCache.findIndex((item) => item.id === currentSessionId);
  if (index >= 0 && data.session) sessionsCache[index] = { ...sessionsCache[index], ...data.session };
  syncFastModeUI();
}

function setModelMenuOpen(open) {
  const btn = document.getElementById('modelSelector');
  const menu = document.getElementById('modelSelectorMenu');
  if (!btn || !menu) return;
  if (open) {
    modelSelectorProvider = '';
    modelSelectorAccount = '';
    modelSelectorAccountProfile = '';
    modelSelectorAccountPage = false;
    modelSelectorFeedback = null;
    modelSelectorSessionId = visibleSessionId;
    renderModelSelectorList();
  }
  menu.style.display = open ? 'flex' : 'none';
  btn.classList.toggle('is-open', open);
  btn.setAttribute('aria-expanded', String(open));
  if (open) {
    globalThis.IexaComposerMenu?.open('modelSelectorMenu', 'modelSelector');
    focusModelSelectorOption();
  }
}

function modelSelectorGroups() {
  const groups = new Map();
  for (const profile of modelSelectorProfiles) {
    const name = profile.providerName || profile.provider;
    const key = String(name).toLowerCase();
    if (!groups.has(key)) groups.set(key, { key, name, profiles: [] });
    groups.get(key).profiles.push(profile);
  }
  return [...groups.values()];
}

// Keep the established provider-name navigation. Routes inside that channel
// still need their own identity: a matching model id or label is not proof of
// the same upstream/protocol. Source ids and account ids are opaque metadata.
function modelSelectorRouteKey(profile, includeModel = true) {
  return JSON.stringify([
    String(profile.provider || '').toLowerCase(),
    String(profile.baseURL || '').trim(),
    profile.apiMode || (profile.provider === 'anthropic' ? 'anthropic_messages' : 'chat_completions'),
    profile.mixrouterProviderId || '',
    ...(includeModel ? [profile.model] : []),
  ]);
}

function modelSelectorRouteLabel(profile) {
  const mode = profile.apiMode || (profile.provider === 'anthropic' ? 'anthropic_messages' : 'chat_completions');
  const protocol = mode === 'responses' ? 'Responses' : mode === 'anthropic_messages' ? 'Messages' : 'Chat';
  let endpoint = IexaI18n.t('model.defaultEndpoint');
  if (profile.baseURL) {
    // Never reflect URL userinfo/query secrets in a menu description.
    try { const url = new URL(profile.baseURL); endpoint = url.host + url.pathname; }
    catch { endpoint = IexaI18n.t('model.customEndpoint'); }
  }
  return `${protocol} · ${endpoint}${profile.mixrouterProviderId ? ' · ' + profile.mixrouterProviderId : ''}`;
}

// GET /api/profiles exposes only masked keys. Never use that lossy display
// value as identity: two different credentials may have the same prefix/suffix.
function modelSelectorAccounts(group) {
  if (!group) return [];
  const accounts = new Map();
  const legacyGroups = new Map();
  for (const profile of group.profiles) {
    if (profile.accountId || profile.accountName || profile.mixrouterProviderId) continue;
    const route = modelSelectorRouteKey(profile, false);
    if (!legacyGroups.has(route)) legacyGroups.set(route, []);
    legacyGroups.get(route).push(profile);
  }
  for (const profile of group.profiles) {
    // Old single-account channels have one profile per model and route. Keep
    // that view until metadata arrives; ambiguous profiles remain isolated.
    const legacy = legacyGroups.get(modelSelectorRouteKey(profile, false)) || [];
    const ambiguousLegacy = new Set(legacy.map(item => item.model)).size !== legacy.length;
    const key = profile.accountId ? 'account:' + profile.accountId
      : 'legacy:' + (ambiguousLegacy || profile.accountName || profile.mixrouterProviderId ? profile.id : legacy[0].id);
    if (!accounts.has(key)) {
      accounts.set(key, {
        key,
        name: profile.accountName || IexaI18n.t('model.defaultAccount'),
        profiles: [],
      });
    }
    const account = accounts.get(key);
    if (profile.accountName) account.name = profile.accountName;
    account.profiles.push(profile);
  }
  const result = [...accounts.values()];
  for (const [index, account] of result.entries()) {
    if (result.length > 1 && !account.profiles.some(profile => profile.accountName)) {
      account.name = IexaI18n.t('model.numberedAccount', { count: index + 1 });
    }
  }
  return result;
}

function selectedModelSelectorAccount(accounts) {
  const active = activeSessionProfile();
  const selected = accounts.find(account => account.key === modelSelectorAccount)
    || accounts.find(account => account.profiles.some(profile => profile.id === modelSelectorAccountProfile))
    || accounts.find(account => account.profiles.some(profile => profile.id === active?.id))
    || accounts[0];
  modelSelectorAccount = selected?.key || '';
  modelSelectorAccountProfile = selected?.profiles[0]?.id || '';
  return selected;
}

function modelSelectorKeyMask(profile) {
  const key = String(profile?.apiKey || '');
  // Display only the server's mask format, never an unexpected raw credential.
  return key === '***' || /^.{8}\.\.\..{4}$/.test(key) ? key : key ? '••••' : '';
}

function modelSelectorFocus() {
  const list = document.getElementById('modelSelectorList');
  const focused = document.activeElement;
  return list?.contains(focused) ? { ...focused.dataset } : null;
}

function restoreModelSelectorFocus(focused) {
  if (!focused) return;
  const options = [...document.querySelectorAll('#modelSelectorList button:not(:disabled)')];
  const match = options.find(option => ['id', 'provider', 'account', 'accountProfile', 'action'].some(key => focused[key] && focused[key] === option.dataset[key]));
  (match || options.find(option => option.classList.contains('is-active')) || options[0])?.focus({ preventScroll: true });
}

function focusModelSelectorOption() {
  const list = document.getElementById('modelSelectorList');
  (list?.querySelector('.is-active:not(:disabled)') || list?.querySelector('button:not(:disabled)'))?.focus({ preventScroll: true });
}

function showModelSelectorProviders() {
  const previous = modelSelectorProvider;
  modelSelectorProvider = '';
  modelSelectorAccount = '';
  modelSelectorAccountProfile = '';
  modelSelectorAccountPage = false;
  modelSelectorFeedback = null;
  renderModelSelectorList();
  const options = document.querySelectorAll('#modelSelectorList button');
  ([...options].find(option => option.dataset.provider === previous) || options[0])?.focus({ preventScroll: true });
}

function showModelSelectorParent() {
  if (!modelSelectorAccountPage) { showModelSelectorProviders(); return; }
  modelSelectorAccountPage = false;
  modelSelectorFeedback = null;
  renderModelSelectorList();
  document.querySelector('#modelSelectorList [data-action="accounts"]')?.focus({ preventScroll: true });
}

function showModelSelectorAccounts() {
  modelSelectorAccountPage = true;
  modelSelectorFeedback = null;
  renderModelSelectorList();
  focusModelSelectorOption();
  // Only entering this explicit account page triggers the first sync; opening
  // the model picker and ordinary refreshes remain read-only.
  if (!modelSelectorSyncAttempted) void syncModelSelectorAccounts();
}

async function syncModelSelectorAccounts() {
  if (modelSelectorSyncBusy) return;
  modelSelectorSyncAttempted = true;
  modelSelectorSyncBusy = true;
  modelSelectorSyncFeedback = null;
  renderModelSelectorList();
  try {
    const response = await fetch(`${API_BASE}/api/profiles/sync-mixrouter-codex`, { method: 'POST' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok !== true) throw new Error(IexaI18n.t('model.syncAccountsFailed'));
    await refreshModelSelector();
    const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
    modelSelectorSyncFeedback = {
      text: IexaI18n.t('model.syncAccountsDone', { accounts: count(data.accounts), added: count(data.added), updated: count(data.updated) }),
    };
  } catch {
    modelSelectorSyncFeedback = { text: IexaI18n.t('model.syncAccountsFailed'), error: true };
  } finally {
    modelSelectorSyncBusy = false;
    renderModelSelectorList();
  }
}

async function selectModelSelectorAccount(key) {
  if (modelSelectorSelectionBusy) return;
  const group = modelSelectorGroups().find(item => item.key === modelSelectorProvider);
  const account = modelSelectorAccounts(group).find(item => item.key === key);
  if (!account) return;
  const active = activeSessionProfile();
  if (active && group.profiles.some(profile => profile.id === active.id) && isProcessing) {
    modelSelectorFeedback = { text: IexaI18n.t('model.accountBusy'), error: true };
    renderModelSelectorList();
    addError(modelSelectorFeedback.text);
    return;
  }
  if (!active || !group.profiles.some(profile => profile.id === active.id)) {
    // Merely browsing another channel must not rebind this conversation.
    modelSelectorAccount = key;
    modelSelectorAccountPage = false;
    modelSelectorFeedback = { text: IexaI18n.t('model.accountChooseModel') };
    renderModelSelectorList();
    focusModelSelectorOption();
    return;
  }
  const target = account.profiles.find(profile => profile.id === active.id)
    || account.profiles.find(profile => modelSelectorRouteKey(profile) === modelSelectorRouteKey(active));
  if (!target) {
    modelSelectorAccount = key;
    modelSelectorAccountPage = false;
    const message = account.profiles.some(profile => profile.model === active.model)
      ? 'model.accountMissingRoute' : 'model.accountMissingModel';
    modelSelectorFeedback = { text: IexaI18n.t(message, { model: active.model }), error: true };
    renderModelSelectorList();
    focusModelSelectorOption();
    return;
  }
  // Switching credentials is the same session-scoped model binding operation,
  // with an exact model match. No global active-profile mutation or rotation.
  await selectModelProfile(target.id, { accountSwitch: true });
}

function renderModelSelectorList() {
  const menu = document.getElementById('modelSelectorMenu');
  const list = document.getElementById('modelSelectorList');
  const heading = document.getElementById('modelSelectorHeading');
  const back = document.getElementById('modelSelectorBack');
  if (!menu || !list || !heading || !back) return;
  const focused = modelSelectorFocus();
  if (modelSelectorSessionId !== visibleSessionId) {
    modelSelectorSessionId = visibleSessionId;
    modelSelectorAccount = '';
    modelSelectorAccountProfile = '';
    modelSelectorFeedback = null;
  }
  const groups = modelSelectorGroups();
  const group = groups.find(item => item.key === modelSelectorProvider);
  if (!group) {
    modelSelectorProvider = '';
    modelSelectorAccount = '';
    modelSelectorAccountProfile = '';
    modelSelectorAccountPage = false;
  }
  const accounts = modelSelectorAccounts(group);
  const account = selectedModelSelectorAccount(accounts);
  const active = activeSessionProfile();
  menu.dataset.level = group ? modelSelectorAccountPage ? 'accounts' : 'models' : 'providers';
  heading.textContent = group ? group.name + (modelSelectorAccountPage ? ' · API Key' : '') : IexaI18n.t('model.providers');
  heading.removeAttribute('data-i18n');
  back.hidden = !group;
  const backKey = modelSelectorAccountPage ? 'model.backToModels' : 'model.backToProviders';
  back.title = IexaI18n.t(backKey);
  back.setAttribute('aria-label', IexaI18n.t(backKey));
  back.setAttribute('data-i18n-title', backKey);
  back.setAttribute('data-i18n-aria', backKey);
  list.setAttribute('role', 'menu');
  list.replaceChildren();
  if (group && modelSelectorAccountPage) {
    const note = document.createElement('p');
    note.className = 'model-selector-account-note';
    note.textContent = IexaI18n.t('model.accountSyncNote');
    list.appendChild(note);
    const sync = document.createElement('button');
    sync.type = 'button';
    sync.className = 'model-selector-option model-selector-account-sync';
    sync.dataset.action = 'sync-accounts';
    sync.setAttribute('role', 'menuitem');
    sync.setAttribute('aria-disabled', String(modelSelectorSyncBusy));
    sync.dataset.busy = String(modelSelectorSyncBusy);
    sync.textContent = IexaI18n.t(modelSelectorSyncBusy ? 'model.syncingAccounts' : 'model.syncAccounts');
    sync.addEventListener('click', event => { event.stopPropagation(); void syncModelSelectorAccounts(); });
    list.appendChild(sync);
    for (const item of accounts) {
      const option = document.createElement('button');
      const selected = item.key === account?.key;
      const mask = modelSelectorKeyMask(item.profiles[0]);
      option.type = 'button';
      option.className = 'model-selector-option model-selector-account' + (selected ? ' is-active' : '');
      option.dataset.account = item.key;
      option.dataset.accountProfile = item.profiles[0].id;
      option.setAttribute('role', 'menuitemradio');
      option.setAttribute('aria-checked', String(selected));
      option.innerHTML = `<span class="model-selector-option-main"><span class="model-selector-option-title">${escapeHtml(item.name)}</span>${mask ? `<span class="model-selector-option-desc">${escapeHtml(mask)}</span>` : ''}</span><span class="model-selector-option-check" aria-hidden="true"></span>`;
      option.addEventListener('click', event => { event.stopPropagation(); void selectModelSelectorAccount(item.key); });
      list.appendChild(option);
    }
  } else if (group) {
    const keyOption = document.createElement('button');
    keyOption.type = 'button';
    keyOption.className = 'model-selector-option model-selector-provider model-selector-account-entry';
    keyOption.dataset.action = 'accounts';
    keyOption.setAttribute('role', 'menuitem');
    keyOption.setAttribute('aria-haspopup', 'menu');
    keyOption.innerHTML = `<span class="model-selector-option-main"><span class="model-selector-option-title">API Key</span><span class="model-selector-option-desc">${escapeHtml(account?.name || '')}</span></span><svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#ui-chevron-right"/></svg>`;
    keyOption.addEventListener('click', event => { event.stopPropagation(); showModelSelectorAccounts(); });
    list.appendChild(keyOption);
    const models = new Map();
    for (const profile of account?.profiles || []) {
      const route = modelSelectorRouteKey(profile);
      if (!models.has(route) || profile.id === active?.id) models.set(route, profile);
    }
    const modelCounts = new Map();
    for (const profile of models.values()) modelCounts.set(profile.model, (modelCounts.get(profile.model) || 0) + 1);
    for (const profile of models.values()) {
      const option = document.createElement('button');
      option.type = 'button';
      option.className = 'model-selector-option' + (profile.id === active?.id ? ' is-active' : '');
      option.dataset.id = profile.id;
      option.setAttribute('role', 'menuitemradio');
      option.setAttribute('aria-checked', String(profile.id === active?.id));
      const routeLabel = modelCounts.get(profile.model) > 1 ? modelSelectorRouteLabel(profile) : '';
      option.title = profile.model + (routeLabel ? ' · ' + routeLabel : '');
      option.innerHTML = `<span class="model-selector-option-main"><span class="model-selector-option-title">${escapeHtml(profile.model)}</span>${routeLabel ? `<span class="model-selector-option-desc">${escapeHtml(routeLabel)}</span>` : ''}</span><span class="model-selector-option-check" aria-hidden="true"></span>`;
      option.addEventListener('click', event => { event.stopPropagation(); void selectModelProfile(profile.id); });
      list.appendChild(option);
    }
  } else {
    for (const provider of groups) {
      const option = document.createElement('button');
      const selected = provider.profiles.some(profile => profile.id === active?.id);
      option.type = 'button';
      option.className = 'model-selector-option model-selector-provider' + (selected ? ' is-active' : '');
      option.dataset.provider = provider.key;
      option.setAttribute('role', 'menuitem');
      option.setAttribute('aria-haspopup', 'menu');
      if (selected) option.setAttribute('aria-current', 'true');
      const count = new Set(provider.profiles.map(profile => modelSelectorRouteKey(profile))).size;
      option.innerHTML = `<span class="model-selector-option-main"><span class="model-selector-option-title">${escapeHtml(provider.name)}</span></span><span class="model-selector-count">${escapeHtml(IexaI18n.t('model.modelCount', { count }))}</span><svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#ui-chevron-right"/></svg>`;
      option.addEventListener('click', event => {
        event.stopPropagation();
        modelSelectorProvider = provider.key;
        modelSelectorAccount = '';
        modelSelectorAccountProfile = '';
        modelSelectorAccountPage = false;
        modelSelectorFeedback = null;
        renderModelSelectorList();
        focusModelSelectorOption();
      });
      list.appendChild(option);
    }
  }
  let feedback = document.getElementById('modelSelectorFeedback');
  if (!feedback) {
    feedback = document.createElement('p');
    feedback.id = 'modelSelectorFeedback';
    feedback.className = 'model-selector-feedback';
    feedback.setAttribute('role', 'status');
    feedback.setAttribute('aria-live', 'polite');
    list.after(feedback);
  }
  const message = modelSelectorFeedback || (modelSelectorAccountPage ? modelSelectorSyncFeedback : null);
  feedback.hidden = !message;
  feedback.textContent = message?.text || '';
  feedback.classList.toggle('is-error', !!message?.error);
  restoreModelSelectorFocus(focused);
  if (menu.style.display === 'flex') globalThis.IexaComposerMenu?.reposition();
}

async function selectModelProfile(id, options = {}) {
  if (modelSelectorSelectionBusy) return;
  const sessionId = visibleSessionId;
  const selectedSession = sessionsCache.find((session) => session.id === sessionId);
  const boundId = selectedSession?.modelSelectionRequired ? '' : selectedSession?.modelBinding?.profileId;
  if (!id || id === boundId || !sessionId || !selectedSession) {
    setModelMenuOpen(false);
    return;
  }
  const reportFailure = message => {
    if (visibleSessionId !== sessionId) return;
    modelSelectorFeedback = { text: message, error: true };
    renderModelSelectorList();
    addError(message);
  };
  if (isProcessing) {
    reportFailure(IexaI18n.t(options.accountSwitch ? 'model.accountBusy' : 'model.modelBusy'));
    return;
  }
  modelSelectorSelectionBusy = true;
  modelSelectorFeedback = null;
  if (typeof beginSessionMutation === 'function') beginSessionMutation();
  try {
    const response = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}/model`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: id }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.session || data.session.modelBinding?.profileId !== id) {
      reportFailure(options.accountSwitch && response.status === 409
        ? IexaI18n.t('model.accountBusy') : data.error || IexaI18n.t('model.modelFailed'));
      return;
    }
    const index = sessionsCache.findIndex((session) => session.id === sessionId);
    if (index >= 0) sessionsCache[index] = { ...sessionsCache[index], ...data.session };
    if (visibleSessionId !== sessionId) return;
    setModelMenuOpen(false);
    try { await refreshModelSelector(); }
    catch {
      // The binding was already confirmed; a later list refresh is not a
      // failed switch and must never invite an accidental retry of that write.
      if (visibleSessionId === sessionId) addError(IexaI18n.t('model.refreshFailed'));
    }
  } catch {
    reportFailure(IexaI18n.t('model.modelFailed'));
  } finally {
    modelSelectorSelectionBusy = false;
    if (typeof endSessionMutation === 'function') endSessionMutation();
  }
}

function paintModelSelector(data) {
  const btn = document.getElementById('modelSelector');
  const label = document.getElementById('modelSelectorLabel');
  const menu = document.getElementById('modelSelectorMenu');
  const list = document.getElementById('modelSelectorList') || menu;
  const hint = document.getElementById('modelBarHint');
  if (!btn || !label || !list) return;

  modelSelectorProfiles = data.profiles || [];
  btn.disabled = !modelSelectorProfiles.length;
  if (!modelSelectorProfiles.length) list.replaceChildren();
  const session = sessionsCache.find((item) => item.id === visibleSessionId);
  const binding = session?.modelBinding;
  const active = session?.modelSelectionRequired ? null :
    modelSelectorProfiles.find((profile) => profile.id === binding?.profileId);
  activeProfileId = data.activeProfileId || '';
  label.textContent = active ? active.accountName
    ? `${active.providerName || active.provider} · ${active.accountName} / ${active.model}`
    : active.name || (active.provider + '/' + active.model) : IexaI18n.t('model.choose');
  btn.title = active ? IexaI18n.t('model.sessionModel', { provider: active.provider, model: active.model }) : IexaI18n.t('model.choose');
  const routeName = active?.provider === 'anthropic' ? 'Messages' : active?.apiMode === 'responses' ? 'Responses' : 'Chat';
  hint.textContent = active ? IexaI18n.t('model.sessionMeta', { provider: active.provider, model: active.model, route: routeName }) : IexaI18n.t('model.choose');
  if (!modelSelectorProfiles.length) {
    label.textContent = IexaI18n.t('model.none');
    hint.textContent = IexaI18n.t('model.addInSettings');
  }
  syncFastModeUI();
  applyThinkingLevelUI(data.thinkingLevel || currentThinkingLevel);
  document.dispatchEvent(new Event('token-calculator-profile-change'));
  document.dispatchEvent(new CustomEvent('iexa:active-profile', { detail: { id: active?.id || '', provider: active?.provider || '' } }));

  renderModelSelectorList();
}

let modelRefreshRevision = 0;
async function refreshModelSelector() {
  const revision = ++modelRefreshRevision;
  if (profilesCache.length) paintModelSelector({ profiles: profilesCache, activeProfileId });
  const data = await fetchProfiles();
  if (revision !== modelRefreshRevision) return;
  paintModelSelector(data);
}

function initModelSelectorControl() {
  const btn = document.getElementById('modelSelector');
  const wrap = document.getElementById('modelSelectorWrap');
  if (!btn || !wrap) return;
  btn.addEventListener('click', () => setModelMenuOpen(btn.getAttribute('aria-expanded') !== 'true'));
  document.getElementById('modelSelectorBack')?.addEventListener('click', showModelSelectorParent);
  document.getElementById('modelSelectorMenu')?.addEventListener('keydown', event => {
    if ((event.key === 'ArrowLeft' || event.key === 'Escape') && modelSelectorProvider) {
      event.preventDefault(); event.stopPropagation();
      showModelSelectorParent();
      return;
    }
    const options = [...document.querySelectorAll('#modelSelectorList button:not(:disabled)')];
    const focused = document.activeElement;
    const index = options.indexOf(focused);
    if (event.key === 'ArrowRight' && (focused?.dataset.provider || focused?.dataset.action === 'accounts')) {
      event.preventDefault(); focused.click(); return;
    }
    if ((event.key === 'Enter' || event.key === ' ') && index >= 0) {
      event.preventDefault(); focused.click(); return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || !options.length) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
    options[next].focus({ preventScroll: true });
  });
  // The refresh action lives inside the dropdown so the bar keeps one control
  // per concern. The footer sits outside the scrolling list, so a rebuild of
  // the options cannot detach the button the user just pressed.
  const refresh = document.getElementById('modelSelectorRefresh');
  refresh?.addEventListener('click', async () => {
    if (refresh.dataset.busy === 'true') return;
    refresh.dataset.busy = 'true';
    try {
      await refreshModelSelector();
    } catch {
      modelSelectorFeedback = { text: IexaI18n.t('model.refreshFailed'), error: true };
      renderModelSelectorList();
    } finally {
      refresh.dataset.busy = 'false';
      if (refresh.isConnected && btn.getAttribute('aria-expanded') === 'true') refresh.focus({ preventScroll: true });
    }
  });
  document.addEventListener('click', (e) => {
    if (!wrap.contains(e.target)) setModelMenuOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && btn.getAttribute('aria-expanded') === 'true') {
      setModelMenuOpen(false);
      btn.focus({ preventScroll: true });
    }
  });
}

// A popover paints a rounded card, so the pixels inside its bounding box but
// outside the rounded corner are not part of its hit area and would reach the
// transcript behind the panel. Swallow pointer input for that sliver so a click
// on the panel's box can never act on what is underneath it.
function installPopoverHitGuard() {
  const POPOVERS = '.model-selector-menu, .thinking-level-menu, .context-compaction-menu, .permission-mode-menu, .files-context-menu, .text-context-menu, .slash-menu, .checkpoint-popover';
  const openPopoverAt = (x, y) => {
    for (const popover of document.querySelectorAll(POPOVERS)) {
      if (!popover.getClientRects().length) continue;
      if (getComputedStyle(popover).visibility === 'hidden') continue;
      const box = popover.getBoundingClientRect();
      if (x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) return popover;
    }
    return null;
  };
  const guard = (event) => {
    const popover = openPopoverAt(event.clientX, event.clientY);
    if (!popover || popover.contains(event.target)) return;
    // Swallow the event for the sliver. preventDefault also stops the derived
    // compatibility click, and stopImmediatePropagation keeps any other
    // document-level capture listener (menu closers, palette handlers) from
    // seeing a press that visually belongs to the panel.
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu']) {
    document.addEventListener(type, guard, true);
  }
}

// ---- Context compaction ceiling (auto / presets / custom) and trigger point ----
let currentContextCompactionLimit = null;
let currentContextCompactionThreshold = null;
const MIN_CONTEXT_COMPACTION_LIMIT = 128000;
const MAX_CONTEXT_COMPACTION_LIMIT = 10000000;
const DEFAULT_CONTEXT_COMPACTION_THRESHOLD = 80;

const CONTEXT_COMPACTION_OPTIONS = [
  { limit: null, label: IexaI18n.t('model.auto'), desc: IexaI18n.t('model.autoHint') },
  { limit: 128000, label: '128K', desc: IexaI18n.t('model.preset128') },
  { limit: 256000, label: '256K', desc: IexaI18n.t('model.preset256') },
  { limit: 384000, label: '384K', desc: IexaI18n.t('model.preset384') },
  { limit: 768000, label: '768K', desc: IexaI18n.t('model.preset768') },
  { limit: 1000000, label: '1M', desc: IexaI18n.t('model.preset1m') },
];

/** Any integer at or above 128K; the presets are shortcuts, not a whitelist. */
function normalizeContextCompactionLimit(value) {
  if (value === undefined || value === null || value === '' || value === 'auto' || value === '0') return null;
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric)) return null;
  if (numeric < MIN_CONTEXT_COMPACTION_LIMIT || numeric > MAX_CONTEXT_COMPACTION_LIMIT) return null;
  return numeric;
}

function normalizeContextCompactionThreshold(value) {
  if (value === undefined || value === null || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return null;
  const percent = numeric > 1 ? numeric : numeric * 100;
  if (percent < 50 || percent > 100) return null;
  return Math.round(percent);
}

function formatContextCompactionLabel(limit) {
  const normalized = normalizeContextCompactionLimit(limit);
  if (normalized === null) return IexaI18n.t('model.auto');
  const preset = CONTEXT_COMPACTION_OPTIONS.find((item) => item.limit === normalized);
  if (preset) return preset.label;
  // Custom windows read best as the same K/M shorthand the presets use.
  if (normalized >= 1000000) {
    const millions = normalized / 1000000;
    return (Number.isInteger(millions) ? String(millions) : millions.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')) + 'M';
  }
  const thousands = normalized / 1000;
  return (Number.isInteger(thousands) ? String(thousands) : thousands.toFixed(1)) + 'K';
}

function formatContextCompactionThreshold(percent) {
  return percent === null ? IexaI18n.t('model.default80') : `${percent}%`;
}

function applyContextCompactionThresholdUI(percent) {
  currentContextCompactionThreshold = percent;
  const input = document.getElementById('contextCompactionThresholdInput');
  const hint = document.getElementById('contextCompactionThresholdHint');
  const value = document.getElementById('ccThresholdValue');
  if (input) {
    if (document.activeElement !== input) input.value = percent === null ? '' : String(percent);
    input.removeAttribute('aria-invalid');
  }
  if (value) value.textContent = formatContextCompactionThreshold(percent);
  if (hint) {
    hint.textContent = percent === null ? IexaI18n.t('model.thresholdHint') : IexaI18n.t('model.thresholdActive', { percent });
    hint.dataset.tone = 'ok';
  }
  document.querySelectorAll('.cc-chip[data-threshold]').forEach((el) => {
    el.setAttribute('aria-selected', String(Number(el.dataset.threshold) === percent));
  });
}

function applyContextCompactionUI(limit) {
  currentContextCompactionLimit = normalizeContextCompactionLimit(limit);
  const btn = document.getElementById('contextCompactionBtn');
  const label = document.getElementById('contextCompactionLabel');
  const limitHint = document.getElementById('contextCompactionCustomHint');
  const limitValue = document.getElementById('ccLimitValue');
  const customInput = document.getElementById('contextCompactionCustomInput');
  const title = currentContextCompactionLimit
    ? IexaI18n.t('model.compactionPreset', { label: formatContextCompactionLabel(currentContextCompactionLimit), limit: formatTokenCount(currentContextCompactionLimit) })
    : IexaI18n.t('model.compactionAuto');
  if (btn) {
    btn.dataset.limit = currentContextCompactionLimit === null ? 'auto' : String(currentContextCompactionLimit);
    btn.title = title;
  }
  if (label) label.textContent = formatContextCompactionLabel(currentContextCompactionLimit);
  const isPreset = CONTEXT_COMPACTION_OPTIONS.some((item) => item.limit === currentContextCompactionLimit);
  if (customInput) {
    if (document.activeElement !== customInput && !isPreset && currentContextCompactionLimit !== null) {
      customInput.value = String(currentContextCompactionLimit);
    }
    customInput.removeAttribute('aria-invalid');
  }
  if (limitValue) {
    limitValue.textContent = currentContextCompactionLimit === null
      ? IexaI18n.t('model.byModelLimit')
      : `${formatContextCompactionLabel(currentContextCompactionLimit)} · ${formatTokenCount(currentContextCompactionLimit)}`;
  }
  if (limitHint) {
    limitHint.textContent = !isPreset && currentContextCompactionLimit !== null
      ? IexaI18n.t('model.customCapacity', { limit: formatTokenCount(currentContextCompactionLimit) })
      : IexaI18n.t('model.minCustom');
    limitHint.dataset.tone = 'ok';
  }
  const menu = document.getElementById('contextCompactionMenu');
  if (menu) {
    menu.querySelectorAll('.cc-chip[data-limit]').forEach((el) => {
      const custom = el.dataset.limit === 'custom';
      const selected = custom
        ? !isPreset && currentContextCompactionLimit !== null
        : (el.dataset.limit === 'auto' ? null : Number(el.dataset.limit)) === currentContextCompactionLimit;
      el.setAttribute('aria-selected', String(selected));
    });
  }
}

function setContextCompactionMenuOpen(open) {
  const btn = document.getElementById('contextCompactionBtn');
  const menu = document.getElementById('contextCompactionMenu');
  const wrap = document.getElementById('contextCompactionWrap');
  if (btn) {
    btn.classList.toggle('is-open', open);
    btn.setAttribute('aria-expanded', String(open));
  }
  // The sibling permission control shares z-index 50 and comes later in the DOM,
  // so it would paint over the open panel. Raise this wrapper only while open.
  if (wrap) wrap.classList.toggle('is-open', open);
  if (menu) menu.style.display = open ? 'block' : 'none';
  if (open) globalThis.IexaComposerMenu?.open('contextCompactionMenu', 'contextCompactionBtn');
  // Each open starts from the presets: the custom field is a disclosure, and
  // leaving it expanded with no chip marker reads as a broken panel.
  if (!open) {
    const custom = document.getElementById('contextCompactionCustom');
    if (custom) custom.hidden = true;
    const chip = document.querySelector('.cc-chip[data-limit="custom"]');
    if (chip) {
      chip.classList.remove('is-open');
      chip.setAttribute('aria-expanded', 'false');
    }
  }
}

/**
 * Persist one setting. The server rejects out-of-range values with a message, so
 * this surfaces the failure instead of pretending the change stuck.
 */
async function putContextCompaction(payload) {
  const response = await fetch(API_BASE + '/api/context-compaction', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || IexaI18n.t('model.contextSaveFailed'));
  return data;
}

async function setContextCompaction(limit) {
  const next = normalizeContextCompactionLimit(limit);
  try {
    const saved = await putContextCompaction({ contextCompactionLimit: next });
    applyContextCompactionUI(saved.contextCompactionLimit);
    setContextCompactionMenuOpen(false);
    flashSaved(document.getElementById('contextCompactionCustomConfirm'));
  } catch (e) {
    const hint = document.getElementById('contextCompactionCustomHint');
    if (hint) { hint.textContent = e.message || String(e); hint.dataset.tone = 'error'; }
    console.warn('save context compaction failed', e);
  }
}

async function setContextCompactionThreshold(percent) {
  const next = percent === null ? null : normalizeContextCompactionThreshold(percent);
  const hint = document.getElementById('contextCompactionThresholdHint');
  if (percent !== null && next === null) {
    if (hint) { hint.textContent = IexaI18n.t('model.percentRange'); hint.dataset.tone = 'error'; }
    return;
  }
  try {
    await putContextCompaction({ contextCompactionThreshold: next === null ? null : next / 100 });
    applyContextCompactionThresholdUI(next);
    applyLocalCompactionThreshold(next);
    flashSaved(document.getElementById('contextCompactionThresholdConfirm'));
  } catch (e) {
    if (hint) { hint.textContent = e.message || String(e); hint.dataset.tone = 'error'; }
    console.warn('save compaction threshold failed', e);
  }
}

/**
 * The ring prints the server's `compactThreshold`. Mirror the new ratio at once
 * so the tooltip and the mist react to the save instead of waiting for the next
 * context event.
 */
function applyLocalCompactionThreshold(percent) {
  const status = typeof latestContextStatus !== 'undefined' ? latestContextStatus : null;
  if (!status) return;
  const windowTokens = Number(status.contextWindow);
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) return;
  const ratio = percent === null ? DEFAULT_CONTEXT_COMPACTION_THRESHOLD / 100 : percent / 100;
  status.compactThreshold = Math.round(windowTokens * ratio);
  handleContextStatus(status);
}

/** Brief confirmation on the button that was pressed; nothing else to show. */
function flashSaved(button) {
  if (!button) return;
  if (!button.dataset.label) button.dataset.label = button.textContent;
  button.textContent = IexaI18n.t('model.saved');
  button.dataset.saved = 'true';
  clearTimeout(button._savedTimer);
  button._savedTimer = setTimeout(() => {
    button.textContent = button.dataset.label || IexaI18n.t('model.apply');
    delete button.dataset.saved;
  }, 1200);
}

/** Hydrate both settings from the server (authoritative over any cached value). */
async function loadContextCompactionSettings() {
  try {
    const response = await fetch(API_BASE + '/api/context-compaction');
    if (!response.ok) return;
    const data = await response.json();
    applyContextCompactionUI(normalizeContextCompactionLimit(data.contextCompactionLimit));
    applyContextCompactionThresholdUI(normalizeContextCompactionThreshold(data.contextCompactionThreshold));
  } catch (error) {
    console.warn('load context compaction failed', error);
  }
}

function initContextCompactionControl() {
  const btn = document.getElementById('contextCompactionBtn');
  const menu = document.getElementById('contextCompactionMenu');
  const wrap = document.getElementById('contextCompactionWrap');
  if (!btn || !menu || !wrap) return;

  applyContextCompactionUI(currentContextCompactionLimit);
  applyContextCompactionThresholdUI(currentContextCompactionThreshold);
  void loadContextCompactionSettings();

  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const open = menu.style.display === 'none' || !menu.style.display;
    setContextCompactionMenuOpen(open);
  });

  menu.querySelectorAll('.cc-chip[data-limit]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      // The custom chip is a disclosure, not a value: it reveals the input and
      // leaves the current ceiling untouched until the user applies a number.
      if (el.dataset.limit === 'custom') {
        const custom = document.getElementById('contextCompactionCustom');
        if (custom) {
          // Second click collapses the disclosure instead of leaving an orphan
          // field under a chip that looks pressed.
          const opening = custom.hidden;
          custom.hidden = !opening;
          menu.querySelectorAll('.cc-chip[data-limit="custom"]').forEach((chip) => {
            chip.classList.toggle('is-open', opening);
            chip.setAttribute('aria-expanded', String(opening));
          });
          if (opening) {
            const input = document.getElementById('contextCompactionCustomInput');
            input?.focus();
            input?.select();
          }
        }
        return;
      }
      void setContextCompaction(el.dataset.limit);
    });
  });

  const customInput = document.getElementById('contextCompactionCustomInput');
  const customConfirm = document.getElementById('contextCompactionCustomConfirm');
  const commitCustom = () => {
    const raw = Number(customInput?.value);
    const hint = document.getElementById('contextCompactionCustomHint');
    if (!Number.isSafeInteger(raw) || raw < MIN_CONTEXT_COMPACTION_LIMIT || raw > MAX_CONTEXT_COMPACTION_LIMIT) {
      if (hint) { hint.textContent = IexaI18n.t('model.limitRange'); hint.dataset.tone = 'error'; }
      customInput?.focus();
      return;
    }
    void setContextCompaction(raw);
  };
  customConfirm?.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); commitCustom(); });
  customInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); commitCustom(); }
  });

  menu.querySelectorAll('.cc-chip[data-threshold]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      void setContextCompactionThreshold(Number(el.dataset.threshold));
    });
  });

  menu.querySelectorAll('.cc-step').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const input = document.getElementById(el.dataset.step || '');
      if (!input) return;
      const delta = Number(el.dataset.delta) || 1;
      const direction = Number(el.dataset.dir) || 1;
      const min = Number(input.min);
      const max = Number(input.max);
      const typed = Number(input.value);
      // An empty field steps from the placeholder, so the first click lands on a
      // sensible number instead of jumping to the minimum.
      const base = input.value !== '' && Number.isFinite(typed)
        ? typed
        : (Number(input.placeholder) || (Number.isFinite(min) ? min : 0));
      const next = Math.min(Number.isFinite(max) ? max : Number.MAX_SAFE_INTEGER,
        Math.max(Number.isFinite(min) ? min : 0, base + delta * direction));
      input.value = String(next);
      input.removeAttribute('aria-invalid');
      input.focus({ preventScroll: true });
    });
  });

  const thresholdInput = document.getElementById('contextCompactionThresholdInput');
  const thresholdConfirm = document.getElementById('contextCompactionThresholdConfirm');
  const commitThreshold = () => {
    const raw = Number(thresholdInput?.value);
    const hint = document.getElementById('contextCompactionThresholdHint');
    if (!Number.isFinite(raw) || raw < 50 || raw > 100) {
      if (hint) { hint.textContent = IexaI18n.t('model.percentRange'); hint.dataset.tone = 'error'; }
      thresholdInput?.focus();
      return;
    }
    void setContextCompactionThreshold(raw);
  };
  thresholdConfirm?.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); commitThreshold(); });
  thresholdInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); commitThreshold(); }
  });

  document.addEventListener('click', (e) => {
    if (!wrap.contains(e.target)) setContextCompactionMenuOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') setContextCompactionMenuOpen(false);
  });
}

// ---- Profile List (settings) ----
async function loadVisionProfileSetting() {
  const select = document.getElementById('visionProfileSelect');
  if (!select) return;
  try {
    const response = await fetch(`${API_BASE}/api/vision-profile`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || IexaI18n.t('model.visionLoadFailed'));
    select.innerHTML = IexaI18n.t('model.visionNone') + (data.profiles || []).map((profile) => `<option value="${escapeHtml(profile.id)}">${escapeHtml(profile.name)} · ${escapeHtml(profile.model)}</option>`).join('');
    select.value = data.visionProfileId || '';
  } catch (error) { console.error('Failed to load vision profile:', error); }
}

async function saveVisionProfileSetting() {
  const select = document.getElementById('visionProfileSelect');
  if (!select) return;
  try {
    const response = await fetch(`${API_BASE}/api/vision-profile`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ visionProfileId: select.value }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || IexaI18n.t('model.visionSaveFailed'));
  } catch (error) { addError(IexaI18n.t('model.visionSaveFailedDetail') + (error.message || error)); }
}

async function loadSettings() {
  await Promise.all([renderProfileList(), loadVisionProfileSetting()]);
}

async function renderProfileList() {
  const list = document.getElementById('profileList');
  const data = await fetchProfiles();

  if (data.profiles.length === 0) {
    list.innerHTML = IexaI18n.t('model.empty');
    return;
  }

  list.innerHTML = data.profiles.map(p => `
    <div class="profile-card ${p.id === data.activeProfileId ? 'active' : ''}" data-ui-action="activateProfile" data-ui-arg="${escapeHtml(p.id)}">
      <span class="profile-avatar" aria-hidden="true">${IexaProviderLogos.markup(p.provider, p)}</span>
      <div class="profile-card-info">
        <div class="profile-card-title">
          <span class="profile-card-name">${escapeHtml(p.name)}</span>
          ${p.id === data.activeProfileId ? IexaI18n.t('model.current') : ''}
        </div>
        <div class="profile-card-detail"><span class="profile-model">${escapeHtml(p.model)}</span></div>
        ${p.baseURL ? `<div class="profile-card-url">${escapeHtml(p.baseURL)}</div>` : ''}
      </div>
      <span class="profile-provider-chip">${escapeHtml(p.provider)}</span>
      <div class="profile-card-actions" data-ui-action="stop">
        <button data-ui-action="editProfile" data-ui-arg="${escapeHtml(p.id)}" title="${IexaI18n.t('model.edit')}" aria-label="${IexaI18n.t('model.edit')}">${uiIcon('edit')}</button>
        <button class="danger" data-ui-action="deleteProfile" data-ui-arg="${escapeHtml(p.id)}" title="${IexaI18n.t('model.delete')}" aria-label="${IexaI18n.t('model.delete')}">${uiIcon('trash')}</button>
      </div>
    </div>
  `).join('');
}

async function activateProfile(id) {
  await fetch(`${API_BASE}/api/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ activeProfileId: id }),
  });
  activeProfileId = id;
  renderProfileList();
  loadVisionProfileSetting();
  refreshModelSelector();
}

async function deleteProfile(id) {
  if (!(await window.IexaDialogs.confirm(IexaI18n.t('model.deleteConfirm')))) return;
  await fetch(`${API_BASE}/api/profiles/${id}`, { method: 'DELETE' });
  renderProfileList();
  loadVisionProfileSetting();
  refreshModelSelector();
}

// ---- Profile Editor ----
function showProfileEditor(profile) {
  const overlay = document.getElementById('profileEditorOverlay');
  overlay._profileMetadata = profile ? { provider: profile.provider, model: profile.model,
    contextWindow: profile.contextWindow, maxOutputTokens: profile.maxOutputTokens,
    contextCompactionLimit: profile.contextCompactionLimit } : null;
  document.getElementById('profileEditorTitle').textContent = profile ? IexaI18n.t('model.editTitle') : IexaI18n.t('model.addTitle');
  document.getElementById('profileEditorId').value = profile ? profile.id : '';
  document.getElementById('profileEditorName').value = profile ? profile.name : '';
  document.getElementById('profileEditorProvider').value = profile ? profile.provider : 'anthropic';
  document.getElementById('profileEditorModel').value = profile ? profile.model : '';
  document.getElementById('profileEditorVisionCapability').value = ['native', 'text'].includes(profile?.visionCapability) ? profile.visionCapability : 'auto';
  const rates = profile?.tokenPrice || {};
  document.getElementById('profileEditorPriceInput').value = rates.input ?? '';
  document.getElementById('profileEditorPriceOutput').value = rates.output ?? '';
  document.getElementById('profileEditorPriceCacheRead').value = rates.cacheRead ?? '';
  document.getElementById('profileEditorPriceCacheCreation').value = rates.cacheCreation ?? '';
  document.getElementById('profileEditorApiKey').value = '';
  document.getElementById('profileEditorApiKey').placeholder = profile ? IexaI18n.t('model.keyPlaceholder') : 'sk-...';
  document.getElementById('profileEditorBaseURL').value = profile ? (profile.baseURL || '') : '';
  document.getElementById('profileEditorUserAgent').value = profile?.userAgent || '';
  document.getElementById('profileEditorFastMode').checked = !!(profile && profile.fastModeSupported);
  document.getElementById('profileEditorApiMode').value = profile?.apiMode === 'responses' ? 'responses' : 'chat_completions';
  document.getElementById('profileEditorModelSelect').style.display = 'none';
  document.getElementById('profileEditorModelSelect').innerHTML = '';
  document.getElementById('fetchModelsHint').textContent = '';
  overlay.style.display = 'flex';
  updateEditorPlaceholders();
}

function hideProfileEditor() {
  document.getElementById('profileEditorOverlay').style.display = 'none';
}

function editProfile(id) {
  const p = profilesCache.find(p => p.id === id);
  if (p) showProfileEditor(p);
}

function updateEditorPlaceholders() {
  const prov = document.getElementById('profileEditorProvider').value;
  const m = document.getElementById('profileEditorModel');
  const b = document.getElementById('profileEditorBaseURL');
  if (!m.value) m.placeholder = MODEL_PLACEHOLDERS[prov] || '';
  b.placeholder = BASE_URL_HINTS[prov] || '';
  const apiMode = document.getElementById('profileEditorApiMode');
  const isAnthropic = prov === 'anthropic';
  for (const option of apiMode.options) {
    const isNative = option.value === 'anthropic_messages';
    option.hidden = isAnthropic !== isNative;
    option.disabled = isAnthropic !== isNative;
  }
  if (isAnthropic) apiMode.value = 'anthropic_messages';
  else if (apiMode.value === 'anthropic_messages') apiMode.value = 'chat_completions';
  document.getElementById('profileEditorApiModeHint').textContent = isAnthropic
    ? IexaI18n.t('model.apiModeAnthropic')
    : IexaI18n.t('model.apiModeResponses');
}

function formatContextTokensForDisplay(tokens) {
  if (!tokens || tokens < 1000) return String(tokens);
  return (tokens / 1000).toFixed(tokens >= 100000 ? 0 : 1).replace(/\.0$/, '') + 'K';
}

async function fetchModels() {
  let baseURL = document.getElementById('profileEditorBaseURL').value.trim();
  const apiKey = document.getElementById('profileEditorApiKey').value.trim();
  const profileId = document.getElementById('profileEditorId').value;
  const btn = document.getElementById('fetchModelsBtn');
  const hint = document.getElementById('fetchModelsHint');
  const select = document.getElementById('profileEditorModelSelect');

  if (!baseURL) {
    const prov = document.getElementById('profileEditorProvider').value;
    baseURL = BASE_URL_HINTS[prov] || '';
  }
  if (!baseURL) {
    hint.textContent = IexaI18n.t('model.needBaseUrl');
    return;
  }
  if (!apiKey && !profileId) {
    hint.textContent = IexaI18n.t('model.needApiKey');
    return;
  }

  hint.textContent = IexaI18n.t('model.fetching');
  btn.disabled = true;
  select.style.display = 'none';
  select.innerHTML = '';
  try {
    const resp = await fetch(`${API_BASE}/api/profiles/fetch-models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseURL, apiKey, profileId, provider: document.getElementById('profileEditorProvider').value, userAgent: document.getElementById('profileEditorUserAgent').value }),
    });
    const data = await resp.json();
    if (!resp.ok) {
      hint.textContent = data.error || IexaI18n.t('model.fetchFailed');
      return;
    }
    // Models can be strings or objects { id, contextWindow?, maxOutputTokens? }
    const modelList = data.models.map(m => {
      if (typeof m === 'string') return { id: m };
      return { id: m.id, contextWindow: m.contextWindow, maxOutputTokens: m.maxOutputTokens };
    });
    select.innerHTML = IexaI18n.t('model.chooseModel') +
      modelList.map(m => {
        const label = m.contextWindow ? m.id + '  (' + formatContextTokensForDisplay(m.contextWindow) + ')' : m.id;
        const contextWindow = m.contextWindow || '';
        return `<option value="${escapeHtml(m.id)}" data-context-window="${escapeHtml(String(contextWindow))}" data-max-output-tokens="${escapeHtml(String(m.maxOutputTokens || ''))}">${escapeHtml(label)}</option>`;
      }).join('');
    select.style.display = 'block';
    hint.textContent = IexaI18n.t('model.found', { count: modelList.length });
  } catch (err) {
    hint.textContent = IexaI18n.t('model.fetchFailedDetail') + err.message;
  } finally {
    btn.disabled = false;
  }
}

async function saveProfile() {
  const id = document.getElementById('profileEditorId').value;
  // The ID stays in value; metadata is kept separately to avoid invalid HTML characters.
  const modelSelect = document.getElementById('profileEditorModelSelect');
  let profileModel = document.getElementById('profileEditorModel').value.trim();
  let contextWindow = undefined;
  let maxOutputTokens;
  const prior = document.getElementById('profileEditorOverlay')._profileMetadata;
  const sameModel = prior && prior.model === profileModel && prior.provider === document.getElementById('profileEditorProvider').value;
  if (sameModel) { contextWindow = prior.contextWindow; maxOutputTokens = prior.maxOutputTokens; }
  if (modelSelect && modelSelect.value && profileModel === modelSelect.value) {
    const selectedOption = modelSelect.selectedOptions[0];
    const cw = Number(selectedOption?.dataset.contextWindow);
    if (Number.isFinite(cw) && cw > 0) contextWindow = cw;
    const outputLimit = Number(selectedOption?.dataset.maxOutputTokens);
    if (Number.isFinite(outputLimit) && outputLimit > 0) maxOutputTokens = outputLimit;
  }
  const profile = {
    id: id || undefined,
    name: document.getElementById('profileEditorName').value.trim(),
    provider: document.getElementById('profileEditorProvider').value,
    model: profileModel,
    visionCapability: document.getElementById('profileEditorVisionCapability').value,
    tokenPrice: (() => {
      const input = document.getElementById('profileEditorPriceInput').value.trim();
      const output = document.getElementById('profileEditorPriceOutput').value.trim();
      if (!input && !output) return null;
      return {
        input,
        output,
        cacheRead: document.getElementById('profileEditorPriceCacheRead').value.trim(),
        cacheCreation: document.getElementById('profileEditorPriceCacheCreation').value.trim(),
      };
    })(),
    apiKey: document.getElementById('profileEditorApiKey').value.trim(),
    baseURL: document.getElementById('profileEditorBaseURL').value.trim(),
    userAgent: document.getElementById('profileEditorUserAgent').value,
    contextWindow: contextWindow,
    maxOutputTokens,
    contextCompactionLimit: sameModel ? prior.contextCompactionLimit : undefined,
    fastModeSupported: !!document.getElementById('profileEditorFastMode').checked,
    apiMode: document.getElementById('profileEditorProvider').value === 'anthropic' ? 'anthropic_messages'
      : document.getElementById('profileEditorApiMode').value === 'responses' ? 'responses' : 'chat_completions',
  };

  if (!profile.name) profile.name = profile.model || IexaI18n.t('model.untitled');
  if (!profile.model) { (await window.IexaDialogs.alert(IexaI18n.t('model.needModelId'))); return; }

  const response = await fetch(`${API_BASE}/api/profiles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(profile),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    await window.IexaDialogs.alert(error.error || IexaI18n.t('model.saveProfileFailed'));
    return;
  }
  hideProfileEditor();
  renderProfileList();
  loadVisionProfileSetting();
  refreshModelSelector();
}

// Every listener this module owns is installed from here, never at load time.
// The script is evaluated before app.js, so a top-level call could reach a
// binding that app.js has not initialised yet (temporal dead zone).
function initModelProfilesModule() {
  initModelSelectorControl();
  installPopoverHitGuard();
  const fastModeBtn = document.getElementById('fastModeBtn');
  if (fastModeBtn) fastModeBtn.addEventListener('click', () => toggleFastMode().catch((error) => addError(error?.message || String(error))));
  initThinkingLevelControl();
  initContextCompactionControl();
  // Provider change → update model placeholder
  document.getElementById('profileEditorProvider')?.addEventListener('change', updateEditorPlaceholders);
}
