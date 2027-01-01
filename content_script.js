// manifest에서 가장 먼저 동기 선언됩니다. 같은 확장의 isolated world에서만
// 공유하며, 페이지 전체를 감시하지 않고 실제 입력 이벤트의 경로만 확인합니다.
// Most frames never need ARIA or media host lookups.
let lunaToolsInputRoles, lunaToolsControlRoles;
function lunaToolsHasProtectedRole(value, includeControls, allowNonEditableControls) {
  lunaToolsInputRoles ??= new Set(['textbox', 'searchbox', 'combobox']);
  if (includeControls) lunaToolsControlRoles ??= new Set([
    'button', 'checkbox', 'switch', 'slider', 'spinbutton', 'grid', 'gridcell',
    'listbox', 'option', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'radio', 'radiogroup', 'tab', 'tablist', 'tree', 'treegrid', 'treeitem'
  ]);
  const role = value.toLowerCase();
  if (!/\s/.test(role)) {
    return lunaToolsInputRoles.has(role) || (!allowNonEditableControls && role === 'application') ||
      (includeControls && lunaToolsControlRoles.has(role));
  }
  return role.split(/\s+/).some(token => lunaToolsInputRoles.has(token) ||
    (!allowNonEditableControls && token === 'application') || (includeControls && lunaToolsControlRoles.has(token)));
}
function lunaToolsIsProtectedInputEvent(event, { includeControls = false, includeActiveElement = true, allowNonEditableControls = false } = {}) {
  if (String(document.designMode).toLowerCase() === 'on') return true;
  const candidates = typeof event.composedPath === 'function' ? event.composedPath() : [];
  candidates.push(event.target);
  const activeElement = includeActiveElement ? document.activeElement : null;
  if (includeActiveElement) candidates.push(activeElement);
  const visited = new Set();
  while (candidates.length) {
    const element = candidates.pop();
    if (!(element instanceof Element) || visited.has(element)) continue;
    visited.add(element);
    if (element.isContentEditable) return true;
    if (allowNonEditableControls) {
      if (element.matches('input') &&
          !element.matches('input[type="button"], input[type="submit"], input[type="reset"], input[type="range"]')) return true;
      if (element.matches('textarea, select, .CodeMirror, .codemirror, .monaco-editor, .ace_editor')) return true;
    } else if (element.matches('input, textarea, select, .CodeMirror, .codemirror, .monaco-editor, .ace_editor')) {
      return true;
    }
    // Preserve focused-widget protection by default. Media shortcuts opt out while
    // retaining editable-input checks, including the real focus inside Shadow DOM.
    // Pointer gestures still use includeActiveElement:false for drag starting points.
    if (!allowNonEditableControls && includeActiveElement && element instanceof HTMLElement && element.tabIndex >= 0 && (element === activeElement || element.matches(':focus'))) return true;
    const editableValue = element.getAttribute('contenteditable');
    if (editableValue !== null && editableValue.toLowerCase() !== 'false') return true;
    const roleValue = element.getAttribute('role');
    if (roleValue && lunaToolsHasProtectedRole(roleValue, includeControls, allowNonEditableControls)) return true;
    if (includeControls && element.matches('button, label, summary, video, audio, canvas, iframe, object, embed, [draggable="true"]')) return true;

    candidates.push(element.parentElement || element.getRootNode?.().host);
    let shadowRoot = element.shadowRoot;
    if (!shadowRoot && element instanceof HTMLElement) {
      try { shadowRoot = chrome.dom?.openOrClosedShadowRoot(element); } catch (_) {}
    }
    if (!shadowRoot) continue;
    // closed Shadow DOM은 composedPath()에 내부 입력란을 노출하지 않습니다.
    // 키보드는 실제 포커스, 포인터는 누른 위치를 확인합니다.
    if (includeActiveElement) candidates.push(shadowRoot.activeElement);
    if (Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
      try { candidates.push(shadowRoot.elementFromPoint?.(event.clientX, event.clientY)); } catch (_) {}
    }
  }
  return false;
}

// Plain ASCII DNS names are already in URL hostname form after case folding.
// Keep the browser parser for IDNs, numeric endings, ports, paths and all
// other syntax. The site and drag settings use the same conservative test.
function lunaToolsPlainDomain(entry) {
  if (entry.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{1,63}$/i.test(entry)) return null;
  const hostname = entry.toLowerCase();
  return hostname.includes('xn--') ? null : hostname;
}

// Test the label boundary without constructing a dotted suffix per rule.
function lunaToolsMatchesDomain(hostname, rule) {
  if (!rule) return false;
  const boundary = hostname.length - rule.length - 1;
  return hostname === rule ||
    (boundary >= 0 && hostname.charCodeAt(boundary) === 46 && hostname.endsWith(rule));
}

// Site and drag settings live in sync. Avoid delivering large local session
// changes to every open page. Older engines expose only the global event.
function lunaToolsOnSyncChange(listener) {
  try {
    const event = chrome.storage.sync.onChanged;
    if (typeof event?.addListener === 'function') {
      event.addListener(listener);
      return;
    }
  } catch (_) {}
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync') listener(changes);
  });
}

// Start another ordinary browser task between DOM slices. Chaining zero-
// delay timers adds a delay per slice on large pages. Keep timer throttling
// for hidden documents and fall back if the scheduler is unavailable.
async function lunaToolsYieldScan() {
  if (document.visibilityState === 'visible' && typeof globalThis.scheduler?.postTask === 'function') {
    try {
      await globalThis.scheduler.postTask(() => {});
      return;
    } catch (_) {}
  }
  await new Promise(resolve => setTimeout(resolve, 0));
}

// Web Components가 미디어를 open/closed Shadow DOM 안에 숨겨도 PiP/영상 회전과
// 후속 미디어 기능이 같은 기준으로 실제 요소를 찾을 수 있게 합니다.
let lunaToolsStandardShadowHosts;
function lunaToolsGetAccessibleShadowRoot(element) {
  if (!(element instanceof HTMLElement)) return null;
  const openRoot = element.shadowRoot;
  // Named form controls can mask shadowRoot on an HTMLFormElement.
  if (openRoot instanceof ShadowRoot) return openRoot;

  // attachShadow() also supports ordinary HTML hosts such as div and span.
  // Limit bridge calls to possible hosts (including custom elements) rather
  // than excluding closed players embedded in ordinary HTML containers.
  const rawLocalName = element.localName;
  // HTMLFormElement named properties can mask inherited DOM properties.
  // Keep the original coercion for that rare case.
  const localName = typeof rawLocalName === 'string' ? rawLocalName : String(rawLocalName || '');
  // Common HTML hosts (div/span etc.) need no native attribute lookup.
  // Preserve custom/built-in hosts.
  if (!localName.includes('-')) {
    lunaToolsStandardShadowHosts ??= new Set([
      'article', 'aside', 'blockquote', 'body', 'div', 'footer', 'h1', 'h2', 'h3',
      'h4', 'h5', 'h6', 'header', 'main', 'nav', 'p', 'section', 'span'
    ]);
    if (!lunaToolsStandardShadowHosts.has(localName) && !element.hasAttribute('is')) return null;
  }

  try {
    return chrome.dom?.openOrClosedShadowRoot(element) || null;
  } catch (_) {
    return null;
  }
}

// Stable linear maximum: identical tie-breaking to a stable descending sort.
function lunaToolsHighestScore(items, score) {
  if (!items.length) return null;
  if (items.length === 1) return items[0];
  let best = items[0];
  let bestScore = score(best);
  for (let index = 1; index < items.length; index += 1) {
    const candidate = items[index];
    const candidateScore = score(candidate);
    if (candidateScore > bestScore) {
      best = candidate;
      bestScore = candidateScore;
    }
  }
  return best;
}

function lunaToolsFindElementsAcrossShadowRoots(selector) {
  const matches = [];
  const roots = [document];
  // This synchronous walk never yields or follows assigned slots. Each
  // shadow tree has exactly one host and is disjoint from the light DOM.
  for (let rootIndex = 0; rootIndex < roots.length; rootIndex += 1) {
    const root = roots[rootIndex];
    const found = root.querySelectorAll(selector);
    for (const match of found) matches.push(match);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let element;
    while ((element = walker.nextNode())) {
      const shadowRoot = lunaToolsGetAccessibleShadowRoot(element);
      if (shadowRoot) roots.push(shadowRoot);
    }
  }

  return matches;
}

// 클립보드 권한 실패가 늦게 돌아와도 사용자가 새로 선택한 입력란이나
// 복귀한 탭의 포커스를 숨은 textarea로 빼앗지 않도록 두 복사 기능이 공유합니다.
async function lunaToolsWriteTextToClipboard(text) {
  const getFocusedElement = () => {
    let element = document.activeElement;
    const visited = new Set();
    while (element && !visited.has(element)) {
      visited.add(element);
      let root = element.shadowRoot;
      if (!root && element instanceof HTMLElement) {
        try { root = chrome.dom?.openOrClosedShadowRoot(element); } catch (_) {}
      }
      if (!root?.activeElement) break;
      element = root.activeElement;
    }
    return element;
  };
  const originalFocus = getFocusedElement();
  const originalUrl = window.location.href;
  let interactionChanged = false;
  const cancelFallback = () => { interactionChanged = true; };
  const onWindowBlur = event => { if (event.target === window) cancelFallback(); };
  const pendingEvents = ['pointerdown', 'keydown', 'focusin', 'visibilitychange'];

  for (const type of pendingEvents) document.addEventListener(type, cancelFallback, true);
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('pagehide', cancelFallback, true);
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(String(text));
      return true;
    }
  } catch (_) {
  } finally {
    for (const type of pendingEvents) document.removeEventListener(type, cancelFallback, true);
    window.removeEventListener('blur', onWindowBlur);
    window.removeEventListener('pagehide', cancelFallback, true);
  }

  const isCurrentDocument = () => document.visibilityState !== 'hidden' &&
    document.hasFocus() && window.location.href === originalUrl;
  if (interactionChanged || !isCurrentDocument() || getFocusedElement() !== originalFocus) return false;

  const selection = window.getSelection();
  const ranges = [];
  for (let index = 0; index < (selection?.rangeCount || 0); index += 1) {
    ranges.push(selection.getRangeAt(index).cloneRange());
  }
  const inputSelection = Number.isInteger(originalFocus?.selectionStart)
    ? [originalFocus.selectionStart, originalFocus.selectionEnd, originalFocus.selectionDirection]
    : null;
  const textArea = document.createElement('textarea');
  textArea.value = String(text);
  textArea.setAttribute('readonly', '');
  textArea.setAttribute('aria-hidden', 'true');
  textArea.tabIndex = -1;
  textArea.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;pointer-events:none!important;';
  try {
    document.documentElement.appendChild(textArea);
    textArea.focus({ preventScroll: true });
    // 모달의 포커스 트랩이 되돌린 포커스를 다시 강제로 가져오지 않습니다.
    if (getFocusedElement() !== textArea) return false;
    textArea.select();
    return document.execCommand('copy');
  } catch (_) {
    return false;
  } finally {
    const ownsFocus = getFocusedElement() === textArea;
    textArea.remove();
    if (ownsFocus && isCurrentDocument() && originalFocus?.isConnected) {
      try { originalFocus.focus({ preventScroll: true }); } catch (_) {}
      if (getFocusedElement() === originalFocus) {
        if (inputSelection) {
          try { originalFocus.setSelectionRange(...inputSelection); } catch (_) {}
        } else {
          try {
            selection?.removeAllRanges();
            for (const range of ranges) {
              if (range.startContainer.isConnected && range.endContainer.isConnected) selection.addRange(range);
            }
          } catch (_) {}
        }
      }
    }
  }
}

