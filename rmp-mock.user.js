// ==UserScript==
// @name         get_PRO_rmp_mock_inject
// @namespace    https://example.org/get-pro-inject
// @version      1.0
// @description  Violentmonkey/Tampermonkey script — 为 railmapgen 前端模拟订阅：patch fetch/XHR 拦截 /v1/subscription、注入本地 mock account 并 dispatch Redux（测试用）
// @match        https://railmapgen.org/*
// @match        https://uat-railmapgen.github.io/*
// @match        https://railmapgen.gitlab.io/*
// @match        http://localhost:5173/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

/*
说明（重要）:
- 仅用于本地 / 测试环境。不要在他人的浏览器或生产环境滥用。
- 安装后脚本会：
  1) 在最早阶段 patch window.fetch 与 XMLHttpRequest 并拦截 /v1/subscription 返回模拟订阅；
  2) (默认) 把一个临时 mock account 写入 localStorage（键 rmg-home__account），触发应用读取并走订阅流程；
  3) 尝试在全局 window（及 parent/top/frames）中找到 redux store 并 dispatch：setToken、setActiveSubscriptions、setState；
  4) 暴露 window.__rmp_mock_uninstall() 以恢复原始 fetch/XHR 并（若注入）尝试删除本地 mock account。
- 若你不希望修改 localStorage，请把 CONFIG.injectMockAccount = false 并重装/替换脚本。
*/

