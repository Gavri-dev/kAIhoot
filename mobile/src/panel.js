/* ================================================================
 * kAIhoot Mobile - in-page control panel (mobile-first, compact)
 * Floating button opens a bottom sheet: live Q/A, a big "Answer now",
 * the everyday toggles, and setup (pin options, API key + models) in
 * collapsibles. Sized so the closed view fills the screen with no scroll.
 * Top frame only. Talks to the content world via KA.*.
 * ================================================================ */
(function initPanel() {
  if (window.top !== window.self) return;            // top frame only
  if (window.__kAIhootPanelLoaded) return;
  window.__kAIhootPanelLoaded = true;

  const MODELS = ['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.2-astra'];
  const VISION = ['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.2-astra'];
  const d = KA.defaults;
  const LOGO = (typeof KA_LOGO !== 'undefined') ? KA_LOGO : '';   // data URI, injected by the build

  const css = `
  .ka-root, .ka-root *{box-sizing:border-box;-webkit-tap-highlight-color:transparent;}
  #ka-fab{position:fixed;right:16px;bottom:calc(18px + env(safe-area-inset-bottom));z-index:2147483646;
    width:58px;height:58px;border-radius:50%;background:#0f3d2e center/cover no-repeat;border:2px solid rgba(255,255,255,.14);
    box-shadow:0 8px 22px rgba(0,0,0,.45);cursor:pointer;padding:0;transition:transform .15s;touch-action:manipulation;}
  #ka-fab:active{transform:scale(.92);}
  #ka-fab .dot{position:absolute;top:-5px;right:3px;width:13px;height:13px;border-radius:50%;background:#6b7280;border:2px solid #0d1117;}
  #ka-fab.ready .dot{background:#34d399;}
  #ka-fab.busy .dot{background:#fbbf24;animation:ka-pulse 1s infinite;}
  @keyframes ka-pulse{0%,100%{opacity:1}50%{opacity:.35}}

  #ka-backdrop{position:fixed;inset:0;z-index:2147483645;background:rgba(0,0,0,.55);opacity:0;pointer-events:none;
    transition:opacity .25s;backdrop-filter:blur(2px);}
  #ka-backdrop.open{opacity:1;pointer-events:auto;}

  #ka-sheet{position:fixed;left:0;right:0;bottom:0;z-index:2147483647;max-height:80vh;max-height:80dvh;display:flex;flex-direction:column;
    background:#111317;color:#e9edf2;border-top-left-radius:20px;border-top-right-radius:20px;overscroll-behavior:contain;
    box-shadow:0 -12px 40px rgba(0,0,0,.6);font-family:"Segoe UI",system-ui,-apple-system,sans-serif;
    transform:translateY(110%);transition:transform .28s cubic-bezier(.22,1,.36,1);padding-bottom:env(safe-area-inset-bottom);}
  #ka-sheet.open{transform:translateY(0);}
  #ka-sheet.dragging{transition:none;}

  .ka-grab{flex:0 0 auto;padding:7px 0 2px;display:flex;justify-content:center;cursor:grab;touch-action:none;}
  .ka-grab::before{content:'';width:38px;height:4px;border-radius:999px;background:#3a3f47;}
  .ka-top{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;padding:2px 15px 7px;}
  .ka-brand{display:flex;align-items:center;gap:8px;}
  .ka-mark{width:26px;height:26px;border-radius:7px;object-fit:cover;flex:0 0 auto;}
  .ka-logo{font-size:19px;font-weight:800;background:linear-gradient(135deg,#34d399,#6ee7b7);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;}
  .ka-ver{font-size:11px;color:#8b93a0;font-weight:500;}
  .ka-right{display:flex;align-items:center;gap:8px;}
  .ka-pill{font-size:12px;font-weight:600;padding:4px 10px;border-radius:999px;border:1px solid rgba(255,255,255,.1);background:rgba(255,255,255,.04);color:#9aa2af;white-space:nowrap;}
  .ka-pill.ok{background:rgba(16,185,129,.15);border-color:rgba(16,185,129,.35);color:#6ee7b7;}
  .ka-pill.busy{background:rgba(251,191,36,.14);border-color:rgba(251,191,36,.35);color:#fcd34d;}
  .ka-pill.bad{background:rgba(239,68,68,.14);border-color:rgba(239,68,68,.35);color:#fca5a5;}
  .ka-x{background:none;border:none;color:#9aa2af;font-size:26px;line-height:1;padding:0 2px;cursor:pointer;}

  .ka-body{flex:1 1 auto;min-height:0;overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;padding:0 14px 12px;}

  .ka-live{background:linear-gradient(180deg,rgba(16,185,129,.09),rgba(16,185,129,.03));border:1px solid rgba(16,185,129,.18);
    border-radius:14px;padding:11px 13px;margin-bottom:11px;}
  .ka-live .lab{font-size:10px;font-weight:800;letter-spacing:1px;color:#6ee7b7;opacity:.85;}
  .ka-live .q{font-size:14px;line-height:1.3;color:#dfe5ec;margin:3px 0 7px;word-break:break-word;}
  .ka-live .a{font-size:19px;line-height:1.2;font-weight:800;color:#34d399;word-break:break-word;}
  .ka-live.idle .a{color:#6b7280;font-weight:600;font-size:14px;}

  .ka-now{width:100%;padding:13px;border-radius:12px;border:none;cursor:pointer;font-size:16px;font-weight:800;color:#fff;
    background:linear-gradient(135deg,#059669,#34d399);box-shadow:0 5px 14px rgba(16,185,129,.3);touch-action:manipulation;}
  .ka-now:active{transform:scale(.98);}

  .ka-sec{font-size:11.5px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;color:#aab2bf;margin:13px 2px 2px;}
  .ka-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 2px;border-top:1px solid rgba(255,255,255,.07);font-size:15px;font-weight:600;min-height:46px;}
  .ka-row:first-of-type{border-top:none;}
  .ka-row .sub{display:block;font-size:12px;font-weight:400;color:#8b93a0;margin-top:1px;}

  .ka-sw{position:relative;width:48px;height:28px;flex:0 0 auto;}
  .ka-sw input{opacity:0;width:0;height:0;position:absolute;}
  .ka-trk{position:absolute;inset:0;border-radius:999px;background:#2b2f36;transition:background .2s;}
  .ka-trk::after{content:'';position:absolute;left:3px;top:3px;width:22px;height:22px;border-radius:50%;background:#868d99;transition:transform .2s,background .2s;}
  .ka-sw input:checked + .ka-trk{background:rgba(16,185,129,.32);}
  .ka-sw input:checked + .ka-trk::after{transform:translateX(20px);background:#10b981;}

  .ka-delay{padding:10px 2px;border-top:1px solid rgba(255,255,255,.07);}
  .ka-delay .hd{display:flex;align-items:center;justify-content:space-between;font-size:15px;font-weight:600;margin-bottom:7px;}
  .ka-delay .val{font-weight:800;color:#34d399;}
  .ka-delay input[type=range]{width:100%;accent-color:#10b981;height:26px;}

  .ka-acc{border-top:1px solid rgba(255,255,255,.07);}
  .ka-acc > .hdr{display:flex;align-items:center;justify-content:space-between;padding:12px 2px;font-size:14.5px;font-weight:700;color:#cdd3db;cursor:pointer;}
  .ka-acc > .hdr .chev{color:#8b93a0;transition:transform .2s;font-size:12px;}
  .ka-acc.open > .hdr .chev{transform:rotate(90deg);}
  .ka-acc > .inner{display:none;padding:0 2px 8px;}
  .ka-acc.open > .inner{display:block;}

  .ka-lbl{display:block;font-size:11.5px;letter-spacing:.4px;text-transform:uppercase;color:#9aa2af;margin:10px 0 5px;}
  .ka-inp,.ka-sel{width:100%;padding:12px 12px;border-radius:11px;border:1px solid #2b2f36;background:#191c21;color:#e9edf2;font-size:15px;}
  .ka-inp:focus,.ka-sel:focus{outline:none;border-color:#10b981;box-shadow:0 0 0 2px rgba(16,185,129,.18);}
  .ka-two{display:flex;gap:10px;}.ka-two > div{flex:1;min-width:0;}
  .ka-btns{display:flex;gap:10px;margin-top:12px;}
  .ka-btn{flex:1;padding:12px;border-radius:11px;font-size:15px;font-weight:700;border:none;cursor:pointer;touch-action:manipulation;}
  .ka-save{background:#10b981;color:#fff;}.ka-save:active{background:#059669;}
  .ka-clear{background:transparent;color:#c2c8d0;border:1px solid #333942;}
  .ka-note{font-size:12px;color:#8b93a0;line-height:1.45;margin-top:10px;}
  .ka-update{display:block;margin:0 0 11px;padding:10px 12px;border-radius:12px;background:rgba(16,185,129,.14);border:1px solid rgba(16,185,129,.4);color:#6ee7b7;font-size:13px;font-weight:700;text-decoration:none;}
  .ka-updrow{display:flex;align-items:center;gap:10px;padding:12px 2px 2px;flex-wrap:wrap;}
  .ka-updbtn{background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12);color:#cdd3db;font-size:13px;font-weight:600;cursor:pointer;padding:8px 14px;border-radius:999px;touch-action:manipulation;}
  .ka-updbtn:active{background:rgba(255,255,255,.12);}
  .ka-updstatus{font-size:13px;font-weight:700;}
  .ka-updstatus.ok{color:#34d399;}
  .ka-updstatus.stale{color:#f87171;}
  .ka-updstatus.checking{color:#8b93a0;font-weight:500;}
  `;
  const style = document.createElement('style');
  style.textContent = css;

  const el = (tag, cls) => { const n = document.createElement(tag); if (cls) n.className = cls; return n; };
  const row = (id, label, sub) =>
    `<div class="ka-row"><span>${label}${sub ? `<span class="sub">${sub}</span>` : ''}</span>
      <label class="ka-sw"><input type="checkbox" id="${id}" aria-label="${label}"><span class="ka-trk"></span></label></div>`;
  const opts = (arr, sel) => arr.map(m => `<option value="${m}"${m === sel ? ' selected' : ''}>${m}</option>`).join('');

  const fab = el('button', 'ka-root'); fab.id = 'ka-fab';
  fab.innerHTML = '<span class="dot"></span>';
  if (LOGO) fab.style.backgroundImage = 'url("' + LOGO + '")';
  fab.setAttribute('aria-label', 'Open kAIhoot');

  const backdrop = el('div', 'ka-root'); backdrop.id = 'ka-backdrop';

  const sheet = el('div', 'ka-root'); sheet.id = 'ka-sheet';
  sheet.innerHTML = `
    <div class="ka-grab" id="ka-grab"></div>
    <div class="ka-top">
      <div class="ka-brand"><img class="ka-mark" id="ka-mark" alt=""><span class="ka-logo">kAIhoot</span><span class="ka-ver">${KA.version}</span></div>
      <div class="ka-right"><span class="ka-pill" id="ka-status">No key</span><button class="ka-x" id="ka-x" aria-label="Close">&times;</button></div>
    </div>
    <div class="ka-body">
      <a class="ka-update" id="ka-update" href="#" target="_blank" rel="noopener" style="display:none"></a>
      <div class="ka-live idle" id="ka-live">
        <div class="lab">LIVE</div>
        <div class="q" id="ka-q">Join a game - answers show up here.</div>
        <div class="a" id="ka-a">Waiting</div>
      </div>
      <button class="ka-now" id="ka-now">Answer now</button>

      <div class="ka-sec">Controls</div>
      ${row('ka-highlight', 'Highlight answers')}
      ${row('ka-autoclick', 'Auto-answer')}
      ${row('ka-silent', 'Silent mode')}
      <div class="ka-delay">
        <div class="hd"><span>Answer delay</span><span class="val" id="ka-delayval">Off</span></div>
        <input type="range" id="ka-delay" min="0" max="30" step="0.5" value="0" aria-label="Answer delay (seconds)">
      </div>

      <div class="ka-acc" id="ka-acc-pin">
        <div class="hdr" data-acc="ka-acc-pin"><span>Pin questions</span><span class="chev">&#9656;</span></div>
        <div class="inner">
          ${row('ka-pinhl', 'Show crosshair')}
          ${row('ka-pinauto', 'Auto-place pin', 'Approximate - suggest-only is safer')}
        </div>
      </div>

      <div class="ka-acc" id="ka-acc-api">
        <div class="hdr" data-acc="ka-acc-api"><span>API key &amp; models</span><span class="chev">&#9656;</span></div>
        <div class="inner">
          <label class="ka-lbl">OpenAI API key</label>
          <input class="ka-inp" type="password" id="ka-key" placeholder="sk-..." aria-label="OpenAI API key" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false">
          <div class="ka-two" style="margin-top:4px">
            <div><label class="ka-lbl">Model</label><select class="ka-sel" id="ka-model" aria-label="Model">${opts(MODELS, d.openaiModel)}</select></div>
            <div><label class="ka-lbl">Vision</label><select class="ka-sel" id="ka-vision" aria-label="Vision model">${opts(VISION, d.openaiVisionModel)}</select></div>
          </div>
          <div class="ka-btns">
            <button class="ka-btn ka-save" id="ka-save">Save</button>
            <button class="ka-btn ka-clear" id="ka-clear">Clear</button>
          </div>
          <div class="ka-note">Stored only on this device and sent only to OpenAI. kAIhoot is not affiliated with Kahoot!.</div>
        </div>
      </div>

      <div class="ka-updrow"><button class="ka-updbtn" id="ka-checkupd" type="button">Check for updates</button><span class="ka-updstatus" id="ka-updstatus"></span></div>
    </div>
  `;

  const docEl = document.documentElement;
  // Attach once <body> exists. At document-start (first cold load) the body isn't
  // parsed yet; appending the UI to the bare <html> can fail to render until a
  // refresh, so defer to DOMContentLoaded when the body isn't ready.
  const mount = () => {
    const root = document.body || docEl;
    root.appendChild(style); root.appendChild(backdrop); root.appendChild(sheet); root.appendChild(fab);
  };
  if (document.body) mount();
  else document.addEventListener('DOMContentLoaded', mount, { once: true });

  const $ = (id) => sheet.querySelector('#' + id);
  const mark = $('ka-mark'); if (mark) { if (LOGO) mark.src = LOGO; else mark.style.display = 'none'; }
  const open = () => { sheet.style.transform = ''; sheet.classList.add('open'); backdrop.classList.add('open'); docEl.style.overflow = 'hidden'; };
  const close = () => { sheet.classList.remove('open'); backdrop.classList.remove('open'); docEl.style.overflow = ''; };
  fab.addEventListener('click', open);
  backdrop.addEventListener('click', close);
  $('ka-x').addEventListener('click', close);

  sheet.querySelectorAll('.hdr[data-acc]').forEach((h) => {
    h.addEventListener('click', () => document.getElementById(h.dataset.acc).classList.toggle('open'));
  });

  // Drag-to-close on the grabber
  (function drag() {
    let startY = 0, cur = 0, active = false;
    const onStart = (e) => { active = true; startY = (e.touches ? e.touches[0].clientY : e.clientY); sheet.classList.add('dragging'); };
    const onMove = (e) => {
      if (!active) return;
      cur = Math.max(0, (e.touches ? e.touches[0].clientY : e.clientY) - startY);
      sheet.style.transform = `translateY(${cur}px)`;
    };
    const onEnd = () => {
      if (!active) return; active = false; sheet.classList.remove('dragging');
      const shouldClose = cur > 110;
      // Always clear the inline drag offset. If closing, close() drops the
      // .open class so the sheet's closed transform (translateY 110%) animates
      // it the rest of the way out; otherwise it animates back up to open.
      sheet.style.transform = '';
      if (shouldClose) close();
      cur = 0;
    };
    // Drag down anywhere on the grabber or the header to dismiss.
    [$('ka-grab'), sheet.querySelector('.ka-top')].forEach((h) => {
      h.addEventListener('touchstart', onStart, { passive: true });
      h.addEventListener('touchmove', onMove, { passive: true });
      h.addEventListener('touchend', onEnd);
      h.addEventListener('touchcancel', onEnd);
      h.addEventListener('mousedown', onStart);
    });
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onEnd);
  })();

  const setPill = (text, cls) => { const p = $('ka-status'); p.textContent = text; p.className = 'ka-pill' + (cls ? ' ' + cls : ''); };
  const setFab = (cls) => { fab.className = 'ka-root' + (cls ? ' ' + cls : ''); };
  const delayLabel = (v) => { $('ka-delayval').textContent = v > 0 ? v + 's' : 'Off'; };
  $('ka-delay').addEventListener('input', (e) => delayLabel(parseFloat(e.target.value)));

  let hasKey = false;
  (async function load() {
    const s = await KA.sync.get(['highlightOption', 'autoClickOption', 'pinHighlightOption', 'pinAutoClickOption', 'silentMode', 'answerDelay', 'openaiModel', 'openaiVisionModel']);
    const key = (await KA.local.get(['openaiApiKey'])).openaiApiKey || '';
    hasKey = !!key;
    $('ka-highlight').checked = s.highlightOption !== false;
    $('ka-autoclick').checked = s.autoClickOption !== false;
    $('ka-silent').checked = !!s.silentMode;
    $('ka-pinhl').checked = s.pinHighlightOption !== false;
    $('ka-pinauto').checked = !!s.pinAutoClickOption;
    const delay = s.answerDelay ?? 0; $('ka-delay').value = delay; delayLabel(delay);
    if (s.openaiModel && MODELS.includes(s.openaiModel)) $('ka-model').value = s.openaiModel;
    if (s.openaiVisionModel && VISION.includes(s.openaiVisionModel)) $('ka-vision').value = s.openaiVisionModel;
    $('ka-key').value = key;
    setPill(hasKey ? 'Ready' : 'No key', hasKey ? 'ok' : '');
    setFab(hasKey ? 'ready' : '');
    // First run with no key: pre-expand the API section so it's ready when the
    // user taps the button - but never auto-open the sheet over their game.
    if (!hasKey) document.getElementById('ka-acc-api').classList.add('open');
  })();

  const liveToggle = (id, storeKey) => $(id).addEventListener('change', (e) => KA.sync.set({ [storeKey]: e.target.checked }));
  liveToggle('ka-highlight', 'highlightOption');
  liveToggle('ka-autoclick', 'autoClickOption');
  liveToggle('ka-silent', 'silentMode');
  liveToggle('ka-pinhl', 'pinHighlightOption');
  liveToggle('ka-pinauto', 'pinAutoClickOption');

  let delayTimer = null;
  $('ka-delay').addEventListener('change', (e) => {
    clearTimeout(delayTimer); const v = parseFloat(e.target.value);
    delayTimer = setTimeout(() => KA.sync.set({ answerDelay: v }), 150);
  });

  $('ka-save').addEventListener('click', async () => {
    const key = $('ka-key').value.trim();
    await KA.local.set({ openaiApiKey: key });
    await KA.sync.set({ openaiModel: $('ka-model').value, openaiVisionModel: $('ka-vision').value });
    hasKey = !!key;
    setPill(hasKey ? 'Saved' : 'No key', hasKey ? 'ok' : 'bad');
    setFab(hasKey ? 'ready' : '');
    setTimeout(() => setPill(hasKey ? 'Ready' : 'No key', hasKey ? 'ok' : ''), 1300);
  });

  $('ka-clear').addEventListener('click', async () => {
    await KA.local.remove(['openaiApiKey']); $('ka-key').value = ''; hasKey = false;
    setPill('No key', ''); setFab('');
  });

  $('ka-now').addEventListener('click', () => { KA.manualAnswer(); });

  // --- update checker ---
  const REL_API = 'https://api.github.com/repos/Gavri-dev/kAIhoot/releases/latest';
  const REL_DL = 'https://github.com/Gavri-dev/kAIhoot/releases/latest/download/kAIhoot-mobile.user.js';
  // Tiny version compare (mirror of core isUpdateAvailable; the panel is outside the engine module).
  const verNewer = (cur, lat) => {
    if (!String(lat || '').trim()) return false;
    const p = v => String(v || '').trim().replace(/^v/i, '').split('-')[0].split('.').map(n => parseInt(n, 10) || 0);
    const c = p(cur), l = p(lat);
    for (let i = 0; i < Math.max(c.length, l.length); i++) { const a = c[i] || 0, b = l[i] || 0; if (b !== a) return b > a; }
    return false;
  };
  async function checkUpdates(force) {
    const upd = $('ka-update'), st = $('ka-updstatus');
    try {
      let latest;
      const cached = await KA.local.get(['updLatest', 'updCheckedAt']);
      const fresh = cached.updCheckedAt && (Date.now() - cached.updCheckedAt < 6 * 3600 * 1000);
      if (!force && fresh) {
        latest = cached.updLatest;
      } else {
        if (force && st) { st.className = 'ka-updstatus checking'; st.textContent = 'Checking...'; }
        const r = await gmFetch(REL_API, { headers: { Accept: 'application/vnd.github+json' } });
        if (!r.ok) throw new Error('http');
        latest = ((await r.json()).tag_name || '').replace(/^v/i, '');
        await KA.local.set({ updLatest: latest, updCheckedAt: Date.now() });
      }
      const newer = verNewer(KA.version, latest);
      if (upd) {
        if (newer) { upd.textContent = 'Update available: v' + latest + ' - tap to download'; upd.href = REL_DL; upd.style.display = 'block'; }
        else upd.style.display = 'none';
      }
      if (force && st) { st.className = 'ka-updstatus ' + (newer ? 'stale' : 'ok'); st.textContent = newer ? ('Update available: v' + latest) : "You're up to date"; }
    } catch (e) { if (force && st) { st.className = 'ka-updstatus stale'; st.textContent = 'Check failed'; } }
  }
  $('ka-checkupd').addEventListener('click', () => checkUpdates(true));
  checkUpdates(false);

  KA.onUpdate((msg) => {
    if (!msg) return;
    const live = $('ka-live');
    if (msg.action === 'updateQuestion' && msg.question) {
      live.classList.remove('idle');
      $('ka-q').textContent = (msg.question.title || '').slice(0, 200) || '-';
      $('ka-a').textContent = 'Thinking…';
      setPill('Thinking…', 'busy'); setFab('busy');
    } else if (msg.action === 'updateAnswer') {
      live.classList.remove('idle');
      $('ka-a').textContent = msg.answer || '-';
      setPill('Answered', 'ok'); setFab('ready');
      setTimeout(() => setPill(hasKey ? 'Ready' : 'No key', hasKey ? 'ok' : ''), 2500);
    }
  });
})();