(async () => {
  'use strict';

  // Most pages have no rules. Create the parser closures and their caches
  // only after a current settings read finds at least one rule.
  function createSiteRuleMatchers() {
    function normalizeHostname(value) {
      return String(value || '').trim().toLowerCase().replace(/\.+$/, '');
    }

    function isLikelyHostRule(entry, allowSingleLabel = false) {
      let normalizedEntry = entry;
      const authority = entry.split(/[/?#]/u, 1)[0];
      // Brackets distinguish IPv6 hosts from free-text URL keywords.
      if (/^\[[0-9a-f:.]+\](?::\d+)?$/i.test(authority)) return true;
      // URL.hostname은 국제화 도메인을 ASCII로 반환합니다. 같은 URL 파서로
      // 호스트 부분을 먼저 정규화하되 기존 ASCII 규칙·키워드 판별은 유지합니다.
      if (/[^\x00-\x7F]/u.test(authority)) {
        if (/[\s@\\]/u.test(authority)) return false;
        try {
          const parsed = new URL(`https://${authority}`);
          if (!parsed.hostname || parsed.username || parsed.password) return false;
          normalizedEntry = parsed.host + entry.slice(authority.length);
        } catch (_) {
          return false;
        }
      }

      return (
        /^[a-z0-9.-]+(?::\d+)?(?:[/?#].*)?$/i.test(normalizedEntry) &&
        (
          allowSingleLabel ||
          // Dots in paths, queries and fragments are not hostname labels.
          normalizedEntry.split(/[/?#]/u, 1)[0].includes('.') ||
          /^localhost(?::|[/?#]|$)/i.test(normalizedEntry) ||
          /^\d{1,3}(?:\.\d{1,3}){3}(?::|[/?#]|$)/.test(normalizedEntry)
        )
      );
    }

    function getExplicitRulePort(entry, hasHttpScheme) {
      const withoutScheme = hasHttpScheme ? entry.replace(/^https?:\/\//i, '') : entry;
      const authority = withoutScheme.split(/[/\\?#]/u, 1)[0];
      // URL accepts leading zeros and omits an explicit default port. The
      // parsed URL already validated the port value before we reach this helper.
      const portMatch = authority.match(/:(\d+)$/u);
      return portMatch ? String(Number(portMatch[1])) : '';
    }

    function getEffectiveUrlPort(url) {
      if (url.port) return url.port;
      if (url.protocol === 'http:') return '80';
      if (url.protocol === 'https:') return '443';
      return '';
    }

    // Preserve fresh storage reads, but reuse deterministic URL parsing across SPA navigation.
    // Two bounded caches keep lock and block interpretation separate.
    const siteRuleParseCaches = [];
    const domainMisses = [];
    let siteKeywordCache;
    // Callers normalize the rule exactly once; cache keys remain trimmed.
    function parseSiteRule(entry, allowPath = false) {
      const cache = siteRuleParseCaches[allowPath ? 1 : 0] ??= new Map();
      const cached = cache.get(entry);
      if (cached !== undefined) return cached; // null is a cached keyword, too.
      const result = parseSiteRuleUncached(entry, allowPath);
      // Keep the first rules hot across same-document navigations. Clearing
      // on overflow causes cyclic misses on every pass over 257+ rules.
      if (cache.size < 256) cache.set(entry, result);
      return result;
    }

    function parseSiteRuleUncached(entry, allowPath) {
      if (!entry) return null;
      const domain = lunaToolsPlainDomain(entry);
      // A plain hostname carries no scheme, port or path constraints.
      if (domain) return domain;

      const hasHttpScheme = /^https?:\/\//i.test(entry);
      // The lock field accepts hostnames. In the block field, a bare word is a keyword.
      if (!hasHttpScheme && !isLikelyHostRule(entry, !allowPath)) return null;

      try {
        const parsed = new URL(hasHttpScheme ? entry : `https://${entry}`);
        const hostname = normalizeHostname(parsed.hostname);
        if (!hostname) return null;

        // Locks compare only hostname and explicit port. Do not build or
        // retain block-specific path and query strings in each tab's lock cache.
        const port = getExplicitRulePort(entry, hasHttpScheme);
        if (!allowPath) return { hostname, port };
        const pathname = parsed.pathname && parsed.pathname !== '/'
          ? parsed.pathname.replace(/\/+$/, '')
          : '';

        return {
          hostname,
          protocol: hasHttpScheme ? parsed.protocol : '',
          port,
          literalPathQueryHash: parsed.pathname + parsed.search + parsed.hash,
          pathname,
          search: parsed.search,
          hash: parsed.hash ? parsed.hash.replace(/\/+$/, '') : ''
        };
      } catch (_) {
        return null;
      }
    }

    function matchesLockedSiteRule(currentUrl, rawRule, comparison) {
      const rule = parseSiteRule(String(rawRule || '').trim());
      if (typeof rule === 'string') return lunaToolsMatchesDomain(comparison.hostname, rule);
      return Boolean(
        rule &&
        lunaToolsMatchesDomain(comparison.hostname, rule.hostname) &&
        (!rule.port || getEffectiveUrlPort(currentUrl) === rule.port)
      );
    }

    // Older browsers ignored the value argument of URLSearchParams.has().
    // Detect support lazily when a rule can use a native value lookup.
    let supportsSearchParameterValue;
    function includesSearchParameters(currentParams, expectedParams) {
      // Every rule occurrence (including an empty-value wildcard) needs a
      // distinct current parameter. Reject impossible counts before allocating.
      if (expectedParams.size > currentParams.size) return false;
      // The common one-parameter rule needs neither a set of keys nor a
      // mutable list of matches. Empty values still match any present value.
      if (expectedParams.size === 1) {
        const [key, value] = expectedParams.entries().next().value;
        if (value === '') return currentParams.has(key);
        supportsSearchParameterValue ??= !new URLSearchParams('k=1').has('k', '2');
        if (supportsSearchParameterValue) return currentParams.has(key, value);
        if (currentParams.size <= 16) return currentParams.getAll(key).includes(value);
        // Do not allocate an array containing every value of a large repeated key.
        for (const [currentKey, currentValue] of currentParams) {
          if (currentKey === key && currentValue === value) return true;
        }
        return false;
      }

      // Small query strings are cheaper with native getAll() than with nested
      // Maps. Use the bounded original algorithm for the common case.
      if (currentParams.size <= 16 && expectedParams.size <= 16) {
        for (const key of new Set(expectedParams.keys())) {
          const unmatched = currentParams.getAll(key);
          let wildcards = 0;
          for (const value of expectedParams.getAll(key)) {
            if (value === '') { wildcards++; continue; }
            const index = unmatched.indexOf(value);
            if (index === -1) return false;
            unmatched.splice(index, 1);
          }
          if (unmatched.length < wildcards) return false;
        }
        return true;
      }

      // For a few distinct keys on a long URL, native lookups can decide
      // the result without visiting every unrelated pair in JavaScript.
      // Repeated keys still require the exact multiplicity check below.
      if (currentParams.size > 16 && expectedParams.size <= 8) {
        supportsSearchParameterValue ??= !new URLSearchParams('k=1').has('k', '2');
        if (supportsSearchParameterValue) {
          const keys = new Set();
          for (const [key, value] of expectedParams) {
            if (value === '' ? !currentParams.has(key) : !currentParams.has(key, value)) return false;
            keys.add(key);
          }
          if (keys.size === expectedParams.size) return true;
          // One repeated key only needs one bounded native lookup, even
          // if its last required occurrence is missing. Stream huge URLs.
          if (keys.size === 1 && currentParams.size <= 2048) {
            const available = currentParams.getAll(keys.values().next().value);
            // Each wildcard needs one occurrence, regardless of order. Mark
            // exact hits as consumed with a value outside the string domain.
            if (available.length < expectedParams.size) return false;
            for (const value of expectedParams.values()) {
              if (value === '') continue;
              const index = available.indexOf(value);
              if (index < 0) return false;
              available[index] = null;
            }
            return true;
          }
        }
      }

      // Group required values once, and count only current keys used by the
      // rule. This preserves wildcard and duplicate-key multiplicity without
      // repeated getAll(), indexOf() and splice() scans on long query strings.
      const required = new Map();
      for (const [key, value] of expectedParams) {
        let entry = required.get(key);
        if (!entry) {
          entry = { total: 0, available: 0, values: new Map() };
          required.set(key, entry);
        }
        entry.total++;
        if (value !== '') entry.values.set(value, (entry.values.get(value) || 0) + 1);
      }
      for (const [key, value] of currentParams) {
        const entry = required.get(key);
        if (!entry) continue;
        entry.available++;
        const remaining = entry.values.get(value);
        if (remaining === 1) entry.values.delete(value);
        else if (remaining > 1) entry.values.set(value, remaining - 1);
        // Once all exact values and enough distinct occurrences exist,
        // later parameters cannot invalidate this key or the whole rule.
        if (entry.available >= entry.total && entry.values.size === 0) {
          required.delete(key);
          if (required.size === 0) return true;
        }
      }
      return required.size === 0;
    }

    function normalizeUrlEscapes(text) {
      return text.includes('%') ? text.replace(/%[0-9a-f]{2}/gi, escape => escape.toUpperCase()) : text;
    }

    function matchesBlockedSiteRule(currentUrl, rawRule, comparison) {
      const ruleText = String(rawRule || '').trim();
      if (!ruleText) return false;

      const structuredRule = parseSiteRule(ruleText, true);
      if (typeof structuredRule === 'string') return lunaToolsMatchesDomain(comparison.hostname, structuredRule);
      if (!structuredRule) {
        if (currentUrl.href.includes(ruleText)) return true;
        if (!/[^\x21-\x7e]|%[0-9a-f]{2}/i.test(ruleText)) return false;

        // Compare the visible keyword with its UTF-8 spelling in the URL. Keep
        // reserved delimiters and existing escapes intact (e.g. %2F is not /).
        siteKeywordCache ??= new Map();
        let keyword = siteKeywordCache.get(ruleText);
        if (keyword === undefined) {
          keyword = normalizeUrlEscapes(ruleText.replace(/[^\x21-\x7e]+/gu,
            part => encodeURIComponent(part.toWellFormed())));
          if (siteKeywordCache.size < 256) siteKeywordCache.set(ruleText, keyword);
        }
        comparison.href ??= normalizeUrlEscapes(currentUrl.href);
        if (comparison.href.includes(keyword)) return true;
        // Only form-style query strings use a literal plus to represent a space.
        if (!keyword.includes('%20') || !currentUrl.search.includes('+')) return false;
        if (comparison.formHref === undefined) {
          const formUrl = new URL(currentUrl.href);
          formUrl.search = currentUrl.search.replace(/\+/g, '%20');
          comparison.formHref = normalizeUrlEscapes(formUrl.href);
        }
        return comparison.formHref.includes(keyword);
      }

      if (!lunaToolsMatchesDomain(comparison.hostname, structuredRule.hostname)) {
        return false;
      }

      if (structuredRule.protocol && currentUrl.protocol !== structuredRule.protocol) {
        return false;
      }

      if (structuredRule.port && getEffectiveUrlPort(currentUrl) !== structuredRule.port) {
        return false;
      }

      if (structuredRule.literalPathQueryHash === '/') return true;

      // 호스트·스킴·포트를 확인한 뒤 탐색 경로에서 연속된 접두사를 비교합니다.
      // /board-view, ?v=abcdef, #part1처럼 뒤에 글자가 더 있어도 차단합니다.
      // 위의 호스트·스킴·포트 검사는 먼저 통과해야 하므로 다른 도메인을
      // 단순 부분 문자열만으로 차단하지 않습니다. 그 밖의 경우 기존의
      // 경로 경계·쿼리 순서 무관 매칭을 그대로 사용합니다.
      comparison.pathQueryHash ??= normalizeUrlEscapes(currentUrl.pathname + currentUrl.search + currentUrl.hash);
      if (comparison.pathQueryHash.startsWith(structuredRule.normalizedPrefix ??= normalizeUrlEscapes(structuredRule.literalPathQueryHash))) {
        return true;
      }

      if (structuredRule.pathname) {
        const currentPath = comparison.path ??= normalizeUrlEscapes(currentUrl.pathname.replace(/\/+$/, '') || '/');
        const expectedPath = structuredRule.normalizedPath ??= normalizeUrlEscapes(structuredRule.pathname);
        if (currentPath !== expectedPath && !currentPath.startsWith(`${expectedPath}/`)) {
          return false;
        }
      }

      // A blocked URL rule describes a URL prefix/keyword. Extra query
      // parameters (including a different order) must not bypass the rule.
      if (structuredRule.search) {
        comparison.params ??= new URLSearchParams(currentUrl.search);
        // The expected parameters are read-only; each comparison still
        // builds its own mutable matching state.
        const expectedParams = structuredRule.expectedParams ??= new URLSearchParams(structuredRule.search);
        if (!includesSearchParameters(comparison.params, expectedParams)) return false;
      }

      if (structuredRule.hash) {
        const currentHash = comparison.hash ??= normalizeUrlEscapes(currentUrl.hash.replace(/\/+$/, ''));
        const expectedHash = structuredRule.normalizedHash ??= normalizeUrlEscapes(structuredRule.hash);
        if (currentHash !== expectedHash && !currentHash.startsWith(`${expectedHash}/`)) {
          return false;
        }
      }

      return true;
    }

    function matchesSiteList(currentUrl, rules, comparison, blocked) {
      if (!Array.isArray(rules) || !rules.length) return false;
      const index = blocked ? 1 : 0;
      const match = blocked ? matchesBlockedSiteRule : matchesLockedSiteRule;
      let i = 0;
      // A list of plain domains is independent of the path, port and query.
      // Keep only a bounded negative result, checking every raw string from
      // the fresh storage read. Mixed lists retain the general parser.
      if (rules.length >= 8 && rules.length <= 512 && !siteRuleParseCaches[index]?.size) {
        const saved = domainMisses[index];
        if (saved && saved.hostname === comparison.hostname) {
          while (i < rules.length && i < saved.rules.length && rules[i] === saved.rules[i]) i++;
        }
        if (saved && i === rules.length && i === saved.rules.length) return false;
        for (; i < rules.length; i++) {
          const raw = rules[i];
          const domain = typeof raw === 'string' && lunaToolsPlainDomain(raw);
          if (!domain) break;
          if (lunaToolsMatchesDomain(comparison.hostname, domain)) return true;
        }
        if (i === rules.length) {
          domainMisses[index] = { hostname: comparison.hostname, rules: rules.slice() };
          return false;
        }
        domainMisses[index] = null;
      }
      for (; i < rules.length; i++) {
        if (match(currentUrl, rules[i], comparison)) return true;
      }
      return false;
    }

    return {
      normalizeHostname, matchesSiteList,
      invalidate(changes) {
        if (changes.lockedSites) {
          domainMisses[0] = null;
          siteRuleParseCaches[0]?.clear();
        }
        if (changes.blockedSites) {
          domainMisses[1] = null;
          siteRuleParseCaches[1]?.clear();
          siteKeywordCache?.clear();
        }
      }
    };
  }

  function initializeTopFrameSiteSettings() {
    let matchers;
    const SITE_SETTINGS_RECHECK_INTERVAL_MS = 1000;
    let siteSettingsUnloadHandler = null;
    let siteSettingsRecheckerInitialized = false;
    let lastSiteSettingsHref = '';
    let siteSettingsCheckGeneration = 0;
    let siteSettingsRetryNeeded = false;
    let siteSettingsHasRules = false;
    let siteSettingsFallbackTimer = null;
    let siteSettingsNavigationSupported = false;
    function syncSiteSettingsFallback() {
      const needed = siteSettingsRetryNeeded || (!siteSettingsNavigationSupported && siteSettingsHasRules);
      if (needed && siteSettingsFallbackTimer === null) {
        siteSettingsFallbackTimer = setInterval(recheckSiteSettingsIfNeeded, SITE_SETTINGS_RECHECK_INTERVAL_MS);
      } else if (!needed && siteSettingsFallbackTimer !== null) {
        clearInterval(siteSettingsFallbackTimer);
        siteSettingsFallbackTimer = null;
      }
    }
    function recheckSiteSettingsIfNeeded() {
      if (window.location.href !== lastSiteSettingsHref || siteSettingsRetryNeeded) {
        void applySiteSettingsAndCheckIfBlocked();
      }
    }

    function isCurrentSiteSettingsCheck(checkGeneration, checkedHref) {
      return checkGeneration === siteSettingsCheckGeneration && window.location.href === checkedHref;
    }

    function setSiteLockEnabled(isEnabled) {
      if (isEnabled) {
        if (!siteSettingsUnloadHandler) {
          siteSettingsUnloadHandler = (event) => {
            event.preventDefault();
            event.returnValue = '';
          };
          window.addEventListener('beforeunload', siteSettingsUnloadHandler);
        }
        return;
      }

      if (siteSettingsUnloadHandler) {
        window.removeEventListener('beforeunload', siteSettingsUnloadHandler);
        siteSettingsUnloadHandler = null;
      }
    }

    async function applySiteSettingsAndCheckIfBlocked() {
      if (window.self !== window.top) {
        return false;
      }

      const checkGeneration = ++siteSettingsCheckGeneration;
      siteSettingsRetryNeeded = false;
      // location.href is already serialized by the browser. Preserve the fresh
      // storage read and generation check, but do not construct a URL on pages
      // with no lock/block rules.
      const checkedHref = window.location.href;
      lastSiteSettingsHref = checkedHref;

      let settingsRead = false;
      try {
        const { lockedSites = [], blockedSites = [] } = await chrome.storage.sync.get(['lockedSites', 'blockedSites']);
        settingsRead = true;

        // A storage read can finish after an SPA navigation or a newer settings check.
        // Never apply a result that was calculated for an earlier URL/state.
        if (!isCurrentSiteSettingsCheck(checkGeneration, checkedHref)) {
          if (checkGeneration === siteSettingsCheckGeneration) recheckSiteSettingsIfNeeded();
          return false;
        }

        siteSettingsHasRules = Boolean((Array.isArray(lockedSites) && lockedSites.length) ||
          (Array.isArray(blockedSites) && blockedSites.length));
        if (!siteSettingsHasRules) {
          matchers = undefined;
          setSiteLockEnabled(false);
          return false;
        }
        // Only share derived values within this exact URL and settings snapshot.
        const { normalizeHostname, matchesSiteList } =
          matchers ??= createSiteRuleMatchers();
        const currentUrl = new URL(checkedHref);
        const comparison = { hostname: normalizeHostname(currentUrl.hostname) };
        if (matchesSiteList(currentUrl, blockedSites, comparison, true)) {
          setSiteLockEnabled(false);
          window.location.replace('about:blank');
          return true;
        }

        const shouldLock = matchesSiteList(currentUrl, lockedSites, comparison, false);
        setSiteLockEnabled(shouldLock);
      } catch (e) {
        // 설정 조회가 실패했을 때 이전 검사에서 등록한 beforeunload 잠금이 남으면
        // 사용자가 잠금을 해제했는데도 페이지 이동/닫기가 계속 방해될 수 있습니다.
        // 현재 URL/검사 세대가 여전히 유효할 때만 fail-safe로 해제합니다.
        if (isCurrentSiteSettingsCheck(checkGeneration, checkedHref)) {
          setSiteLockEnabled(false);
          // 읽기 오류가 해소되면 같은 페이지에서도 설정이 다시 적용되어야 합니다.
          siteSettingsRetryNeeded = !settingsRead && Boolean(chrome.runtime?.id);
        }
      } finally {
        if (checkGeneration === siteSettingsCheckGeneration) syncSiteSettingsFallback();
      }

      return false;
    }

    function initializeSiteSettingsRechecks() {
      if (siteSettingsRecheckerInitialized || window.self !== window.top) {
        return;
      }
      siteSettingsRecheckerInitialized = true;
      lastSiteSettingsHref = window.location.href;

      const recheckSiteSettings = () => {
        void applySiteSettingsAndCheckIfBlocked();
      };

      window.addEventListener('pageshow', event => {
        if (event.persisted) recheckSiteSettings();
        else recheckSiteSettingsIfNeeded();
      }, true);
      window.addEventListener('popstate', recheckSiteSettingsIfNeeded, true);
      window.addEventListener('hashchange', recheckSiteSettingsIfNeeded, true);
      document.addEventListener('visibilitychange', recheckSiteSettingsIfNeeded, true);
      try {
        if (window.navigation?.currentEntry && 'oncurrententrychange' in window.navigation) {
          window.navigation.addEventListener('currententrychange', recheckSiteSettingsIfNeeded);
          siteSettingsNavigationSupported = true;
        }
      } catch (_) {}
      syncSiteSettingsFallback();

      try {
        lunaToolsOnSyncChange(changes => {
          if (changes.lockedSites || changes.blockedSites) {
            matchers?.invalidate(changes);
            recheckSiteSettings();
          }
        });
      } catch (_) {
      }

    }

    // Install listeners before the first read to avoid a second unconditional read
    // and to catch changes while the first asynchronous request is outstanding.
    initializeSiteSettingsRechecks();
    return applySiteSettingsAndCheckIfBlocked();
  }

  // Keep the asynchronous boundary for both top frames and subframes.
  const isBlocked = await (window.self === window.top ? initializeTopFrameSiteSettings() : false);

  if (isBlocked) {
    return;
  }

  // Even the class/prototype and its static fields can be deferred until a
  // trusted right-button candidate, not just the instance and move handler.
  function createMouseGestureHandler() {
    class MouseGestureHandler {
      static MIN_DRAG_DISTANCE_SQ = 100;
      static MIN_FINAL_DISTANCE_SQ = 625;
      static MESSAGE_ACTION = 'perform-gesture';
      static RIGHT_MOUSE_BUTTON = 2;
      static RIGHT_MOUSE_BUTTON_MASK = 2;

      constructor() {
        this.isMouseDown = false;
        this.startX = 0;
        this.startY = 0;
        this.didMove = false;
        this.isTrustedSequence = false;
        this.suppressNextContextMenu = false;
        this.startEvent = null;

        // Motion is subscribed only during an accepted right-button press.
        this.handleMouseMove = this.handleMouseMove.bind(this);
        this.mouseMoveOptions = { capture: true, passive: true };
      }

      _resetPointerState() {
        if (this.isMouseDown) window.removeEventListener('mousemove', this.handleMouseMove, this.mouseMoveOptions);
        this.isMouseDown = false;
        this.didMove = false;
        this.isTrustedSequence = false;
        this.startEvent = null;
      }

      _resetState() {
        this._resetPointerState();
        this.suppressNextContextMenu = false;
      }

      handleMouseDown(event) {
        if (!event.isTrusted) return;
        if (this.isMouseDown || this.suppressNextContextMenu) this._resetState();
        if (event.button !== MouseGestureHandler.RIGHT_MOUSE_BUTTON ||
            event.buttons !== MouseGestureHandler.RIGHT_MOUSE_BUTTON_MASK ||
            event.defaultPrevented || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey ||
            lunaToolsIsProtectedInputEvent(event, { includeControls: true, includeActiveElement: false })) return;

        this.isMouseDown = true;
        window.addEventListener('mousemove', this.handleMouseMove, this.mouseMoveOptions);
        this.isTrustedSequence = true;
        this.startEvent = event;
        this.startX = event.clientX;
        this.startY = event.clientY;
        this.didMove = false;
        this.suppressNextContextMenu = false;
      }

      handleMouseMove(event) {
        if (!event.isTrusted || !this.isTrustedSequence) return;
        if (!this.isMouseDown) return;

        if (this.startEvent?.defaultPrevented || document.visibilityState === 'hidden' || !document.hasFocus()) {
          this._resetState();
          return;
        }
        // 페이지 밖에서 오른쪽 mouseup이 유실되어도 다음 실제 이동에서
        // 오래된 제스처 상태가 남지 않도록 현재 버튼 상태로 복구한다.
        if ((event.buttons & MouseGestureHandler.RIGHT_MOUSE_BUTTON_MASK) === 0) {
          this._resetState();
          return;
        }

        if (this.didMove) return;

        const deltaX = event.clientX - this.startX;
        const deltaY = event.clientY - this.startY;
        if ((deltaX ** 2 + deltaY ** 2) > MouseGestureHandler.MIN_DRAG_DISTANCE_SQ) {
          this.didMove = true;
        }
      }

      handleMouseUp(event) {
        if (!event.isTrusted || !this.isTrustedSequence) return;
        if (!this.isMouseDown) return;
        if (this.startEvent?.defaultPrevented || document.visibilityState === 'hidden' || !document.hasFocus()) {
          this._resetState();
          return;
        }
        if (event.button !== MouseGestureHandler.RIGHT_MOUSE_BUTTON) {
          this._resetState();
          return;
        }

        const hadGestureLikeDrag = this.didMove;
        const gestureDirection = this._determineGestureDirection(event.clientX, event.clientY);

        if (gestureDirection) {
          this.suppressNextContextMenu = true;
          this._sendGestureMessage(gestureDirection);
        } else if (hadGestureLikeDrag) {
          this.suppressNextContextMenu = true;
        }

        this._resetPointerState();
      }

      _determineGestureDirection(endX, endY) {
        const deltaX = endX - this.startX;
        const deltaY = endY - this.startY;
        const distanceSq = deltaX ** 2 + deltaY ** 2;

        if (distanceSq < MouseGestureHandler.MIN_FINAL_DISTANCE_SQ) {
          return null;
        }

        if (Math.abs(deltaY) > Math.abs(deltaX)) {
          return deltaY < 0 ? 'U' : 'D';
        }
        return deltaX > 0 ? 'R' : 'L';
      }

      _sendGestureMessage(gesture) {
        try {
          chrome.runtime.sendMessage({ action: MouseGestureHandler.MESSAGE_ACTION, gesture });
        } catch (error) {
        }
      }

      handleContextMenu(event) {
        if (!event.isTrusted) return;
        if (this.startEvent?.defaultPrevented) {
          this._resetState();
          return;
        }
        // Some platforms dispatch contextmenu on right-button down, before any
        // drag or mouseup. Keep tracking that sequence instead of discarding it;
        // an ordinary early right click must still be allowed to open its menu.
        if (this.isMouseDown) {
          if (this.didMove || this.suppressNextContextMenu) event.preventDefault();
          return;
        }
        if (this.didMove || this.suppressNextContextMenu) {
          event.preventDefault();
        }
        this._resetState();
      }

      handleBlur(event) {
        // The window capture listener also sees form controls losing focus.
        // Right-clicking outside one may blur it as part of this same gesture.
        if (!event.isTrusted || event.target !== window) return;
        if (this.isMouseDown || this.suppressNextContextMenu) {
          this._resetState();
        }
      }

      handleLifecycleReset(event) {
        if (event?.isTrusted === false) return;
        if (this.isMouseDown || this.suppressNextContextMenu) {
          this._resetState();
        }
      }

    }
    return new MouseGestureHandler();
  }

  // Keep the original event targets, phases and registration order, but build
  // gesture state and its bound move callback only on a real candidate press.
  // All other idle events have no state to reset or context menu to suppress.
  if (!/Edg\/|OPR\/|Whale\/|Vivaldi\//.test(navigator.userAgent)) {
    let mouseGesture;
    const captureOptions = { capture: true };
    const passiveCaptureOptions = { capture: true, passive: true };
    const dispatchGesture = event => {
      if (!mouseGesture) {
        if (event.type !== 'mousedown' || !event.isTrusted ||
            event.button !== 2 || event.buttons !== 2 ||
            event.defaultPrevented || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return;
        mouseGesture = createMouseGestureHandler();
      }

      switch (event.type) {
        case 'mousedown': mouseGesture.handleMouseDown(event); break;
        case 'mouseup': mouseGesture.handleMouseUp(event); break;
        case 'contextmenu': mouseGesture.handleContextMenu(event); break;
        case 'blur': mouseGesture.handleBlur(event); break;
        default: mouseGesture.handleLifecycleReset(event);
      }
    };
    window.addEventListener('mousedown', dispatchGesture, captureOptions);
    window.addEventListener('mouseup', dispatchGesture, captureOptions);
    window.addEventListener('contextmenu', dispatchGesture, captureOptions);
    window.addEventListener('blur', dispatchGesture, passiveCaptureOptions);
    window.addEventListener('pagehide', dispatchGesture, passiveCaptureOptions);
    window.addEventListener('pageshow', dispatchGesture, passiveCaptureOptions);
    window.addEventListener('pointercancel', dispatchGesture, passiveCaptureOptions);
    document.addEventListener('visibilitychange', dispatchGesture, passiveCaptureOptions);
    document.addEventListener('freeze', dispatchGesture, passiveCaptureOptions);
    document.addEventListener('resume', dispatchGesture, passiveCaptureOptions);
  }

  function createKeyboardNavigator() {
    const KB_NAV_CONFIG = Object.freeze({
      cache: { MAX_SIZE: 100, MAX_AGE_MS: 30 * 60 * 1000 },
      navigation: {
        RESET_DELAY_MS: 150,
        NAVIGATION_FALLBACK_RESET_MS: 2000,
        MIN_PAGE: 1,
        MAX_PAGE: 9999,
        DEBOUNCE_DELAY_MS: 100,
        ALLOWED_PROTOCOLS: new Set(['http:', 'https:'])
      },
      patterns: {
        pageQueryKeys: ['page', 'po', 'p'],
        pagePath: /(?:^|\/)page\/(\d{1,4})(?=[/?#]|$)/i,
        datePath: /\/(\d{4})\/(\d{1,2})\/(\d{1,2})(\/?)(?=[?#]|$)/,
        datePathPrefix: /\/\d{4}\/\d{1,2}\/\d{1,2}(?=\/|[?#]|$)/,
        // Intentional: nested numeric path segments (for example, /products/42/reviews)
        // are valid navigation targets for this feature. Do not restrict this to root paths.
        numericPath: /\/(\d{1,4})(?:[/?#]|$)/i,
        ignore: [
          /\/status\/\d{10,}/i,
          /\/commit\/\w{7,40}/i,
          /\/\d{8,}/i
        ]
      }
    });

    const KB_NAV_Utils = {
      debounce(func, waitMs) {
        let timeoutId = null;
        const debounced = function (...args) {
          debounced.cancel();
          timeoutId = setTimeout(() => {
            timeoutId = null;
            func.apply(this, args);
          }, waitMs);
        };
        // Ordinary typing, clicking and focus changes call cancel too. Avoid
        // crossing the browser timer API boundary when no navigation is queued.
        debounced.cancel = () => {
          if (timeoutId === null) return;
          clearTimeout(timeoutId);
          timeoutId = null;
        };
        return debounced;
      },
      throttle(func, waitMs) {
        let throttling = false;
        let lastArgs = null;
        let timeoutId = null;
        function throttled(...args) {
          lastArgs = args;
          if (!throttling) {
            throttling = true;
            func.apply(this, lastArgs);
            lastArgs = null;
            timeoutId = setTimeout(() => {
              throttling = false;
              if (lastArgs) throttled.apply(this, lastArgs);
            }, waitMs);
          }
        }
        throttled.cancel = () => {
          clearTimeout(timeoutId);
          throttling = false;
          lastArgs = null;
        };
        return throttled;
      },
      safeNavigationHref(parsed) {
        if (!KB_NAV_CONFIG.navigation.ALLOWED_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) return null;
        if (parsed.username || parsed.password) return null;
        return parsed.href;
      },
      normalizeNavigationUrl(candidateUrl, baseUrl = window.location.href) {
        if (!candidateUrl) return null;

        try {
          return this.safeNavigationHref(new URL(String(candidateUrl), baseUrl));
        } catch (_) {
          return null;
        }
      },
      isSafeNavigableUrl(candidateUrl) {
        return this.normalizeNavigationUrl(candidateUrl) !== null;
      }
    };

    class KB_NAV_LRUCache {
      constructor(maxSize, maxAgeMs) {
        this.maxSize = maxSize;
        this.maxAgeMs = maxAgeMs;
        this.cache = new Map();
      }
      get(key) {
        if (!this.cache.has(key)) return undefined;
        const item = this.cache.get(key);
        if (Date.now() - item.timestamp > this.maxAgeMs) {
          this.cache.delete(key);
          return undefined;
        }
        this.cache.delete(key);
        this.cache.set(key, item);
        return item.value;
      }
      set(key, value) {
        if (this.cache.has(key)) {
          this.cache.delete(key);
        } else if (this.cache.size >= this.maxSize) {
          const leastUsedKey = this.cache.keys().next().value;
          this.cache.delete(leastUsedKey);
        }
        this.cache.set(key, { value, timestamp: Date.now() });
      }
      clear() { this.cache.clear(); }
      removeExpired() {
        const now = Date.now();
        for (const [key, item] of this.cache.entries()) {
          if (now - item.timestamp > this.maxAgeMs) {
            this.cache.delete(key);
          }
        }
      }
    }

    class KB_NAV_UrlPageFinder {
      constructor() {
        this.urlPatternCache = new KB_NAV_LRUCache(KB_NAV_CONFIG.cache.MAX_SIZE, KB_NAV_CONFIG.cache.MAX_AGE_MS);
      }
      _createPagePatternInfo(url, pattern) {
        const match = pattern.exec(url);
        if (!match || !match[1]) return null;

        const pageNumber = parseInt(match[1], 10);
        if (isNaN(pageNumber) || pageNumber < KB_NAV_CONFIG.navigation.MIN_PAGE || pageNumber > KB_NAV_CONFIG.navigation.MAX_PAGE) {
          return null;
        }

        return {
          kind: 'page',
          regex: pattern,
          currentPage: pageNumber,
          originalMatch: match[0],
          originalPageText: match[1]
        };
      }
      _createDatePatternInfo(url) {
        const match = KB_NAV_CONFIG.patterns.datePath.exec(url);
        if (!match) return undefined;

        const year = parseInt(match[1], 10);
        const month = parseInt(match[2], 10);
        const day = parseInt(match[3], 10);
        if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
          return null;
        }

        const date = new Date(Date.UTC(year, month - 1, day));
        if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
          return null;
        }

        return {
          kind: 'date',
          year,
          month,
          day,
          monthWidth: match[2].length,
          dayWidth: match[3].length,
          trailingSlash: match[4]
        };
      }
      findPagePattern(url, parsedUrl) {
        const cachedResult = this.urlPatternCache.get(url);
        if (cachedResult !== undefined) return cachedResult;

        // Read only top-level query parameters. A nested URL such as
        // ?redirect=https://example.com/?page=2 must not become pagination.
        // Keep the first spelling/value per key, even if it is invalid.
        // Keep at most three candidates and stop on the highest priority.
        if (parsedUrl.search) {
          const keys = KB_NAV_CONFIG.patterns.pageQueryKeys;
          const queryEntries = [];
          for (const [queryKey, value] of parsedUrl.searchParams) {
            const rank = keys.indexOf(queryKey.toLowerCase());
            if (rank < 0 || queryEntries[rank] !== undefined) continue;
            queryEntries[rank] = null;
            if (!/^\d{1,4}$/.test(value)) continue;
            const currentPage = parseInt(value, 10);
            if (currentPage < KB_NAV_CONFIG.navigation.MIN_PAGE || currentPage > KB_NAV_CONFIG.navigation.MAX_PAGE) continue;
            queryEntries[rank] = {
              kind: 'query',
              queryKey,
              currentPage,
              pageWidth: /^0\d/.test(value) ? value.length : 0
            };
            if (rank === 0) break;
          }
          for (const patternInfo of queryEntries) {
            if (!patternInfo) continue;
            this.urlPatternCache.set(url, patternInfo);
            return patternInfo;
          }
        }

        const pathname = parsedUrl.pathname;

        // Path patterns must only inspect the pathname. Otherwise a URL placed
        // inside an unrelated query value (for example ?redirect=/page/2)
        // can be mistaken for the current page's own pagination route.
        const pathPagePatternInfo = this._createPagePatternInfo(pathname, KB_NAV_CONFIG.patterns.pagePath);
        if (pathPagePatternInfo) {
          this.urlPatternCache.set(url, pathPagePatternInfo);
          return pathPagePatternInfo;
        }

        // 연/월/일 경로는 가장 앞의 연도를 일반 페이지 번호로 오인하지 않고
        // 실제 달력 날짜로 처리합니다. 잘못된 날짜도 숫자 경로로 재해석하지 않습니다.
        const datePatternInfo = this._createDatePatternInfo(pathname);
        if (datePatternInfo !== undefined) {
          this.urlPatternCache.set(url, datePatternInfo);
          return datePatternInfo;
        }

        // A common article URL such as /2026/07/02/post-name contains a date
        // but is not itself a day-by-day archive URL. Never reinterpret its
        // leading year as a generic page number; allow rel=next/prev discovery
        // to handle the page instead.
        if (KB_NAV_CONFIG.patterns.datePathPrefix.test(pathname)) {
          this.urlPatternCache.set(url, null);
          return null;
        }

        const numericPatternInfo = this._createPagePatternInfo(pathname, KB_NAV_CONFIG.patterns.numericPath);
        if (numericPatternInfo) {
          this.urlPatternCache.set(url, numericPatternInfo);
          return numericPatternInfo;
        }

        this.urlPatternCache.set(url, null);
        return null;
      }
      generateNewUrl(currentUrl, patternInfo, direction, parsedUrl) {
        if (patternInfo.kind === 'date') {
          const { year, month, day, monthWidth, dayWidth, trailingSlash } = patternInfo;
          const nextDate = new Date(Date.UTC(year, month - 1, day));
          nextDate.setUTCDate(nextDate.getUTCDate() + direction);

          const nextYear = nextDate.getUTCFullYear();
          if (nextYear < 1000 || nextYear > 9999) return currentUrl;

          const nextMonth = String(nextDate.getUTCMonth() + 1).padStart(monthWidth, '0');
          const nextDay = String(nextDate.getUTCDate()).padStart(dayWidth, '0');
          const nextDatePath = `/${String(nextYear).padStart(4, '0')}/${nextMonth}/${nextDay}${trailingSlash}`;
          parsedUrl.pathname = parsedUrl.pathname.replace(KB_NAV_CONFIG.patterns.datePath, nextDatePath);
          return parsedUrl.href;
        }

        if (patternInfo.kind === 'query') {
          const { currentPage, queryKey, pageWidth } = patternInfo;
          const newPage = Math.min(
            KB_NAV_CONFIG.navigation.MAX_PAGE,
            Math.max(KB_NAV_CONFIG.navigation.MIN_PAGE, currentPage + direction)
          );
          if (newPage === currentPage) return currentUrl;

          // Preserve unrelated fields exactly, including a bare flag, %20 and
          // repeated filters. Replace the selected key once, as searchParams.set did.
          const fields = parsedUrl.search.slice(1).split('&');
          let written = 0;
          let replaced = false;
          for (const field of fields) {
            const separator = field.indexOf('=');
            const rawKey = separator === -1 ? field : field.slice(0, separator);
            const key = rawKey.includes('%') ? new URLSearchParams('?' + rawKey).keys().next().value : rawKey;
            if (key !== queryKey) {
              fields[written++] = field;
            } else if (!replaced) {
              fields[written++] = rawKey + '=' + String(newPage).padStart(pageWidth, '0');
              replaced = true;
            }
          }
          fields.length = written;
          parsedUrl.search = '?' + fields.join('&');
          return parsedUrl.href;
        }

        const { currentPage, originalMatch, originalPageText } = patternInfo;
        let newPage = currentPage + direction;
        newPage = Math.max(KB_NAV_CONFIG.navigation.MIN_PAGE, newPage);
        newPage = Math.min(KB_NAV_CONFIG.navigation.MAX_PAGE, newPage);
        if (newPage === currentPage) return currentUrl;
        // Preserve explicit zero padding, not the natural digit count (100 → 99).
        const pageWidth = /^0\d/.test(originalPageText) ? originalPageText.length : 0;
        const newPageText = String(newPage).padStart(pageWidth, '0');
        const newPageStringInMatch = originalMatch.replace(originalPageText, newPageText);
        // A terminal path such as /192 can also occur at the start of an IP
        // address. Restrict replacement to pathname so pagination cannot alter
        // the host, port, query, or fragment.
        parsedUrl.pathname = parsedUrl.pathname.replace(patternInfo.regex, newPageStringInMatch);
        return parsedUrl.href;
      }
      shouldIgnoreUrl(parsedUrl) {
        const pathname = parsedUrl.pathname;
        return KB_NAV_CONFIG.patterns.ignore.some(pattern => pattern.test(pathname));
      }
      clearCache() { this.urlPatternCache.clear(); }
      destroy() {
        this.clearCache();
      }
    }

    class KB_NAV_DomLinkFinder {
      // Navigation links are read live only on a qualified arrow-key action.
      // Both keydown and the delayed commit re-evaluate the DOM, so no observer
      // or periodic reactivation is needed on ordinary pages.
      static FOCUSABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON']);
      static MEDIA_TAGS = new Set(['VIDEO', 'AUDIO', 'CANVAS', 'IFRAME', 'EMBED', 'OBJECT']);
      static ARROW_KEY_ROLES = new Set([
        'application', 'combobox', 'grid', 'gridcell', 'listbox', 'menu', 'menubar',
        'menuitem', 'option', 'radio', 'searchbox', 'slider', 'spinbutton', 'tab',
        'tablist', 'textbox', 'tree', 'treegrid', 'treeitem'
      ]);
      isElementFocusableInput(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
        if (element.isContentEditable) return true;

        const tagName = String(element.tagName || '').toUpperCase();
        if (KB_NAV_DomLinkFinder.FOCUSABLE_TAGS.has(tagName)) {
          return !element.disabled;
        }
        if (KB_NAV_DomLinkFinder.MEDIA_TAGS.has(tagName)) {
          return true;
        }

        const role = String(element.getAttribute?.('role') || '').toLowerCase();
        if (KB_NAV_DomLinkFinder.ARROW_KEY_ROLES.has(role)) return true;

        return Boolean(element.matches?.('.CodeMirror, .monaco-editor, .ace_editor'));
      }
      findNavigationLink(direction) {
        // Only the requested direction can be used. Stop on its first safe,
        // visible match and repeat the live lookup at the delayed commit.
        const desiredRel = direction > 0 ? /(?:^|\s)next(?:\s|$)/i : /(?:^|\s)prev(?:\s|$)/i;
        const links = document.querySelectorAll('a[rel][href], link[rel][href]');
        const isUsableRelElement = (element) => {
          if (element.tagName === 'LINK') return true;
          if (element.hidden || !element.getClientRects?.().length) return false;
          // visibility:hidden leaves both offsetParent and client rects intact.
          return window.getComputedStyle(element).visibility === 'visible';
        };

        for (const link of links) {
          if (!desiredRel.test(link.rel || link.getAttribute('rel') || '')) continue;
          // Resolve relative pagination links exactly as the document does,
          // including <base href> and an element-specific base URI.
          const safeHref = KB_NAV_Utils.normalizeNavigationUrl(
            link.getAttribute('href') || link.href,
            link.baseURI || document.baseURI || window.location.href
          );
          if (!safeHref || safeHref === window.location.href || !isUsableRelElement(link)) continue;

          return safeHref;
        }
        return null;
      }
    }

    class KeyboardPageNavigator {
      constructor() {
        this.urlPageFinder = new KB_NAV_UrlPageFinder();
        this.domLinkFinder = new KB_NAV_DomLinkFinder();
        this.isNavigating = false;
        this.navigationResetTimer = null;
        this._debouncedProcessKey = KB_NAV_Utils.debounce(
          this._processNavigationKey.bind(this),
          KB_NAV_CONFIG.navigation.DEBOUNCE_DELAY_MS
        );
      }
      cancel() {
        this._debouncedProcessKey.cancel();
      }
      settleNavigation() {
        this._debouncedProcessKey.cancel();
        this._clearNavigationResetTimer();
        this.isNavigating = false;
        this.urlPageFinder.clearCache();
      }
      handleArrow(event) {
        // A newer key always supersedes any pending navigation.
        this.cancel();
        if (this._shouldIgnoreKeyEvent(event)) return;
        const direction = event.key === 'ArrowRight' ? 1 : -1;

        const currentUrl = window.location.href;

        // SPA가 class/style만 바꿔 링크를 교체해도 현재 DOM 기준으로 찾는다.
        const safeTargetUrl = this._determineTargetUrl(currentUrl, direction);
        if (!safeTargetUrl || safeTargetUrl === currentUrl) return;

        event.preventDefault();
        event.stopPropagation();
        this._debouncedProcessKey(direction, currentUrl);
      }
      _shouldIgnoreKeyEvent(event) {
        const eventPath = typeof event.composedPath === 'function' ? event.composedPath() : [];
        const candidates = [...eventPath, event.target, document.activeElement];
        return candidates.some(candidate => this.domLinkFinder.isElementFocusableInput(candidate));
      }
      _processNavigationKey(direction, sourceUrl) {
        // 100ms 대기 중 입력란으로 이동하거나 SPA 주소가 바뀌면 이전 키로
        // 새 페이지를 이동시키지 않습니다. blur를 놓친 경우도 실행 직전에 확인합니다.
        if (this.isNavigating || document.visibilityState === 'hidden' || !document.hasFocus() ||
            lunaToolsIsProtectedInputEvent({ target: document.activeElement }, { includeControls: true })) return;
        const currentUrl = window.location.href;
        if (currentUrl !== sourceUrl) return;
        // The SPA can replace or hide rel=next/prev between keydown and
        // this debounced callback. Re-read the current link.
        const safeTargetUrl = this._determineTargetUrl(currentUrl, direction);
        if (safeTargetUrl && safeTargetUrl !== currentUrl) {
          this.isNavigating = true;
          try {
            window.location.assign(safeTargetUrl);
            // Full-document navigation destroys this context. Same-document
            // navigation fires hashchange/popstate. If navigation is cancelled,
            // this fallback prevents a permanent keyboard-navigation lock.
            this._resetNavigationFlagAfterDelay(KB_NAV_CONFIG.navigation.NAVIGATION_FALLBACK_RESET_MS);
          } catch (_) {
            this._resetNavigationFlagAfterDelay();
          }
        } else {
          this._resetNavigationFlagAfterDelay();
        }
      }
      _determineTargetUrl(currentUrl, direction) {
        // Keep one private URL per decision. Generation can mutate it only
        // after the ignore and pattern checks. The delayed commit starts fresh.
        const parsedUrl = new URL(currentUrl);
        if (this.urlPageFinder.shouldIgnoreUrl(parsedUrl)) return null;
        const urlPatternInfo = this.urlPageFinder.findPagePattern(currentUrl, parsedUrl);
        if (urlPatternInfo) {
          const targetUrl = this.urlPageFinder.generateNewUrl(currentUrl, urlPatternInfo, direction, parsedUrl);
          // Generation mutates this decision's private URL. Validate it
          // directly. The rel-link path already resolves and validates its URL.
          if (targetUrl !== currentUrl) return KB_NAV_Utils.safeNavigationHref(parsedUrl);
        }
        return this.domLinkFinder.findNavigationLink(direction);
      }
      _clearNavigationResetTimer() {
        if (this.navigationResetTimer !== null) {
          clearTimeout(this.navigationResetTimer);
          this.navigationResetTimer = null;
        }
      }
      _resetNavigationFlagAfterDelay(delayMs = KB_NAV_CONFIG.navigation.RESET_DELAY_MS) {
        this._clearNavigationResetTimer();
        this.navigationResetTimer = setTimeout(() => {
          this.navigationResetTimer = null;
          this.isNavigating = false;
        }, delayMs);
      }
      destroy() {
        this._clearNavigationResetTimer();
        this._debouncedProcessKey.cancel();
        if (this.urlPageFinder) this.urlPageFinder.destroy();
      }
    }
    return new KeyboardPageNavigator();
  }

  // Preserve listener order and capture phases, including cancellation during
  // the debounce window. Build the finders only on the first real arrow key.
  if (window.self === window.top) {
    const installNavigation = () => {
      let navigation;
      const cancel = () => navigation?.cancel();
      const settled = () => navigation?.settleNavigation();
      const show = event => { if (event.persisted) settled(); };
      const keydown = event => {
        if (!event.isTrusted) return;
        // Shift+Arrow selects text. Cancel earlier navigation on modified
        // or protected input without building page finders for those keys.
        const key = event.key;
        if ((key !== 'ArrowLeft' && key !== 'ArrowRight') ||
            event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
            event.defaultPrevented || event.isComposing ||
            lunaToolsIsProtectedInputEvent(event, { includeControls: true })) {
          cancel();
          return;
        }
        navigation ??= createKeyboardNavigator();
        navigation.handleArrow(event);
      };
      const hide = event => {
        if (event.persisted) return;
        listen('removeEventListener');
        navigation?.destroy();
        navigation = null;
      };
      const listen = method => {
        document[method]('keydown', keydown);
        document[method]('pointerdown', cancel, true);
        document[method]('focusin', cancel, true);
        document[method]('visibilitychange', cancel, true);
        document[method]('freeze', cancel, true);
        document[method]('resume', cancel, true);
        window[method]('blur', cancel, true);
        window[method]('pageshow', show);
        window[method]('pagehide', hide);
        window[method]('hashchange', settled);
        window[method]('popstate', settled);
      };
      listen('addEventListener');
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', installNavigation, { once: true });
    } else {
      installNavigation();
    }
  }

  // The manifest injects this script in every frame. Keep the listener in
  // its original position but build video state only when a shortcut is used.
  let pipHandler, rotator;
  // Both media shortcuts used document capture and disjoint modifiers.
  // One common guard avoids a second callback on all ordinary key presses,
  // including keys inside iframes. Preserve each action's own propagation.
  document.addEventListener('keydown', event => {
    if (!event.ctrlKey || !event.shiftKey || event.metaKey ||
        !event.isTrusted || event.repeat || event.defaultPrevented || event.isComposing) return;
    if (event.altKey) {
      if (event.code !== 'KeyR' ||
          lunaToolsIsProtectedInputEvent(event, { allowNonEditableControls: true })) return;
      rotator ??= createVideoRotator();
      rotator.rotate(event);
      return;
    }
    if (event.code !== 'KeyP' && event.key?.toUpperCase() !== 'P') return;
    if (lunaToolsIsProtectedInputEvent(event, { allowNonEditableControls: true })) return;
    event.preventDefault();
    event.stopPropagation();
    pipHandler ??= createPictureInPictureHandler();
    void pipHandler.toggle().catch(error => console.warn('LunaTools: PiP 전환 실패', error));
  }, true);

  function createPictureInPictureHandler() {
    class PictureInPictureHandler {
      static PIP_RESTRICTED_ATTRIBUTES = ['disablePictureInPicture'];
      static PLAYBACK_START_TIMEOUT_MS = 3000;

      constructor() {
        this._overrideStates = new WeakMap();
        this._isToggling = false;
      }

      _findBestVideoCandidate() {
        const videos = lunaToolsFindElementsAcrossShadowRoots('video');
        if (videos.length === 0) return null;

        // Camera, screen-share, and WebRTC videos can play through srcObject
        // while src/currentSrc and <source> are all absent.
        const hasPlayableSource = (v) => Boolean(
          v.srcObject || v.hasAttribute('src') || v.querySelector('source') || v.currentSrc
        );

        const isPlayableAndVisible = (v) => {
          if (!(v.readyState > 0) || !hasPlayableSource(v) ||
              !(v.offsetHeight > 0 && v.offsetWidth > 0)) return false;
          const style = getComputedStyle(v);
          return style.visibility === 'visible' && style.display !== 'none' && style.opacity !== '0';
        }

        const scoreVideo = (v) => {
          // Each ranking pass contains only strict candidates or only
          // fallback candidates. The visibility bonus is constant within it.
          let score = candidateVideos.length ? 100 : 0;
          if (!v.paused) score += 50;
          if (!v.muted) score += 20;
          const area = v.offsetWidth * v.offsetHeight;
          if (area > 0) {
              score += Math.min(area, 1000000) / 10000;
          }
          const rect = v.getBoundingClientRect();
          const isInViewport = rect.top < window.innerHeight && rect.bottom >= 0 &&
                               rect.left < window.innerWidth && rect.right >= 0;
          if (isInViewport) {
              score += 30;
          }
          return score;
        };

        const candidateVideos = videos.filter(v => isPlayableAndVisible(v));

        if (candidateVideos.length === 0) {
            const lessStrictVideos = videos.filter(v => hasPlayableSource(v) && (v.offsetWidth > 0 || v.offsetHeight > 0 || v.videoWidth > 0 || v.videoHeight > 0));
            if(lessStrictVideos.length > 0) {
              return lunaToolsHighestScore(lessStrictVideos, scoreVideo);
            }
            return null;
        }

        // A large paused video can otherwise outscore the video actually playing.
        const playingVideos = candidateVideos.filter(video => !video.paused && !video.ended);
        const prioritizedVideos = playingVideos.length > 0 ? playingVideos : candidateVideos;
        return lunaToolsHighestScore(prioritizedVideos, scoreVideo);
      }

      _captureVideoState(videoElement) {
        const attributeStates = new Map();
        PictureInPictureHandler.PIP_RESTRICTED_ATTRIBUTES.forEach(attr => {
          attributeStates.set(attr, {
            present: videoElement.hasAttribute(attr),
            value: videoElement.getAttribute(attr)
          });
        });

        return {
          attributeStates,
          hadOwnDisablePictureInPicture: Object.prototype.hasOwnProperty.call(videoElement, 'disablePictureInPicture'),
          ownDisablePictureInPictureDescriptor: Object.getOwnPropertyDescriptor(videoElement, 'disablePictureInPicture'),
          disablePictureInPictureValue: Boolean(videoElement.disablePictureInPicture),
          muted: videoElement.muted,
          paused: videoElement.paused,
          playbackChanged: false,
          muteRestorePending: false,
          restored: false
        };
      }

      _removePiPRestrictions(videoElement) {
          PictureInPictureHandler.PIP_RESTRICTED_ATTRIBUTES.forEach(attr => {
              if (videoElement.hasAttribute(attr)) {
                  try {
                      videoElement.removeAttribute(attr);
                  } catch (e) {
                  }
              }
          });
      }

      _restoreVideoState(videoElement, state) {
        if (!state || state.restored) return;
        state.restored = true;

        for (const [attr, attrState] of state.attributeStates) {
          try {
            if (attrState.present) {
              videoElement.setAttribute(attr, attrState.value ?? '');
            } else {
              videoElement.removeAttribute(attr);
            }
          } catch (_) {
          }
        }

        try {
          if (state.hadOwnDisablePictureInPicture && state.ownDisablePictureInPictureDescriptor) {
            Object.defineProperty(videoElement, 'disablePictureInPicture', state.ownDisablePictureInPictureDescriptor);
          } else {
            delete videoElement.disablePictureInPicture;
          }
        } catch (_) {
          try {
            videoElement.disablePictureInPicture = state.disablePictureInPictureValue;
          } catch (_) {
          }
        }

        if (state.playbackChanged) {
          this._restoreTemporaryMute(videoElement, state);
          if (state.paused && !videoElement.paused) {
            try {
              videoElement.pause();
            } catch (_) {
            }
          }
        }

        this._overrideStates.delete(videoElement);
      }

      _restoreTemporaryMute(videoElement, state) {
        if (!state?.muteRestorePending) return;
        try {
          videoElement.muted = state.muted;
          state.muteRestorePending = false;
        } catch (_) {
        }
      }

      async _ensureVideoReady(videoElement) {
        if (!videoElement) {
          return;
        }
        if (videoElement.readyState >= HTMLMediaElement.HAVE_METADATA) {
          return;
        }
        if (videoElement.readyState < HTMLMediaElement.HAVE_METADATA) {
          try {
            await new Promise((resolve, reject) => {
              let timeoutId = null;
              const onLoadedMetadata = () => {
                clearTimeout(timeoutId);
                videoElement.removeEventListener('loadedmetadata', onLoadedMetadata);
                videoElement.removeEventListener('error', onError);
                resolve();
              };
              const onError = (event) => {
                clearTimeout(timeoutId);
                videoElement.removeEventListener('loadedmetadata', onLoadedMetadata);
                videoElement.removeEventListener('error', onError);
                resolve();
              };

              videoElement.addEventListener('loadedmetadata', onLoadedMetadata);
              videoElement.addEventListener('error', onError);

              if (videoElement.readyState === 0 && videoElement.networkState === HTMLMediaElement.NETWORK_EMPTY && (videoElement.src || videoElement.querySelector('source[src]')?.src) ) {
                  videoElement.load();
              }

              timeoutId = setTimeout(() => {
                videoElement.removeEventListener('loadedmetadata', onLoadedMetadata);
                videoElement.removeEventListener('error', onError);
                resolve();
              }, 3000);
            });
          } catch (loadError) {
          }
        }
      }

      async _attemptEnterPiPWithOverrides(targetVideo) {
          if (targetVideo.disablePictureInPicture) {
              try {
                  Object.defineProperty(targetVideo, 'disablePictureInPicture', {
                      configurable: true, writable: true, value: false
                  });
                  if (targetVideo.disablePictureInPicture) {
                      targetVideo.disablePictureInPicture = false;
                  }
              } catch (eDefineProp) {
                  try {
                      targetVideo.disablePictureInPicture = false;
                  } catch (eDirectAssign) {
                  }
              }
          }
          await targetVideo.requestPictureInPicture();
      }

      async toggle() {
        if (this._isToggling) return;
        this._isToggling = true;

        try {
          if (document.pictureInPictureElement) {
            const activeVideo = document.pictureInPictureElement;
            try {
              await document.exitPictureInPicture();
            } catch (error) {
            }
            if (document.pictureInPictureElement !== activeVideo) {
              this._restoreVideoState(activeVideo, this._overrideStates.get(activeVideo));
            }
            return;
          }

          const targetVideo = this._findBestVideoCandidate();
          if (!targetVideo) {
            return;
          }

          await this._ensureVideoReady(targetVideo);
          const overrideState = this._captureVideoState(targetVideo);
          this._overrideStates.set(targetVideo, overrideState);
          this._removePiPRestrictions(targetVideo);
          let enteredPictureInPicture = false;

          try {
            if (targetVideo.paused && (targetVideo.videoWidth < 100 || targetVideo.videoHeight < 100)) {
                let playbackTimeoutId = null;
                let playbackTimedOut = false;
                try {
                    overrideState.playbackChanged = true;
                    overrideState.muteRestorePending = !targetVideo.muted;
                    targetVideo.muted = true;
                    // play() can remain pending while a stream buffers. Bound
                    // this temporary playback attempt so it cannot retain the
                    // toggle lock, mute state and PiP overrides indefinitely.
                    await Promise.race([
                        targetVideo.play(),
                        new Promise(resolve => {
                            playbackTimeoutId = setTimeout(() => {
                                playbackTimedOut = true;
                                resolve();
                            }, PictureInPictureHandler.PLAYBACK_START_TIMEOUT_MS);
                        })
                    ]);
                    // The enclosing finally restores playback/attributes and
                    // releases the lock. Do not enter PiP after a timed-out play.
                    if (playbackTimedOut) return;
                } catch(playError) {
                } finally {
                    if (playbackTimeoutId !== null) clearTimeout(playbackTimeoutId);
                }
            }

            await targetVideo.requestPictureInPicture();
            enteredPictureInPicture = true;
            this._addLeavePiPListener(targetVideo, overrideState);
          } catch (initialError) {
            const isPipDisabledError = initialError.name === 'InvalidStateError' &&
                                       (initialError.message.includes('disablePictureInPicture') ||
                                        initialError.message.toLowerCase().includes('picture-in-picture is disabled'));

            if (isPipDisabledError) {
                try {
                    await this._attemptEnterPiPWithOverrides(targetVideo);
                    enteredPictureInPicture = true;
                    this._addLeavePiPListener(targetVideo, overrideState);
                } catch (finalAttemptError) {
                }
            } else {
            }
          } finally {
            if (enteredPictureInPicture && overrideState.playbackChanged) {
              // A small paused video may need a temporary muted play() to make
              // PiP available. Restore its original sound state as soon as PiP
              // starts; otherwise the entire PiP session stays unintentionally
              // silent until the user closes the floating player.
              this._restoreTemporaryMute(targetVideo, overrideState);
            }
            if (!enteredPictureInPicture) {
              this._restoreVideoState(targetVideo, overrideState);
            }
          }
        } finally {
          this._isToggling = false;
        }
      }

      _addLeavePiPListener(videoElement, overrideState) {
          videoElement.addEventListener('leavepictureinpicture', () => {
            this._restoreVideoState(videoElement, overrideState);
          }, { once: true });
      }
    }
    return new PictureInPictureHandler();
  }

  function initializeTextConverter() {
    'use strict';
    const kstResultFormatters = new Map();

    const Config = {
        MAX_CONVERSION_TEXT_LENGTH: 5000,
        MAX_CONVERSION_RESULTS: 100,
        EXCHANGE_RATE_CACHE_DURATION_MS: 24 * 60 * 60 * 1000,
        EXCHANGE_RATE_STORAGE_KEY: 'lunaToolsExchangeRateTableV1',
        EXCHANGE_RATE_BASE_CURRENCY: 'EUR',
        EXCHANGE_RATE_FETCH_ACTION: 'fetchLunaToolsExchangeRate',
        EXCHANGE_RATE_REFRESH_ACTION: 'refreshLunaToolsExchangeRateTable',
        FIXED_EURO_CONVERSION_RATES: Object.freeze({ BGN: 1.95583 }),
        POPUP_OFFSET_X: 10,
        POPUP_OFFSET_Y: 10,
        POPUP_SCREEN_MARGIN: 10,
        DEFAULT_TARGET_CURRENCY: 'KRW',
        KOREAN_NUMERALS_MAP: { '일': '1', '이': '2', '삼': '3', '사': '4', '오': '5', '육': '6', '칠': '7', '팔': '8', '구': '9' },
        KOREAN_MAJOR_UNITS: [
            { name: '경', value: 10000000000000000 },
            { name: '조', value: 1000000000000 },
            { name: '억', value: 100000000 },
            { name: '만', value: 10000 }
        ],
        KOREAN_SUB_UNITS: [{ name: '천', value: 1000 }, { name: '백', value: 100 }],
        // [수정됨] finance/press style suffixes(bn/bln/mn/mln/tn/tln) 추가
        MAGNITUDE_WORDS_EN: {
            'thousand': 1000, 'million': 1000000, 'billion': 1000000000, 'trillion': 1000000000000,
            'mn': 1000000, 'mln': 1000000,
            'bn': 1000000000, 'bln': 1000000000,
            'tn': 1000000000000, 'tln': 1000000000000
        },
        CURRENCY_FLAGS: {
            'USD': '🇺🇸', 'EUR': '🇪🇺', 'JPY': '🇯🇵', 'GBP': '🇬🇧', 'AUD': '🇦🇺', 'CAD': '🇨🇦', 'CHF': '🇨🇭', 'CNY': '🇨🇳', 'HKD': '🇭🇰', 'NZD': '🇳🇿', 'SEK': '🇸🇪', 'KRW': '🇰🇷', 'SGD': '🇸🇬', 'NOK': '🇳🇴', 'MXN': '🇲🇽', 'INR': '🇮🇳', 'ZAR': '🇿🇦', 'TRY': '🇹🇷', 'BRL': '🇧🇷', 'DKK': '🇩🇰', 'PLN': '🇵🇱', 'THB': '🇹🇭', 'IDR': '🇮🇩', 'HUF': '🇭🇺', 'CZK': '🇨🇿', 'ILS': '🇮🇱', 'PHP': '🇵🇭', 'MYR': '🇲🇾', 'RON': '🇷🇴', 'BGN': '🇧🇬', 'ISK': '🇮🇸',
        },
        UNIT_CATEGORY_ICONS: {
            length: '📏', mass: '⚖️', volume: '💧', temperature: '🌡️', time: '🕒',
            area: '📐', digital_storage: '💾', data_rate: '⚡️', speed: '🚗', pressure: '💨'
        },
        CATEGORY_BASE_UNITS: { length: 'm', mass: 'kg', volume: 'L', area: 'm²' },
        CURRENCY_PATTERNS: [
            // NT$ must not fall through to USD. RMB uses the existing CNY rate.
            { code: 'TWD', regex: /(?:NT|TW)[\t\p{Zs}]*[$＄]|TWD|(?:대만|타이완)[\t\p{Zs}]*달러/giu },
            { code: 'CNY', regex: /RMB|人民[币幣]/giu },
            // 국가 접두사가 붙은 통화 기호를 일반 $·¥보다 구체적인 후보로 인식합니다.
            // 기호 사이의 가로 공백은 허용하되 다른 줄의 금액과 합치지 않습니다.
            { code: 'CAD', regex: /캐나다\s*달러|캐나다달러|CA[^\S\r\n\u2028\u2029]*[\$＄]|C[\$＄]|CAD/giu }, { code: 'AUD', regex: /호주\s*달러|호주달러|AU[^\S\r\n\u2028\u2029]*[\$＄]|A[\$＄]|AUD/giu }, { code: 'CHF', regex: /스위스\s*프랑|스위스프랑|CHF|SFr\./giu }, { code: 'SGD', regex: /싱가포르\s*달러|싱가포르달러|SG[^\S\r\n\u2028\u2029]*[\$＄]|S[\$＄]|SGD/giu }, { code: 'HKD', regex: /홍콩\s*달러|홍콩달러|HK[^\S\r\n\u2028\u2029]*[\$＄]|HKD/giu }, { code: 'NZD', regex: /뉴질랜드\s*달러|뉴질랜드달러|NZ[^\S\r\n\u2028\u2029]*[\$＄]|NZD/giu }, { code: 'MXN', regex: /멕시코\s*페소|멕시코페소|(?:Mex|MX)[^\S\r\n\u2028\u2029]*[\$＄]|MXN/giu }, { code: 'BRL', regex: /브라질\s*헤알|헤알|R[\$＄]|BRL/giu }, { code: 'PHP', regex: /필리핀\s*페소|필리핀페소|₱|PHP/giu }, { code: 'MYR', regex: /말레이시아\s*링깃|링깃|RM|MYR/giu }, { code: 'GBP', regex: /파운드\s*스털링|영국\s*파운드|GBP\s*[£￡]|[£￡]\s*GBP/giu }, { code: 'JPY', regex: /일본\s*엔화|일본\s*엔|엔화|엔|円|JP[^\S\r\n\u2028\u2029]*[¥￥]|[¥￥]|JPY/giu }, { code: 'EUR', regex: /유로|€|EUR/giu }, { code: 'CNY', regex: /중국\s*위안화|중국\s*위안|위안화|위안|CN[^\S\r\n\u2028\u2029]*[¥￥]|元|CNY|인민폐|런민비/giu }, { code: 'KRW', regex: /원|₩|KRW|한국\s*원|대한민국\s*원/giu }, { code: 'INR', regex: /인도\s*루피|인도루피|루피(?!아)|₹|Rs\.?|INR/giu }, { code: 'TRY', regex: /터키\s*리라|튀르키예\s*리라|리라|₺|TRY/giu }, { code: 'IDR', regex: /인도네시아\s*루피아|루피아|Rp|IDR/giu }, { code: 'PLN', regex: /폴란드\s*즐로티|즐로티|zł|PLN/giu }, { code: 'ILS', regex: /이스라엘\s*셰켈|셰켈|₪|ILS/giu }, { code: 'THB', regex: /태국\s*바트|바트|밧|฿|THB/giu }, { code: 'SEK', regex: /스웨덴\s*크로나|스웨덴크로나|SEK(?:kr)?|(?:krSEK)/giu }, { code: 'NOK', regex: /노르웨이\s*크로나|노르웨이크로나|NOK(?:kr)?|(?:krNOK)/giu }, { code: 'DKK', regex: /덴마크\s*크로나|덴마크크로나|DKK(?:kr)?|(?:krDKK)/giu }, { code: 'ISK', regex: /아이슬란드\s*크로나|아이슬란드크로나|ISK(?:kr)?|(?:krISK)/giu }, 
            // [수정됨] ZAR의 R을 단어 경계(\b)로 감쌈
            { code: 'ZAR', regex: /남아프리카\s*공화국\s*랜드|남아공\s*랜드|랜드|\bR\b|ZAR/giu }, 
            { code: 'RON', regex: /루마니아\s*레우|레우|lei|RON/giu }, { code: 'CZK', regex: /체코\s*코루나|코루나|Kč|CZK/giu }, { code: 'HUF', regex: /헝가리\s*포린트|포린트|Ft|HUF/giu }, { code: 'BGN', regex: /불가리아\s*레프|레프|лв|BGN/giu }, { code: 'GBP', regex: /파운드|[£￡]|GBP/giu }, { code: 'USD', regex: /미국\s*달러|달러|U\.?S\.?[^\S\r\n\u2028\u2029]*[\$＄]|[\$＄]|USD|불/giu },
        ],
        UNIT_CONVERSION_CONFIG: {
            length: [
                { names: ['inch', 'inches', 'in', '"', '인치'], target_unit_code: 'cm', factor: 2.54, to_base_unit_factor: 0.0254, regex: /([\d\.,]+)\s*(inch(?:es)?|in|"|인치)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!\s*(?:²|\^\s*2))/giu, additional_outputs: [{ unit: 'ft', from_base_unit_factor: 1/0.3048, precision: 3 }, { unit: 'm', from_base_unit_factor: 1, precision: 3 }], category: 'length' },
                { names: ['foot', 'feet', 'ft', "'", '피트'], target_unit_code: 'm', factor: 0.3048, to_base_unit_factor: 0.3048, regex: /([\d\.,]+)\s*(foot|feet|ft|'|피트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!\s*(?:²|\^\s*2))/giu, additional_outputs: [{ unit: 'cm', from_base_unit_factor: 100, precision: 1 }, { unit: 'inch', from_base_unit_factor: 1/0.0254, precision: 2 }], category: 'length' },
                { names: ['yard', 'yards', 'yd', '야드'], target_unit_code: 'm', factor: 0.9144, to_base_unit_factor: 0.9144, regex: /([\d\.,]+)\s*(yard(?:s)?|yd|야드)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!\s*(?:²|\^\s*2))/giu, category: 'length' },
                { names: ['mile', 'miles', 'mi', '마일'], target_unit_code: 'km', factor: 1.60934, to_base_unit_factor: 1609.34, regex: /([\d\.,]+)\s*(mile(?:s)?|mi|마일)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!\s*(?:²|\^\s*2|\/\s*h\b|per\s+hour\b))/giu, category: 'length' },
                { names: ['mm', 'millimeter', 'millimeters', 'millimetre', 'millimetres', '밀리미터'], target_unit_code: 'inch', factor: 1/25.4, to_base_unit_factor: 0.001, regex: /([\d\.,]+)\s*(mm|millimet(?:er|re)s?|밀리미터)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!\s*(?:²|\^\s*2|\/\s*s\b|per\s+second\b))/giu, is_metric: true, target_unit_name: '인치', category: 'length', target_precision: 2 },
                { names: ['cm', '센티미터', '센치'], target_unit_code: 'inch', factor: 1/2.54, to_base_unit_factor: 0.01, regex: /([\d\.,]+)\s*(cm|센티미터|센치)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!\s*(?:²|\^\s*2|\/\s*s\b|per\s+second\b))/giu, is_metric: true, target_unit_name: '인치', additional_outputs: [{unit: 'm', from_base_unit_factor: 1, precision: 3}], category: 'length' },
                { names: ['m', '미터'], target_unit_code: 'ft', factor: 1/0.3048, to_base_unit_factor: 1, regex: /([\d\.,]+)\s*(m|미터)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!\s*(?:²|\^\s*2|\/\s*s\b|per\s+second\b))(?!i)(?!l)(?!o)(?!y)(?!a)(?!k)/giu, is_metric: true, target_unit_name: '피트', additional_outputs: [{unit: 'km', from_base_unit_factor: 0.001, precision:4}, {unit: 'inch', from_base_unit_factor: 1/0.0254, precision:1}], category: 'length' },
                { names: ['km', '킬로미터'], target_unit_code: 'mile', factor: 1/1.60934, to_base_unit_factor: 1000, regex: /([\d\.,]+)\s*(km|킬로미터)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!\s*(?:²|\^\s*2|\/\s*(?:h|s)\b|per\s+(?:hour|second)\b))/giu, is_metric: true, target_unit_name: '마일', additional_outputs: [{unit: 'm', from_base_unit_factor: 1, precision:0}], category: 'length' },
            ],
            mass: [
                { names: ['ounce', 'ounces', 'oz', '온스'], target_unit_code: 'g', factor: 28.3495, to_base_unit_factor: 0.0283495, regex: /([\d\.,]+)\s*(ounce(?:s)?|oz|온스)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, category: 'mass', target_precision: 0 },
                { names: ['lb', 'lbs'], target_unit_code: 'kg', factor: 0.453592, to_base_unit_factor: 0.453592, regex: /([\d\.,]+)\s*(lb(?:s)?)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, id: 'lb', category: 'mass' },
                { names: ['pound', 'pounds', '파운드'], target_unit_code: 'kg', factor: 0.453592, to_base_unit_factor: 0.453592, regex: /([\d\.,]+)\s*(파운드|pound(?:s)?)(?!\s*스털링)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, id: 'pound_mass_word', category: 'mass' },
                { names: ['g', '그램'], target_unit_code: 'oz', factor: 1/28.3495, to_base_unit_factor: 0.001, regex: /([\d\.,]+)\s*(g|그램)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!a)(?!p)/giu, is_metric: true, target_unit_name: '온스', category: 'mass' },
                { names: ['kg', '킬로그램'], target_unit_code: 'lb', factor: 1/0.453592, to_base_unit_factor: 1, regex: /([\d\.,]+)\s*(kg|킬로그램)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, is_metric: true, target_unit_name: '파운드', category: 'mass' },
            ],
            volume: [
                { names: ['fluid ounce', '액량온스', 'fl oz'], target_unit_code: 'mL', factor: 29.5735, to_base_unit_factor: 0.0295735, regex: /([\d\.,]+)\s*(fluid\s+ounces?|fl(?:uid)?\.?\s*oz\.?|액량온스|플루이드온스)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, category: 'volume', target_precision: 0 },
                { names: ['pint', 'pints', 'pt', '파인트'], target_unit_code: 'L', factor: 0.473176, to_base_unit_factor: 0.473176, regex: /([\d\.,]+)\s*(pint(?:s)?|pt|파인트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, category: 'volume' },
                { names: ['quart', 'quarts', 'qt', '쿼트'], target_unit_code: 'L', factor: 0.946353, to_base_unit_factor: 0.946353, regex: /([\d\.,]+)\s*(quart(?:s)?|qt|쿼트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, category: 'volume' },
                { names: ['gallon', 'gallons', 'gal', '갤런'], target_unit_code: 'L', factor: 3.78541, to_base_unit_factor: 3.78541, regex: /([\d\.,]+)\s*(gallon(?:s)?|gal|갤런)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, category: 'volume' },
                { names: ['mL', '밀리리터'], target_unit_code: 'fl oz', factor: 1/29.5735, to_base_unit_factor: 0.001, regex: /([\d\.,]+)\s*(ml|밀리리터)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, is_metric: true, target_unit_name: '액량온스', category: 'volume' },
                { names: ['L', '리터'], target_unit_code: 'gallon', factor: 1/3.78541, to_base_unit_factor: 1, regex: /([\d\.,]+)\s*(L|l|리터)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!b)(?!k)(?!s)/giu, is_metric: true, target_unit_name: '갤런', category: 'volume' },
            ],
            temperature: [
                { names: ['Fahrenheit', 'F', '화씨'], target_unit_code: '°C', regex: /(-?[\d\.,]+)\s*((?:degrees?\s+)?Fahrenheit\b|°?F\b|화씨(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣]))/giu, convert_func: (val) => (val - 32) * 5 / 9, target_unit_name: '섭씨', category: 'temperature' },
                { names: ['Celsius', 'C', '섭씨'], target_unit_code: '°F', regex: /(-?[\d\.,]+)\s*((?:degrees?\s+)?Celsius\b|°?C\b|섭씨(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣]))/giu, convert_func: (val) => (val * 9 / 5) + 32, target_unit_name: '화씨', category: 'temperature' }
            ],
            area: [
                { names: ['m²', 'm2', '㎡', 'sq m', 'sqm', '제곱미터'], target_unit_code: '평', factor: 0.3025, to_base_unit_factor: 1, regex: /([\d\.,]+)\s*(㎡|m(?:²|2|\^\s*2)|sq\.?\s*m|sqm|square\s+met(?:er|re)s?|제곱미터)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, additional_outputs: [{ unit: 'ft²', from_base_unit_factor: 1/0.09290304, precision: 2 }], category: 'area', target_precision: 2 },
                { names: ['평'], target_unit_code: 'm²', factor: 400/121, to_base_unit_factor: 400/121, regex: /([\d\.,]+)\s*(평)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, additional_outputs: [{ unit: 'ft²', from_base_unit_factor: 1/0.09290304, precision: 2 }], category: 'area', target_precision: 2 },
                { names: ['ft²', 'ft2', 'sq ft', 'sqft', 'square foot', 'square feet', '제곱피트'], target_unit_code: 'm²', factor: 0.09290304, to_base_unit_factor: 0.09290304, regex: /([\d\.,]+)\s*(ft(?:²|2|\^\s*2)|sq\.?\s*ft|sqft|square\s+(?:foot|feet)|제곱피트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, additional_outputs: [{ unit: '평', from_base_unit_factor: 0.3025, precision: 2 }], category: 'area', target_precision: 2 }
            ],
            digital_storage: [
                { names: ['킬로비트'], per_second: { target_unit_code: 'KB/s' }, target_unit_code: 'KB', factor: 0.125, regex: /([\d\.,]+)\s*(킬로비트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/gu, category: 'digital_storage', target_precision: 2 },
                { names: ['메가비트'], per_second: { target_unit_code: 'MB/s' }, target_unit_code: 'MB', factor: 0.125, regex: /([\d\.,]+)\s*(메가비트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/gu, category: 'digital_storage', target_precision: 2 },
                { names: ['기가비트'], per_second: { target_unit_code: 'MB/s' }, target_unit_code: 'MB', factor: 125, regex: /([\d\.,]+)\s*(기가비트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/gu, category: 'digital_storage', target_precision: 2 },
                { names: ['테라비트'], per_second: { target_unit_code: 'GB/s' }, target_unit_code: 'GB', factor: 125, regex: /([\d\.,]+)\s*(테라비트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/gu, category: 'digital_storage', target_precision: 2 },
                { names: ['KB', 'kilobyte', 'kilobytes', '킬로바이트'], per_second: { target_unit_code: 'Kbps', factor: 8 }, target_unit_code: 'KiB', factor: 1000/1024, regex: /([\d\.,]+)\s*(KB|[Kk]ilobytes?|킬로바이트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!\s*p(?:s)?\b)/gu, category: 'digital_storage', target_precision: 2 },
                { names: ['MB', 'megabyte', 'megabytes', '메가바이트'], per_second: { target_unit_code: 'Mbps', factor: 8 }, target_unit_code: 'MiB', factor: 1000000/1048576, regex: /([\d\.,]+)\s*(MB|[Mm]egabytes?|메가바이트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!\s*p(?:s)?\b)/gu, category: 'digital_storage', target_precision: 2 },
                { names: ['GB', 'gigabyte', 'gigabytes', '기가바이트'], per_second: { target_unit_code: 'Gbps', factor: 8 }, target_unit_code: 'GiB', factor: 1000000000/1073741824, regex: /([\d\.,]+)\s*(GB|[Gg]igabytes?|기가바이트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!\s*p(?:s)?\b)/gu, category: 'digital_storage', target_precision: 2 },
                { names: ['TB', 'terabyte', 'terabytes', '테라바이트'], per_second: { target_unit_code: 'Tbps', factor: 8 }, target_unit_code: 'TiB', factor: 1000000000000/1099511627776, regex: /([\d\.,]+)\s*(TB|[Tt]erabytes?|테라바이트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!\s*p(?:s)?\b)/gu, category: 'digital_storage', target_precision: 2 },
                { names: ['PB', 'petabyte', 'petabytes', '페타바이트'], per_second: { target_unit_code: 'Pbps', factor: 8 }, target_unit_code: 'PiB', factor: 1000000000000000/1125899906842624, regex: /([\d\.,]+)\s*(PB|[Pp]etabytes?|페타바이트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!\s*p(?:s)?\b)/gu, category: 'digital_storage', target_precision: 2 },
                { names: ['KiB', 'kibibyte', 'kibibytes', '키비바이트'], per_second: { target_unit_code: 'Kbps', factor: 8 * (1024 / 1000) ** 1 }, target_unit_code: 'KB', factor: 1024/1000, regex: /([\d\.,]+)\s*(KiB|[Kk]ibibytes?|키비바이트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!\s*p(?:s)?\b)/gu, category: 'digital_storage', target_precision: 2 },
                { names: ['MiB', 'mebibyte', 'mebibytes', '메비바이트'], per_second: { target_unit_code: 'Mbps', factor: 8 * (1024 / 1000) ** 2 }, target_unit_code: 'MB', factor: 1048576/1000000, regex: /([\d\.,]+)\s*(MiB|[Mm]ebibytes?|메비바이트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!\s*p(?:s)?\b)/gu, category: 'digital_storage', target_precision: 2 },
                { names: ['GiB', 'gibibyte', 'gibibytes', '기비바이트'], per_second: { target_unit_code: 'Gbps', factor: 8 * (1024 / 1000) ** 3 }, target_unit_code: 'GB', factor: 1073741824/1000000000, regex: /([\d\.,]+)\s*(GiB|[Gg]ibibytes?|기비바이트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!\s*p(?:s)?\b)/gu, category: 'digital_storage', target_precision: 2 },
                { names: ['TiB', 'tebibyte', 'tebibytes', '테비바이트'], per_second: { target_unit_code: 'Tbps', factor: 8 * (1024 / 1000) ** 4 }, target_unit_code: 'GB', factor: 1099511627776/1000000000, regex: /([\d\.,]+)\s*(TiB|[Tt]ebibytes?|테비바이트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!\s*p(?:s)?\b)/gu, category: 'digital_storage', target_precision: 2 },
                { names: ['PiB', 'pebibyte', 'pebibytes', '페비바이트'], per_second: { target_unit_code: 'Pbps', factor: 8 * (1024 / 1000) ** 5 }, target_unit_code: 'TB', factor: 1125899906842624/1000000000000, regex: /([\d\.,]+)\s*(PiB|[Pp]ebibytes?|페비바이트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])(?!\s*p(?:s)?\b)/gu, category: 'digital_storage', target_precision: 2 }
            ],
            data_rate: [
                { names: ['Kbps', 'kbps', 'kb/s', 'Kbit/s', '킬로비트/초'], target_unit_code: 'KB/s', factor: 0.125, regex: /([\d\.,]+)\s*(Kbps|kbps|kb[^\S\r\n]*[/⁄∕][^\S\r\n]*(?:s|secs?|seconds?)|[Kk]bits?[^\S\r\n]*[/⁄∕][^\S\r\n]*(?:s|secs?|seconds?)|[Kk]ilobits?[^\S\r\n]+per[^\S\r\n]+(?:secs?|seconds?)|킬로비트초당|킬로bps)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/gu, category: 'data_rate', target_precision: 2 },
                { names: ['Mbps', 'mbps', 'Mb/s', 'Mbit/s', '메가비트/초'], target_unit_code: 'MB/s', factor: 0.125, regex: /([\d\.,]+)\s*(Mbps|mbps|Mb[^\S\r\n]*[/⁄∕][^\S\r\n]*(?:s|secs?|seconds?)|[Mm]bits?[^\S\r\n]*[/⁄∕][^\S\r\n]*(?:s|secs?|seconds?)|[Mm]egabits?[^\S\r\n]+per[^\S\r\n]+(?:secs?|seconds?)|메가비트초당|메가bps)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/gu, category: 'data_rate', target_precision: 2 },
                { names: ['Gbps', 'gbps', 'Gb/s', 'Gbit/s', '기가비트/초'], target_unit_code: 'MB/s', factor: 125, regex: /([\d\.,]+)\s*(Gbps|gbps|Gb[^\S\r\n]*[/⁄∕][^\S\r\n]*(?:s|secs?|seconds?)|[Gg]bits?[^\S\r\n]*[/⁄∕][^\S\r\n]*(?:s|secs?|seconds?)|[Gg]igabits?[^\S\r\n]+per[^\S\r\n]+(?:secs?|seconds?)|기가비트초당|기가bps)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/gu, category: 'data_rate', target_precision: 2 },
                { names: ['Tbps', 'tbps', 'Tb/s', 'Tbit/s', '테라비트/초'], target_unit_code: 'GB/s', factor: 125, regex: /([\d\.,]+)\s*(Tbps|tbps|Tb[^\S\r\n]*[/⁄∕][^\S\r\n]*(?:s|secs?|seconds?)|[Tt]bits?[^\S\r\n]*[/⁄∕][^\S\r\n]*(?:s|secs?|seconds?)|[Tt]erabits?[^\S\r\n]+per[^\S\r\n]+(?:secs?|seconds?)|테라비트초당|테라bps)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/gu, category: 'data_rate', target_precision: 2 },
                { names: ['KB/s', 'KBps', '킬로바이트/초'], target_unit_code: 'Kbps', factor: 8, regex: /([\d\.,]+)\s*(KB\/s|KBps|[Kk]ilobytes?\s+per\s+second|킬로바이트초당)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/gu, category: 'data_rate', target_precision: 2 },
                { names: ['MB/s', 'MBps', '메가바이트/초'], target_unit_code: 'Mbps', factor: 8, regex: /([\d\.,]+)\s*(MB\/s|MBps|[Mm]egabytes?\s+per\s+second|메가바이트초당)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/gu, category: 'data_rate', target_precision: 2 },
                { names: ['GB/s', 'GBps', '기가바이트/초'], target_unit_code: 'Gbps', factor: 8, regex: /([\d\.,]+)\s*(GB\/s|GBps|[Gg]igabytes?\s+per\s+second|기가바이트초당)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/gu, category: 'data_rate', target_precision: 2 },
                { names: ['TB/s', 'TBps', '테라바이트/초'], target_unit_code: 'Tbps', factor: 8, regex: /([\d\.,]+)\s*(TB\/s|TBps|[Tt]erabytes?\s+per\s+second|테라바이트초당)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/gu, category: 'data_rate', target_precision: 2 }
            ],
            speed: [
                { names: ['mph', 'mi/h', 'mile per hour', 'miles per hour', '마일/시'], target_unit_code: 'km/h', factor: 1.609344, regex: /([\d\.,]+)\s*(mph|mi\/h|miles?\s+per\s+hour|마일(?:\/시|시속))(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, category: 'speed', target_precision: 2 },
                { names: ['km/h', 'kmh', 'kph', '킬로미터/시'], target_unit_code: 'mph', factor: 1/1.609344, regex: /([\d\.,]+)\s*(km\/?h|kph|kilomet(?:er|re)s?\s+per\s+hour|킬로미터(?:\/시|시속))(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, category: 'speed', target_precision: 2 },
                { names: ['m/s', 'mps', 'meter per second', 'metre per second', '미터/초'], target_unit_code: 'km/h', factor: 3.6, regex: /([\d\.,]+)\s*(m\/s|mps|met(?:er|re)s?\s+per\s+second|미터(?:\/초|초속))(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, category: 'speed', target_precision: 2 },
                { names: ['knot', 'knots', 'kt', 'kts', '노트'], target_unit_code: 'km/h', factor: 1.852, regex: /([\d\.,]+)\s*(knots?|kts?|노트)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, category: 'speed', target_precision: 2 }
            ],
            pressure: [
                { names: ['psi'], target_unit_code: 'kPa', factor: 6.894757293168, to_base_unit_factor: 6.894757293168, regex: /(-?[\d\.,]+)\s*(psi)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, additional_outputs: [{ unit: 'bar', from_base_unit_factor: 0.01, precision: 2 }], category: 'pressure', target_precision: 1 },
                { names: ['kPa'], target_unit_code: 'psi', factor: 1/6.894757293168, to_base_unit_factor: 1, regex: /(-?[\d\.,]+)\s*(kPa)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, additional_outputs: [{ unit: 'bar', from_base_unit_factor: 0.01, precision: 2 }], category: 'pressure', target_precision: 2 },
                { names: ['MPa'], target_unit_code: 'bar', factor: 10, to_base_unit_factor: 1000, regex: /(-?[\d\.,]+)\s*(MPa)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/gu, additional_outputs: [{ unit: 'psi', from_base_unit_factor: 1/6.894757293168, precision: 2 }], category: 'pressure', target_precision: 2 },
                { names: ['bar'], target_unit_code: 'kPa', factor: 100, to_base_unit_factor: 100, regex: /(-?[\d\.,]+)\s*(bar)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, additional_outputs: [{ unit: 'psi', from_base_unit_factor: 1/6.894757293168, precision: 2 }], category: 'pressure', target_precision: 2 },
                { names: ['atm'], target_unit_code: 'kPa', factor: 101.325, to_base_unit_factor: 101.325, regex: /(-?[\d\.,]+)\s*(atm)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, additional_outputs: [{ unit: 'bar', from_base_unit_factor: 0.01, precision: 3 }], category: 'pressure', target_precision: 3 },
                { names: ['hPa', 'mbar'], target_unit_code: 'kPa', factor: 0.1, to_base_unit_factor: 0.1, regex: /(-?[\d\.,]+)\s*(hPa|mbar)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, additional_outputs: [{ unit: 'bar', from_base_unit_factor: 0.01, precision: 3 }], category: 'pressure', target_precision: 2 },
                { names: ['mmHg'], target_unit_code: 'kPa', factor: 0.133322387415, to_base_unit_factor: 0.133322387415, regex: /(-?[\d\.,]+)\s*(mmHg)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])/giu, additional_outputs: [{ unit: 'atm', from_base_unit_factor: 1/101.325, precision: 3 }], category: 'pressure', target_precision: 2 }
            ],
        },
        KST_IANA_TIMEZONE: 'Asia/Seoul',
        MONTH_NAMES_EN_FULL: ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'],
        MONTH_NAMES_EN_SHORT: ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'],
        TIMEZONE_FIXED_OFFSETS: Object.freeze({
            'UTC': 'GMT+00:00', 'GMT': 'GMT+00:00',
            'WET': 'GMT+00:00', 'WEST': 'GMT+01:00',
            'BST': 'GMT+01:00',
            'CET': 'GMT+01:00', 'CEST': 'GMT+02:00',
            'PST': 'GMT-08:00', 'PDT': 'GMT-07:00',
            'MST': 'GMT-07:00', 'MDT': 'GMT-06:00',
            'CST': 'GMT-06:00', 'CDT': 'GMT-05:00',
            'EST': 'GMT-05:00', 'EDT': 'GMT-04:00',
            'AST': 'GMT-04:00', 'ADT': 'GMT-03:00',
            'AKST': 'GMT-09:00', 'AKDT': 'GMT-08:00',
            'HST': 'GMT-10:00', 'HDT': 'GMT-09:00',
            'KST': 'GMT+09:00', 'JST': 'GMT+09:00',
            'AEST': 'GMT+10:00', 'AEDT': 'GMT+11:00',
            'ACST': 'GMT+09:30', 'ACDT': 'GMT+10:30',
            'AWST': 'GMT+08:00',
        }),
        TIMEZONE_LOOKUP: {
            'PT':  'America/Los_Angeles',
            'MT':  'America/Denver',
            'CT':  'America/Chicago',
            'ET':  'America/New_York',
        },
    };

    const UNSIGNED_NUMERIC_TOKEN_PATTERN_SOURCE = String.raw`(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)(?:[eE][+\-\u2212\uFE63\uFF0D]?\d+)?`;
    const NUMERIC_TOKEN_PATTERN_SOURCE = String.raw`[+\-\u2212\uFE63\uFF0D]?${UNSIGNED_NUMERIC_TOKEN_PATTERN_SOURCE}`;
    const NUMERIC_TOKEN_START_BOUNDARY_SOURCE = String.raw`(?<![\d.,eE+\-\u2212\uFE63\uFF0D/×xX±∓\u2010-\u2015~～])`;
    const PERIOD_SOURCE = String.raw`(?:(?<amount>${NUMERIC_TOKEN_PATTERN_SOURCE})[^\S\r\n\u2028\u2029]*)?(?<unit>밀리초|ms|초|분|시간)`;
    const PERIOD_PREFIX = new RegExp(String.raw`${PERIOD_SOURCE}[^\S\r\n\u2028\u2029]*당[^\S\r\n\u2028\u2029]*$`, 'u');
    const DIGITAL_PERIOD_SUFFIX = new RegExp(String.raw`^[^\S\r\n\u2028\u2029]*[/⁄∕][^\S\r\n\u2028\u2029]*${PERIOD_SOURCE}(?![\p{L}\p{M}\p{N}_])`, 'u');
    const DIGITAL_ENGLISH_PERIOD_SUFFIX = /^[^\S\r\n]*(?:[/⁄∕][^\S\r\n]*(?:s|secs?|seconds?)|per[^\S\r\n]+(?:secs?|seconds?))(?![\p{L}\p{M}\p{N}_])/iu;
    const KOREAN_SPEED_PREFIX = /(?<![\p{L}\p{M}\p{N}_])(시속|분속|초속)[^\S\r\n\u2028\u2029]*$/u;
    const SPEED_PERIODS = { 시속: { seconds: 3600, label: 'h' }, 분속: { seconds: 60, label: 'min' }, 초속: { seconds: 1, label: 's' } };
    const KOREAN_SPEED_UNIT_CODES = new Map([
        ['시속:km', 'km/h'],
        ['시속:mile', 'mph'],
        ['초속:m', 'm/s']
    ]);
    const NUMERIC_UNIT_DENOMINATOR = new RegExp(
        String.raw`^[^\S\r\n]*(?:[/⁄∕]|per\b)[^\S\r\n]*(${NUMERIC_TOKEN_PATTERN_SOURCE})`, 'iu'
    );
    const DIGITAL_TRAILING_PERIOD = new RegExp(
        String.raw`^[^\S\r\n\u2028\u2029]+${PERIOD_SOURCE}[^\S\r\n\u2028\u2029]*당(?![\p{L}\p{M}\p{N}_])(?![^\S\r\n\u2028\u2029]*[+\-−.\d])`, 'u'
    );
    const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;
    const UNCONSUMED_UNIT_SUFFIX = /^\s*(?:[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻]|\^\s*[+\-−]?\s*\d|(?:[\/⁄∕·⋅*×]|per\b)\s*(?:[\p{L}µμ°Ω%]|\())/iu;
    // Uncertainty and ratio expressions are not standalone scalar values.
    // Reject both operands of "10 ± 2 kg" / "USD 1:2" instead of silently
    // converting only the number next to the unit or currency token.
    const COMPOUND_NUMERIC_OPERATOR_PATTERN_SOURCE = String.raw`(?:\*{1,2}|[/⁄∕÷×xX^·⋅+±∓]|[\-\u2212\uFE63\uFF0D\u2010-\u2015~～])`;
    // The neighbouring operand can carry a magnitude, too (1M - 2 USD,
    // 1억 ± 2만 원). Checking only plain digits loses that operand.
    const KOREAN_CURRENCY_GRAMMAR_SUFFIX_PATTERN_SOURCE = String.raw`(?:이었습니다|이었습니까|이었지만|이었으며|이었고|이었던|이었다|였습니다|였습니까|였지만|였으며|였고|였던|였다|입니다|입니까|이에요|예요|이라고|이라는|이라면|이라도|이어서|이므로|이고|이며|이지만|이면|인데|이다|라고|라는|라면|라도|라서|부터|까지|에서|에게|한테|께서|으로|처럼|만큼|마다|조차|마저|밖에|어치|짜리|가량|정도|수준|보다|은|는|이|가|을|를|의|에|께|로|와|과|도|만|쯤|당)`;
    const CURRENCY_CONTEXT_TOKEN_PATTERN_SOURCE = `(?:${Config.CURRENCY_PATTERNS.map(pattern => `(?:${pattern.regex.source})`).join('|')})`;
    const YEN_SYMBOL_CODES = ['CNY', 'JPY', 'RMB'];
    const DOLLAR_SYMBOL_CODES = ['USD', 'CAD', 'AUD', 'SGD', 'HKD', 'NZD', 'MXN', 'TWD'];
    const CURRENCY_QUALIFIER_SOURCE = String.raw`[\t\p{Zs}]*\([\t\p{Zs}]*(${[...YEN_SYMBOL_CODES, ...DOLLAR_SYMBOL_CODES].join('|')})[\t\p{Zs}]*\)`;
    const CURRENCY_QUALIFIER_REGEX = new RegExp(`^${CURRENCY_QUALIFIER_SOURCE}`, 'iu');
    // Korean numerals must end at a token boundary (or a complete currency
    // token). Otherwise "이벤트" / "사이트" starts with a false 2 / 4.
    const NUMERIC_CONTEXT_VALUE_PATTERN_SOURCE = String.raw`(?:${UNSIGNED_NUMERIC_TOKEN_PATTERN_SOURCE}(?:\s*(?:trillions?|billions?|millions?|thousands?|bln|mln|tln|bn|mn|tn|[BMKT]|[천백십경조억만]+))?|(?<![\p{L}\p{M}\p{N}\p{Pc}])[일이삼사오육칠팔구영천백십경조억만]+(?=$|[^\p{L}\p{M}\p{N}\p{Pc}]|${CURRENCY_CONTEXT_TOKEN_PATTERN_SOURCE}(?:${KOREAN_CURRENCY_GRAMMAR_SUFFIX_PATTERN_SOURCE})?(?![\p{L}\p{M}\p{N}\p{Pc}])))`;
    const COMPOUND_NUMERIC_LEFT_CONTEXT_REGEX = new RegExp(
        `(?:${NUMERIC_CONTEXT_VALUE_PATTERN_SOURCE})\\s*${COMPOUND_NUMERIC_OPERATOR_PATTERN_SOURCE}\\s*$`,
        'iu'
    );
    const COMPOUND_NUMERIC_RIGHT_CONTEXT_REGEX = new RegExp(
        `^\\s*${COMPOUND_NUMERIC_OPERATOR_PATTERN_SOURCE}\\s*[+\\-\\u2212\\uFE63\\uFF0D]?(?:${NUMERIC_CONTEXT_VALUE_PATTERN_SOURCE})`,
        'iu'
    );
    // Colons around a currency/quantity may denote a ratio, but those
    // around a complete clock time may be ordinary list/label punctuation.
    const RATIO_NUMERIC_LEFT_CONTEXT_REGEX = new RegExp(
        `(?:${NUMERIC_CONTEXT_VALUE_PATTERN_SOURCE})\\s*:\\s*$`, 'iu'
    );
    const RATIO_NUMERIC_RIGHT_CONTEXT_REGEX = new RegExp(
        `^\\s*:\\s*[+\\-\\u2212\\uFE63\\uFF0D]?(?:${NUMERIC_CONTEXT_VALUE_PATTERN_SOURCE})`, 'iu'
    );
    // Each operand may repeat its currency (100 USD ± 2 USD). Reject the
    // whole expression instead of discarding the first amount and returning
    // the second one. Keep this separate from clock-time punctuation rules.
    // A shorter symbol match must not bypass the compound-amount checks on
    // "$10 CAD × 2", "USD $10 - USD $20" or "10 USD to 20 USD".
    const ISO_CURRENCY_SOURCE = `(?:${Object.keys(Config.CURRENCY_FLAGS).join('|')})`;
    const CURRENCY_OPERATOR_SOURCE = String.raw`(?:${COMPOUND_NUMERIC_OPERATOR_PATTERN_SOURCE}|:|\bto\b)`;
    const CURRENCY_SIGN_PREFIX = String.raw`(?:[+\-\u2212\uFE63\uFF0D][\t\p{Zs}]*)?`;
    const CURRENCY_OPERAND_PREFIX = String.raw`(?:${CURRENCY_SIGN_PREFIX}${CURRENCY_CONTEXT_TOKEN_PATTERN_SOURCE}[\t\p{Zs}]*(?:${CURRENCY_SIGN_PREFIX}[$＄£￡¥￥₩€₹₺₱₪฿][\t\p{Zs}]*)?)?`;
    // Every left-hand compound/ratio needs one of these operators.
    // A cheap negative test avoids repeated full-prefix grammar searches.
    const HAS_CURRENCY_OPERATOR = new RegExp(CURRENCY_OPERATOR_SOURCE, 'iu');
    const CURRENCY_COMPOUND_LEFT_CONTEXT_REGEX = new RegExp(
        String.raw`(?:${NUMERIC_CONTEXT_VALUE_PATTERN_SOURCE})\s*(?:${CURRENCY_CONTEXT_TOKEN_PATTERN_SOURCE}\s*)?(?:${CURRENCY_QUALIFIER_SOURCE}\s*)?${CURRENCY_OPERATOR_SOURCE}\s*${CURRENCY_OPERAND_PREFIX}$`, 'iu'
    );
    const CURRENCY_COMPOUND_RIGHT_CONTEXT_REGEX = new RegExp(
        String.raw`^\s*(?:${ISO_CURRENCY_SOURCE}[\t\p{Zs}]*)?${CURRENCY_OPERATOR_SOURCE}\s*${CURRENCY_OPERAND_PREFIX}[+\-\u2212\uFE63\uFF0D]?(?:${NUMERIC_CONTEXT_VALUE_PATTERN_SOURCE})`, 'iu'
    );
    const LEADING_NUMERIC_SIGN_REGEX = /^[+\-\u2212\uFE63\uFF0D]/u;
    const NUMERIC_VALUE_BEFORE_SIGN_REGEX = new RegExp(
        `(?:${NUMERIC_CONTEXT_VALUE_PATTERN_SOURCE})(?:[\\t\\p{Zs}]*(?:${CURRENCY_CONTEXT_TOKEN_PATTERN_SOURCE}))?(?:${CURRENCY_QUALIFIER_SOURCE})?[\\t\\p{Zs}]*$`,
        'iu'
    );
    const PHYSICAL_UNIT_REGEX_CACHE = new WeakMap();

    const UI_STRINGS = {
        POPUP_LAYER_ID: `smart-converter-popup-layer-v42-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        POPUP_ERROR_CLASS: 'smart-converter-popup-error',
        POPUP_LOADING_CLASS: 'smart-converter-popup-loading',
        POPUP_DEFAULT_CLASS: 'smart-converter-popup-default',
        POPUP_VISIBLE_CLASS: 'visible',
        GENERAL_CURRENCY_ICON: '💵',
        CLOSE_BUTTON_TEXT: '×',
        CLOSE_BUTTON_TITLE: '닫기',
        COPY_BUTTON_TEXT: '복사',
        COPY_BUTTON_TITLE: '결과 복사',
        COPY_SUCCESS_TEXT: '복사됨!',
        COPY_FAIL_TEXT: '실패',
        CONVERTING_MESSAGE_PREFIX: "'",
        CONVERTING_MESSAGE_SUFFIX: "' 변환 중입니다...",
        PREVIEW_TEXT_ELLIPSIS: "...",
        PREVIEW_TEXT_MAX_LENGTH: 27,
        ERROR_ICON: '⚠️',
        ERROR_NO_VALID_CONVERSION: (text) => `⚠️ '${Utils.escapeHTML(text)}'에 대한 유효한 변환 결과를 찾지 못했습니다. 입력 형식을 확인해 주세요.`,
        ERROR_CANNOT_FIND_CONVERTIBLE: (text) => `⚠️ '${Utils.escapeHTML(text)}'에서 변환 가능한 내용을 찾지 못했습니다.`,
        ERROR_UNIT_CONVERSION: "⚠️ 단위 변환 오류",
        ERROR_FETCH_RATE_INVALID_CURRENCY: (currency) => `⚠️ '${Utils.escapeHTML(String(currency)) || '알 수 없는 통화'}'는 유효한 기준 통화 코드가 아닙니다.`,
        ERROR_FETCH_RATE_API_RESPONSE_CURRENCY: (currency) => `⚠️ 환율 API 응답에서 '${currency}' 통화 정보를 찾을 수 없거나 형식이 유효하지 않습니다.`,
        ERROR_FETCH_RATE_API_PROCESSING: (message) => `⚠️ 환율 API 응답 처리 중 오류가 발생했습니다: ${Utils.escapeHTML(message)}`,
        ERROR_FETCH_RATE_NETWORK: (status) => `⚠️ 환율 정보 요청 중 네트워크 오류가 발생했습니다. (상태: ${status || '알 수 없음'})`,
        ERROR_FETCH_RATE_TIMEOUT: '⚠️ 환율 정보 요청 시간이 초과되었습니다. 잠시 후 다시 시도해 주세요.',
        RESULT_UNIT_SUFFIX_MASS: "(단위, 질량)",
        RESULT_UNIT_SUFFIX_VOLUME: "(단위, 부피)",
        RESULT_UNIT_SUFFIX_DEFAULT: "(단위)",
        RESULT_UNIT_SUFFIX_BY_CATEGORY: Object.freeze({
            area: "(넓이·평수)",
            digital_storage: "(저장 용량)",
            data_rate: "(데이터 속도)",
            speed: "(속도)",
            pressure: "(압력)"
        }),
        RESULT_CURRENCY_SUFFIX: "(환율)",
        RESULT_CURRENCY_ERROR_SUFFIX: "(환율 오류)",
        KOREAN_WON_UNIT: "원",
        KOREAN_APPROX_PREFIX: "약 ",
        ORIGINAL_TEXT_LABEL: "원본: ",
        ECB_TEXT: "유럽중앙은행",
        CACHED_RATE_TEXT: "캐시된 환율",
        REFRESHING_RATE_TEXT: "최신 환율 확인 중",
        TIME_KST_PREFIX: "한국 시각: ",
        TIME_KST_YEAR_SUFFIX: "년 ",
        TIME_KST_DATE_MONTH_SUFFIX: "월 ",
        TIME_KST_DATE_DAY_SUFFIX: "일 ",
        TIME_KST_AM: "오전",
        TIME_KST_PM: "오후",
        TIME_KST_HOUR_SUFFIX: "시",
        TIME_KST_MINUTE_SUFFIX: "분",
        TIME_KST_SECOND_SUFFIX: "초",
        TIME_CATEGORY_ICON: Config.UNIT_CATEGORY_ICONS.time,
        ERROR_TIME_PARSE: "⚠️ 시간 정보를 올바르게 분석하지 못했습니다.",
        ERROR_TIME_CONVERSION: "⚠️ 시간 변환 중 오류가 발생했습니다.",
        RESULT_TIME_SUFFIX: "(시간 변환)",
    };

    const MONTH_NAME_SOURCE = [...Config.MONTH_NAMES_EN_FULL, ...Config.MONTH_NAMES_EN_SHORT, 'sept'].join('|');
    const ENGLISH_WEEKDAY_SOURCE = String.raw`(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\.?`;
    const WEEKDAY_SOURCE = String.raw`(?:\((?:${ENGLISH_WEEKDAY_SOURCE}|[월화수목금토일](?:요일)?)\)|${ENGLISH_WEEKDAY_SOURCE}|[월화수목금토일]요일)`;
    // A two-digit count in "July 21, 10 seats left" is separate from the date.
    const ENGLISH_YEAR_VALUE_SOURCE = String.raw`\d{4}|\d{2}(?![\t\p{Zs}]+[\p{L}\p{M}-]+[\t\p{Zs}]+(?:left|remaining|available)\b)`;
    // Both date positions use the same fields in the same order. Calendar validity
    // and the source timezone's year are checked once, after matching the clock.
    const getCalendarDateSource = (captureFields) => {
        const field = source => captureFields ? `(${source})` : `(?:${source})`;
        const monthName = field(MONTH_NAME_SOURCE);
        const dateNumber = field(String.raw`\d{1,2}`);
        const year = field(String.raw`\d{4}`);
        const englishYear = String.raw`(?:(?:,\s*|\s+)${field(ENGLISH_YEAR_VALUE_SOURCE)})?`;
        const separator = String.raw`[-./][ \t]*(?![ \t])`;
        const digits = field(String.raw`\d+`);
        return [
            String.raw`${monthName}\.?\s+${dateNumber}(?:st|nd|rd|th)?${englishYear}`,
            String.raw`${dateNumber}(?:st|nd|rd|th)?\s+${monthName}\.?${englishYear}`,
            String.raw`(?:${year}\s*년\s*)?${dateNumber}\s*월\s*${dateNumber}\s*일`,
            `${year}${separator}${digits}${separator}${digits}`,
            String.raw`${dateNumber}${separator}${dateNumber}(?:${separator}${field(String.raw`\d{4}|\d{2}`)})?`
        ].join('|');
    };
    const CALENDAR_DATE_SOURCE = getCalendarDateSource(true);
    const POST_CLOCK_SEPARATOR = String.raw`(?:[\t\p{Zs}]+on[\t\p{Zs}]+|[\t\p{Zs}]*,[\t\p{Zs}]*|[\t\p{Zs}]+)`;
    const POST_CLOCK_CALENDAR = String.raw`(?:${WEEKDAY_SOURCE}(?:[\t\p{Zs}]*,[\t\p{Zs}]*|[\t\p{Zs}]+))?(?:${CALENDAR_DATE_SOURCE})(?![\p{L}\p{M}\p{N}\p{Pc}/-]|[.]\d)`;
    // Treat whitespace runs as one unit to avoid backtracking through a long gap.
    // A numeric day or year cannot share its digits with the following hour.
    const DATE_CLOCK_SEPARATOR = String.raw`(?:(?<!\d)|(?=[\s,.(]))(?:\.(?=\s|$))?\s*(?!\s)(?:,\s*(?!\s))?(?:${WEEKDAY_SOURCE}\s*(?!\s)(?:,\s*(?!\s))?)?`;
    const MONTH_BEFORE_BARE_HOUR = new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}\p{Pc}])(?:${MONTH_NAME_SOURCE})\.?\s+$`, 'iu');
    const ZONE_ABBREVIATIONS = [...Object.keys(Config.TIMEZONE_FIXED_OFFSETS), ...Object.keys(Config.TIMEZONE_LOOKUP)].join('|');
    const UTC_OFFSET_SOURCE = String.raw`(?:UTC|GMT)[+\-\u2212\uFE63\uFF0D]\d{1,2}(?::?\d{2})?`;
    const TIME_ZONE_SOURCE = String.raw`${UTC_OFFSET_SOURCE}|${ZONE_ABBREVIATIONS}|\b(?:Pacific|Mountain|Central|Eastern|Atlantic|Alaska|Hawaii|Greenwich Mean|Coordinated Universal)(?: Standard| Daylight| European)? Time\b`;
    const CLOCK_AM_PM_SOURCE = String.raw`a\.?m\.?|p\.?m\.?`;
    const KOREAN_CLOCK_SUFFIX = String.raw`시(?:[\t\p{Zs}]*\d{1,2}분(?:[\t\p{Zs}]*\d{1,2}초)?)?`;
    const CLOCK_DIGITS = String.raw`\d{1,2}(?:${KOREAN_CLOCK_SUFFIX}|(?::\d{2}){0,2})`;
    // An endpoint after a joined hyphen can include its own date. Use the
    // same date grammar without introducing capturing groups in the lookahead.
    const JOINED_RANGE_DATE_SOURCE = `(?:(?:${getCalendarDateSource(false)})${DATE_CLOCK_SEPARATOR})?`;
    const FOLLOWING_ZONED_CLOCK = String.raw`${JOINED_RANGE_DATE_SOURCE}(?:at\s+)?(?:(?:오전|오후)\s*)?${CLOCK_DIGITS}(?:\s*(?:${CLOCK_AM_PM_SOURCE}))?\s+(?:${TIME_ZONE_SOURCE})(?![\p{L}\p{M}\p{N}\p{Pc}])`;
    const JOINED_TIME_RANGE_SEPARATOR_SOURCE = String.raw`[-\u2212\uFE63\uFF0D](?=${FOLLOWING_ZONED_CLOCK})`;
    const CLOCK_ALTERNATIVE_SEPARATOR = /^[\t\p{Zs}]*[/,(][\t\p{Zs}]*/u;
    const TIME_RANGE_SEPARATOR = /^(?:[^\S\r\n\u2028\u2029]*[-\u2212\uFE63\uFF0D\u2010-\u2015~～][^\S\r\n\u2028\u2029]*|[^\S\r\n\u2028\u2029]+to[^\S\r\n\u2028\u2029]+)/iu;
    const CLOCK_LIST_ITEM_SEPARATOR = /^(?:[\t\p{Zs}]*[\r\n\u2028\u2029])+[\t\p{Zs}]*[-\u2010-\u2015][\t\p{Zs}]+/u;
    // A dash joined to a time zone must either begin a complete time range
    // or be consumed as part of a numeric UTC/GMT offset.
    const IMMEDIATE_TIME_RANGE_SEPARATOR_SOURCE = String.raw`(?:[\u2010-\u2015~～]|[-\u2212\uFE63\uFF0D](?=[^\S\r\n\u2028\u2029])|${JOINED_TIME_RANGE_SEPARATOR_SOURCE})`;
    const IMMEDIATE_TIME_RANGE_SEPARATOR = new RegExp('^' + IMMEDIATE_TIME_RANGE_SEPARATOR_SOURCE, 'iu');
    const CLOCK_BODY_SOURCE =
        '(?:at\\s+)?' +
        '(?:(오전|오후)\\s*)?' +
        String.raw`(\d{1,2})(?:(${KOREAN_CLOCK_SUFFIX})|(?::(\d{2}))?(?::(\d{2}))?)` +
        `(?:\\s*(${CLOCK_AM_PM_SOURCE}))?`;
    const CLOCK_ZONE_SUFFIX =
        `\\s+((?:UTC|GMT)(?=${JOINED_TIME_RANGE_SEPARATOR_SOURCE})|${TIME_ZONE_SOURCE})` +
        '(?:\\s+Time)?' +
        // Do not truncate unsupported fractional offsets such as UTC+9.5
        // or GMT+5,5 to whole hours. Sentence punctuation stays valid.
        '(?:(?![\\p{L}\\p{M}\\p{N}\\p{Pc}\\/×xX+\\-\\u2212\\uFE63\\uFF0D\\u2010-\\u2015~～]|:\\d|[.,]+\\d)' +
        '|(?=' + IMMEDIATE_TIME_RANGE_SEPARATOR_SOURCE + ')' +
        String.raw`|(?=/[\t\p{Zs}]*${FOLLOWING_ZONED_CLOCK}))`;
    const CLOCK_WITH_ZONE_SOURCE = CLOCK_BODY_SOURCE + CLOCK_ZONE_SUFFIX;
    const OPTIONAL_CLOCK_DATE = `(?:(?:${CALENDAR_DATE_SOURCE})${DATE_CLOCK_SEPARATOR})?`;
    const TIME_EXPRESSION_SOURCE = OPTIONAL_CLOCK_DATE + CLOCK_WITH_ZONE_SOURCE;
    // In "9 AM – 11 AM PT" or "23:00–01:00 UTC", only the end has a zone.
    // Require clock markers to avoid turning dates or quantities into times.
    // Leave the endpoint in the input for the existing range and DST logic.
    const SHARED_ZONE_AHEAD =
        String.raw`(?<=:\d{2}|\d[시분초]|${CLOCK_AM_PM_SOURCE}|(?:오전|오후)[\t\p{Zs}]*\d{1,2})` +
        String.raw`(?=${TIME_RANGE_SEPARATOR.source.slice(1)}${JOINED_RANGE_DATE_SOURCE}(?:at[\t\p{Zs}]+)?(?:(?:오전|오후)[\t\p{Zs}]*)?${CLOCK_DIGITS}(?:[\t\p{Zs}]*(?:${CLOCK_AM_PM_SOURCE}))?[\t\p{Zs}]+(?:${TIME_ZONE_SOURCE})(?![\p{L}\p{M}\p{N}\p{Pc}]))`;
    const CLOCK_ENTRY_BODY = CLOCK_BODY_SOURCE + `(?:${CLOCK_ZONE_SUFFIX}|${SHARED_ZONE_AHEAD})`;
    const CLOCK_ENTRY_SOURCE = OPTIONAL_CLOCK_DATE + CLOCK_ENTRY_BODY;
    const CLOCK_CAPTURE_COUNT = 7;

    const REGEXES = {
        KOREAN_NUMERALS_REGEX_G: new RegExp(Object.keys(Config.KOREAN_NUMERALS_MAP).join('|'), 'gu'),
        KOREAN_NUMERIC_CLEANUP_REGEX_GI: /[^0-9\.\s천백십]/giu,
        NON_NUMERIC_RELATED_CHARS_REGEX_GI: /[0-9경조억만천백십일이삼사오육칠팔구영BMKbmk\.,\s]/giu,
        AMOUNT_ABBREVIATION_REGEX_I: new RegExp(`^(${NUMERIC_TOKEN_PATTERN_SOURCE})\\s*(BLN|MLN|TLN|BN|MN|TN|[BMKT])(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])`, 'iu'),
        ENGLISH_MAGNITUDE_REGEX_I: new RegExp(`^(${NUMERIC_TOKEN_PATTERN_SOURCE})\\s*(${Object.keys(Config.MAGNITUDE_WORDS_EN).sort((a, b) => b.length - a.length).join('|')})(?:s)?(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])`, 'iu'),
        PLAIN_OZ_REGEX: new RegExp(`^(${NUMERIC_TOKEN_PATTERN_SOURCE})\\s*(oz|온스)(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])$`, 'iu'),
        PURE_NUMBER_REGEX: new RegExp(`^(?:${NUMERIC_TOKEN_PATTERN_SOURCE})$`, 'iu'),
        TIME_EXTRACTION_PATTERN: new RegExp(
            NUMERIC_TOKEN_START_BOUNDARY_SOURCE + String.raw`(?!\s)(?<![\p{L}\p{M}\p{N}\p{Pc}])(?<!\d:)` +
            CLOCK_ENTRY_SOURCE, 'giu'
        ),
        NEXT_LIST_CLOCK: new RegExp(CLOCK_ENTRY_SOURCE, 'iyu'),
        NEXT_RANGE_CLOCK: new RegExp(TIME_EXPRESSION_SOURCE, 'iyu'),
        DATE_AFTER_CLOCK: new RegExp(`^${POST_CLOCK_SEPARATOR}${POST_CLOCK_CALENDAR}`, 'iu'),
        WRAPPED_DATE_AFTER_CLOCK: new RegExp(
            String.raw`^(?:${POST_CLOCK_SEPARATOR})?\([\t\p{Zs}]*${POST_CLOCK_CALENDAR}[\t\p{Zs}]*\)`, 'iu'
        ),
        DATE_BETWEEN_CLOCKS: new RegExp(
            `^(?<calendar>${POST_CLOCK_SEPARATOR}${POST_CLOCK_CALENDAR})${DATE_CLOCK_SEPARATOR}${CLOCK_ENTRY_BODY}`, 'iu'
        ),
        TZ_OFFSET_REGEX: /^(?:GMT|UTC)([+-])(\d{1,2})(?:(:)?(\d{2}))?$/i,
    };

    const AppState = {
        exchangeRateRequests: new Map(),
        lastMouseX: 0,
        lastMouseY: 0,
        currentPopupElement: null,
        popupContentContainer: null,
        popupLifecycleCleanup: null,
        popupDragCleanup: null,
        lastSelectionRect: null,
        closePopupTimeout: null,
        popupFrame: null,
        conversionGeneration: 0,
        popupDisplayGeneration: 0,
    };

    const Utils = {
        debounce: function(func, wait) {
            let timeout;
            return function executedFunction(...args) {
                const context = this;
                const later = () => {
                    timeout = null;
                    func.apply(context, args);
                };
                clearTimeout(timeout);
                timeout = setTimeout(later, wait);
            };
        },
        escapeHTML: function(str) {
            if (typeof str !== 'string') return '';
            const div = document.createElement('div');
            div.textContent = str;
            return div.innerHTML;
        },
        parseHtmlFragmentWithNativeSanitizer: function(html, sanitizerConfig) {
            const source = String(html ?? '');
            const container = document.createElement('div');

            if (typeof container.setHTML === 'function') {
                const attempts = [];
                const SanitizerCtor = globalThis.Sanitizer;
                if (typeof SanitizerCtor === 'function') {
                    attempts.push(() => {
                        const sanitizer = new SanitizerCtor(sanitizerConfig);
                        container.setHTML(source, { sanitizer });
                    });
                    attempts.push(() => {
                        // Transitional implementations may accept a Sanitizer instance directly.
                        const sanitizer = new SanitizerCtor(sanitizerConfig);
                        container.setHTML(source, sanitizer);
                    });
                }
                attempts.push(() => {
                    container.setHTML(source, { sanitizer: sanitizerConfig });
                });
                attempts.push(() => {
                    container.setHTML(source, { sanitizer: 'default' });
                });
                attempts.push(() => {
                    container.setHTML(source);
                });

                for (const applyNativeSanitizer of attempts) {
                    try {
                        container.replaceChildren();
                        applyNativeSanitizer();

                        const nativeFragment = document.createDocumentFragment();
                        while (container.firstChild) {
                            nativeFragment.appendChild(container.firstChild);
                        }
                        return nativeFragment;
                    } catch (_) {
                        // Keep LunaTools' app-level allowlist sanitizer as the reliable fallback
                        // for unsupported or incompatible Sanitizer API implementations.
                    }
                }
            }

            const template = document.createElement('template');
            template.innerHTML = source;
            return template.content;
        },
        createSafeHtmlFragment: function(html) {
            const fragment = document.createDocumentFragment();
            const sourceFragment = Utils.parseHtmlFragmentWithNativeSanitizer(html, {
                elements: ['div', 'span', 'b', 'br', 'small'],
                attributes: ['class'],
                comments: false,
                dataAttributes: false
            });

            const allowedTags = new Set(['DIV', 'SPAN', 'B', 'BR', 'SMALL']);
            const allowedClasses = new Set(['converted-value', 'original-value', 'category-icon', 'title-suffix', 'error-detail']);

            const sanitizeNode = (node) => {
                if (node.nodeType === Node.TEXT_NODE) {
                    return document.createTextNode(node.textContent || '');
                }
                if (node.nodeType !== Node.ELEMENT_NODE) {
                    return document.createDocumentFragment();
                }

                const tagName = node.tagName;
                const childFragment = document.createDocumentFragment();
                Array.from(node.childNodes).forEach(child => {
                    const safeChild = sanitizeNode(child);
                    if (safeChild) childFragment.appendChild(safeChild);
                });

                if (!allowedTags.has(tagName)) {
                    return childFragment;
                }

                const clone = document.createElement(tagName.toLowerCase());
                if (node.classList) {
                    const safeClasses = Array.from(node.classList).filter(className => allowedClasses.has(className));
                    if (safeClasses.length > 0) clone.className = safeClasses.join(' ');
                }
                clone.appendChild(childFragment);
                return clone;
            };

            Array.from(sourceFragment.childNodes).forEach(child => {
                const safeChild = sanitizeNode(child);
                if (safeChild) fragment.appendChild(safeChild);
            });
            return fragment;
        },
        writeTextToClipboard: async function(text) {
            return lunaToolsWriteTextToClipboard(text);
        },
        parseFloatLenient: function(inputStr) {
            if (inputStr === null || typeof inputStr === 'undefined') return null;
            const str = String(inputStr).trim().replace(/[\u2212\uFE63\uFF0D]/gu, '-');
            if (str === "") return null;

            const plainNumberPattern = /^[+-]?(?:(?:\d+(?:\.\d*)?)|(?:\.\d+))(?:e[+-]?\d+)?$/iu;
            const groupedNumberPattern = /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d*)?(?:e[+-]?\d+)?$/iu;
            const numericPattern = str.includes(',') ? groupedNumberPattern : plainNumberPattern;
            if (!numericPattern.test(str)) return null;

            const val = Number(str.replace(/,/g, ''));
            // A nonzero mantissa rounded to zero by Number is not a real zero.
            if (val === 0 && /[1-9]/u.test(str.split(/e/i, 1)[0])) return null;
            return Number.isFinite(val) ? val : null;
        },
        hasInvalidCommaGrouping: function(inputStr) {
            if (inputStr === null || typeof inputStr === 'undefined') return false;
            const inputText = String(inputStr);

            // 쉼표는 천 단위 구분자, 마침표는 소수점으로만 허용합니다.
            // "1.000,50"처럼 소수점 뒤에 쉼표가 오는 표기를 쉼표 제거로
            // "1.00050"으로 오인하지 않도록 파싱 전에 거부합니다.
            if (/\d[\d,]*\.\d*,\d/u.test(inputText)) return true;

            const numericSegments = inputText.match(/\d[\d,]*(?:\.\d+)?/gu) || [];
            return numericSegments.some(segment =>
                segment.includes(',') && !/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/u.test(segment)
            );
        },
        isInvalidString: function(str) {
            return typeof str !== 'string' || str.trim() === "";
        },
        getSafeNumber: function(value, defaultValue = null) {
            const num = Utils.parseFloatLenient(value);
            return num === null ? defaultValue : num;
        },
        getPreviewText: function(text, maxLength = UI_STRINGS.PREVIEW_TEXT_MAX_LENGTH, ellipsis = UI_STRINGS.PREVIEW_TEXT_ELLIPSIS) {
            if (Utils.isInvalidString(text)) return "";
            return text.length > maxLength ? text.substring(0, maxLength - ellipsis.length) + ellipsis : text;
        }
    };

    const NumberParser = {
        replaceKoreanNumerals: function(inputText) {
            if (Utils.isInvalidString(inputText)) return "";
            return inputText.replace(REGEXES.KOREAN_NUMERALS_REGEX_G, match => Config.KOREAN_NUMERALS_MAP[match]);
        },
        parseNumberWithTens: function(inputStr) {
            if (Utils.isInvalidString(inputStr)) return null;
            const str = inputStr.trim();
            const parts = str.split('십');
            if (parts.length > 2 || (parts.length === 2 && parts[1].includes('십'))) return null;

            if (parts.length === 1) return Utils.parseFloatLenient(str);

            let total = 0;
            let beforeTens = 1;
            if (parts[0] !== "") {
                const parsedBeforeTens = Utils.parseFloatLenient(parts[0]);
                if (parsedBeforeTens === null) return null;
                beforeTens = parsedBeforeTens;
            }
            total += beforeTens * 10;

            if (parts[1] !== "") {
                const afterTens = Utils.parseFloatLenient(parts[1]);
                if (afterTens === null) return null;
                total += afterTens;
            }
            return total;
        },
        parseSegmentWithSubUnitsAndTens: function(inputSegment) {
            if (Utils.isInvalidString(inputSegment)) return 0;
            const segment = inputSegment.trim();
            // Major-unit separators must already have been consumed. Stripping
            // leftovers would turn malformed values such as 1만1만 into 10001.
            if (/[^0-9.\s천백십]/u.test(segment)) return null;
            // Whitespace may separate Korean units, but must not join separate
            // numeric tokens ("100 200" -> 100200 or "1.5 2" -> 1.52).
            if (/[\d.]\s+[\d.]/u.test(segment)) return null;
            let textForUnitProcessing = segment.replace(REGEXES.KOREAN_NUMERIC_CLEANUP_REGEX_GI, '').replace(/\s+/g, '').trim();

            if (textForUnitProcessing === "" && segment !== "") return NumberParser.parseNumberWithTens(segment);

            let amount = 0;
            let segmentContainedMajorSubUnit = false;
            let remainingTextAfterUnits = textForUnitProcessing;

            for (const unit of Config.KOREAN_SUB_UNITS) {
                const parts = remainingTextAfterUnits.split(unit.name);
                if (parts.length > 1) {
                    segmentContainedMajorSubUnit = true;
                    let valuePartStr = parts[0].trim();
                    let valueForUnit = 1;

                    if (valuePartStr !== "") {
                        const parsedValuePart = NumberParser.parseNumberWithTens(valuePartStr);
                        if (parsedValuePart === null) return null;
                        valueForUnit = parsedValuePart;
                    }
                    amount += valueForUnit * unit.value;
                    remainingTextAfterUnits = parts.slice(1).join(unit.name).trim();
                }
            }

            if (remainingTextAfterUnits.length > 0) {
                const tailValue = NumberParser.parseNumberWithTens(remainingTextAfterUnits);
                if (tailValue === null) return null;
                amount += tailValue;
            } else if (!segmentContainedMajorSubUnit && amount === 0 && segment.length > 0) {
                return NumberParser.parseNumberWithTens(segment);
            }
            return amount;
        },
        parseKoreanMajorUnitSegmentValue: function(segmentText) {
            if (segmentText === "") return 1;
            return NumberParser.parseSegmentWithSubUnitsAndTens(segmentText);
        },
        _parseMajorUnitSegments: function(text) {
            let totalAmount = 0;
            let remainingTextToParse = text;
            let parsedSomethingSignificant = false;

            for (const unit of Config.KOREAN_MAJOR_UNITS) {
                const parts = remainingTextToParse.split(unit.name);
                if (parts.length > 1) {
                    const valueForUnit = NumberParser.parseKoreanMajorUnitSegmentValue(parts[0].trim());
                    if (valueForUnit === null) return { error: true };
                    totalAmount += valueForUnit * unit.value;
                    remainingTextToParse = parts.slice(1).join(unit.name).trim();
                    parsedSomethingSignificant = true;
                }
            }
            return { totalAmount, remainingTextToParse, parsedSomethingSignificant };
        },
        parseKoreanNumericText: function(originalInputText) {
            if (Utils.isInvalidString(originalInputText)) return null;
            const trimmedInputText = originalInputText.trim();
            const leadingSignMatch = LEADING_NUMERIC_SIGN_REGEX.exec(trimmedInputText);
            const signMultiplier = leadingSignMatch && /[\-\u2212\uFE63\uFF0D]/u.test(leadingSignMatch[0])
                ? -1
                : 1;
            const unsignedInputText = leadingSignMatch
                ? trimmedInputText.slice(leadingSignMatch[0].length).trim()
                : trimmedInputText;

            if (
                Utils.isInvalidString(unsignedInputText) ||
                LEADING_NUMERIC_SIGN_REGEX.test(unsignedInputText) ||
                Utils.hasInvalidCommaGrouping(unsignedInputText)
            ) {
                return null;
            }

            const applyLeadingSign = (value) => value === null ? null : value * signMultiplier;
            const text = unsignedInputText.replace(/,/g, '').trim();
            if (text === "영") return 0;

            if (REGEXES.PURE_NUMBER_REGEX.test(text)) {
                return applyLeadingSign(Utils.parseFloatLenient(text));
            }

            const numeralReplacedText = NumberParser.replaceKoreanNumerals(text);

            const majorUnitResult = NumberParser._parseMajorUnitSegments(numeralReplacedText);
            if (majorUnitResult.error) return null;

            let { totalAmount, remainingTextToParse, parsedSomethingSignificant } = majorUnitResult;

            if (remainingTextToParse.length > 0) {
                const remainingValue = NumberParser.parseSegmentWithSubUnitsAndTens(remainingTextToParse);
                if (remainingValue === null) {
                    return null;
                }
                totalAmount += remainingValue;
                parsedSomethingSignificant = true;
            }

            if (parsedSomethingSignificant) return applyLeadingSign(totalAmount);

            return applyLeadingSign(NumberParser.parseSegmentWithSubUnitsAndTens(numeralReplacedText));
        },
        parseAmountWithMagnitudeSuffixes: function(text) {
            if (Utils.isInvalidString(text)) return null;
            const cleanText = text.trim();
            if (Utils.hasInvalidCommaGrouping(cleanText)) return null;

            const abbreviationMatch = cleanText.match(REGEXES.AMOUNT_ABBREVIATION_REGEX_I);
            if (abbreviationMatch) {
                const numVal = Utils.parseFloatLenient(abbreviationMatch[1]);
                const suffix = abbreviationMatch[2].toUpperCase();

                // [수정됨] 남은 문자열이 없거나 문장 부호만 있는 경우 허용
                const remainder = cleanText.substring(abbreviationMatch[0].length).trim();
                const isValidRemainder = remainder === "" || /^[\.,;!?)]+$/.test(remainder);

                if (numVal !== null && isValidRemainder) {
                    let multiplier = 1;
                    if (suffix === 'T' || suffix === 'TN' || suffix === 'TLN') multiplier = 1e12;
                    else if (suffix === 'B' || suffix === 'BN' || suffix === 'BLN') multiplier = 1e9;
                    else if (suffix === 'M' || suffix === 'MN' || suffix === 'MLN') multiplier = 1e6;
                    else if (suffix === 'K') multiplier = 1e3;
                    return numVal * multiplier;
                }
            }

            const magnitudeMatch = cleanText.match(REGEXES.ENGLISH_MAGNITUDE_REGEX_I);
            if (magnitudeMatch) {
                const numVal = Utils.parseFloatLenient(magnitudeMatch[1]);
                const word = magnitudeMatch[2].toLowerCase();

                // [수정됨] 남은 문자열이 없거나 문장 부호만 있는 경우 허용
                const remainder = cleanText.substring(magnitudeMatch[0].length).trim();
                const isValidRemainder = remainder === "" || /^[\.,;!?)]+$/.test(remainder);

                if (numVal !== null && Config.MAGNITUDE_WORDS_EN[word] && isValidRemainder) {
                    return numVal * Config.MAGNITUDE_WORDS_EN[word];
                }
            }
            return null;
        },
        parseGenericNumericText: function(text) {
            if (Utils.isInvalidString(text)) return null;
            let amount = NumberParser.parseAmountWithMagnitudeSuffixes(text);
            if (amount !== null) return amount;
            return NumberParser.parseKoreanNumericText(text);
        }
    };

    const TimeDateParser = {
        _offsetFormatters: new Map(),
        _parseGmtOffsetMinutes(offsetString) {
            // Intl uses a bare "GMT" for a zero offset, even with longOffset.
            if (/^GMT$/i.test(String(offsetString || '').trim())) return 0;
            const match = String(offsetString || '').match(/^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/i);
            if (!match) return null;
            const hours = parseInt(match[2], 10);
            const minutes = match[3] ? parseInt(match[3], 10) : 0;
            if (!Number.isInteger(hours) || !Number.isInteger(minutes) ||
                hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) return null;
            const sign = match[1] === '-' ? -1 : 1;
            return sign * ((hours * 60) + minutes);
        },

        _formatGmtOffsetMinutes(offsetMinutes) {
            if (!Number.isInteger(offsetMinutes) || Math.abs(offsetMinutes) > 14 * 60) return null;
            const sign = offsetMinutes < 0 ? '-' : '+';
            const absoluteMinutes = Math.abs(offsetMinutes);
            const hours = Math.floor(absoluteMinutes / 60);
            const minutes = absoluteMinutes % 60;
            return `GMT${sign}${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
        },

        _getOffsetStringForInstant(ianaTimeZone, instant) {
            try {
                let formatter = this._offsetFormatters.get(ianaTimeZone);
                if (!formatter) {
                    formatter = new Intl.DateTimeFormat('en-US', {
                        timeZone: ianaTimeZone,
                        timeZoneName: 'longOffset',
                    });
                    this._offsetFormatters.set(ianaTimeZone, formatter);
                }
                const parts = formatter.formatToParts(instant);
                const offsetPart = parts.find(p => p.type === 'timeZoneName');
                return offsetPart ? offsetPart.value : null;
            } catch (e) {  }
            return null;
        },

        _getOffsetStringsForIANA(ianaTimeZone, year, monthIndex, day, hour, minute) {
            const localWallClockAsUtcMs = Date.UTC(year, monthIndex, day, hour, minute);
            const possibleOffsets = new Set();

            // Check both sides of nearby offset transitions. During a fall-back
            // hour the same wall clock occurs twice; guessing either offset can
            // give a result one hour wrong. A spring-forward gap has no match.
            for (let deltaHours = -36; deltaHours <= 36; deltaHours += 6) {
                const offsetString = this._getOffsetStringForInstant(
                    ianaTimeZone, new Date(localWallClockAsUtcMs + deltaHours * 60 * 60 * 1000)
                );
                const offsetMinutes = this._parseGmtOffsetMinutes(offsetString);
                if (offsetMinutes !== null) possibleOffsets.add(offsetMinutes);
            }

            return [...possibleOffsets]
                .filter(offsetMinutes => {
                    const candidateInstant = new Date(localWallClockAsUtcMs - offsetMinutes * 60 * 1000);
                    return this._parseGmtOffsetMinutes(
                        this._getOffsetStringForInstant(ianaTimeZone, candidateInstant)
                    ) === offsetMinutes;
                })
                .sort((a, b) => b - a)
                .map(offsetMinutes => this._formatGmtOffsetMinutes(offsetMinutes));
        },

        _isValidDate(year, monthIndex, day) {
            const date = new Date(Date.UTC(year, monthIndex, day));
            return date.getUTCFullYear() === year && date.getUTCMonth() === monthIndex && date.getUTCDate() === day;
        },

        _resolveWallClock(wallClockMs, ianaTimeZone, fixedOffset) {
            const clock = new Date(wallClockMs);
            const offsets = ianaTimeZone
                ? this._getOffsetStringsForIANA(ianaTimeZone, clock.getUTCFullYear(),
                    clock.getUTCMonth(), clock.getUTCDate(), clock.getUTCHours(), clock.getUTCMinutes())
                : [fixedOffset];
            return offsets.map(offset => ({
                offset, instant: wallClockMs - this._parseGmtOffsetMinutes(offset) * 60 * 1000
            }));
        },

        _readDateAfterClock: function(tail) {
            const wrapped = REGEXES.WRAPPED_DATE_AFTER_CLOCK.exec(tail);
            if (wrapped) return wrapped;
            const date = REGEXES.DATE_AFTER_CLOCK.exec(tail);
            if (!date) return null;

            // Match the whole next clock before accepting a two-digit year.
            // Otherwise the "10" in "July 21, 10:30 AM ET" becomes 2010.
            const between = REGEXES.DATE_BETWEEN_CLOCKS.exec(tail);
            if (!between) return date;
            if (!/^[\t\p{Zs}]+on[\t\p{Zs}]+/iu.test(tail)) {
                const afterNext = tail.slice(between[0].length);
                if (!REGEXES.DATE_AFTER_CLOCK.test(afterNext) &&
                    !REGEXES.WRAPPED_DATE_AFTER_CLOCK.test(afterNext)) return null;
            }
            return REGEXES.DATE_AFTER_CLOCK.exec(between.groups.calendar);
        },

        _clockParts(match) {
            const [koreanAmPm, hour, suffix, minute, second, amPm, zone] = match.slice(-CLOCK_CAPTURE_COUNT);
            if (!suffix) return [koreanAmPm, hour, minute, second, amPm, zone];
            // Both "9시 30분" and "9:30" carry an explicit time marker.
            const [mm = '00', ss] = suffix.match(/\d+/gu) || [];
            return [koreanAmPm, hour, mm, ss, amPm, zone];
        },

        _isBarePintClock(match, hasDate) {
            const [koreanAmPm, , minute, , amPm, zone] = this._clockParts(match);
            return zone?.toUpperCase() === 'PT' && zone !== 'PT' &&
                !(hasDate || koreanAmPm || minute || amPm);
        },

        parse: function(inputText) {
            const results = [];
            let rangeContext = null;
            REGEXES.TIME_EXTRACTION_PATTERN.lastIndex = 0;

            while (true) {
                const previousRange = rangeContext;
                const match = previousRange?.clock || REGEXES.TIME_EXTRACTION_PATTERN.exec(inputText);
                if (!match) break;
                REGEXES.TIME_EXTRACTION_PATTERN.lastIndex = match.index + match[0].length;
                rangeContext = null;
                let originalMatch = match[0];
                let dateParts = match.slice(1, -CLOCK_CAPTURE_COUNT);
                let [koreanAmPmStr, hourStr, minuteStr, secondStr, ampmStr, tzStr] = this._clockParts(match);
                if (previousRange?.sharedTrailingDate) {
                    originalMatch += previousRange.sharedTrailingDate;
                    REGEXES.TIME_EXTRACTION_PATTERN.lastIndex += previousRange.sharedTrailingDate.length;
                } else if (!dateParts.some(Boolean)) {
                    const tail = inputText.slice(REGEXES.TIME_EXTRACTION_PATTERN.lastIndex);
                    const trailingDate = this._readDateAfterClock(tail);
                    if (trailingDate) {
                        dateParts = trailingDate.slice(1);
                        originalMatch += trailingDate[0];
                        REGEXES.TIME_EXTRACTION_PATTERN.lastIndex += trailingDate[0].length;
                    }
                }
                const leftContext = inputText.slice(0, match.index);
                // A bare day after a month (e.g. July 21 UTC) is not an hour.
                if (!dateParts.some(Boolean) && !minuteStr && !koreanAmPmStr && !ampmStr &&
                    MONTH_BEFORE_BARE_HOUR.test(leftContext)) continue;
                // A numeric operand is not a standalone clock time (10^3 UTC).
                const rightContext = inputText.slice(REGEXES.TIME_EXTRACTION_PATTERN.lastIndex);
                const rangeSeparator = TIME_RANGE_SEPARATOR.exec(rightContext);
                // A dash between two complete timezone-qualified clocks is a
                // time range, not multiplication/subtraction of bare numbers.
                // Require a complete second match immediately after it; an
                // incomplete expression such as "10:00 UTC - 3" stays rejected.
                let nextRangeClock = null;
                if (rangeSeparator) {
                    REGEXES.NEXT_RANGE_CLOCK.lastIndex = REGEXES.TIME_EXTRACTION_PATTERN.lastIndex + rangeSeparator[0].length;
                    nextRangeClock = REGEXES.NEXT_RANGE_CLOCK.exec(inputText);
                }
                // A schedule may repeat the same event in another zone.
                // Carry the date across adjacent, fully qualified clocks, but
                // never interpret a numeric divisor or the next line as a clock.
                let alternative = false;
                const separator = !rangeSeparator && tzStr && (koreanAmPmStr || minuteStr || ampmStr) &&
                    CLOCK_ALTERNATIVE_SEPARATOR.exec(rightContext);
                if (separator) {
                    REGEXES.NEXT_RANGE_CLOCK.lastIndex = REGEXES.TIME_EXTRACTION_PATTERN.lastIndex + separator[0].length;
                    const sibling = REGEXES.NEXT_RANGE_CLOCK.exec(inputText);
                    if (sibling && !/[\r\n\u2028\u2029]/u.test(sibling[0])) {
                        const [ko, , minutes, , meridiem] = this._clockParts(sibling);
                        const closed = !separator[0].includes('(') ||
                            /^[\t\p{Zs}]*\)/u.test(inputText.slice(sibling.index + sibling[0].length));
                        if (closed && (ko || minutes || meridiem) &&
                            (separator[0].includes('/') || !sibling.slice(1, -CLOCK_CAPTURE_COUNT).some(Boolean))) {
                            alternative = true;
                            nextRangeClock = sibling;
                        }
                    }
                }
                const sharesZone = !tzStr;
                if (sharesZone) {
                    if (!nextRangeClock) continue;
                    // An end date alone cannot establish the starting day.
                    // Keep the fully dated endpoint instead of assuming today.
                    if (!dateParts.some(Boolean) && nextRangeClock.slice(1, -CLOCK_CAPTURE_COUNT).some(Boolean)) {
                        rangeContext = { clock: nextRangeClock };
                        continue;
                    }
                    const [endKorean, , endMinute, , endAmPm, endZone] = this._clockParts(nextRangeClock);
                    // One AM/PM marker alone doesn't identify both half-days.
                    if (!(koreanAmPmStr || minuteStr || ampmStr) || !(endKorean || endMinute || endAmPm) ||
                        Boolean(koreanAmPmStr || ampmStr) !== Boolean(endKorean || endAmPm)) {
                        REGEXES.TIME_EXTRACTION_PATTERN.lastIndex = nextRangeClock.index + nextRangeClock[0].length;
                        continue;
                    }
                    tzStr = endZone;
                    originalMatch += ' ' + tzStr;
                }
                if (nextRangeClock) {
                    // Keep the next clock attached even if this endpoint is
                    // invalid. Its missing date cannot then default to today.
                    rangeContext = { clock: nextRangeClock, alternative };
                    // "10 UTC - 12 UTC on July 22" dates the entire range.
                    // Pass the date forward as inherited so midnight rollover
                    // is still resolved against the actual first instant.
                    if (!previousRange && !dateParts.some(Boolean) &&
                        !nextRangeClock.slice(1, -CLOCK_CAPTURE_COUNT).some(Boolean)) {
                        const rangeTail = inputText.slice(nextRangeClock.index + nextRangeClock[0].length);
                        const trailingDate = this._readDateAfterClock(rangeTail);
                        if (trailingDate) {
                            dateParts = trailingDate.slice(1);
                            rangeContext.sharedTrailingDate = trailingDate[0];
                        }
                    }
                }
                const hasWrittenDate = dateParts.some(Boolean);
                // A bare lowercase pt with no clock or date context is a pint.
                // Keep lowercase timezone spellings in explicitly timed ranges.
                if (previousRange?.firstInstant === undefined && this._isBarePintClock(match, hasWrittenDate) &&
                    (!nextRangeClock || this._isBarePintClock(nextRangeClock, nextRangeClock.slice(1, -CLOCK_CAPTURE_COUNT).some(Boolean)))) {
                    rangeContext = null;
                    continue;
                }
                // A complete clock after a new line's bullet starts another
                // entry. Keep rejecting incomplete same-line ranges and math.
                let startsAnotherEntry = false;
                const listItemSeparator = !nextRangeClock && CLOCK_LIST_ITEM_SEPARATOR.exec(rightContext);
                if (listItemSeparator) {
                    REGEXES.NEXT_LIST_CLOCK.lastIndex = REGEXES.TIME_EXTRACTION_PATTERN.lastIndex + listItemSeparator[0].length;
                    startsAnotherEntry = REGEXES.NEXT_LIST_CLOCK.test(inputText);
                }
                if ((!previousRange && COMPOUND_NUMERIC_LEFT_CONTEXT_REGEX.test(leftContext)) ||
                    (!nextRangeClock && !startsAnotherEntry && (IMMEDIATE_TIME_RANGE_SEPARATOR.test(rightContext) ||
                        COMPOUND_NUMERIC_RIGHT_CONTEXT_REGEX.test(rightContext)))) {
                    continue;
                }
                const [
                    monthNameStr, dayNameStr, yearNameStr,
                    dayFirstStr, monthFirstNameStr, yearDayFirstStr,
                    yearKoreanStr, monthKoreanStr, dayKoreanStr,
                    yearYMDStr, monthYMDStr, dayYMDStr,
                    part1MDYStr, part2MDYStr, yearMDYStr
                ] = dateParts;

                let year, monthIndex, day;
                let parsedDateSuccessfully = false;
                const hasWrittenYear = Boolean(yearNameStr || yearDayFirstStr ||
                    yearKoreanStr || yearYMDStr || yearMDYStr);
                if (!hasWrittenDate && previousRange && previousRange.firstInstant === undefined) continue;

                const today = new Date();
                if (monthNameStr || dayFirstStr) {
                    const explicitYear = yearNameStr || yearDayFirstStr;
                    year = explicitYear ? parseInt(explicitYear, 10) : today.getFullYear();
                    if (explicitYear && explicitYear.length === 2) year += (year < 70 ? 2000 : 1900);

                    const normalizedMonthName = (monthNameStr || monthFirstNameStr).toLowerCase().replace(/^sept$/, 'sep');
                    monthIndex = Config.MONTH_NAMES_EN_FULL.indexOf(normalizedMonthName);
                    if (monthIndex === -1) monthIndex = Config.MONTH_NAMES_EN_SHORT.indexOf(normalizedMonthName);

                    day = parseInt(dayNameStr || dayFirstStr, 10);
                    // 연도가 없는 날짜는 아직 원본 시간대의 현재 연도를 알 수 없습니다.
                    // 윤년인 2000년으로 월·일 범위만 검사하고, 시간대 확인 후
                    // 원본 시간대의 현재 연도로 다시 검증합니다.
                    parsedDateSuccessfully = monthIndex !== -1 && this._isValidDate(
                        explicitYear ? year : 2000, monthIndex, day
                    );

                } else if (monthKoreanStr) {
                    year = yearKoreanStr ? parseInt(yearKoreanStr, 10) : today.getFullYear();
                    monthIndex = parseInt(monthKoreanStr, 10) - 1;
                    day = parseInt(dayKoreanStr, 10);
                    parsedDateSuccessfully = this._isValidDate(yearKoreanStr ? year : 2000, monthIndex, day);

                } else if (yearYMDStr) {
                    year = parseInt(yearYMDStr, 10);
                    monthIndex = parseInt(monthYMDStr, 10) - 1;
                    day = parseInt(dayYMDStr, 10);
                    // Consume an incorrectly padded numeric date with its
                    // clock, so it cannot fall back to a date-less conversion.
                    parsedDateSuccessfully = monthYMDStr.length <= 2 && dayYMDStr.length <= 2 &&
                        this._isValidDate(year, monthIndex, day);

                } else if (part1MDYStr) {
                    year = yearMDYStr ? parseInt(yearMDYStr, 10) : today.getFullYear();
                    if (yearMDYStr && yearMDYStr.length === 2) year += (year < 70 ? 2000 : 1900);

                    const p1 = parseInt(part1MDYStr, 10);
                    const p2 = parseInt(part2MDYStr, 10);

                    // A yearless date uses the source timezone's current year,
                    // which is only known after resolving the timezone below.
                    // Use a leap year for initial month/day validation so that
                    // February 29 is checked against the correct year later.
                    const validationYear = yearMDYStr ? year : 2000;
                    if (this._isValidDate(validationYear, p1 - 1, p2)) {
                        monthIndex = p1 - 1;
                        day = p2;
                        parsedDateSuccessfully = true;
                    }
                    else if (this._isValidDate(validationYear, p2 - 1, p1)) {
                        monthIndex = p2 - 1;
                        day = p1;
                        parsedDateSuccessfully = true;
                    }
                } else {
                    year = today.getFullYear();
                    monthIndex = today.getMonth();
                    day = today.getDate();
                    parsedDateSuccessfully = true;
                }

                if (!parsedDateSuccessfully) continue;


                let hour = parseInt(hourStr, 10);
                const minute = minuteStr ? parseInt(minuteStr, 10) : 0;
                const second = secondStr ? parseInt(secondStr, 10) : 0;

                if (!Number.isInteger(hour) || hour < 0 || hour > 24 ||
                    !Number.isInteger(minute) || minute < 0 || minute > 59 ||
                    !Number.isInteger(second) || second < 0 || second > 59) {
                    continue;
                }

                if (koreanAmPmStr && ampmStr) continue;
                if (koreanAmPmStr) ampmStr = koreanAmPmStr === '오후' ? 'pm' : 'am';
                if (ampmStr) {
                    if (hour < 1 || hour > 12) continue;
                    ampmStr = ampmStr.toLowerCase().replace(/\./g, '');
                    if (ampmStr === 'pm' && hour < 12) hour += 12;
                    else if (ampmStr === 'am' && hour === 12) hour = 0;
                } else if (hour === 24 && (minute !== 0 || second !== 0)) {
                    continue;
                }

                const rollsToNextDay = hour === 24;
                if (rollsToNextDay) hour = 0;


                let resolvedTzOffsetString = null;
                let resolvedIanaTimeZone = null;
                const upperTzStr = tzStr.toUpperCase().replace(/[\u2212\uFE63\uFF0D]/gu, '-').replace(/\s+/gu, ' ').trim();

                if (Config.TIMEZONE_FIXED_OFFSETS[upperTzStr]) {
                    resolvedTzOffsetString = Config.TIMEZONE_FIXED_OFFSETS[upperTzStr];
                } else if (Config.TIMEZONE_LOOKUP[upperTzStr]) {
                    resolvedIanaTimeZone = Config.TIMEZONE_LOOKUP[upperTzStr];
                } else if (upperTzStr === 'CENTRAL EUROPEAN TIME') {
                    // The full name denotes CET (UTC+01:00), just like its
                    // abbreviation; Berlin's summer offset denotes CEST instead.
                    resolvedTzOffsetString = Config.TIMEZONE_FIXED_OFFSETS.CET;
                } else {
                    const offsetMatch = REGEXES.TZ_OFFSET_REGEX.exec(upperTzStr);
                    if (offsetMatch) {
                        const sign = offsetMatch[1];
                        const hOff = parseInt(offsetMatch[2], 10);
                        const mOffStr = offsetMatch[4];
                        const mOff = mOffStr ? parseInt(mOffStr, 10) : 0;
                        const normalizedOffset = `GMT${sign}${String(hOff).padStart(2, '0')}:${String(mOff).padStart(2, '0')}`;

                        if (this._parseGmtOffsetMinutes(normalizedOffset) !== null) {
                            resolvedTzOffsetString = normalizedOffset;
                        }
                    } else if (upperTzStr.match(/^(?:PACIFIC|MOUNTAIN|CENTRAL|EASTERN|ATLANTIC|ALASKA|HAWAII)(?:\s(?:STANDARD|DAYLIGHT))?(?:\sTIME)?$|^(?:GREENWICH MEAN|COORDINATED UNIVERSAL)(?:\sTIME)?$/)) {
                        const fixedFullTimeZoneLookup = {
                            'PACIFIC STANDARD TIME': Config.TIMEZONE_FIXED_OFFSETS.PST,
                            'PACIFIC DAYLIGHT TIME': Config.TIMEZONE_FIXED_OFFSETS.PDT,
                            'MOUNTAIN STANDARD TIME': Config.TIMEZONE_FIXED_OFFSETS.MST,
                            'MOUNTAIN DAYLIGHT TIME': Config.TIMEZONE_FIXED_OFFSETS.MDT,
                            'CENTRAL STANDARD TIME': Config.TIMEZONE_FIXED_OFFSETS.CST,
                            'CENTRAL DAYLIGHT TIME': Config.TIMEZONE_FIXED_OFFSETS.CDT,
                            'EASTERN STANDARD TIME': Config.TIMEZONE_FIXED_OFFSETS.EST,
                            'EASTERN DAYLIGHT TIME': Config.TIMEZONE_FIXED_OFFSETS.EDT,
                            'ATLANTIC STANDARD TIME': Config.TIMEZONE_FIXED_OFFSETS.AST,
                            'ATLANTIC DAYLIGHT TIME': Config.TIMEZONE_FIXED_OFFSETS.ADT,
                            'ALASKA STANDARD TIME': Config.TIMEZONE_FIXED_OFFSETS.AKST,
                            'ALASKA DAYLIGHT TIME': Config.TIMEZONE_FIXED_OFFSETS.AKDT,
                            'HAWAII STANDARD TIME': Config.TIMEZONE_FIXED_OFFSETS.HST,
                            'HAWAII DAYLIGHT TIME': Config.TIMEZONE_FIXED_OFFSETS.HDT,
                            'GREENWICH MEAN TIME': Config.TIMEZONE_FIXED_OFFSETS.GMT,
                            'COORDINATED UNIVERSAL TIME': Config.TIMEZONE_FIXED_OFFSETS.UTC,
                        };

                        if (fixedFullTimeZoneLookup[upperTzStr]) {
                            resolvedTzOffsetString = fixedFullTimeZoneLookup[upperTzStr];
                        } else {
                            const fullTimeZoneLookup = [
                                ['PACIFIC', 'America/Los_Angeles'],
                                ['MOUNTAIN', 'America/Denver'],
                                ['CENTRAL', 'America/Chicago'],
                                ['EASTERN', 'America/New_York'],
                                ['ATLANTIC', 'America/Halifax'],
                                ['ALASKA', 'America/Anchorage'],
                                ['HAWAII', 'Pacific/Honolulu'],
                                ['GREENWICH MEAN', 'Etc/GMT'],
                                ['COORDINATED UNIVERSAL', 'Etc/UTC'],
                            ];
                            const normalizedFullName = upperTzStr
                                .replace(/\s+(STANDARD|DAYLIGHT|EUROPEAN)?\s*TIME$/u, '')
                                .trim();
                            const matchedFullTimeZone = fullTimeZoneLookup.find(([label]) =>
                                normalizedFullName === label || upperTzStr.startsWith(`${label} `)
                            );
                            if (matchedFullTimeZone) {
                                resolvedIanaTimeZone = matchedFullTimeZone[1];
                            }
                        }
                    }
                }

                // Resolve dynamic offsets only after the source date and 24:00
                // rollover are known; the browser's day may have a DST gap even
                // when the requested time on the source region's day is valid.
                if (!resolvedTzOffsetString && !resolvedIanaTimeZone) continue;

                // A time without a date, and a month/day without a year, use
                // the source timezone's current calendar. Around New Year the
                // browser and source may already be in different years.
                const sourceZone = resolvedIanaTimeZone || this._parseGmtOffsetMinutes(resolvedTzOffsetString);
                const inheritedRangeDate = !hasWrittenDate ? previousRange : null;
                const hasExplicitDate = hasWrittenDate || inheritedRangeDate?.hasExplicitDate === true;
                let rangeStartClockSeconds = previousRange?.sourceClockSeconds;
                if (!hasWrittenYear) {
                    const rangeStartInstant = previousRange?.firstInstant;
                    const hasRangeStart = rangeStartInstant !== undefined;
                    const usesSameZone = hasRangeStart && previousRange.zone === sourceZone;
                    let sourceCalendar;
                    if (usesSameZone) {
                        // Retain the starting date as written, including 24:00.
                        sourceCalendar = new Date(Date.UTC(previousRange.year, previousRange.monthIndex, previousRange.day));
                    } else {
                        // The starting instant can fall on a different calendar
                        // day in the ending time zone. Start with that local day.
                        const anchor = hasRangeStart ? new Date(rangeStartInstant) : today;
                        const offsetString = resolvedIanaTimeZone
                            ? this._getOffsetStringForInstant(resolvedIanaTimeZone, anchor)
                            : resolvedTzOffsetString;
                        const offset = this._parseGmtOffsetMinutes(offsetString);
                        if (offset === null) continue;
                        sourceCalendar = new Date(anchor.getTime() + offset * 60_000);
                        if (hasRangeStart) {
                            rangeStartClockSeconds = sourceCalendar.getUTCHours() * 3600 +
                                sourceCalendar.getUTCMinutes() * 60 + sourceCalendar.getUTCSeconds();
                        }
                    }

                    const anchorMonth = sourceCalendar.getUTCMonth();
                    const anchorDay = sourceCalendar.getUTCDate();
                    year = sourceCalendar.getUTCFullYear();
                    if (!hasWrittenDate) {
                        monthIndex = anchorMonth;
                        day = anchorDay;
                    } else {
                        // An end date with no year may cross New Year even
                        // when it explicitly specifies the month and day.
                        if (hasRangeStart && !previousRange.alternative && (monthIndex < anchorMonth ||
                            (monthIndex === anchorMonth && day < anchorDay))) year++;
                        if (!this._isValidDate(year, monthIndex, day)) continue;
                    }
                }

                const sourceClockSeconds = (rollsToNextDay ? 24 : hour) * 3600 + minute * 60 + second;
                let calendarMs = Date.UTC(year, monthIndex, day);
                const resolveOnDate = () => this._resolveWallClock(calendarMs + sourceClockSeconds * 1000,
                    resolvedIanaTimeZone, resolvedTzOffsetString);
                let instants = resolveOnDate();
                // Parallel clock labels have no chronological ordering.
                if (inheritedRangeDate && !inheritedRangeDate.alternative) {
                    const isAfterRangeStart = ({ instant }) => instant >= inheritedRangeDate.firstInstant;
                    const sameDayInstants = instants.filter(isAfterRangeStart);
                    // Judge overnight rollover using UTC instants. Wall-clock
                    // values alone give the wrong order across zones and during
                    // a repeated hour when daylight saving time ends.
                    const earlierLocalClock = sourceClockSeconds < rangeStartClockSeconds;
                    if (sameDayInstants.length === 0 && (instants.length || earlierLocalClock)) {
                        calendarMs += DAY_IN_MILLISECONDS;
                        instants = resolveOnDate().filter(isAfterRangeStart);
                    } else {
                        instants = sameDayInstants;
                    }
                }
                if (instants.length === 0) continue;
                if (nextRangeClock) {
                    const calendar = new Date(calendarMs);
                    rangeContext = {
                        ...rangeContext,
                        zone: sourceZone,
                        year: calendar.getUTCFullYear(),
                        monthIndex: calendar.getUTCMonth(),
                        day: calendar.getUTCDate(),
                        firstInstant: Math.min(...instants.map(({ instant }) => instant)),
                        sourceClockSeconds, hasExplicitDate
                    };
                }

                // A start that borrowed its zone is valid only if the end is
                // valid too (e.g. it must not fall in a spring-forward gap).
                if (previousRange?.pendingResults) results.push(...previousRange.pendingResults);
                const output = sharesZone ? [] : results;
                if (sharesZone) rangeContext.pendingResults = output;
                for (const { instant, offset } of instants) {
                    output.push({
                        date: new Date(instant),
                        start: match.index,
                        end: match.index + match[0].length,
                        originalText: instants.length > 1
                            ? `${originalMatch.trim()} (${offset.replace(/^GMT/, 'UTC')}, 중복 시각)`
                            : originalMatch.trim(),
                        hasExplicitDate,
                        hasExplicitSeconds: Boolean(secondStr)
                    });
                }
            }
            return results;
        }
    };

    // Built only on first conversion. Cache fixed, non-global patterns
    // (two symbol modes) without retaining any selection or match results.
    const currencyAmountPatterns = [];
    const currencyPrefixPatterns = [];
    let strictAmountRegex, koreanSuffixRegex, symbolPrefixRegex;

    const TextExtractor = {
        _getCurrencyAmountPatternSource: function({ lazyKoreanNumber = false } = {}) {
            const numeric = NUMERIC_TOKEN_PATTERN_SOURCE;
            const magnitudeSuffix = String.raw`(?:trillions?|billions?|millions?|thousands?|bln|mln|tln|bn|mn|tn|[BMKT])`;
            const numericWithMagnitude = `${numeric}\\s*${magnitudeSuffix}`;
            // A list separator cannot become the start of an amount and attach
            // the next price to the preceding currency token (10 C$, 20 C$).
            const koreanOrPlainNumber = String.raw`[+\-\u2212\uFE63\uFF0D]?(?=\s*(?:\d|\.\d|[천백십경조억만일이삼사오육칠팔구영]))[\d,\.\s천백십경조억만일이삼사오육칠팔구영]+${lazyKoreanNumber ? '?' : ''}`;
            // An amount cannot start at each whitespace in a long gap. Together
            // with trimming trailing context below, this avoids overlapping
            // whitespace quantifiers blocking the page during a failed match.
            return `${NUMERIC_TOKEN_START_BOUNDARY_SOURCE}(?=\\S)(?:${numericWithMagnitude}|${numeric}|${koreanOrPlainNumber})`;
        },
        _isStrictCurrencyAmountText: function(amountText) {
            if (Utils.isInvalidString(amountText)) return false;
            if (!strictAmountRegex) {
                const source = TextExtractor._getCurrencyAmountPatternSource();
                strictAmountRegex = new RegExp(`^(?:${source})$`, 'iu');
            }
            return strictAmountRegex.test(amountText.trim());
        },
        _getKoreanCurrencyGrammarSuffixPatternSource: function() {
            return KOREAN_CURRENCY_GRAMMAR_SUFFIX_PATTERN_SOURCE;
        },
        _getKoreanCurrencyGrammarSuffix: function(followingText, currencyToken = '') {
            if (!koreanSuffixRegex) {
                const suffixSource = TextExtractor._getKoreanCurrencyGrammarSuffixPatternSource();
                koreanSuffixRegex = new RegExp(`^(${suffixSource})(?![\\p{L}\\p{M}\\p{N}\\p{Pc}])`, 'u');
            }
            const suffixMatch = koreanSuffixRegex.exec(String(followingText || ''));
            if (!suffixMatch) return null;

            const suffix = suffixMatch[1];
            const tokenCharacters = Array.from(String(currencyToken || '').trim());
            const finalTokenCharacter = tokenCharacters[tokenCharacters.length - 1] || '';
            const finalTokenCodePoint = finalTokenCharacter.codePointAt(0);
            const hangulFinalConsonantIndex =
                Number.isInteger(finalTokenCodePoint) &&
                finalTokenCodePoint >= 0xAC00 &&
                finalTokenCodePoint <= 0xD7A3
                    ? (finalTokenCodePoint - 0xAC00) % 28
                    : null;

            if (hangulFinalConsonantIndex !== null) {
                const consonantParticles = new Set(['은', '이', '을', '과']);
                const vowelParticles = new Set(['는', '가', '를', '와']);
                if (consonantParticles.has(suffix) && hangulFinalConsonantIndex === 0) return null;
                if (vowelParticles.has(suffix) && hangulFinalConsonantIndex !== 0) return null;
                if (suffix === '으로' && (hangulFinalConsonantIndex === 0 || hangulFinalConsonantIndex === 8)) return null;
                if (suffix === '로' && hangulFinalConsonantIndex !== 0 && hangulFinalConsonantIndex !== 8) return null;
            }

            return suffix;
        },
        _isValidCurrencyTokenMatch: function(originalText, currencyCode, match) {
            if (!match || Utils.isInvalidString(match[0]) || !Number.isInteger(match.index)) return false;

            const token = match[0];
            const tokenStart = match.index;
            const tokenEnd = tokenStart + token.length;
            const previousCharacter = tokenStart > 0 ? originalText[tokenStart - 1] : '';
            const nextCharacter = tokenEnd < originalText.length ? originalText[tokenEnd] : '';
            const isUnicodeWordContinuation = character => /[\p{L}\p{M}\p{Pc}]/u.test(character);
            const startsWithBoundarySensitiveLetter = /^[A-Za-z가-힣]/u.test(token);
            const endsWithBoundarySensitiveLetter = /[A-Za-z가-힣]$/u.test(token);

            // Do not reinterpret the trailing $ or ¥ of a qualified symbol as
            // USD or JPY when its complete currency expression was rejected
            // (for example, "10 ± CA$2" or "CN¥1 - CN¥2").
            if (/^[\$＄¥￥]$/u.test(token)) {
                const beforeToken = originalText.slice(0, tokenStart);
                const qualifiedDollarPrefix = /(?<![\p{L}\p{M}\p{Pc}])(?:(?:CA|AU|SG|MX|CAD|AUD|SGD|HKD|NZD|MXN|BRL|USD|HK|NZ|Mex|NT|TW|TWD|U\.?S\.?)[^\S\r\n\u2028\u2029]*|C|A|S|R)$/iu;
                const qualifiedYenPrefix = /(?<![\p{L}\p{M}\p{Pc}])(?:CN|JP|CNY|JPY|RMB|人民[币幣])[^\S\r\n\u2028\u2029]*$/iu;
                if ((currencyCode === 'USD' && /^[\$＄]$/u.test(token) && qualifiedDollarPrefix.test(beforeToken)) ||
                    (currencyCode === 'JPY' && /^[¥￥]$/u.test(token) && qualifiedYenPrefix.test(beforeToken))) {
                    return false;
                }
            }

            // Letter-based currency tokens may be adjacent to an amount, but
            // must not be extracted from inside ordinary words. Korean number
            // expressions immediately before a token (백원, 100만원) remain valid.
            if (startsWithBoundarySensitiveLetter && isUnicodeWordContinuation(previousCharacter)) {
                const precedingAmountCandidate = TextExtractor._extractTrailingAmountCandidate(
                    originalText.slice(0, tokenStart),
                    { allowLeadingCurrencySymbol: true }
                );
                if (
                    !precedingAmountCandidate ||
                    !TextExtractor._parseAmountCandidateText(precedingAmountCandidate.amountText)
                ) {
                    return false;
                }
            }

            // Korean particles/endings can directly follow a valid currency
            // expression. A Korean-number amount can also directly follow a
            // currency code (USD백만), while arbitrary continuations are rejected.
            if (endsWithBoundarySensitiveLetter && isUnicodeWordContinuation(nextCharacter)) {
                const followingText = originalText.slice(tokenEnd);
                const grammarSuffix = TextExtractor._getKoreanCurrencyGrammarSuffix(followingText, token);
                const followingAmountCandidate = grammarSuffix
                    ? null
                    : TextExtractor._extractLeadingAmountCandidate(
                        followingText,
                        { allowLeadingCurrencySymbol: true, currencyToken: token }
                    );
                if (
                    !grammarSuffix &&
                    (
                        !followingAmountCandidate ||
                        !TextExtractor._parseAmountCandidateText(followingAmountCandidate.amountText)
                    )
                ) {
                    return false;
                }
            }

            // Short alphabetic currency symbols are case-sensitive. In
            // particular, lowercase "ft" is the common feet unit.
            const caseSensitiveSymbols = { HUF: 'Ft', MYR: 'RM', IDR: 'Rp' };
            const expectedSymbol = caseSensitiveSymbols[currencyCode];
            if (expectedSymbol && token.toLowerCase() === expectedSymbol.toLowerCase() && token !== expectedSymbol) {
                return false;
            }

            return true;
        },
        _parseAmountCandidateText: function(amountText) {
            if (Utils.isInvalidString(amountText)) return null;

            const normalizedAmountText = amountText.trim();
            const parsedWithMagnitude = NumberParser.parseAmountWithMagnitudeSuffixes(normalizedAmountText);
            if (parsedWithMagnitude !== null) {
                return { amount: parsedWithMagnitude, magnitudeAmountText: normalizedAmountText };
            }

            const parsedKoreanOrPlain = NumberParser.parseKoreanNumericText(normalizedAmountText);
            if (parsedKoreanOrPlain !== null) {
                return { amount: parsedKoreanOrPlain, magnitudeAmountText: null };
            }

            return null;
        },
        _isCompoundNumericCandidate: function(text, candidate) {
            if (!candidate) return false;

            const sourceText = String(text || '');
            const beforeCandidate = sourceText.slice(0, candidate.startOffset);
            const afterCandidate = sourceText.slice(candidate.endOffset);
            const amountText = String(candidate.amountText || '').trim();
            const candidateText = sourceText.slice(candidate.startOffset, candidate.endOffset);

            // Space/apostrophe grouping is unsupported: never extract 000 kg
            // from 1 000 kg or CHF 1 from CHF 1'000. Inspect numeric edges so
            // separate quantities such as "100 USD 20 kg" keep their meaning.
            // Line breaks separate entries; NBSP and narrow NBSP do not.
            if ((/^[+\-\u2212\uFE63\uFF0D]?(?:\d|\.\d)/u.test(candidateText) &&
                    /\d(?:[^\S\r\n\u2028\u2029]+|['’])$/u.test(beforeCandidate)) ||
                (/\d$/u.test(candidateText) &&
                    /^(?:[^\S\r\n\u2028\u2029]+|['’])\d/u.test(afterCandidate))) {
                return true;
            }

            if ((HAS_CURRENCY_OPERATOR.test(beforeCandidate) &&
                    (COMPOUND_NUMERIC_LEFT_CONTEXT_REGEX.test(beforeCandidate) ||
                     CURRENCY_COMPOUND_LEFT_CONTEXT_REGEX.test(beforeCandidate) ||
                     RATIO_NUMERIC_LEFT_CONTEXT_REGEX.test(beforeCandidate))) ||
                COMPOUND_NUMERIC_RIGHT_CONTEXT_REGEX.test(afterCandidate) ||
                CURRENCY_COMPOUND_RIGHT_CONTEXT_REGEX.test(afterCandidate) ||
                RATIO_NUMERIC_RIGHT_CONTEXT_REGEX.test(afterCandidate)) {
                return true;
            }

            // In "10 -20" or "10 +20", the sign is captured as part of the
            // second number. A preceding numeric value still makes this a
            // range/expression rather than an independent signed amount.
            return LEADING_NUMERIC_SIGN_REGEX.test(amountText) &&
                NUMERIC_VALUE_BEFORE_SIGN_REGEX.test(beforeCandidate);
        },
        _finalizeAmountCandidate: function(text, candidate) {
            if (!candidate || TextExtractor._isCompoundNumericCandidate(text, candidate)) return null;

            // Decimal/grouping separators followed by another digit
            // belongs to the same number. Never turn "$1,23" into "$1" or
            // "USD 1.000,50" into "USD 1.000" by accepting only its prefix.
            // Trailing punctuation, including an ellipsis, remains a valid boundary.
            const afterCandidate = text.slice(candidate.endOffset);
            if (/^[.,]+\d/u.test(afterCandidate)) return null;
            return candidate;
        },
        _getPhysicalUnitExtractionRegex: function(unit) {
            if (!unit?.regex) return null;

            const cachedRegex = PHYSICAL_UNIT_REGEX_CACHE.get(unit);
            if (cachedRegex) return cachedRegex;

            const unsignedLegacyPrefix = String.raw`([\d\.,]+)`;
            const signedLegacyPrefix = String.raw`(-?[\d\.,]+)`;
            const source = unit.regex.source;
            const legacyPrefix = source.startsWith(signedLegacyPrefix)
                ? signedLegacyPrefix
                : source.startsWith(unsignedLegacyPrefix)
                    ? unsignedLegacyPrefix
                    : null;

            const extractionRegex = legacyPrefix
                ? new RegExp(
                    `${NUMERIC_TOKEN_START_BOUNDARY_SOURCE}(${NUMERIC_TOKEN_PATTERN_SOURCE})${source.slice(legacyPrefix.length)}`,
                    unit.regex.flags
                )
                : unit.regex;

            PHYSICAL_UNIT_REGEX_CACHE.set(unit, extractionRegex);
            return extractionRegex;
        },
        _normalizeCapturedAmountSpan: function(matchText, capturedText, baseOffset = 0, amountTextOverride = capturedText) {
            const captureOffsetInMatch = matchText.indexOf(capturedText);
            if (captureOffsetInMatch < 0) return null;

            const leadingWhitespaceLength = capturedText.length - capturedText.trimStart().length;
            const trailingWhitespaceLength = capturedText.length - capturedText.trimEnd().length;
            const spanText = capturedText.trim();
            const amountText = String(amountTextOverride ?? '').trim();
            if (!spanText || !amountText) return null;

            return {
                amountText,
                startOffset: baseOffset + captureOffsetInMatch + leadingWhitespaceLength,
                endOffset: baseOffset + captureOffsetInMatch + capturedText.length - trailingWhitespaceLength
            };
        },
        _trimEmbeddedKoreanContextPrefix: function(text, candidate) {
            if (!candidate) return null;

            const candidateText = text.slice(candidate.startOffset, candidate.endOffset);
            const previousCharacter = candidate.startOffset > 0 ? text[candidate.startOffset - 1] : '';
            const startsWithKoreanNumericCharacter = /^[천백십경조억만일이삼사오육칠팔구영]/u.test(candidateText);
            const hasKoreanContextBeforeCandidate = /[ㄱ-ㅎㅏ-ㅣ가-힣]/u.test(previousCharacter);
            const startsWithSeparatedArabicAmount =
                /^[천백십경조억만일이삼사오육칠팔구영]\s+(?=[\d.])/u.test(candidateText);
            const adjacentArabicAmountMatch =
                /^[천백십경조억만일이삼사오육칠팔구영]+((?:\d|\.).*)$/u.exec(candidateText);

            // 한글 숫자처럼 보이는 문맥 글자가 선택 영역의 시작에 붙은 경우에도
            // 뒤의 엄격한 아라비아 숫자만 금액으로 사용합니다. "이100달러"를
            // 2,100달러로 합산하는 식의 오변환을 방지합니다.
            if (adjacentArabicAmountMatch) {
                const koreanPrefixLength = candidateText.length - adjacentArabicAmountMatch[1].length;
                const koreanPrefix = candidateText.slice(0, koreanPrefixLength);
                // "삼백50", "일억5천만"은 앞의 한글 자릿수 단위까지 금액입니다.
                // 문장 속 글자가 붙지 않은 유효한 숫자 표현은 일부만 잘라내지 않습니다.
                if (!hasKoreanContextBeforeCandidate && /[천백십경조억만]/u.test(koreanPrefix) &&
                    NumberParser.parseKoreanNumericText(candidateText) !== null) {
                    return candidate;
                }
                const actualAmountText = adjacentArabicAmountMatch[1].trim();
                if (TextExtractor._isStrictCurrencyAmountText(actualAmountText)) {
                    const actualAmountStart = candidateText.indexOf(
                        adjacentArabicAmountMatch[1],
                        adjacentArabicAmountMatch.index
                    );
                    return {
                        amountText: actualAmountText,
                        startOffset: candidate.startOffset + actualAmountStart,
                        endOffset: candidate.endOffset
                    };
                }
            }

            // 문장 속 조사·명사의 마지막 글자(금액이, 금액만, 구매일 등)가 한글 숫자와
            // 같더라도 숫자 표현의 시작으로 포함하지 않습니다. 선택 영역이 조사처럼
            // 보이는 글자에서 바로 시작한 "이 100달러"도 공백 뒤의 아라비아 금액만
            // 사용합니다. 공백 없는 "이십 달러", "백이십 달러"는 그대로 보존합니다.
            if (
                !startsWithKoreanNumericCharacter ||
                (!hasKoreanContextBeforeCandidate && !startsWithSeparatedArabicAmount)
            ) {
                return candidate;
            }

            const separatedAmountMatch = /\s+([^\s].*)$/u.exec(candidateText);
            const amountMatch = separatedAmountMatch;
            if (!amountMatch) return null;

            const actualAmountText = amountMatch[1].trim();
            if (!TextExtractor._isStrictCurrencyAmountText(actualAmountText)) return null;

            const actualAmountStart = candidateText.indexOf(amountMatch[1], amountMatch.index);
            return {
                amountText: actualAmountText,
                startOffset: candidate.startOffset + actualAmountStart,
                endOffset: candidate.endOffset
            };
        },
        _getOptionalCurrencySymbolAmountPrefixSource: function() {
            return String.raw`(?:US\s*)?[\$＄]|C\$|A\$|HK\$|NZ\$|S\$|Mex\$|R\$|SFr\.?|RM|Rs\.?|Rp|[£￡¥￥₩€₹₺₱₪฿]|zł|Kč|Ft|лв`;
        },
        _getCurrencyAmountPatterns: function(allowLeadingCurrencySymbol) {
            const index = allowLeadingCurrencySymbol ? 1 : 0;
            if (currencyAmountPatterns[index]) return currencyAmountPatterns[index];
            const source = TextExtractor._getCurrencyAmountPatternSource();
            const grammarAwareSource = TextExtractor._getCurrencyAmountPatternSource({ lazyKoreanNumber: true });
            const optionalSymbolPrefix = allowLeadingCurrencySymbol
                ? `(?:(?:${TextExtractor._getOptionalCurrencySymbolAmountPrefixSource()})\\s*)?`
                : '';
            const suffixSource = TextExtractor._getKoreanCurrencyGrammarSuffixPatternSource();
            const grammarSuffixRegex = new RegExp(
                `^\\s*(${optionalSymbolPrefix}(${grammarAwareSource}))(${suffixSource})(?![\\p{L}\\p{M}\\p{N}\\p{Pc}])`,
                'iu'
            );
            const leadingRegex = new RegExp(`^\\s*(${optionalSymbolPrefix}(${source}))(?![a-zA-Z0-9ㄱ-ㅎㅏ-ㅣ가-힣])`, 'iu');
            const trailingRegex = new RegExp(`(${optionalSymbolPrefix}(${source}))$`, 'iu');
            return currencyAmountPatterns[index] = { grammarSuffixRegex, leadingRegex, trailingRegex };
        },
        _extractLeadingAmountCandidate: function(
            text,
            { allowLeadingCurrencySymbol = false, currencyToken = '' } = {}
        ) {
            // Preserve an explicit currency code when a sign separates it
            // from its symbol (CAD -$10, CNY −¥500). Keep the original span.
            if (allowLeadingCurrencySymbol) {
                const signedSymbol = /^[\t\p{Zs}]*([+\-\u2212\uFE63\uFF0D])[\t\p{Zs}]*([$＄¥￥])[\t\p{Zs}]*/u.exec(text);
                if (signedSymbol) {
                    const codes = /[¥￥]/u.test(signedSymbol[2]) ? YEN_SYMBOL_CODES : DOLLAR_SYMBOL_CODES;
                    if (codes.includes(currencyToken.toUpperCase())) {
                        const offset = signedSymbol[0].length;
                        const amount = TextExtractor._extractLeadingAmountCandidate(text.slice(offset), { currencyToken });
                        if (!amount || amount.startOffset !== 0 || LEADING_NUMERIC_SIGN_REGEX.test(amount.amountText)) return null;
                        return {
                            amountText: signedSymbol[1] + amount.amountText,
                            startOffset: signedSymbol[0].indexOf(signedSymbol[1]),
                            endOffset: offset + amount.endOffset
                        };
                    }
                }
            }
            const { grammarSuffixRegex, leadingRegex } = TextExtractor._getCurrencyAmountPatterns(allowLeadingCurrencySymbol);
            const grammarSuffixMatch = grammarSuffixRegex.exec(text);
            const validGrammarSuffix = grammarSuffixMatch &&
                TextExtractor._getKoreanCurrencyGrammarSuffix(grammarSuffixMatch[3], currencyToken);
            if (validGrammarSuffix) {
                const grammarSuffix = grammarSuffixMatch[3];
                const amountText = grammarSuffixMatch[2];
                // "USD100이/이라도"는 100 뒤의 한국어 조사·어미이고,
                // "USD100만"의 만은 금액 단위입니다. 아라비아 숫자가 포함되었거나
                // 둘 이상의 글자로 된 명확한 어미일 때만 조사 분리를 우선합니다.
                const shouldPreferGrammarSplit =
                    grammarSuffix !== '만' &&
                    (/\d/u.test(amountText) || Array.from(grammarSuffix).length > 1);
                if (shouldPreferGrammarSplit) {
                    return TextExtractor._finalizeAmountCandidate(
                        text,
                        TextExtractor._normalizeCapturedAmountSpan(
                            grammarSuffixMatch[0],
                            grammarSuffixMatch[1],
                            0,
                            amountText
                        )
                    );
                }
            }

            const match = leadingRegex.exec(text);
            if (match) {
                return TextExtractor._finalizeAmountCandidate(
                    text,
                    TextExtractor._normalizeCapturedAmountSpan(match[0], match[1], 0, match[2])
                );
            }

            if (!validGrammarSuffix) return null;

            return TextExtractor._finalizeAmountCandidate(
                text,
                TextExtractor._normalizeCapturedAmountSpan(
                    grammarSuffixMatch[0],
                    grammarSuffixMatch[1],
                    0,
                    grammarSuffixMatch[2]
                )
            );
        },
        _extractTrailingAmountCandidate: function(text, { allowLeadingCurrencySymbol = false } = {}) {
            const trimmedText = text.trimEnd();
            // A non-anchored suffix search can retry a long Korean-number run
            // from every character for every later currency token. Narrow it
            // to the only suffix that can contain an amount before matching.
            // Keep magnitude words, scientific notation and an optional symbol
            // prefix; offsets and context checks still refer to the full text.
            const magnitudeSuffix = /(?:trillions?|billions?|millions?|thousands?|bln|mln|tln|bn|mn|tn|[BMKT])$/iu.exec(trimmedText);
            let searchStart = magnitudeSuffix ? magnitudeSuffix.index : trimmedText.length;
            const amountCharacter = /[\d.,\s천백십경조억만일이삼사오육칠팔구영eE+\-\u2212\uFE63\uFF0D]/u;
            while (searchStart > 0 && amountCharacter.test(trimmedText[searchStart - 1])) {
                searchStart -= 1;
            }
            if (!magnitudeSuffix && searchStart === trimmedText.length) return null;
            const { trailingRegex } = TextExtractor._getCurrencyAmountPatterns(allowLeadingCurrencySymbol);
            if (allowLeadingCurrencySymbol && searchStart > 0) {
                symbolPrefixRegex ??= new RegExp(`(?:${TextExtractor._getOptionalCurrencySymbolAmountPrefixSource()})\\s*$`, 'iu');
                const prefixMatch = symbolPrefixRegex.exec(trimmedText.slice(0, searchStart));
                if (prefixMatch) searchStart = prefixMatch.index;
            }
            // Preserve the original one-character numeric start boundary.
            searchStart = Math.max(0, searchStart - 1);
            const match = trailingRegex.exec(trimmedText.slice(searchStart));
            if (!match) return null;

            const candidate = TextExtractor._normalizeCapturedAmountSpan(match[0], match[1], searchStart + match.index, match[2]);
            const contextTrimmedCandidate = TextExtractor._trimEmbeddedKoreanContextPrefix(text, candidate);
            return TextExtractor._finalizeAmountCandidate(text, contextTrimmedCandidate);
        },
        _getCurrencyExpressionStart: function(originalText, currencyStart, matchedCurrencyText) {
            if (!/^[\$＄]$/u.test(matchedCurrencyText)) return currencyStart;

            const beforeCurrency = originalText.slice(0, currencyStart);
            const usdPrefixMatch = beforeCurrency.match(/(?:\bU\.?S\.?|\bUS)\s*$/iu);
            return usdPrefixMatch ? currencyStart - usdPrefixMatch[0].length : currencyStart;
        },
        _getCurrencyPrefixSignContext: function(originalText, expressionStart) {
            const beforeExpression = originalText.slice(0, expressionStart);
            const signMatch = /([+\-\u2212\uFE63\uFF0D])\s*$/u.exec(beforeExpression);
            if (!signMatch) {
                return { expressionStart, hasSign: false, multiplier: 1, isCompound: false };
            }

            const signedExpressionStart = expressionStart - signMatch[0].length;
            const beforeSign = originalText.slice(0, signedExpressionStart);
            const immediatelyPrecedingCharacter = signedExpressionStart > 0
                ? originalText[signedExpressionStart - 1]
                : '';
            const signIsAttachedToWord = /[\p{L}\p{M}\p{N}\p{Pc}]/u.test(immediatelyPrecedingCharacter);
            const isCompound = signIsAttachedToWord || NUMERIC_VALUE_BEFORE_SIGN_REGEX.test(beforeSign) ||
                /[+\-\u2212\uFE63\uFF0D]\s*$/u.test(beforeSign);
            const multiplier = /[\-\u2212\uFE63\uFF0D]/u.test(signMatch[1]) ? -1 : 1;

            return {
                expressionStart: signedExpressionStart,
                hasSign: true,
                multiplier,
                isCompound
            };
        },
        _getCurrencyTokenStrength: function(originalText, currencyStart, matchedCurrencyText) {
            const token = String(matchedCurrencyText || '').trim();
            if (!token) return 0;

            if (TextExtractor._getCurrencyExpressionStart(originalText, currencyStart, token) < currencyStart) {
                return 4;
            }
            if (/[A-Za-z가-힣]/u.test(token)) return 4;
            if (token.length > 1) return 3;
            return 1;
        },
        _getCurrencySymbolQualifier: function(token, originalText, expressionEnd) {
            const codes = /^[¥￥]$/u.test(token) ? YEN_SYMBOL_CODES :
                /^[$＄]$/u.test(token) ? DOLLAR_SYMBOL_CODES : null;
            if (!codes) return null;

            // A nearby ISO code qualifies a bare symbol on the same line,
            // e.g. "¥100 (CNY)" or "$50 (CAD)".
            const match = CURRENCY_QUALIFIER_REGEX.exec(originalText.slice(expressionEnd));
            const code = match?.[1].toUpperCase();
            if (!codes.includes(code)) return null;
            return { code: code === 'RMB' ? 'CNY' : code, end: expressionEnd + match[0].length };
        },
        _doCurrencyCandidatesOverlap: function(a, b) {
            return a.expressionStart < b.expressionEnd && b.expressionStart < a.expressionEnd;
        },
        _getPhysicalUnitCurrencyRanges: function(candidates) {
            // Preserve actual source positions: equal numbers elsewhere in the
            // selection still describe independent physical quantities. Include
            // every recognized price, even though only the first is converted.
            return candidates.filter(candidate => {
                if (!Number.isFinite(candidate.amount) || !candidate.currencyCode) return false;
                const token = String(candidate.matchedCurrencyText || '').trim();
                return candidate.magnitudeAmountText ||
                    (candidate.currencyCode === 'CAD' && /^(?:CA[^\S\r\n\u2028\u2029]*|C)[\$＄]$/iu.test(token)) ||
                    (candidate.currencyCode === 'HUF' && token === 'Ft');
            }).map(candidate => ({
                start: candidate.expressionStart,
                end: candidate.expressionEnd
            }));
        },
        _compareCurrencyCandidates: function(a, b) {
            if (TextExtractor._doCurrencyCandidatesOverlap(a, b)) {
                return b.tokenStrength - a.tokenStrength ||
                    (b.expressionEnd - b.expressionStart) - (a.expressionEnd - a.expressionStart) ||
                    b.matchedCurrencyLength - a.matchedCurrencyLength ||
                    a.patternIndex - b.patternIndex;
            }

            return a.expressionStart - b.expressionStart ||
                b.tokenStrength - a.tokenStrength ||
                b.matchedCurrencyLength - a.matchedCurrencyLength ||
                a.patternIndex - b.patternIndex;
        },
        _buildCurrencyAmountCandidate: function(originalText, currencyCode, match, patternIndex) {
            if (!TextExtractor._isValidCurrencyTokenMatch(originalText, currencyCode, match)) return null;

            const matchedCurrencyText = match[0];
            const currencyStart = match.index;
            const currencyEnd = currencyStart + matchedCurrencyText.length;
            const tokenStrength = TextExtractor._getCurrencyTokenStrength(originalText, currencyStart, matchedCurrencyText);
            const allowLeadingCurrencySymbol = tokenStrength >= 3;
            const followingText = originalText.slice(currencyEnd);
            const immediateGrammarSuffix = TextExtractor._getKoreanCurrencyGrammarSuffix(
                followingText,
                matchedCurrencyText
            );

            // "100원만", "100원이"처럼 통화 뒤에 조사가 바로 붙은 경우
            // 조사 "만/이"를 통화 앞 금액과 별개의 10,000/2로 해석하지 않습니다.
            // 통화 뒤 숫자 표기(USD백만)는 조사로 시작하지 않으므로 그대로 지원합니다.
            const leadingAmountCandidate = immediateGrammarSuffix
                ? null
                : TextExtractor._extractLeadingAmountCandidate(
                    followingText,
                    { allowLeadingCurrencySymbol, currencyToken: matchedCurrencyText }
                );
            const precedingText = originalText.slice(0, currencyStart);
            const currentLineStart = 1 + Math.max(...['\r', '\n', '\u2028', '\u2029']
                .map(separator => precedingText.lastIndexOf(separator)));
            let trailingAmountCandidate = TextExtractor._extractTrailingAmountCandidate(
                precedingText.slice(currentLineStart), { allowLeadingCurrencySymbol }
            );
            if (trailingAmountCandidate) {
                trailingAmountCandidate.startOffset += currentLineStart;
                trailingAmountCandidate.endOffset += currentLineStart;
            } else if (currentLineStart > 0) {
                trailingAmountCandidate = TextExtractor._extractTrailingAmountCandidate(
                    precedingText, { allowLeadingCurrencySymbol }
                );
            }
            const parsedTrailing = trailingAmountCandidate
                ? TextExtractor._parseAmountCandidateText(trailingAmountCandidate.amountText)
                : null;
            const precedingCurrencyContext = parsedTrailing && leadingAmountCandidate
                ? originalText.slice(0, trailingAmountCandidate.startOffset).trimEnd()
                : '';
            const trailingAmountAlreadyPrefixed = precedingCurrencyContext &&
                Config.CURRENCY_PATTERNS.some((pattern, index) => {
                    // Use a separate regex so the caller's global lastIndex is untouched.
                    const prefixRegex = currencyPrefixPatterns[index] ??=
                        new RegExp(`(?:${pattern.regex.source})$`, pattern.regex.flags.replace('g', ''));
                    const prefixMatch = prefixRegex.exec(precedingCurrencyContext);
                    return prefixMatch && TextExtractor._isValidCurrencyTokenMatch(
                        precedingCurrencyContext, pattern.code, prefixMatch
                    );
                });
            const followingAmountOnNextLine = leadingAmountCandidate &&
                /[\r\n\u2028\u2029]/u.test(followingText.slice(0, leadingAmountCandidate.endOffset));
            // Bind "100 USD 20 kg" to 100, including when the weight is on the
            // next line. A preceding prefix ("USD 100 EUR 200") owns its amount,
            // so EUR still binds to 200. Keep wrapped "USD\n100" and reject
            // same-line signed expressions such as "5만원-10" as before.
            const preferSameLineTrailingAmount = parsedTrailing && leadingAmountCandidate &&
                !trailingAmountAlreadyPrefixed &&
                !/[\r\n\u2028\u2029]/u.test(originalText.slice(trailingAmountCandidate.startOffset, currencyStart)) &&
                (followingAmountOnNextLine || !LEADING_NUMERIC_SIGN_REGEX.test(leadingAmountCandidate.amountText));
            if (leadingAmountCandidate && !preferSameLineTrailingAmount) {
                const parsedLeading = TextExtractor._parseAmountCandidateText(leadingAmountCandidate.amountText);
                if (parsedLeading) {
                    // If a complete amount already appears immediately before
                    // the currency token, a signed number after that token is
                    // the right-hand operand of an expression (5만원-10), not
                    // a currency-prefixed amount. Do not silently convert it.
                    if (LEADING_NUMERIC_SIGN_REGEX.test(leadingAmountCandidate.amountText)) {
                        if (parsedTrailing) {
                            return null;
                        }
                    }

                    const unsignedExpressionStart = TextExtractor._getCurrencyExpressionStart(originalText, currencyStart, matchedCurrencyText);
                    const prefixSignContext = TextExtractor._getCurrencyPrefixSignContext(
                        originalText,
                        unsignedExpressionStart
                    );
                    // A sign before the currency token belongs to the amount
                    // (for example -$5), not to unrelated surrounding text.
                    // Reject binary expressions and double-signed values rather
                    // than silently converting only their trailing operand.
                    if (
                        prefixSignContext.isCompound ||
                        (prefixSignContext.hasSign && LEADING_NUMERIC_SIGN_REGEX.test(leadingAmountCandidate.amountText))
                    ) {
                        return null;
                    }
                    const expressionStart = prefixSignContext.expressionStart;
                    const amountEnd = currencyEnd + leadingAmountCandidate.endOffset;
                    const qualifier = TextExtractor._getCurrencySymbolQualifier(matchedCurrencyText, originalText, amountEnd);
                    const expressionEnd = qualifier?.end ?? amountEnd;
                    if (TextExtractor._isCompoundNumericCandidate(originalText, {
                        startOffset: expressionStart,
                        endOffset: expressionEnd,
                        amountText: leadingAmountCandidate.amountText
                    })) return null;
                    return {
                        amount: parsedLeading.amount * prefixSignContext.multiplier,
                        currencyCode: qualifier?.code ?? currencyCode,
                        originalText: originalText.slice(expressionStart, expressionEnd).trim(),
                        matchedCurrencyText,
                        magnitudeAmountText: parsedLeading.magnitudeAmountText,
                        expressionStart,
                        expressionEnd,
                        tokenStrength: qualifier ? 4 : tokenStrength,
                        matchedCurrencyLength: matchedCurrencyText.length,
                        patternIndex
                    };
                }
            }

            if (trailingAmountCandidate) {
                if (parsedTrailing) {
                    // A trailing currency code may capture a leading symbol
                    // ($5 USD). Preserve a sign before that symbol just as in
                    // the currency-prefix path, including compound rejection.
                    const prefixSignContext = TextExtractor._getCurrencyPrefixSignContext(
                        originalText,
                        trailingAmountCandidate.startOffset
                    );
                    if (
                        prefixSignContext.isCompound ||
                        (prefixSignContext.hasSign && LEADING_NUMERIC_SIGN_REGEX.test(trailingAmountCandidate.amountText))
                    ) {
                        return null;
                    }
                    const expressionStart = prefixSignContext.expressionStart;
                    const qualifier = TextExtractor._getCurrencySymbolQualifier(matchedCurrencyText, originalText, currencyEnd);
                    const expressionEnd = qualifier?.end ?? currencyEnd;
                    if (TextExtractor._isCompoundNumericCandidate(originalText, {
                        startOffset: expressionStart,
                        endOffset: expressionEnd,
                        amountText: trailingAmountCandidate.amountText
                    })) return null;
                    return {
                        amount: parsedTrailing.amount * prefixSignContext.multiplier,
                        currencyCode: qualifier?.code ?? currencyCode,
                        originalText: originalText.slice(expressionStart, expressionEnd).trim(),
                        matchedCurrencyText,
                        magnitudeAmountText: parsedTrailing.magnitudeAmountText,
                        expressionStart,
                        expressionEnd,
                        tokenStrength: qualifier ? 4 : tokenStrength,
                        matchedCurrencyLength: matchedCurrencyText.length,
                        patternIndex
                    };
                }
            }

            return null;
        },
        _extractCurrencyAmountFromContext: function(originalText) {
            const candidates = [];

            Config.CURRENCY_PATTERNS.forEach((pattern, patternIndex) => {
                pattern.regex.lastIndex = 0;
                let match;
                while ((match = pattern.regex.exec(originalText)) !== null) {
                    const candidate = TextExtractor._buildCurrencyAmountCandidate(originalText, pattern.code, match, patternIndex);
                    if (candidate) candidates.push(candidate);
                    if (match[0] === "") pattern.regex.lastIndex += 1;
                }
            });

            if (candidates.length === 0) return null;

            candidates.sort(TextExtractor._compareCurrencyCandidates);

            return {
                ...candidates[0],
                physicalUnitRangesToIgnore: TextExtractor._getPhysicalUnitCurrencyRanges(candidates)
            };
        },
        extractCurrencyDetails: function(inputText) {
            if (Utils.isInvalidString(inputText)) {
                return { amount: null, currencyCode: null, originalText: "", matchedCurrencyText: "", magnitudeAmountText: null, physicalUnitRangesToIgnore: [] };
            }
            const originalText = inputText.trim();
            const contextualCurrencyAmount = TextExtractor._extractCurrencyAmountFromContext(originalText);
            if (contextualCurrencyAmount) {
                return {
                    amount: contextualCurrencyAmount.amount,
                    currencyCode: contextualCurrencyAmount.currencyCode,
                    originalText: contextualCurrencyAmount.originalText,
                    matchedCurrencyText: contextualCurrencyAmount.matchedCurrencyText,
                    magnitudeAmountText: contextualCurrencyAmount.magnitudeAmountText,
                    physicalUnitRangesToIgnore: contextualCurrencyAmount.physicalUnitRangesToIgnore
                };
            }

            let amountTextToParse = originalText;
            let currencyCode = null;
            let matchedCurrencyText = "";

            for (const pattern of Config.CURRENCY_PATTERNS) {
                pattern.regex.lastIndex = 0;
                let match;
                while ((match = pattern.regex.exec(originalText)) !== null) {
                    if (!TextExtractor._isValidCurrencyTokenMatch(originalText, pattern.code, match)) {
                        if (match[0] === '') pattern.regex.lastIndex += 1;
                        continue;
                    }
                    currencyCode = pattern.code;
                    matchedCurrencyText = match[0];
                    const firstOccurrenceIndex = match.index;
                    amountTextToParse = (originalText.substring(0, firstOccurrenceIndex) + originalText.substring(firstOccurrenceIndex + matchedCurrencyText.length)).trim();
                    break;
                }
                if (currencyCode) break;
            }

            let amount = null;
            let magnitudeAmountText = null;

            const textForNumericParse = (currencyCode && amountTextToParse === "" && matchedCurrencyText !== "") ?
                originalText.replace(matchedCurrencyText, '').trim() :
                amountTextToParse;

            if (TextExtractor._isStrictCurrencyAmountText(textForNumericParse)) {
                const parsedWithMagnitude = NumberParser.parseAmountWithMagnitudeSuffixes(textForNumericParse);
                if (parsedWithMagnitude !== null) {
                    amount = parsedWithMagnitude;
                    magnitudeAmountText = textForNumericParse;
                } else {
                    amount = NumberParser.parseKoreanNumericText(textForNumericParse);
                }
            }

            const details = {
                amount, currencyCode, originalText, matchedCurrencyText, magnitudeAmountText,
                expressionStart: 0, expressionEnd: originalText.length
            };
            return {
                ...details,
                physicalUnitRangesToIgnore: TextExtractor._getPhysicalUnitCurrencyRanges([details])
            };
        },
        _getPeriodSeconds: function(period) {
            const { amount, unit } = period.groups;
            const duration = amount === undefined ? 1 : Utils.parseFloatLenient(amount);
            if (duration === null || duration <= 0) return null;
            const seconds = unit === '시간' ? duration * 3600 : unit === '분' ? duration * 60 :
                unit === '밀리초' || unit === 'ms' ? duration / 1000 : duration;
            return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
        },
        _isValidPeriodPrefix: function(text, prefix) {
            const left = text.slice(0, prefix.index);
            const amount = prefix.groups.amount;
            // 끊긴 숫자, 범위 또는 복합 시간에서 마지막 숫자만 분모로 사용하지 않습니다.
            if ((!amount && /[\p{L}\p{M}\p{N}_]$/u.test(left)) ||
                /\d[.,]?$/u.test(left) ||
                /\d[^\S\r\n]*(?:시간|분|초|ms)[^\S\r\n]*(?:[–—~～-][^\S\r\n]*)?$/u.test(left)) return false;
            if (amount && TextExtractor._isCompoundNumericCandidate(text, {
                amountText: amount, startOffset: prefix.index, endOffset: prefix.index + amount.length
            })) return false;
            return true;
        },
        _extractDigitalUnit: function(text, match, value, unit) {
            const before = text.slice(0, match.index);
            const end = match.index + match[0].length;
            const after = text.slice(end);
            const prefix = before.trimEnd().endsWith('당') ? PERIOD_PREFIX.exec(before) : null;
            const slashPeriod = DIGITAL_PERIOD_SUFFIX.exec(after);
            const suffix = slashPeriod || DIGITAL_TRAILING_PERIOD.exec(after);
            const englishSuffix = DIGITAL_ENGLISH_PERIOD_SUFFIX.exec(after);
            const consumedTail = suffix?.[0].length || englishSuffix?.[0].length || 0;
            const remainder = after.slice(consumedTail);
            if (UNCONSUMED_UNIT_SUFFIX.test(remainder) || NUMERIC_UNIT_DENOMINATOR.test(remainder) ||
                /^\s*[/⁄∕]/u.test(remainder) || /^[^\S\r\n]+초당(?![\p{L}\p{M}\p{N}_])/u.test(remainder)) return null;

            let originalUnit = match[2].trim();
            let unitInfo = unit;
            const period = prefix || suffix;
            if (period || englishSuffix) {
                const seconds = period ? TextExtractor._getPeriodSeconds(period) : 1;
                if (englishSuffix && (suffix || (prefix && seconds !== 1) || unit.category !== 'digital_storage')) return null;
                if (seconds === null || seconds <= 0) return null;
                if (prefix && suffix && (seconds !== 1 || TextExtractor._getPeriodSeconds(suffix) !== 1)) return null;

                if (prefix && !TextExtractor._isValidPeriodPrefix(text, prefix)) return null;
                if (slashPeriod && /^[^\S\r\n]*\d+(?:\.\d+)?[^\S\r\n]*(?:밀리초|ms|초|분|시간)/u.test(remainder)) return null;

                if (unit.category === 'digital_storage') {
                    const factor = (unit.per_second.factor ?? unit.factor) / seconds;
                    // Converter checks the computed result and reports overflow explicitly.
                    unitInfo = { ...unit, ...unit.per_second, category: 'data_rate', factor };
                    originalUnit += englishSuffix
                        ? englishSuffix[0]
                        : `/${period.groups.amount || ''}${period.groups.unit}`;
                } else if (!prefix || seconds !== 1) {
                    // Mbps 등 이미 초당인 값에 다른 시간 분모까지 있는 표기는 모호합니다.
                    return null;
                }
            }
            const expressionEnd = end + consumedTail;
            const originalText = text.slice(prefix ? prefix.index : match.index, expressionEnd).trim();
            return { value, unitInfo, originalUnit, originalText, expressionEnd };
        },
        extractPhysicalUnitDetails: function(inputText, ignoredRanges = []) {
            if (Utils.isInvalidString(inputText)) return [];
            const foundMatches = [];
            const unsupportedDenominatorStarts = new Set();
            const trimmedText = inputText.trim();
            const compoundExpressions = new Set();
            const compoundRightRanges = [];
            const recordCompoundEnd = (expressionEnd) => {
                // Newlines separate independently selected quantities.
                const tail = trimmedText.slice(expressionEnd).split(/[\r\n\u2028\u2029]/u, 1)[0];
                const right = COMPOUND_NUMERIC_RIGHT_CONTEXT_REGEX.exec(tail) ||
                    RATIO_NUMERIC_RIGHT_CONTEXT_REGEX.exec(tail);
                if (!right) return;
                compoundExpressions.add(expressionEnd);
                compoundRightRanges.push([expressionEnd, expressionEnd + right[0].length]);
            };
            const isWithinIgnoredRange = (match) => ignoredRanges.some(range =>
                match.index >= range.start && match.index + match[0].length <= range.end
            );

            for (const categoryKey in Config.UNIT_CONVERSION_CONFIG) {
                for (const unit of Config.UNIT_CONVERSION_CONFIG[categoryKey]) {
                    const extractionRegex = TextExtractor._getPhysicalUnitExtractionRegex(unit);
                    if (!extractionRegex) continue;
                    extractionRegex.lastIndex = 0;
                    let match;
                    while ((match = extractionRegex.exec(trimmedText)) !== null) {
                        const valueStr = match[1];
                        const originalMatchedSegment = match[0].trim();

                        // A supported unit must consume the whole unit expression.
                        // Otherwise m³ becomes a length, kg/m³ becomes a mass, and
                        // m/s² becomes a speed. Keep supported complete expressions
                        // such as m² and m/s, but reject an unconsumed exponent or
                        // compound-unit operator instead of changing the dimension.
                        const followingText = trimmedText.slice(match.index + match[0].length);
                        const digital = unit.category === 'digital_storage' || unit.category === 'data_rate';
                        // Record an operator after a complete physical unit even
                        // if the amount on its left was already rejected.
                        const ignored = ignoredRanges.length > 0 && isWithinIgnoredRange(match);
                        if (!digital && !ignored) {
                            recordCompoundEnd(match.index + match[0].length);
                        }
                        // A rejected amount such as "USD 1M ± 2M" must not
                        // reappear as a partial metre conversion of its 1M.
                        if (unit.category === 'length' && /^m$/iu.test(match[2]) &&
                            (COMPOUND_NUMERIC_RIGHT_CONTEXT_REGEX.test(followingText) ||
                                CURRENCY_COMPOUND_RIGHT_CONTEXT_REGEX.test(followingText) ||
                                RATIO_NUMERIC_RIGHT_CONTEXT_REGEX.test(followingText))) {
                            continue;
                        }
                        const numericDenominator = NUMERIC_UNIT_DENOMINATOR.exec(followingText);
                        // A numeric denominator (100 kg / 2 m²) is still a
                        // compound unit. Do not return either standalone operand.
                        // Digital rates with a supported Korean period are parsed
                        // as one complete expression by _extractDigitalUnit().
                        if (numericDenominator && !digital) {
                            unsupportedDenominatorStarts.add(
                                match.index + match[0].length + numericDenominator[0].length - numericDenominator[1].length
                            );
                            continue;
                        }
                        if (!digital && UNCONSUMED_UNIT_SUFFIX.test(followingText)) {
                            continue;
                        }

                        if (ignored) continue;

                        const valueOffsetInMatch = match[0].indexOf(valueStr);
                        if (valueOffsetInMatch < 0) continue;
                        const numericCandidate = {
                            amountText: valueStr,
                            startOffset: match.index + valueOffsetInMatch,
                            endOffset: match.index + valueOffsetInMatch + valueStr.length
                        };
                        // 시각의 분·초를 별도 수량으로 추출하지 않습니다.
                        // "9:30 PT"의 30 PT는 30파인트가 아닙니다.
                        const rejectedNumericCandidate = /\d:\s*$/u.test(trimmedText.slice(0, numericCandidate.startOffset)) ||
                            TextExtractor._isCompoundNumericCandidate(trimmedText, numericCandidate);

                        const unitStr = match[2];
                        const value = Utils.parseFloatLenient(valueStr);
                        if (value === null || typeof unitStr !== 'string') continue;
                        let details;
                        if (digital) {
                            details = TextExtractor._extractDigitalUnit(trimmedText, match, value, unit);
                        } else {
                            const before = unit.category === 'length' || unit.category === 'speed'
                                ? trimmedText.slice(0, match.index) : '';
                            const period = before.trimEnd().endsWith('당') ? PERIOD_PREFIX.exec(before) : null;
                            const speedPrefix = KOREAN_SPEED_PREFIX.exec(before);
                            const speedPeriod = speedPrefix && SPEED_PERIODS[speedPrefix[1]];
                            const speedCode = speedPrefix && KOREAN_SPEED_UNIT_CODES.get(`${speedPrefix[1]}:${unit.names[0]}`);
                            let unitInfo = speedCode
                                ? Config.UNIT_CONVERSION_CONFIG.speed.find(candidate => candidate.names[0] === speedCode)
                                : unit;
                            if (!unitInfo) continue;
                            let originalUnit = speedCode || unitStr.trim();
                            if (period && !TextExtractor._isValidPeriodPrefix(trimmedText, period)) continue;
                            const seconds = speedPeriod?.seconds ?? (period ? TextExtractor._getPeriodSeconds(period) : null);
                            if ((period || speedPeriod) && unit.category === 'speed') {
                                // Accept a repeated denominator only if the two periods agree.
                                const unitSeconds = unit.names[0] === 'm/s' ? 1 : 3600;
                                if (seconds !== unitSeconds) continue;
                            } else if (period || (speedPeriod && !speedCode)) {
                                if (!seconds) continue;
                                // Convert distance per period to speed without emitting length outputs.
                                const metres = unit.names[0] === 'mile' ? 1609.344 : unit.to_base_unit_factor;
                                const toMph = unit.names[0] === 'km';
                                const factor = (metres / seconds) * 3.6 / (toMph ? 1.609344 : 1);
                                unitInfo = { category: 'speed', target_unit_code: toMph ? 'mph' : 'km/h', factor };
                                originalUnit += speedPeriod ? `/${speedPeriod.label}` :
                                    `/${period.groups.amount || ''}${period.groups.unit}`;
                            }
                            const expressionEnd = match.index + match[0].length;
                            details = {
                                value, unitInfo, expressionEnd,
                                originalText: speedPrefix || period
                                    ? trimmedText.slice((speedPrefix || period).index, expressionEnd) : originalMatchedSegment,
                                originalUnit
                            };
                        }
                        if (details) {
                            if (digital) recordCompoundEnd(details.expressionEnd);
                            if (!rejectedNumericCandidate) foundMatches.push({
                                ...details,
                                numericStart: numericCandidate.startOffset
                            });
                        }
                        else if (digital && numericDenominator) {
                            unsupportedDenominatorStarts.add(
                                match.index + match[0].length + numericDenominator[0].length - numericDenominator[1].length
                            );
                        }
                    }
                }
            }

            const plainOzInputMatch = REGEXES.PLAIN_OZ_REGEX.exec(trimmedText);
            if (plainOzInputMatch) {
                 if (!isWithinIgnoredRange(plainOzInputMatch)) {
                    const valueFromPlainOz = Utils.parseFloatLenient(plainOzInputMatch[1]);
                    const matchedMassOz = foundMatches.find(m =>
                        m.value === valueFromPlainOz && m.unitInfo.category === 'mass' &&
                        (m.unitInfo.names.includes('oz') || m.unitInfo.names.includes('온스')) &&
                        (m.originalUnit.toLowerCase() === 'oz' || m.originalUnit.toLowerCase() === '온스') &&
                        m.originalText.toLowerCase() === plainOzInputMatch[0].toLowerCase().trim()
                    );
                    if (matchedMassOz) {
                        const alreadyHasFluidOz = foundMatches.some(m =>
                            m.value === valueFromPlainOz && m.unitInfo.category === 'volume' &&
                            m.unitInfo.names.includes('fl oz') &&
                            m.originalText.toLowerCase() === plainOzInputMatch[0].toLowerCase().trim()
                        );
                        if (!alreadyHasFluidOz) {
                            const fluidOunceUnitInfo = Config.UNIT_CONVERSION_CONFIG.volume.find(u => u.names.includes('fl oz'));
                            if (fluidOunceUnitInfo && !foundMatches.some(fm => fm.unitInfo === fluidOunceUnitInfo && fm.value === valueFromPlainOz && fm.originalText.toLowerCase() === plainOzInputMatch[0].toLowerCase().trim())) {
                                foundMatches.push({
                                    ...matchedMassOz, unitInfo: fluidOunceUnitInfo,
                                    originalText: plainOzInputMatch[0].trim(), originalUnit: plainOzInputMatch[2].trim()
                                });
                            }
                        }
                    }
                }
            }

            // A repeated unit between operands hides the operator from the
            // numeric-only context checks: e.g. 10 kg ± 2 kg or 10 kg -2 kg.
            // Reject both operands instead of giving misleading scalar results.
            // Inspect the end of the complete expression (including a digital
            // time denominator) so legitimate MB/2초 conversions still work.
            const uniqueResults = [];
            const seen = new Set();
            foundMatches.forEach(res => {
                if (unsupportedDenominatorStarts.has(res.numericStart) ||
                    compoundExpressions.has(res.expressionEnd) ||
                    compoundRightRanges.some(([start, end]) => res.numericStart >= start && res.numericStart < end)) return;
                // Storage-derived and explicitly matched data rates can describe
                // the exact same selection. Deduplicate the resulting conversion
                // regardless of the normalized spelling of the source unit.
                const key = `${res.value}-${res.unitInfo.category}-${res.unitInfo.target_unit_code}-${res.originalText}`;
                if (!seen.has(key)) {
                    const { numericStart, expressionEnd, ...result } = res;
                    uniqueResults.push(result);
                    seen.add(key);
                }
            });
            return uniqueResults;
        }
    };

    // Number#toLocaleString with options constructs an Intl formatter on
    // every call. Conversion output reuses a small, lazy set of exact options.
    let originalNumberFormatter;
    const fractionNumberFormatters = new Map();
    const formatWithFractionDigits = (value, minimum, maximum) => {
        const key = `${minimum}:${maximum}`;
        let formatter = fractionNumberFormatters.get(key);
        if (!formatter) {
            formatter = new Intl.NumberFormat(undefined, {
                minimumFractionDigits: minimum, maximumFractionDigits: maximum
            });
            if (fractionNumberFormatters.size < 64) fractionNumberFormatters.set(key, formatter);
        }
        return formatter.format(value);
    };
    window.addEventListener('languagechange', () => {
        originalNumberFormatter = undefined;
        fractionNumberFormatters.clear();
    });

    const Formatter = {
        // 입력 수량은 변환 결과와 달리 임의로 소수 둘째 자리에서 반올림하지
        // 않습니다. 작은 금액이나 단위가 0 또는 다른 값으로 표시되면 실제
        // 계산에 사용한 값과 팝업·복사 내용이 서로 달라집니다.
        formatOriginalNumber: function(number) {
            originalNumberFormatter ??= new Intl.NumberFormat(undefined, { maximumSignificantDigits: 17 });
            return originalNumberFormatter.format(number);
        },
        prepareNumberForKoreanFormatting: function(number) {
            if (number === null || isNaN(number)) return null;
            const numAbs = Math.abs(number);
            if (numAbs >= 10000) return Math.round(numAbs);
            if (numAbs < 0.01 && numAbs !== 0) return 0;
            if (numAbs < 1) return Utils.parseFloatLenient(numAbs.toPrecision(2));
            return Math.round(numAbs * 100) / 100;
        },
        determineFormattingDetails: function(value) {
            let decimalPlaces = 0;
            if (value < 1) decimalPlaces = 2;
            else if (value < 10) decimalPlaces = 2;
            else if (value < 100) decimalPlaces = 1;
            const roundedValue = Utils.parseFloatLenient(value.toFixed(decimalPlaces));
            const minFractionDigits = (Number.isInteger(roundedValue) && roundedValue !== 0 && value === roundedValue) ? 0 : decimalPlaces;
            return { roundedValue, decimalPlaces, minFractionDigits };
        },
        formatNumberToKoreanUnits: function(number, forceWonSuffix = false) {
            if (!Number.isFinite(number)) return "";
            if (number === 0) return forceWonSuffix ? "0" + UI_STRINGS.KOREAN_WON_UNIT : "0";

            // Preserve non-zero won amounts even below one hundredth of a won.
            // For values past Number's safe integer range, do not decompose
            // their binary rounding error into invented 조/억/만/원 digits.
            if (Math.abs(number) < 0.01) {
                return Formatter.formatConvertedUnitNumber(number, 2) + UI_STRINGS.KOREAN_WON_UNIT;
            }
            if (Math.abs(number) > Number.MAX_SAFE_INTEGER) {
                return number.toExponential(14) + UI_STRINGS.KOREAN_WON_UNIT;
            }

            const preparedNum = Formatter.prepareNumberForKoreanFormatting(number);
            if (preparedNum === null) return "";
            if (preparedNum === 0 && number !== 0) {
                const prefix = number > 0 ? UI_STRINGS.KOREAN_APPROX_PREFIX : "-" + UI_STRINGS.KOREAN_APPROX_PREFIX;
                return prefix + (forceWonSuffix ? "0" + UI_STRINGS.KOREAN_WON_UNIT : "0");
            }

            const sign = number < 0 ? "-" : "";
            const numAbsForCalc = Math.abs(preparedNum);
            let parts = [];
            let remainingVal = numAbsForCalc;

            for (const unit of Config.KOREAN_MAJOR_UNITS) {
                if (remainingVal >= unit.value) {
                    const unitAmount = Math.floor(remainingVal / unit.value);
                    if (unitAmount > 0) {
                        parts.push(`${unitAmount.toLocaleString()}${unit.name}`);
                        remainingVal %= unit.value;
                    }
                }
            }

            if (remainingVal > 0 || (parts.length === 0 && numAbsForCalc > 0)) {
                const valToFormat = (parts.length === 0 && numAbsForCalc > 0) ? numAbsForCalc : remainingVal;
                const { roundedValue, decimalPlaces, minFractionDigits } = Formatter.determineFormattingDetails(valToFormat);
                const remainingStr = formatWithFractionDigits(roundedValue, minFractionDigits, decimalPlaces);
                if (remainingStr !== "0" || parts.length === 0) parts.push(remainingStr);
            }

            if (parts.length === 0) return sign + (forceWonSuffix ? "0" + UI_STRINGS.KOREAN_WON_UNIT : "0");

            let resultStr = sign + parts.join(" ");
            const lastPart = parts.length > 0 ? parts[parts.length - 1] : "";
            const lastPartIsNumericOnly = REGEXES.PURE_NUMBER_REGEX.test(lastPart.replace(/,/g, ''));
            const endsWithMajorUnit = Config.KOREAN_MAJOR_UNITS.some(u => resultStr.trim().endsWith(u.name));
            const manUnitValue = Config.KOREAN_MAJOR_UNITS.find(u => u.name === '만').value;

            const shouldAddWonSuffix = forceWonSuffix || (lastPartIsNumericOnly && !endsWithMajorUnit) ||
                (parts.length === 1 && lastPartIsNumericOnly && numAbsForCalc < manUnitValue && numAbsForCalc > 0);

            if (shouldAddWonSuffix && !resultStr.endsWith(UI_STRINGS.KOREAN_WON_UNIT)) {
                resultStr += UI_STRINGS.KOREAN_WON_UNIT;
            }
            return resultStr;
        },
        formatConvertedUnitNumber: function(value, precision) {
            let fractionDigits = precision;
            // 기본 표시 자릿수로 반올림했을 때 0이 되는 작은 값은 실제로는
            // 0이 아닙니다. 유효숫자 두 자리가 보이도록 소수 자릿수를 늘려
            // 화면과 복사 결과 모두에서 값이 사라지지 않게 합니다.
            if (Number.isFinite(value) && value !== 0 && Number(value.toFixed(fractionDigits)) === 0) {
                const requiredDigits = 1 - Math.floor(Math.log10(Math.abs(value)));
                // Intl.NumberFormat의 소수 자릿수 지원 범위를 넘는 극소수도
                // 0으로 표시하지 않고 지수 표기법으로 보존합니다.
                if (requiredDigits > 20) return value.toExponential(1);
                fractionDigits = Math.max(fractionDigits, requiredDigits);
            }
            const roundedValue = Utils.parseFloatLenient(value.toFixed(fractionDigits));
            return formatWithFractionDigits(value,
                (Number.isInteger(roundedValue) && fractionDigits > 0 && value !== 0) ? 0 : fractionDigits,
                fractionDigits);
        },
        formatPhysicalUnitResult: function(originalValue, originalUnitText, convertedValue, targetUnitCode, unitInfo, defaultPrecision = 2) {
            if (originalValue === null || convertedValue === null || !unitInfo) return { html: UI_STRINGS.ERROR_UNIT_CONVERSION, plainText: UI_STRINGS.ERROR_UNIT_CONVERSION };

            const categoryIcon = Config.UNIT_CATEGORY_ICONS[unitInfo.category] || '';
            let displayPrecisionTarget = typeof unitInfo.target_precision === 'number' ? unitInfo.target_precision :
                (targetUnitCode === '°C' || targetUnitCode === '°F' ? 1 : defaultPrecision);

            let displayOriginalUnit = originalUnitText;
            if (originalUnitText === '"') displayOriginalUnit = 'inch';
            else if (originalUnitText === "'") displayOriginalUnit = 'ft';
            if (originalUnitText.toUpperCase() === 'F' && !originalUnitText.startsWith('°') && targetUnitCode === '°C') displayOriginalUnit = '°F';
            if (originalUnitText.toUpperCase() === 'C' && !originalUnitText.startsWith('°') && targetUnitCode === '°F') displayOriginalUnit = '°C';

            const targetUnitDisplayName = unitInfo.target_unit_name || targetUnitCode;
            const valStr = Formatter.formatOriginalNumber(originalValue);
            const convertedValStrTarget = Formatter.formatConvertedUnitNumber(convertedValue, displayPrecisionTarget);

            let primaryResultHtml = `<span class="converted-value">${convertedValStrTarget} ${Utils.escapeHTML(targetUnitDisplayName)}</span>`;
            let primaryResultPlain = `${convertedValStrTarget} ${targetUnitDisplayName}`;
            let additionalResultsHtmlParts = [];
            let additionalResultsPlainParts = [];

            if (unitInfo.additional_outputs && unitInfo.to_base_unit_factor && unitInfo.category !== 'temperature') {
                const baseValue = originalValue * unitInfo.to_base_unit_factor;
                unitInfo.additional_outputs.forEach(addOut => {
                    if (typeof addOut.from_base_unit_factor === 'number') {
                        const addVal = baseValue * addOut.from_base_unit_factor;
                        if (Number.isFinite(addVal)) {
                            const addPrecision = addOut.precision ?? defaultPrecision;
                            const formattedAddVal = Formatter.formatConvertedUnitNumber(addVal, addPrecision);
                            additionalResultsHtmlParts.push(`${formattedAddVal} ${Utils.escapeHTML(addOut.unit)}`);
                            additionalResultsPlainParts.push(`${formattedAddVal} ${addOut.unit}`);
                        }
                    }
                });
            }
            const fullResultHtml = primaryResultHtml + (additionalResultsHtmlParts.length > 0 ? ` (${additionalResultsHtmlParts.join(', ')})` : '');
            const fullResultPlain = primaryResultPlain + (additionalResultsPlainParts.length > 0 ? ` (${additionalResultsPlainParts.join(', ')})` : '');

            return {
                html: `<span class="original-value">${valStr} ${Utils.escapeHTML(displayOriginalUnit)}</span> <span class="category-icon">${categoryIcon}</span> ≈ ${fullResultHtml}`,
                plainText: `${valStr} ${displayOriginalUnit} ${categoryIcon} = ${fullResultPlain}`
            };
        },
        formatKSTResult: function(sourceDate, originalText, {
            includeYear = false,
            includeSeconds = false
        } = {}) {
            if (!(sourceDate instanceof Date) || isNaN(sourceDate.getTime())) {
                return {
                    titleHtml: `${UI_STRINGS.TIME_CATEGORY_ICON} <b>${Utils.escapeHTML(originalText)}</b> <span class="title-suffix">${UI_STRINGS.RESULT_TIME_SUFFIX}</span>`,
                    contentHtml: UI_STRINGS.ERROR_TIME_CONVERSION,
                    copyText: `${originalText} - ${UI_STRINGS.ERROR_TIME_CONVERSION}`,
                    isError: true
                };
            }

            try {
                const formatterKey = `${Boolean(includeYear)}:${Boolean(includeSeconds)}`;
                let kstFormatter = kstResultFormatters.get(formatterKey);
                if (!kstFormatter) {
                    kstFormatter = new Intl.DateTimeFormat('ko-KR', {
                        timeZone: Config.KST_IANA_TIMEZONE,
                        ...(includeYear ? { year: 'numeric' } : {}),
                        month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
                        ...(includeSeconds ? { second: 'numeric' } : {}),
                        hour12: true,
                    });
                    kstResultFormatters.set(formatterKey, kstFormatter);
                }
                const parts = kstFormatter.formatToParts(sourceDate);
                let kstYear, kstMonth, kstDay, kstAmPm, kstHour, kstMinute, kstSecond;
                parts.forEach(part => {
                    switch (part.type) {
                        case 'year': kstYear = part.value; break;
                        case 'month': kstMonth = part.value; break;
                        case 'day': kstDay = part.value; break;
                        case 'dayPeriod': kstAmPm = part.value; break;
                        case 'hour': kstHour = part.value; break;
                        case 'minute': kstMinute = part.value; break;
                        case 'second': kstSecond = part.value; break;
                    }
                });
                const ampmKorean = (kstAmPm === '오전' || kstAmPm?.toUpperCase() === 'AM') ? UI_STRINGS.TIME_KST_AM : UI_STRINGS.TIME_KST_PM;
                const yearText = includeYear
                    ? `${kstYear}${UI_STRINGS.TIME_KST_YEAR_SUFFIX}`
                    : '';
                const secondText = includeSeconds
                    ? ` ${kstSecond}${UI_STRINGS.TIME_KST_SECOND_SUFFIX}`
                    : '';
                const kstString = `${UI_STRINGS.TIME_KST_PREFIX}${yearText}${kstMonth}${UI_STRINGS.TIME_KST_DATE_MONTH_SUFFIX}${kstDay}${UI_STRINGS.TIME_KST_DATE_DAY_SUFFIX}${ampmKorean} ${kstHour}${UI_STRINGS.TIME_KST_HOUR_SUFFIX} ${kstMinute}${UI_STRINGS.TIME_KST_MINUTE_SUFFIX}${secondText}`;
                const titleHtml = `${UI_STRINGS.TIME_CATEGORY_ICON} <b>${Utils.escapeHTML(Utils.getPreviewText(originalText, 40))}</b> <span class="title-suffix">${UI_STRINGS.RESULT_TIME_SUFFIX}</span>`;
                const contentHtml = `<span class="original-value">${Utils.escapeHTML(originalText)}</span> ≈ <b class="converted-value">${kstString}</b>`;
                const copyText = `${originalText} ≈ ${kstString}`;
                return { titleHtml, contentHtml, copyText, isError: false };
            } catch (e) {
                return {
                    titleHtml: `${UI_STRINGS.TIME_CATEGORY_ICON} <b>${Utils.escapeHTML(originalText)}</b> <span class="title-suffix">${UI_STRINGS.RESULT_TIME_SUFFIX}</span>`,
                    contentHtml: UI_STRINGS.ERROR_TIME_CONVERSION,
                    copyText: `${originalText} - ${UI_STRINGS.ERROR_TIME_CONVERSION}`,
                    isError: true
                };
            }
        }
    };

    const ApiService = {
        _normalizeCurrencyCode: function(value) {
            return String(value || '').trim().toUpperCase();
        },
        _parseRateNumber: function(value) {
            if (typeof value === 'number') return value;
            if (typeof value !== 'string' ||
                !/^[+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return NaN;
            return Number(value);
        },
        _isPositiveFiniteNumber: function(value) {
            return typeof value === 'number' && Number.isFinite(value) && value > 0;
        },
        _isFreshTimestamp: function(timestamp, now = Date.now()) {
            if (!Number.isFinite(timestamp) || timestamp <= 0) return false;
            // 시스템 시계가 이전으로 바뀐 경우 미래 타임스탬프를 최신으로 취급하지 않습니다.
            const age = now - timestamp;
            return age >= 0 && age < Config.EXCHANGE_RATE_CACHE_DURATION_MS;
        },
        _normalizeExchangeRateTable: function(candidate) {
            if (!candidate || typeof candidate !== 'object') return null;

            const base = ApiService._normalizeCurrencyCode(candidate.base);
            const date = typeof candidate.date === 'string' ? candidate.date.trim() : '';
            const timestamp = ApiService._parseRateNumber(candidate.timestamp);
            if (
                base !== Config.EXCHANGE_RATE_BASE_CURRENCY ||
                !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
                !Number.isFinite(timestamp) ||
                timestamp <= 0 ||
                !candidate.rates ||
                typeof candidate.rates !== 'object' ||
                Array.isArray(candidate.rates)
            ) {
                return null;
            }

            const rates = { [Config.EXCHANGE_RATE_BASE_CURRENCY]: 1 };
            for (const [rawCode, rawRate] of Object.entries(candidate.rates)) {
                const code = ApiService._normalizeCurrencyCode(rawCode);
                const rate = ApiService._parseRateNumber(rawRate);
                if (code !== Config.EXCHANGE_RATE_BASE_CURRENCY &&
                    /^[A-Z]{3}$/.test(code) && Number.isFinite(rate) && rate > 0) {
                    rates[code] = rate;
                }
            }
            Object.assign(rates, Config.FIXED_EURO_CONVERSION_RATES);
            if (!Object.keys(Config.CURRENCY_FLAGS).every(code => ApiService._isPositiveFiniteNumber(rates[code]))) {
                return null;
            }

            return {
                base: Config.EXCHANGE_RATE_BASE_CURRENCY,
                date,
                rates,
                timestamp
            };
        },
        _calculateRateFromTable: function(table, fromCurrency, toCurrency) {
            const fromRate = table.rates[fromCurrency];
            const toRate = table.rates[toCurrency];
            if (!ApiService._isPositiveFiniteNumber(fromRate) || !ApiService._isPositiveFiniteNumber(toRate)) {
                return null;
            }
            const rate = toRate / fromRate;
            return ApiService._isPositiveFiniteNumber(rate) ? rate : null;
        },
        _normalizeCachedResult: function(candidate, sourceType = 'table') {
            if (!candidate || typeof candidate !== 'object') return null;
            const rate = ApiService._parseRateNumber(candidate.rate);
            const timestamp = ApiService._parseRateNumber(candidate.timestamp);
            const date = typeof candidate.date === 'string' ? candidate.date.trim() : '';
            if (
                !ApiService._isPositiveFiniteNumber(rate) ||
                !Number.isFinite(timestamp) ||
                timestamp <= 0 ||
                !/^\d{4}-\d{2}-\d{2}$/.test(date)
            ) {
                return null;
            }
            return { rate, date, timestamp, sourceType };
        },
        _formatRateResult: function(cached, { refreshing = false } = {}) {
            const stale = !ApiService._isFreshTimestamp(cached.timestamp);
            return {
                rate: cached.rate,
                date: cached.date,
                stale,
                refreshing: refreshing || stale
            };
        },
        _createBackgroundError: function(errorMessage, toCurrency) {
            const message = String(errorMessage || 'Unknown error');
            if (message.includes('timed out')) {
                return new Error(UI_STRINGS.ERROR_FETCH_RATE_TIMEOUT);
            }
            if (message.includes('Invalid currency code')) {
                return new Error(UI_STRINGS.ERROR_FETCH_RATE_INVALID_CURRENCY(toCurrency));
            }
            if (message.includes('Network error')) {
                const status = message.match(/\(status:\s*([^\)]+)\)/i)?.[1] || 'unknown';
                return new Error(UI_STRINGS.ERROR_FETCH_RATE_NETWORK(status));
            }
            if (message.includes('API response error')) {
                return new Error(UI_STRINGS.ERROR_FETCH_RATE_API_RESPONSE_CURRENCY(toCurrency));
            }
            return new Error(UI_STRINGS.ERROR_FETCH_RATE_API_PROCESSING(message));
        },
        _sendRuntimeMessage: function(message) {
            return new Promise((resolve, reject) => {
                try {
                    chrome.runtime.sendMessage(message, (response) => {
                        if (chrome.runtime.lastError) {
                            reject(new Error(UI_STRINGS.ERROR_FETCH_RATE_NETWORK(chrome.runtime.lastError.message || 'extension_error')));
                            return;
                        }
                        resolve(response);
                    });
                } catch (error) {
                    reject(new Error(UI_STRINGS.ERROR_FETCH_RATE_NETWORK('sendMessage_failed')));
                }
            });
        },
        refreshExchangeRateTable: function() {
            const refreshKey = '__exchange_rate_table_refresh__';
            const existingRequest = AppState.exchangeRateRequests.get(refreshKey);
            if (existingRequest) return existingRequest;

            const refreshRequest = ApiService._sendRuntimeMessage({
                action: Config.EXCHANGE_RATE_REFRESH_ACTION
            }).then((response) => {
                if (response?.error) {
                    throw ApiService._createBackgroundError(response.error, Config.DEFAULT_TARGET_CURRENCY);
                }
                const table = ApiService._normalizeExchangeRateTable(response?.data?.table);
                if (!table) {
                    throw new Error(UI_STRINGS.ERROR_FETCH_RATE_API_PROCESSING('Invalid or incomplete exchange-rate table from background.'));
                }

                return table;
            }).finally(() => {
                AppState.exchangeRateRequests.delete(refreshKey);
            });

            AppState.exchangeRateRequests.set(refreshKey, refreshRequest);
            return refreshRequest;
        },
        _refreshExchangeRateTableSilently: function() {
            void ApiService.refreshExchangeRateTable().catch((error) => {
                console.warn('LunaTools: 환율표 백그라운드 갱신 실패', error);
            });
        },
        _requestRateFromBackground: async function(fromCurrency, toCurrency, forceRefresh = false) {
            const response = await ApiService._sendRuntimeMessage({
                action: Config.EXCHANGE_RATE_FETCH_ACTION,
                from: fromCurrency,
                to: toCurrency,
                forceRefresh
            });

            if (response?.error) {
                throw ApiService._createBackgroundError(response.error, toCurrency);
            }
            if (!response?.data || !ApiService._isPositiveFiniteNumber(response.data.rate) || !response.data.date) {
                throw new Error(UI_STRINGS.ERROR_FETCH_RATE_API_PROCESSING('Invalid or incomplete data from background.'));
            }

            const cached = ApiService._normalizeCachedResult({
                rate: response.data.rate,
                date: response.data.date,
                timestamp: response.data.timestamp ?? Date.now()
            }, 'background');
            if (!cached) {
                throw new Error(UI_STRINGS.ERROR_FETCH_RATE_API_PROCESSING('Invalid exchange-rate values from background.'));
            }

            const stale = response.data.stale === true || !ApiService._isFreshTimestamp(cached.timestamp);
            return {
                rate: cached.rate,
                date: cached.date,
                stale,
                refreshing: response.data.refreshing === true
            };
        },
        _loadRateFromStorageOrBackground: async function(fromCurrency, toCurrency) {
            const legacyCacheKey = `rate_${fromCurrency}_${toCurrency}`;
            let stored = null;

            try {
                stored = await chrome.storage.local.get([
                    Config.EXCHANGE_RATE_STORAGE_KEY,
                    legacyCacheKey
                ]);
            } catch (error) {
                console.warn('LunaTools: 저장된 환율 캐시 읽기 실패', error);
            }

            let tableMissingRequestedCurrency = false;
            const table = ApiService._normalizeExchangeRateTable(stored?.[Config.EXCHANGE_RATE_STORAGE_KEY]);
            if (table) {
                const rate = ApiService._calculateRateFromTable(table, fromCurrency, toCurrency);
                if (rate !== null) {
                    const cached = ApiService._normalizeCachedResult({
                        rate,
                        date: table.date,
                        timestamp: table.timestamp
                    }, 'table');
                    const result = ApiService._formatRateResult(cached);
                    if (result.stale) ApiService._refreshExchangeRateTableSilently();
                    return result;
                }
                tableMissingRequestedCurrency = true;
            }

            // 15.4 이하 버전의 통화쌍 캐시가 있으면 업데이트 직후에도 즉시 표시합니다.
            const legacyCached = ApiService._normalizeCachedResult(stored?.[legacyCacheKey], 'legacy');
            if (legacyCached) {
                const result = ApiService._formatRateResult(legacyCached, { refreshing: true });
                ApiService._refreshExchangeRateTableSilently();
                return result;
            }

            return ApiService._requestRateFromBackground(
                fromCurrency,
                toCurrency,
                tableMissingRequestedCurrency
            );
        },
        fetchExchangeRate: async function(fromCurrency, toCurrency = Config.DEFAULT_TARGET_CURRENCY) {
            fromCurrency = ApiService._normalizeCurrencyCode(fromCurrency);
            toCurrency = ApiService._normalizeCurrencyCode(toCurrency || Config.DEFAULT_TARGET_CURRENCY);

            if (!/^[A-Z]{3}$/.test(fromCurrency)) {
                throw new Error(UI_STRINGS.ERROR_FETCH_RATE_INVALID_CURRENCY(fromCurrency));
            }
            if (!/^[A-Z]{3}$/.test(toCurrency)) {
                throw new Error(UI_STRINGS.ERROR_FETCH_RATE_INVALID_CURRENCY(toCurrency));
            }
            if (fromCurrency === toCurrency) {
                return {
                    rate: 1,
                    date: new Date().toISOString().split('T')[0],
                    stale: false,
                    refreshing: false
                };
            }

            const cacheKey = `${fromCurrency}_${toCurrency}`;
            const existingRequest = AppState.exchangeRateRequests.get(cacheKey);
            if (existingRequest) return existingRequest;

            // 최신성 판단은 ECB 게시 시각·TARGET 영업일을 아는 background.js 한 곳에서 수행합니다.
            // 콘텐츠 스크립트의 24시간 로컬 캐시를 먼저 반환하면 게시일이 바뀐 뒤에도 전일 이전 환율이
            // 표시될 수 있으므로, Alt+Z 실행 시 항상 백그라운드 판정을 거칩니다.
            const request = ApiService._requestRateFromBackground(fromCurrency, toCurrency, false)
                .finally(() => {
                    AppState.exchangeRateRequests.delete(cacheKey);
                });
            AppState.exchangeRateRequests.set(cacheKey, request);
            return request;
        }
    };

    const Converter = {
        convertPhysicalUnit: function(value, unitInfo) {
            if (!Number.isFinite(value) || !unitInfo) return null;
            const usesFactor = !unitInfo.convert_func && typeof unitInfo.factor === 'number';
            const result = unitInfo.convert_func ? unitInfo.convert_func(value)
                : usesFactor ? value * unitInfo.factor : null;
            if (usesFactor && value !== 0 && result === 0) return null;
            return Number.isFinite(result) ? result : null;
        },
        processUnitConversion: function(selectedText, currencyUnitRangesToIgnore = []) {
            const unitDetailItems = TextExtractor.extractPhysicalUnitDetails(selectedText, currencyUnitRangesToIgnore);
            if (!unitDetailItems || unitDetailItems.length === 0) return null;
            const conversionDataObjects = [];
            for (const unitDetails of unitDetailItems) {
                if (unitDetails.value !== null && unitDetails.unitInfo) {
                    const convertedUnitValue = Converter.convertPhysicalUnit(unitDetails.value, unitDetails.unitInfo);
                    if (convertedUnitValue !== null) {
                        const unitResult = Formatter.formatPhysicalUnitResult(unitDetails.value, unitDetails.originalUnit, convertedUnitValue, unitDetails.unitInfo.target_unit_code, unitDetails.unitInfo);
                        const categoryIcon = Config.UNIT_CATEGORY_ICONS[unitDetails.unitInfo.category] || '';
                        let processedOriginalTextForTitle = Utils.escapeHTML(unitDetails.originalText);
                        const originalUnitLower = unitDetails.originalUnit.toLowerCase();
                        const isOzUnit = originalUnitLower === 'oz' || originalUnitLower === '온스';
                        if (isOzUnit) {
                            if (unitDetails.unitInfo.category === 'mass') processedOriginalTextForTitle += ' (질량)';
                            else if (unitDetails.unitInfo.category === 'volume') processedOriginalTextForTitle += ' (부피)';
                        }
                        let titleSuffix = UI_STRINGS.RESULT_UNIT_SUFFIX_BY_CATEGORY[unitDetails.unitInfo.category] || UI_STRINGS.RESULT_UNIT_SUFFIX_DEFAULT;
                        if (unitDetailItems.length > 1 && isOzUnit) {
                            if (unitDetails.unitInfo.category === 'mass') titleSuffix = UI_STRINGS.RESULT_UNIT_SUFFIX_MASS;
                            else if (unitDetails.unitInfo.category === 'volume') titleSuffix = UI_STRINGS.RESULT_UNIT_SUFFIX_VOLUME;
                        }
                        conversionDataObjects.push({
                            titleHtml: `<span class="category-icon">${categoryIcon}</span> <b>${processedOriginalTextForTitle}</b> <span class="title-suffix">${titleSuffix}</span>`,
                            contentHtml: unitResult.html, copyText: unitResult.plainText, isError: false
                        });
                    } else {
                        const message = UI_STRINGS.ERROR_UNIT_CONVERSION + ' (계산 가능한 수치 범위 벗어남)';
                        conversionDataObjects.push({
                            titleHtml: `<b>${Utils.escapeHTML(unitDetails.originalText)}</b>`,
                            contentHtml: message, copyText: message, isError: true
                        });
                    }
                }
            }
            return conversionDataObjects.length > 0 ? { results: conversionDataObjects } : null;
        },
        processCurrencyConversion: async function(selectedText) {
            const currencyDetails = TextExtractor.extractCurrencyDetails(selectedText);

            if (!Number.isFinite(currencyDetails.amount) || !currencyDetails.currencyCode) {
                return null;
            }

            const physicalUnitRangesToIgnore = currencyDetails.physicalUnitRangesToIgnore;
            if (currencyDetails.currencyCode === 'TWD') {
                return {
                    contentHtml: '⚠️ 대만 달러(TWD)는 현재 환율표에서 지원하지 않습니다.',
                    isError: true, physicalUnitRangesToIgnore
                };
            }

            try {
                const {
                    rate,
                    date: rateDate,
                    stale: isStaleRate = false,
                    refreshing: isRateRefreshing = false
                } = await ApiService.fetchExchangeRate(currencyDetails.currencyCode, Config.DEFAULT_TARGET_CURRENCY);
                const convertedValue = currencyDetails.amount * rate;
                if (!Number.isFinite(convertedValue) || (currencyDetails.amount !== 0 && convertedValue === 0)) {
                    throw new Error('계산 가능한 환산액의 범위를 벗어났습니다.');
                }
                const formattedKrwText = Formatter.formatNumberToKoreanUnits(convertedValue, true);
                const formattedRateText = Formatter.formatNumberToKoreanUnits(rate, true);
                const formattedOriginalAmount = Formatter.formatOriginalNumber(currencyDetails.amount);
                const currencyFlag = Config.CURRENCY_FLAGS[currencyDetails.currencyCode] || '';
                let displayOriginalTextForHTML, plainOriginalTextForCopy;
                if (currencyDetails.currencyCode === Config.DEFAULT_TARGET_CURRENCY) {
                    const krwFormatted = Formatter.formatNumberToKoreanUnits(currencyDetails.amount, true);
                    displayOriginalTextForHTML = krwFormatted.replace(/\s+/g, "") === currencyDetails.originalText.replace(/\s+/g, "") ? `${krwFormatted} ${currencyFlag}` : `${krwFormatted} ${currencyFlag} (${UI_STRINGS.ORIGINAL_TEXT_LABEL}${Utils.escapeHTML(currencyDetails.originalText)})`;
                    plainOriginalTextForCopy = `${Formatter.formatNumberToKoreanUnits(currencyDetails.amount, false)} ${currencyFlag}` + (displayOriginalTextForHTML.includes(UI_STRINGS.ORIGINAL_TEXT_LABEL) ? ` (${UI_STRINGS.ORIGINAL_TEXT_LABEL}${currencyDetails.originalText})` : '');
                } else {
                    const canonicalForms = [(formattedOriginalAmount + " " + currencyDetails.currencyCode).toLowerCase(), (formattedOriginalAmount + currencyDetails.currencyCode).toLowerCase(), (currencyDetails.currencyCode + " " + formattedOriginalAmount).toLowerCase(), (currencyDetails.currencyCode + formattedOriginalAmount).toLowerCase()];
                    const currencyMatchContainedNumber = currencyDetails.matchedCurrencyText.includes(formattedOriginalAmount);
                    displayOriginalTextForHTML = (canonicalForms.includes(currencyDetails.originalText.toLowerCase().replace(/\s+/g, '')) || currencyMatchContainedNumber) ? `${formattedOriginalAmount} ${currencyDetails.currencyCode} ${currencyFlag}` : `${formattedOriginalAmount} ${currencyDetails.currencyCode} ${currencyFlag} (${UI_STRINGS.ORIGINAL_TEXT_LABEL}${Utils.escapeHTML(currencyDetails.originalText)})`;
                    plainOriginalTextForCopy = `${formattedOriginalAmount} ${currencyDetails.currencyCode} ${currencyFlag}` + (displayOriginalTextForHTML.includes(UI_STRINGS.ORIGINAL_TEXT_LABEL) ? ` (${UI_STRINGS.ORIGINAL_TEXT_LABEL}${currencyDetails.originalText})` : '');
                }
                const safeRateDate = Utils.escapeHTML(rateDate);
                const freshnessSuffix = isStaleRate
                    ? `, ${UI_STRINGS.CACHED_RATE_TEXT}${isRateRefreshing ? ` · ${UI_STRINGS.REFRESHING_RATE_TEXT}` : ''}`
                    : '';
                const titleHtml = `<span class="category-icon">${UI_STRINGS.GENERAL_CURRENCY_ICON}</span> <b>${displayOriginalTextForHTML}</b> <span class="title-suffix">${UI_STRINGS.RESULT_CURRENCY_SUFFIX}</span>`;
                const contentHtml = `≈ <b class="converted-value">${formattedKrwText}</b><br><small>(1 ${currencyDetails.currencyCode} ${currencyFlag} ≈ ${formattedRateText}, ${UI_STRINGS.ECB_TEXT}, 기준일: ${safeRateDate}${freshnessSuffix})</small>`;
                const copyText = `${plainOriginalTextForCopy} ${UI_STRINGS.RESULT_CURRENCY_SUFFIX}\n≈ ${Formatter.formatNumberToKoreanUnits(convertedValue, false)}\n(1 ${currencyDetails.currencyCode} ${currencyFlag} ≈ ${Formatter.formatNumberToKoreanUnits(rate, false)}, ${UI_STRINGS.ECB_TEXT}, 기준일: ${safeRateDate}${freshnessSuffix})`;

                return { titleHtml, contentHtml, copyText, isError: false, physicalUnitRangesToIgnore };
            } catch (error) {
                const errMsgBase = `${UI_STRINGS.ERROR_ICON} 환율 변환 실패 (${Utils.escapeHTML(currencyDetails.currencyCode || "?")} → ${Config.DEFAULT_TARGET_CURRENCY}).`;
                const errMsgDetail = (error && error.message) ? error.message : '알 수 없는 오류입니다.';

                return {
                    titleHtml: `<span class="category-icon">${UI_STRINGS.GENERAL_CURRENCY_ICON}</span> <b>${Utils.escapeHTML(currencyDetails.originalText)}</b> <span class="title-suffix">${UI_STRINGS.RESULT_CURRENCY_ERROR_SUFFIX}</span>`,
                    contentHtml: `${errMsgBase}<br><small class="error-detail">${UI_STRINGS.ERROR_ICON} ${Utils.escapeHTML(errMsgDetail)}</small>`,
                    copyText: `${currencyDetails.originalText} ${UI_STRINGS.RESULT_CURRENCY_ERROR_SUFFIX}\n${errMsgBase}\n${UI_STRINGS.ERROR_ICON} ${Utils.escapeHTML(errMsgDetail)}`,
                    isError: true,
                    physicalUnitRangesToIgnore
                };
            }
        },
        processTimeConversion: function(parsedTimes) {
            if (!parsedTimes || parsedTimes.length === 0) return null;
            const conversionDataObjects = [];
            for (const timeInfo of parsedTimes) {
                if (timeInfo.date instanceof Date && !isNaN(timeInfo.date.getTime())) {
                    const formattedResult = Formatter.formatKSTResult(
                        timeInfo.date,
                        timeInfo.originalText,
                        {
                            includeYear: timeInfo.hasExplicitDate === true,
                            includeSeconds: timeInfo.hasExplicitSeconds === true
                        }
                    );
                    conversionDataObjects.push(formattedResult);
                }
            }
            return conversionDataObjects.length > 0 ? { results: conversionDataObjects } : null;
        },
        fetchAndProcessConversions: async function(selectedText) {
            let resultsArray = [];
            let conversionAttempted = false;
            let currencyUnitRangesToIgnore = [];

            const currencyResultObject = await Converter.processCurrencyConversion(selectedText);
            if (currencyResultObject) {
                conversionAttempted = true;
                resultsArray.push(currencyResultObject);
                if (currencyResultObject.physicalUnitRangesToIgnore) {
                    currencyUnitRangesToIgnore = currencyResultObject.physicalUnitRangesToIgnore;
                }
            }

            const parsedTimes = TimeDateParser.parse(selectedText.trim());
            // An accepted clock such as "10 PT" must not also be converted as pints.
            const unitConversionOutcome = Converter.processUnitConversion(selectedText, [
                ...currencyUnitRangesToIgnore, ...parsedTimes
            ]);
            if (unitConversionOutcome && unitConversionOutcome.results && unitConversionOutcome.results.length > 0) {
                conversionAttempted = true;
                resultsArray.push(...unitConversionOutcome.results);
            }

            const timeConversionOutcome = Converter.processTimeConversion(parsedTimes);
            if (timeConversionOutcome && timeConversionOutcome.results && timeConversionOutcome.results.length > 0) {
                conversionAttempted = true;
                resultsArray.push(...timeConversionOutcome.results);
            }

            resultsArray = resultsArray.filter(r => r);
            return { resultsArray, conversionAttempted };
        }
    };

    const _POPUP_STYLES = `
        #${UI_STRINGS.POPUP_LAYER_ID} {
            --toast-success-bg-cs: rgba(52, 199, 89, 0.65);
            --toast-error-bg-cs: rgba(255, 59, 48, 0.65);
            --glass-bg-cs: rgba(252, 252, 254, 0.75);
            --glass-border-cs: rgba(0, 0, 0, 0.1);
            --glass-highlight-cs: rgba(255, 255, 255, 0.7);
            --glass-shadow-cs: rgba(0, 0, 0, 0.1);
            --font-family-cs: "Lato", "나눔바른고딕", "Malgun Gothic", sans-serif;
            position: fixed;
            z-index: 2147483647 !important;
            cursor: default;
            padding: 0;
            transition: opacity .25s cubic-bezier(.4,0,.2,1), transform .25s cubic-bezier(.4,0,.2,1);
            transform: scale(.95) translateY(15px);
            opacity: 0;
            max-height: 80vh;
            border-radius: 14px;
            background-color: var(--glass-bg-cs);
            box-shadow: 0 8px 32px var(--glass-shadow-cs);
            border: 1px solid var(--glass-border-cs);
            backdrop-filter: blur(20px) saturate(180%);
            -webkit-backdrop-filter: blur(20px) saturate(180%);
            max-width: 580px;
            min-width: 300px;
            overflow: hidden;
            color: #1d1d1f;
        }
        @media (prefers-color-scheme: dark) {
            #${UI_STRINGS.POPUP_LAYER_ID} {
                --toast-success-bg-cs: rgba(52, 199, 89, 0.7);
                --toast-error-bg-cs: rgba(255, 69, 58, 0.7);
                --glass-bg-cs: rgba(28, 28, 30, 0.7);
                --glass-border-cs: rgba(255, 255, 255, 0.15);
                --glass-highlight-cs: rgba(255, 255, 255, 0.12);
                --glass-shadow-cs: rgba(0, 0, 0, 0.3);
                color: #f2f2f7;
            }
        }
		#${UI_STRINGS.POPUP_LAYER_ID}.${UI_STRINGS.POPUP_VISIBLE_CLASS} { transform: scale(1) translateY(0); opacity: 1; }
		#${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-window-title-bar { position: absolute; top: 0; left: 0; width: 100%; height: 40px; cursor: grab; user-select: none; }
		#${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-window-title-bar:active { cursor: grabbing; }
		#${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-close-btn { position: absolute; top: 10px; right: 12px; width: 22px; height: 22px; background: rgba(0,0,0,.08); border: none; color: rgba(0,0,0,.55); font-size: 17px; font-weight: 400; border-radius: 50%; cursor: pointer; padding: 0; user-select: none; transition: all .2s ease; display: flex; align-items: center; justify-content: center; line-height: 1; }
		#${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-close-btn:hover { background: rgba(0,0,0,.13); color: rgba(0,0,0,.7); box-shadow: 0 1px 3px rgba(0,0,0,.07); }
		#${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-close-btn:active { background: rgba(0,0,0,.17); color: rgba(0,0,0,.8); transform: scale(.93); }
        @media (prefers-color-scheme: dark) {
            #${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-close-btn { background:rgba(255,255,255,.1); color:rgba(255,255,255,.6); }
            #${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-close-btn:hover { background:rgba(255,255,255,.15); color:#fff; }
        }
		#${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-content-container { font-family: var(--font-family-cs); padding: 12px 18px 18px; margin-top: 40px; line-height: 1.65; text-align: left; overflow-y: auto; max-height: calc(80vh - 58px); word-break: break-word; }
		#${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-item { padding-bottom: 14px; margin-bottom: 14px; display: flex; justify-content: space-between; align-items: flex-start; }
		#${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-item:last-child { margin-bottom: 0; padding-bottom: 0; }
		#${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-item:not(:last-child) { border-bottom: 1px solid rgba(0,0,0,.1); }
		@media (prefers-color-scheme: dark) { #${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-item:not(:last-child) { border-bottom-color: rgba(255,255,255,.15); } }
		#${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-item-text-content { flex-grow: 1; padding-right: 12px; line-height: 1.5; font-size: 18px; }
		#${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-item-text-content div { margin-bottom: 2px; }
		#${UI_STRINGS.POPUP_LAYER_ID} b { font-weight: 600; color: inherit; }
		#${UI_STRINGS.POPUP_LAYER_ID} .converted-value { font-size: 1.2em; font-weight: 700; color: #0071e3; }
		#${UI_STRINGS.POPUP_LAYER_ID} .original-value { font-weight: 400; color: #333; }
		#${UI_STRINGS.POPUP_LAYER_ID} small { font-size: .8em; color: #585858; display: block; margin-top: 4px; }
		#${UI_STRINGS.POPUP_LAYER_ID} small.error-detail { color: #c0392b; }
        @media (prefers-color-scheme: dark) { #${UI_STRINGS.POPUP_LAYER_ID} .converted-value { color: #0a84ff; } #${UI_STRINGS.POPUP_LAYER_ID} .original-value { color: #ccc; } #${UI_STRINGS.POPUP_LAYER_ID} small { color: #8e8e93; } #${UI_STRINGS.POPUP_LAYER_ID} small.error-detail { color: #ff6b6b; } }
		#${UI_STRINGS.POPUP_LAYER_ID} .category-icon { display: inline-block; margin-right: 6px; font-size: .95em; opacity: .8; }
		#${UI_STRINGS.POPUP_LAYER_ID} .title-suffix { font-size: .85em; font-weight: 500; color: #6e6e73; }
		@media (prefers-color-scheme: dark) { #${UI_STRINGS.POPUP_LAYER_ID} .title-suffix { color: #8e8e93; } }
		#${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-copy-btn { background-color: #007aff; border: none; color: #fff; padding: 7px 15px; font-size: .75em; font-weight: 500; border-radius: 9px; cursor: pointer; margin-left: 10px; margin-top: 3px; transition: all .15s ease; white-space: nowrap; flex-shrink: 0; box-shadow: 0 1px 2px rgba(0,122,255,.2); }
		#${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-copy-btn:hover { background-color: #0071e3; box-shadow: 0 2px 4px rgba(0,122,255,.25); }
		#${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-copy-btn:active { background-color: #0066cc; transform: scale(.95); }
		#${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-copy-btn.success { background-color: #34c759; }
		#${UI_STRINGS.POPUP_LAYER_ID} .smart-converter-copy-btn.fail { background-color: #ff3b30; }
		#${UI_STRINGS.POPUP_LAYER_ID}.${UI_STRINGS.POPUP_ERROR_CLASS} { background-color: rgba(255,238,238,.75); border-color: rgba(200,70,60,.6); }
		#${UI_STRINGS.POPUP_LAYER_ID}.${UI_STRINGS.POPUP_ERROR_CLASS} .smart-converter-item-text-content div { color: #a6160a !important; }
		#${UI_STRINGS.POPUP_LAYER_ID}.${UI_STRINGS.POPUP_ERROR_CLASS} b { color: #800 !important; }
		@media (prefers-color-scheme: dark) { #${UI_STRINGS.POPUP_LAYER_ID}.${UI_STRINGS.POPUP_ERROR_CLASS} { background-color: rgba(60,28,30,.7); border-color: rgba(255,80,70,.3); } #${UI_STRINGS.POPUP_LAYER_ID}.${UI_STRINGS.POPUP_ERROR_CLASS} .smart-converter-item-text-content div, #${UI_STRINGS.POPUP_LAYER_ID}.${UI_STRINGS.POPUP_ERROR_CLASS} b { color: #ffcdd2 !important; } }
		#${UI_STRINGS.POPUP_LAYER_ID}.${UI_STRINGS.POPUP_LOADING_CLASS} .smart-converter-item-text-content { min-height: 2.5em; display: flex; align-items: center; }
		#${UI_STRINGS.POPUP_LAYER_ID}.${UI_STRINGS.POPUP_LOADING_CLASS} .smart-converter-item-text-content div::after { content: ""; display: inline-block; width: .9em; height: .9em; margin-left: 10px; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: lunatools-smart-converter-spinner-v42 .8s linear infinite; vertical-align: middle; opacity: 0.7; }
		@keyframes lunatools-smart-converter-spinner-v42 { to { transform: rotate(360deg); } }
    `;

    const PopupUI = {
        cancelPendingFrame: function() {
            if (AppState.popupFrame === null) return;
            cancelAnimationFrame(AppState.popupFrame);
            AppState.popupFrame = null;
        },
        create: function() {
            if (document.getElementById(UI_STRINGS.POPUP_LAYER_ID)) return;
            if (!document.body) return;
            const popup = document.createElement('div');
            popup.id = UI_STRINGS.POPUP_LAYER_ID;
            popup.style.setProperty('display', 'none', 'important');
            popup.style.setProperty('pointer-events', 'none', 'important');
            popup.inert = true;
            popup.setAttribute('role', 'dialog');
            popup.setAttribute('aria-modal', 'false');
            const titleBarElement = document.createElement('div');
            titleBarElement.className = 'smart-converter-window-title-bar';
            popup.appendChild(titleBarElement);
            const closeButton = document.createElement('span');
            closeButton.textContent = UI_STRINGS.CLOSE_BUTTON_TEXT;
            closeButton.className = 'smart-converter-close-btn';
            closeButton.title = UI_STRINGS.CLOSE_BUTTON_TITLE;
            
            closeButton.addEventListener('click', (e) => { e.stopPropagation(); PopupUI.close(); });
            
            popup.appendChild(closeButton);
            AppState.popupContentContainer = document.createElement('div');
            AppState.popupContentContainer.className = 'smart-converter-content-container';
            popup.appendChild(AppState.popupContentContainer);
            document.body.appendChild(popup);
            AppState.currentPopupElement = popup;
            const cleanupDrag = PopupUI.enableDrag(popup, titleBarElement, closeButton);
            AppState.popupDragCleanup = cleanupDrag;
            AppState.popupLifecycleCleanup = PopupUI.observePopupLifecycle(
                popup, AppState.popupContentContainer, cleanupDrag
            );
        },
        observePopupLifecycle: function(popup, content, cleanupDrag) {
            let stopped = false;
            let observedNodes = [];

            // The popup is normally a direct child of body. Observe only its
            // ancestor chain and its own children, not every subtree mutation
            // on a busy page. Rebuild the chain if the page moves the popup.
            const getAncestry = () => {
                const nodes = [];
                for (let node = popup; node;) {
                    nodes.push(node);
                    node = node.parentNode ||
                        (node.host && typeof node.host === 'object' ? node.host : null);
                }
                return nodes;
            };
            const observe = (nodes) => {
                observer.disconnect();
                for (const node of nodes) observer.observe(node, { childList: true });
                observedNodes = nodes;
            };
            const cleanup = () => {
                if (stopped) return;
                stopped = true;
                observer.disconnect();
                cleanupDrag();
                if (AppState.popupLifecycleCleanup === cleanup) AppState.popupLifecycleCleanup = null;
                if (AppState.popupDragCleanup === cleanupDrag) AppState.popupDragCleanup = null;
                if (AppState.currentPopupElement === popup) {
                    window.removeEventListener('scroll', onPopupScroll, true);
                    PopupUI.cancelPendingFrame();
                    clearTimeout(AppState.closePopupTimeout);
                    AppState.closePopupTimeout = null;
                    AppState.popupDisplayGeneration += 1;
                    AppState.currentPopupElement = null;
                    AppState.popupContentContainer = null;
                }
                observedNodes = [];
            };
            const observer = new MutationObserver((mutations) => {
                // Ignore unrelated additions/removals in body or another
                // ancestor. Only a removed watched node can detach this
                // popup, move it, or detach its content container.
                let relevantRemoval = false;
                for (const mutation of mutations) {
                    for (const removed of mutation.removedNodes) {
                        if (removed === content || observedNodes.includes(removed)) {
                            relevantRemoval = true;
                            break;
                        }
                    }
                    if (relevantRemoval) break;
                }
                if (!relevantRemoval) return;
                if (!popup.isConnected || !popup.contains(content)) {
                    cleanup();
                    // If a site removed only the contents, remove the now
                    // incomplete extension popup as well.
                    if (popup.isConnected) popup.remove();
                    return;
                }
                const nodes = getAncestry();
                if (nodes.length !== observedNodes.length ||
                    nodes.some((node, index) => node !== observedNodes[index])) {
                    observe(nodes);
                }
            });
            observe(getAncestry());
            return cleanup;
        },
        enableDrag: function(popupEl, dragHandleEl, closeButtonEl) {
            let isDragging = false, dragOffsetX, dragOffsetY;

            const onDrag = (e) => {
                if (!isDragging) return;
                if ((e.buttons & 1) === 0) {
                    onDragEnd();
                    return;
                }
                let newLeft = e.clientX - dragOffsetX, newTop = e.clientY - dragOffsetY;
                const vpWidth = window.innerWidth, vpHeight = window.innerHeight;
                newLeft = Math.max(Config.POPUP_SCREEN_MARGIN, Math.min(newLeft, vpWidth - popupEl.offsetWidth - Config.POPUP_SCREEN_MARGIN));
                newTop = Math.max(Config.POPUP_SCREEN_MARGIN, Math.min(newTop, vpHeight - popupEl.offsetHeight - Config.POPUP_SCREEN_MARGIN));
                popupEl.style.left = newLeft + 'px';
                popupEl.style.top = newTop + 'px';
            };

            const onDragEnd = () => {
                isDragging = false;
                popupEl.style.willChange = 'auto';
                document.removeEventListener('mousemove', onDrag);
                document.removeEventListener('mouseup', onDragEnd);
                window.removeEventListener('blur', onDragEnd);
                window.removeEventListener('pagehide', onDragEnd);
                window.removeEventListener('pointercancel', onDragEnd, true);
                document.removeEventListener('visibilitychange', onDragEnd, true);
                document.removeEventListener('freeze', onDragEnd, true);
                document.removeEventListener('resume', onDragEnd, true);
            };
            
            dragHandleEl.addEventListener('mousedown', (e) => {
                if (!e.isTrusted || e.button !== 0) return;
                if (closeButtonEl && e.target === closeButtonEl) return;
                isDragging = true;
                const rect = popupEl.getBoundingClientRect();
                dragOffsetX = e.clientX - rect.left;
                dragOffsetY = e.clientY - rect.top;
                popupEl.style.willChange = 'transform';
                document.addEventListener('mousemove', onDrag);
                document.addEventListener('mouseup', onDragEnd);
                window.addEventListener('blur', onDragEnd);
                window.addEventListener('pagehide', onDragEnd);
                window.addEventListener('pointercancel', onDragEnd, true);
                document.addEventListener('visibilitychange', onDragEnd, true);
                document.addEventListener('freeze', onDragEnd, true);
                document.addEventListener('resume', onDragEnd, true);
                e.preventDefault();
            });
            return onDragEnd;
        },
        close: function() {
            // 닫기 이후 완료되는 느린 환율 요청이 팝업을 다시 열지 못하게 무효화합니다.
            AppState.conversionGeneration += 1;
            const closingGeneration = ++AppState.popupDisplayGeneration;
            PopupUI.cancelPendingFrame();
            if (AppState.currentPopupElement) {
                // A later tab switch can close an already cleared popup.
                // Still invalidate any in-flight conversion above.
                if (AppState.currentPopupElement.style.display === 'none' &&
                    AppState.currentPopupElement.inert && !AppState.popupContentContainer?.firstChild &&
                    AppState.closePopupTimeout === null) return;
                window.removeEventListener('scroll', onPopupScroll, true);
                AppState.popupDragCleanup?.();
                // 닫기 애니메이션 중에도 아래 페이지의 클릭/휠/포커스를 즉시 허용합니다.
                AppState.currentPopupElement.inert = true;
                AppState.currentPopupElement.style.setProperty('pointer-events', 'none', 'important');
                AppState.currentPopupElement.classList.remove(UI_STRINGS.POPUP_VISIBLE_CLASS);
                clearTimeout(AppState.closePopupTimeout);
                AppState.closePopupTimeout = setTimeout(() => {
                    if (closingGeneration !== AppState.popupDisplayGeneration) return;
                    AppState.closePopupTimeout = null;
                    if (AppState.currentPopupElement && !AppState.currentPopupElement.classList.contains(UI_STRINGS.POPUP_VISIBLE_CLASS)) {
                        AppState.currentPopupElement.style.setProperty('display', 'none', 'important');
                        // Preserve the transition and reusable shell. Each display
                        // builds new rows, so hidden copy handlers and results
                        // no longer need to hold the previous selection.
                        const content = AppState.popupContentContainer;
                        if (content?.firstChild && AppState.currentPopupElement.contains(content)) content.replaceChildren();
                    }
                }, 250);
            }
        },
        calculatePosition: function(popupEl) {
            let top, left;
            const selection = window.getSelection();
            let currentSelRect = null;
            if (selection && selection.rangeCount > 0) {
                const range = selection.getRangeAt(0);
                currentSelRect = (range.collapsed && AppState.lastSelectionRect && (AppState.lastSelectionRect.width > 0 || AppState.lastSelectionRect.height > 0)) ? AppState.lastSelectionRect : range.getBoundingClientRect();
                if ((currentSelRect.width === 0 && currentSelRect.height === 0) && AppState.lastSelectionRect && (AppState.lastSelectionRect.width > 0 || AppState.lastSelectionRect.height > 0)) currentSelRect = AppState.lastSelectionRect;
            } else if (AppState.lastSelectionRect && (AppState.lastSelectionRect.width > 0 || AppState.lastSelectionRect.height > 0)) {
                currentSelRect = AppState.lastSelectionRect;
            }
            const popupWidth = popupEl.offsetWidth, popupHeight = popupEl.offsetHeight;
            if (currentSelRect && (currentSelRect.width > 0 || currentSelRect.height > 0)) {
                top = currentSelRect.bottom + Config.POPUP_OFFSET_Y;
                left = currentSelRect.left + Config.POPUP_OFFSET_X;
                if (top + popupHeight > window.innerHeight - Config.POPUP_SCREEN_MARGIN) top = currentSelRect.top - popupHeight - Config.POPUP_OFFSET_Y;
            } else {
                top = AppState.lastMouseY + Config.POPUP_OFFSET_Y;
                left = AppState.lastMouseX + Config.POPUP_OFFSET_X;
            }
            left = Math.max(Config.POPUP_SCREEN_MARGIN, Math.min(left, window.innerWidth - popupWidth - Config.POPUP_SCREEN_MARGIN));
            top = Math.max(Config.POPUP_SCREEN_MARGIN, Math.min(top, window.innerHeight - popupHeight - Config.POPUP_SCREEN_MARGIN));
            return { top, left };
        },
        display: function(messagesArray, isErrorState = false, isLoadingState = false) {
            const popupDisconnected = !AppState.currentPopupElement?.isConnected ||
                !AppState.popupContentContainer?.isConnected ||
                !AppState.currentPopupElement?.contains(AppState.popupContentContainer);
            if (popupDisconnected) {
                // 내부 DOM만 교체되거나 같은 ID의 복제본이 남아 있으면
                // create()가 재생성을 건너뛰므로 기존 팝업 흔적도 함께 정리합니다.
                AppState.popupDisplayGeneration += 1;
                clearTimeout(AppState.closePopupTimeout);
                AppState.closePopupTimeout = null;
                const staleContent = AppState.popupContentContainer;
                const stalePopup = AppState.currentPopupElement;
                AppState.popupLifecycleCleanup?.();
                staleContent?.remove();
                stalePopup?.remove();
                document.getElementById(UI_STRINGS.POPUP_LAYER_ID)?.remove();
                AppState.currentPopupElement = null;
                AppState.popupContentContainer = null;
            }
            if (!AppState.currentPopupElement) PopupUI.create();
            if (!AppState.currentPopupElement || !AppState.popupContentContainer) return;
            const popupDisplayGeneration = ++AppState.popupDisplayGeneration;
            PopupUI.cancelPendingFrame();
            clearTimeout(AppState.closePopupTimeout);
            AppState.closePopupTimeout = null;
            const fragment = document.createDocumentFragment();
            messagesArray.forEach((msgData) => {
                const itemDiv = document.createElement('div'); itemDiv.className = 'smart-converter-item';
                const textContentDiv = document.createElement('div'); textContentDiv.className = 'smart-converter-item-text-content';
                if (typeof msgData === 'object' && msgData !== null) {
                    if (msgData.titleHtml) { const titleEl = document.createElement('div'); titleEl.appendChild(Utils.createSafeHtmlFragment(msgData.titleHtml)); textContentDiv.appendChild(titleEl); }
                    if (msgData.contentHtml) { const contentEl = document.createElement('div'); contentEl.appendChild(Utils.createSafeHtmlFragment(msgData.contentHtml)); if (msgData.titleHtml && contentEl.childNodes.length > 0) contentEl.style.marginTop = '4px'; textContentDiv.appendChild(contentEl); }
                    itemDiv.appendChild(textContentDiv);
                    if (!isLoadingState && !msgData.isError && !Utils.isInvalidString(msgData.copyText)) {
                        const copyBtn = document.createElement('button'); copyBtn.textContent = UI_STRINGS.COPY_BUTTON_TEXT; copyBtn.className = 'smart-converter-copy-btn'; copyBtn.title = UI_STRINGS.COPY_BUTTON_TITLE;
                        
                        copyBtn.addEventListener('click', (e) => {
                            if (!e.isTrusted) return;
                            e.stopPropagation();
                            Utils.writeTextToClipboard(msgData.copyText)
                                .then((copied) => {
                                    if (!copied) throw new Error('clipboard_copy_failed');
                                    copyBtn.textContent = UI_STRINGS.COPY_SUCCESS_TEXT; copyBtn.classList.add('success'); setTimeout(() => { copyBtn.textContent = UI_STRINGS.COPY_BUTTON_TEXT; copyBtn.classList.remove('success'); }, 1500);
                                })
                                .catch(() => { copyBtn.textContent = UI_STRINGS.COPY_FAIL_TEXT; copyBtn.classList.add('fail'); setTimeout(() => { copyBtn.textContent = UI_STRINGS.COPY_BUTTON_TEXT; copyBtn.classList.remove('fail'); }, 1500); });
                        });

                        itemDiv.appendChild(copyBtn);
                    }
                } else { const plainTextDiv = document.createElement('div'); plainTextDiv.textContent = String(msgData); textContentDiv.appendChild(plainTextDiv); itemDiv.appendChild(textContentDiv); }
                fragment.appendChild(itemDiv);
            });
            AppState.popupContentContainer.replaceChildren(fragment);
            AppState.currentPopupElement.classList.remove(UI_STRINGS.POPUP_DEFAULT_CLASS, UI_STRINGS.POPUP_ERROR_CLASS, UI_STRINGS.POPUP_LOADING_CLASS);
            if (isErrorState) AppState.currentPopupElement.classList.add(UI_STRINGS.POPUP_ERROR_CLASS);
            else if (isLoadingState) AppState.currentPopupElement.classList.add(UI_STRINGS.POPUP_LOADING_CLASS);
            else AppState.currentPopupElement.classList.add(UI_STRINGS.POPUP_DEFAULT_CLASS);
            // 백그라운드 탭에서는 rAF가 중단될 수 있으므로 display:block 상태를
            // 만들어 두지 않습니다. visibilitychange에서도 진행 중 변환을 무효화합니다.
            if (document.visibilityState === 'hidden') {
                PopupUI.close();
                return;
            }
            AppState.currentPopupElement.inert = false;
            AppState.currentPopupElement.style.setProperty('pointer-events', 'auto', 'important');
            AppState.currentPopupElement.style.setProperty('display', 'block', 'important'); AppState.currentPopupElement.style.visibility = 'hidden';
            AppState.popupFrame = requestAnimationFrame(() => {
                AppState.popupFrame = null;
                if (popupDisplayGeneration !== AppState.popupDisplayGeneration ||
                    document.visibilityState === 'hidden' ||
                    !AppState.currentPopupElement?.isConnected ||
                    !AppState.popupContentContainer?.isConnected ||
                    !AppState.currentPopupElement.contains(AppState.popupContentContainer) ||
                    AppState.currentPopupElement.style.display === 'none') {
                    return;
                }
                const { top, left } = PopupUI.calculatePosition(AppState.currentPopupElement);
                AppState.currentPopupElement.style.top = `${top}px`; AppState.currentPopupElement.style.left = `${left}px`;
                AppState.currentPopupElement.style.visibility = 'visible'; AppState.currentPopupElement.classList.add(UI_STRINGS.POPUP_VISIBLE_CLASS);
                window.addEventListener('scroll', onPopupScroll, { capture: true, passive: true });
            });
        },
        addGlobalStyle: function(css) {
            const head = document.head || document.getElementsByTagName('head')[0];
            if (head) { const style = document.createElement('style'); style.type = 'text/css'; style.appendChild(document.createTextNode(css)); head.appendChild(style); }
        },
        injectStyles: function() { PopupUI.addGlobalStyle(_POPUP_STYLES); }
    };
	
    const EventHandlers = {
        isEditableKeyEvent: function(event) {
            if (document.designMode === 'on') return true;

            const eventPath = typeof event.composedPath === 'function' ? event.composedPath() : [];
            const candidates = [...eventPath, event.target, document.activeElement];
            const editableSelector = 'input, textarea, select, [contenteditable], [role="textbox"], [role="searchbox"], [role="combobox"], .CodeMirror, .monaco-editor, .ace_editor';

            return candidates.some(candidate => {
                if (!(candidate instanceof Element)) return false;
                const editableElement = candidate.closest(editableSelector);
                if (!editableElement) return false;

                const tagName = String(editableElement.tagName || '').toUpperCase();
                if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tagName)) return true;
                if (editableElement.matches('.CodeMirror, .monaco-editor, .ace_editor')) return true;

                const role = String(editableElement.getAttribute('role') || '').toLowerCase();
                if (['textbox', 'searchbox', 'combobox'].includes(role)) return true;

                const contentEditableValue = editableElement.getAttribute('contenteditable');
                return editableElement.isContentEditable ||
                    (contentEditableValue !== null && contentEditableValue.toLowerCase() !== 'false');
            });
        },
        handleUnifiedConvertAction: async function() {
            const conversionGeneration = ++AppState.conversionGeneration;
            const selection = window.getSelection();
            const selectedText = selection ? selection.toString().trim() : "";
            AppState.lastSelectionRect = null;
            if (selection?.rangeCount && !selection.isCollapsed) {
                const rect = selection.getRangeAt(0).getBoundingClientRect();
                if (rect.width || rect.height) AppState.lastSelectionRect = rect;
            }
            if (Utils.isInvalidString(selectedText)) { if (AppState.currentPopupElement && AppState.currentPopupElement.style.display !== 'none') PopupUI.close(); return; }
            if (selectedText.length > Config.MAX_CONVERSION_TEXT_LENGTH) {
                PopupUI.display([`선택한 텍스트가 너무 깁니다. 변환할 부분만 ${Config.MAX_CONVERSION_TEXT_LENGTH.toLocaleString()}자 이내로 선택해 주세요.`], true, false);
                return;
            }
            const previewText = Utils.getPreviewText(selectedText);
            PopupUI.display([{ contentHtml: `<div>${UI_STRINGS.CONVERTING_MESSAGE_PREFIX}${Utils.escapeHTML(previewText)}${UI_STRINGS.CONVERTING_MESSAGE_SUFFIX}</div>` }], false, true);
            const { resultsArray, conversionAttempted } = await Converter.fetchAndProcessConversions(selectedText);
            if (conversionGeneration !== AppState.conversionGeneration) return;
            if (resultsArray.length > Config.MAX_CONVERSION_RESULTS) {
                PopupUI.display([`변환 결과가 ${Config.MAX_CONVERSION_RESULTS}개를 넘습니다. 선택 범위를 줄여 주세요.`], true, false);
                return;
            }
            if (resultsArray.length > 0) { const hasError = resultsArray.some(res => res.isError); PopupUI.display(resultsArray, hasError, false); }
            else if (conversionAttempted) { PopupUI.display([{ contentHtml: `<div>${UI_STRINGS.ERROR_NO_VALID_CONVERSION(previewText)}</div>` }], true, false); }
            else { PopupUI.display([{ contentHtml: `<div>${UI_STRINGS.ERROR_CANNOT_FIND_CONVERTIBLE(previewText)}</div>` }], true, false); }
        },
        initEventListeners: function() {
            document.addEventListener('keydown', function(event) {
                if (!event.isTrusted) return;
                const isConvertShortcut = event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey &&
                    (event.key === 'z' || event.key === 'Z' || event.code === 'KeyZ');
                if (isConvertShortcut && !event.repeat && !event.defaultPrevented && !event.isComposing && !lunaToolsIsProtectedInputEvent(event)) {
                    event.preventDefault();
                    event.stopPropagation();
                    void EventHandlers.handleUnifiedConvertAction();
                }
                if (event.key === 'Escape' || event.code === 'Escape') { if (AppState.currentPopupElement && AppState.currentPopupElement.style.display !== 'none') PopupUI.close(); }
            });
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'hidden') PopupUI.close();
            }, true);
            const isPopupVisible = () => AppState.currentPopupElement && AppState.currentPopupElement.style.display !== 'none' && AppState.currentPopupElement.classList.contains(UI_STRINGS.POPUP_VISIBLE_CLASS);
            const resizePopup = Utils.debounce(() => {
                if (!isPopupVisible()) return;
                const { top, left } = PopupUI.calculatePosition(AppState.currentPopupElement);
                AppState.currentPopupElement.style.top = `${top}px`;
                AppState.currentPopupElement.style.left = `${left}px`;
            }, 250);
            window.addEventListener('resize', () => { if (isPopupVisible()) resizePopup(); }, { passive: true });
        }
    };

    // Capture only while showing the result. Scrolling inside long results
    // must leave the popup open, including during loading -> result updates.
    function onPopupScroll(event) {
        const popup = AppState.currentPopupElement;
        if (!popup || popup.style.display === 'none' || !popup.classList.contains(UI_STRINGS.POPUP_VISIBLE_CLASS)) return;
        if (event.target instanceof Node && popup.contains(event.target)) return;
        PopupUI.close();
    }

    function textConverterMain() {
        PopupUI.injectStyles();
        EventHandlers.initEventListeners();
    }

    textConverterMain();
    return EventHandlers;
  }

  // The large conversion dictionaries/regexes and styles are allocated only
  // in the frame where the first genuine conversion shortcut is used.
  function startTextConverter(event) {
    if (!event.altKey || event.ctrlKey || event.shiftKey || event.metaKey ||
        !event.isTrusted || event.repeat || event.defaultPrevented || event.isComposing ||
        !(event.code === 'KeyZ' || event.key === 'z' || event.key === 'Z') ||
        lunaToolsIsProtectedInputEvent(event)) return;
    event.preventDefault();
    event.stopPropagation();
    const handlers = initializeTextConverter();
    document.removeEventListener('keydown', startTextConverter);
    void handlers.handleUnifiedConvertAction();
  }
  document.addEventListener('keydown', startTextConverter);

  function createVideoRotator() {
    class VideoRotator {
        static #CONFIG = {
            ROTATION_STEPS: 4,
            ROTATION_ANGLE_DEGREES: 90
        };

        #rotationState = new WeakMap();
        #rotationTarget = null;

        #visibleRect(video) {
            if (!(video instanceof HTMLVideoElement)) return null;
            const style = window.getComputedStyle(video);
            if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return null;
            const rect = video.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 ? rect : null;
        }

        #isVideoInViewport(rect) {
            return rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth;
        }

        #scoreVideo({ video, rect }) {
            let score = 0;
            if (video.matches(':hover')) score += 1000;
            if (!video.paused && !video.ended) score += 500;
            if (this.#isVideoInViewport(rect)) score += 200;
            if (video.readyState > 0 || video.currentSrc) score += 100;
            score += Math.min(rect.width * rect.height, 1_000_000) / 10_000;
            return score;
        }

        #findPrioritizedVideo() {
            // Reuse each measurement during this synchronous shortcut only.
            // A subsequent rotation, scroll or resize needs fresh rectangles.
            const candidates = [];
            const target = this.#rotationTarget?.deref();
            let targetRect;
            for (const video of lunaToolsFindElementsAcrossShadowRoots('video')) {
                const rect = this.#visibleRect(video);
                if (!rect) continue;
                if (video === target) targetRect = rect;
                candidates.push({ video, rect });
            }
            if (targetRect && this.#isVideoInViewport(targetRect) &&
                !candidates.some(({ video }) => video !== target && video.matches(':hover'))) {
                return target;
            }
            return lunaToolsHighestScore(candidates, candidate => this.#scoreVideo(candidate))?.video ?? null;
        }

        #calculateTransform(step, video) {
            if (step === 0) return '';

            const angle = step * VideoRotator.#CONFIG.ROTATION_ANGLE_DEGREES;
            let transform = `rotate(${angle}deg)`;

            const isPortrait = step % 2 !== 0;
            if (isPortrait) {
                const { clientWidth, clientHeight } = video;
                if (clientWidth > 0 && clientHeight > 0) {
                    const scale = Math.min(clientWidth / clientHeight, clientHeight / clientWidth);
                    transform += ` scale(${scale})`;
                }
            }
            return transform;
        }

        #ownsInlineStyle(video, property, declaration) {
            return video.style.getPropertyValue(property) === declaration.appliedValue &&
                video.style.getPropertyPriority(property) === 'important';
        }

        #writeRotationStyle(video, state) {
            // Some players rewrite their inline styles while a video is rotated.
            // Capture the player's latest declarations before reapplying the rotation.
            const computedStyle = window.getComputedStyle(video);
            for (const [property, declaration] of Object.entries(state.styles)) {
                if (this.#ownsInlineStyle(video, property, declaration)) continue;
                declaration.pageValue = video.style.getPropertyValue(property);
                declaration.pagePriority = video.style.getPropertyPriority(property);
                declaration.computedValue = computedStyle.getPropertyValue(property);
            }

            const baseTransform = state.styles.transform.computedValue;
            const baseWillChange = state.styles['will-change'].computedValue;
            const rotationTransform = this.#calculateTransform(state.step, video);
            const willChange = baseWillChange && baseWillChange !== 'auto'
                ? baseWillChange.split(',').map(value => value.trim()).filter(Boolean)
                : [];
            const overrides = {
                transform: [baseTransform !== 'none' ? baseTransform : '', rotationTransform].filter(Boolean).join(' '),
                'will-change': [...new Set([...willChange, 'transform'])].join(', ')
            };
            for (const [property, value] of Object.entries(overrides)) {
                if (video.style.getPropertyValue(property) !== value ||
                    video.style.getPropertyPriority(property) !== 'important') {
                    video.style.setProperty(property, value, 'important');
                }
                // Use the browser's serialized value to recognize our own write.
                state.styles[property].appliedValue = video.style.getPropertyValue(property);
            }
        }

        #observeRotationStyle(video, state) {
            if (state.styleObserver) return;
            state.styleObserver = new MutationObserver(() => {
                if (this.#rotationState.get(video) !== state || !video.isConnected ||
                    state.reapplyFrame !== null) return;
                const hasRotationStyle = Object.entries(state.styles).every(([property, declaration]) =>
                    this.#ownsInlineStyle(video, property, declaration)
                );
                if (hasRotationStyle) return;
                // Coalesce player updates; never fight an opposing style writer
                // in an unbounded MutationObserver microtask loop.
                state.reapplyFrame = window.requestAnimationFrame(() => {
                    state.reapplyFrame = null;
                    if (this.#rotationState.get(video) === state && video.isConnected) {
                        this.#writeRotationStyle(video, state);
                    }
                });
            });
            state.styleObserver.observe(video, { attributes: true, attributeFilter: ['style'] });
        }

        #restoreOriginalStyle(video, state) {
            state.styleObserver?.disconnect();
            if (state.reapplyFrame !== null) {
                window.cancelAnimationFrame(state.reapplyFrame);
                state.reapplyFrame = null;
            }
            for (const [property, declaration] of Object.entries(state.styles)) {
                if (!this.#ownsInlineStyle(video, property, declaration)) continue;
                if (declaration.pageValue) {
                    video.style.setProperty(property, declaration.pageValue, declaration.pagePriority);
                } else {
                    video.style.removeProperty(property);
                }
            }
        }

        #applyRotation(video) {
            const state = this.#rotationState.get(video) ?? {
                step: 0,
                styles: { transform: {}, 'will-change': {} },
                styleObserver: null,
                reapplyFrame: null
            };
            const nextStep = (state.step + 1) % VideoRotator.#CONFIG.ROTATION_STEPS;

            if (nextStep === 0) {
                this.#restoreOriginalStyle(video, state);
                this.#rotationState.delete(video);
                this.#rotationTarget = null;
                return;
            }

            state.step = nextStep;
            this.#rotationState.set(video, state);
            this.#rotationTarget = new WeakRef(video);
            this.#writeRotationStyle(video, state);
            this.#observeRotationStyle(video, state);
        }

        rotate(event) {
            const targetVideo = this.#findPrioritizedVideo();
            if (targetVideo) {
                event.preventDefault();
                event.stopPropagation();
                this.#applyRotation(targetVideo);
            }
        }
    }

    return new VideoRotator();
  }
})();