(function () {
  'use strict';

  const CONFIG = {
    unlockCloud: true,           // 解锁 RMP_CLOUD
    unlockExport: true,          // 解锁 RMP_EXPORT
    injectMockAccount: true,     // 是否写入 mock account（会让页面显示为已登录），默认 true
    // 可自定义 mockAccount 内容；不要放真账号/真 token
    mockAccount: {
      id: 999999,
      name: 'mock-user',
      email: 'mock@example.com',
      token: 'mock-token-for-testing-' + Math.random().toString(36).slice(2),
      expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365).toISOString(),
      refreshToken: '',
      refreshExpires: new Date(Date.now() + 1000 * 60 * 60 * 365).toISOString()
    },
    storeDetectTimeoutMs: 15000,
    repatchIntervalMs: 300,
    stopRepatchAfterMs: 20000
  };

  const subs = [];
  if (CONFIG.unlockCloud) subs.push({ type: 'RMP_CLOUD', expires: '2099-01-01T00:00:00Z' });
  if (CONFIG.unlockExport) subs.push({ type: 'RMP_EXPORT', expires: '2099-01-01T00:00:00Z' });

  // backup originals
  const backups = { fetch: window.fetch, XHR: window.XMLHttpRequest };
  window.__rmp_mock_backup = backups;

  const subscriptionResponseBody = () => ({ subscriptions: subs });

  // patch fetch
  function makePatchedFetch(origFetch) {
    return async function patchedFetch(input, init) {
      try {
        const url = typeof input === 'string' ? input : input && input.url;
        if (url && url.includes('/v1/subscription')) {
          const body = subscriptionResponseBody();
          return new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      } catch (e) {
        // ignore and fallback
      }
      return origFetch ? origFetch(input, init) : fetch(input, init);
    };
  }

  // patch XHR (simple interception)
  function makePatchedXHR(OrigXHR) {
    return function PatchedXHR() {
      const xhr = new OrigXHR();
      let _url = '';
      const origOpen = xhr.open;
      xhr.open = function (method, url, ...rest) {
        _url = url;
        return origOpen.call(this, method, url, ...rest);
      };
      const origSend = xhr.send;
      xhr.send = function (...args) {
        try {
          if (_url && _url.includes('/v1/subscription')) {
            const bodyStr = JSON.stringify(subscriptionResponseBody());
            setTimeout(() => {
              try {
                Object.defineProperty(xhr, 'status', { value: 200, writable: true });
                Object.defineProperty(xhr, 'readyState', { value: 4, writable: true });
                Object.defineProperty(xhr, 'responseText', { value: bodyStr, writable: true });
                Object.defineProperty(xhr, 'response', { value: bodyStr, writable: true });
              } catch (e) {}
              try { xhr.onreadystatechange && xhr.onreadystatechange(); } catch (e) {}
              try { xhr.onload && xhr.onload({ target: xhr }); } catch (e) {}
            }, 0);
            return;
          }
        } catch (e) {
          // fallthrough to real send
        }
        return origSend.apply(this, args);
      };
      return xhr;
    };
  }

  // create patched versions asap
  const patchedFetch = makePatchedFetch(window.fetch);
  const PatchedXHR = makePatchedXHR(window.XMLHttpRequest);

  function installPatches() {
    try {
      if (!window.fetch || window.fetch !== patchedFetch) {
        backups.fetch = backups.fetch ?? window.fetch;
        window.fetch = patchedFetch;
        console.log('[rmp-mock] fetch patched');
      }
    } catch (e) {
      console.warn('[rmp-mock] failed to patch fetch', e);
    }
    try {
      if (!window.XMLHttpRequest || window.XMLHttpRequest !== PatchedXHR) {
        backups.XHR = backups.XHR ?? window.XMLHttpRequest;
        window.XMLHttpRequest = PatchedXHR;
        console.log('[rmp-mock] XHR patched');
      }
    } catch (e) {
      console.warn('[rmp-mock] failed to patch XHR', e);
    }
  }

  // repatch loop (short-lived) to guard against page overwriting fetch/XHR
  let repatchTimer = null;
  let repatchStart = Date.now();
  function startRepatching() {
    if (repatchTimer) return;
    repatchTimer = setInterval(() => {
      try {
        if (window.fetch !== patchedFetch) window.fetch = patchedFetch;
        if (window.XMLHttpRequest !== PatchedXHR) window.XMLHttpRequest = PatchedXHR;
        if (CONFIG.stopRepatchAfterMs > 0 && Date.now() - repatchStart > CONFIG.stopRepatchAfterMs) {
          clearInterval(repatchTimer);
          repatchTimer = null;
        }
      } catch (e) {
        // ignore
      }
    }, CONFIG.repatchIntervalMs);
  }

  // frames-aware store search
  function findGlobalStoreAcrossFrames() {
    const tried = new Set();
    const contexts = [];
    try { contexts.push(window, window.parent, window.top); } catch (e) {}
    try {
      for (let i = 0; i < window.frames.length; i++) contexts.push(window.frames[i]);
    } catch (e) {}
    for (const ctx of contexts) {
      if (!ctx || tried.has(ctx)) continue;
      tried.add(ctx);
      try {
        for (const k in ctx) {
          try {
            const v = ctx[k];
            if (v && typeof v.getState === 'function' && typeof v.dispatch === 'function') {
              const state = v.getState();
              if (state && state.account && state.account.activeSubscriptions !== undefined) {
                return { store: v, key: k, ctx };
              }
            }
          } catch (e) { /* ignore property access errors */ }
        }
      } catch (e) { /* ignore cross-origin or other errors */ }
    }
    return null;
  }

  async function tryPatchStore(timeoutMs = CONFIG.storeDetectTimeoutMs) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = findGlobalStoreAcrossFrames();
      if (found) {
        try {
          const { store, key } = found;
          console.log(`[rmp-mock] found redux store at window.${key}, dispatching activeSubscriptions`);
          // dispatch double-insurance actions
          if (typeof store.dispatch === 'function') {
            if (CONFIG.injectMockAccount && CONFIG.mockAccount && CONFIG.mockAccount.token) {
              try {
                store.dispatch({ type: 'account/setToken', payload: CONFIG.mockAccount.token });
              } catch (_) {}
            }
            try {
              store.dispatch({ type: 'account/setActiveSubscriptions', payload: {
                RMP_CLOUD: !!CONFIG.unlockCloud,
                RMP_EXPORT: !!CONFIG.unlockExport
              }});
            } catch (_) {}
            try {
              store.dispatch({ type: 'account/setState', payload: 'subscriber' });
            } catch (_) {}
          }
          return true;
        } catch (e) {
          console.warn('[rmp-mock] dispatch failed', e);
          return false;
        }
      }
      await new Promise(res => setTimeout(res, 250));
    }
    console.warn('[rmp-mock] did not find global store in time');
    return false;
  }

  // write mock account to localStorage and try to notify app
  function writeMockAccountToLocalStorage() {
    try {
      const key = 'rmg-home__account';
      localStorage.setItem(key, JSON.stringify(CONFIG.mockAccount));
      console.log('[rmp-mock] wrote mock account to localStorage (key=rmg-home__account)');
      if (typeof window.onstorage === 'function') {
        try { window.onstorage(); } catch (e) { /* ignore */ }
      }
      try {
        window.dispatchEvent(new StorageEvent('storage', { key, newValue: JSON.stringify(CONFIG.mockAccount) }));
      } catch (e) { /* ignore */ }
    } catch (e) {
      console.warn('[rmp-mock] failed to write mock account', e);
    }
  }

  // uninstall/cleanup
  function uninstall() {
    try {
      if (backups.fetch) window.fetch = backups.fetch;
    } catch (e) {}
    try {
      if (backups.XHR) window.XMLHttpRequest = backups.XHR;
    } catch (e) {}
    if (repatchTimer) {
      clearInterval(repatchTimer);
      repatchTimer = null;
    }
    if (CONFIG.injectMockAccount) {
      try { localStorage.removeItem('rmg-home__account'); } catch (e) {}
    }
    console.log('[rmp-mock] uninstalled patches');
  }
  window.__rmp_mock_uninstall = uninstall;

  // start logic
  try {
    installPatches();
    startRepatching();

    // Immediate fast-path: if window.rmgStore exists, dispatch now
    try {
      if (window.rmgStore && typeof window.rmgStore.dispatch === 'function') {
        if (CONFIG.injectMockAccount && CONFIG.mockAccount && CONFIG.mockAccount.token) {
          try { window.rmgStore.dispatch({ type: 'account/setToken', payload: CONFIG.mockAccount.token }); } catch (_) {}
        }
        try { window.rmgStore.dispatch({ type: 'account/setActiveSubscriptions', payload: { RMP_CLOUD: !!CONFIG.unlockCloud, RMP_EXPORT: !!CONFIG.unlockExport } }); } catch (_) {}
        try { window.rmgStore.dispatch({ type: 'account/setState', payload: 'subscriber' }); } catch (_) {}
        console.log('[rmp-mock] immediate dispatch to window.rmgStore');
      }
    } catch (e) { /* ignore */ }

    // Delayed fast-path (+1s) to catch slightly later init
    setTimeout(() => {
      try {
        if (window.rmgStore && typeof window.rmgStore.dispatch === 'function') {
          if (CONFIG.injectMockAccount && CONFIG.mockAccount && CONFIG.mockAccount.token) {
            try { window.rmgStore.dispatch({ type: 'account/setToken', payload: CONFIG.mockAccount.token }); } catch (_) {}
          }
          try { window.rmgStore.dispatch({ type: 'account/setActiveSubscriptions', payload: { RMP_CLOUD: !!CONFIG.unlockCloud, RMP_EXPORT: !!CONFIG.unlockExport } }); } catch (_) {}
          try { window.rmgStore.dispatch({ type: 'account/setState', payload: 'subscriber' }); } catch (_) {}
          console.log('[rmp-mock] delayed dispatch (+1s) to window.rmgStore');
        }
      } catch (e) {}
    }, 1000);

    // If configured, write mock account to localStorage now (this will cause app to re-check)
    if (CONFIG.injectMockAccount) {
      try {
        writeMockAccountToLocalStorage();
      } catch (e) { /* ignore */ }
    }

    // frames-aware search with timeout
    setTimeout(() => {
      tryPatchStore().then(found => {
        if (!found && CONFIG.injectMockAccount) {
          // fallback: re-write account once more and call window.onstorage if present
          try { writeMockAccountToLocalStorage(); } catch (e) {}
          if (typeof window.onstorage === 'function') {
            try { window.onstorage(); } catch (e) {}
          }
        }
      });
    }, 200);

    console.log('[rmp-mock] installed (use window.__rmp_mock_uninstall() to remove)');
  } catch (e) {
    console.error('[rmp-mock] install error', e);
  }
})();