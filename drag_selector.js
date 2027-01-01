(() => {
    'use strict';

    const normalizeHostname = (value) => String(value || '').trim().toLowerCase().replace(/\.+$/, '');

    const isLikelyHostRule = (entry) => {
        let normalizedEntry = entry;
        const authority = entry.split(/[/?#]/u, 1)[0];
        // URL.hostname은 국제화 도메인을 ASCII로 반환합니다. 같은 URL 파서로
        // 호스트 부분을 먼저 정규화합니다.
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

        // 이 설정은 호스트 전용입니다. 내부망의 단일 레이블과 IPv6도 URL
        // 파서에 전달해야 브라우저가 반환하는 표준 호스트 이름과 비교할 수 있습니다.
        return /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d+)?(?:[/?#].*)?$/i.test(normalizedEntry);
    };

    const parseHostnameRule = (rawRule) => {
        const entry = String(rawRule || '').trim();
        if (!entry) return null;
        const domain = lunaToolsPlainDomain(entry);
        if (domain) return domain;

        const hasHttpScheme = /^https?:\/\//i.test(entry);
        if (!hasHttpScheme && !isLikelyHostRule(entry)) return null;

        try {
            const parsed = new URL(hasHttpScheme ? entry : `https://${entry}`);
            const hostname = normalizeHostname(parsed.hostname);
            return hostname || null;
        } catch (_) {
            return null;
        }
    };

    const matchesHostnameRule = (hostname, rawRule) => {
        const rule = parseHostnameRule(rawRule) || normalizeHostname(rawRule);
        return lunaToolsMatchesDomain(hostname, rule);
    };

    // Class creation (including private-name/prototype initialization) is
    // not needed on pages where the drag feature is never used.
    let dragSelectorClass;
    function createDragSelectorClass() {
        // 프레임 시간 예산 초과와 실제 DOM/로직 예외를 구분합니다.
        // 예산 초과는 현재 하이라이트 계산만 건너뛰고 다음 프레임에서 재시도합니다.
        const DRAG_WORK_BUDGET_EXCEEDED = Symbol('LunaToolsDragWorkBudgetExceeded');
        const visibilityOptions = { checkOpacity: true, checkVisibilityCSS: true };

        class DragSelector {
            // Ordinary browsing does not use the overlay/scan configuration.
            // Construct it on the first actual use, not for every idle page.
            static #config;
            static get CONFIG() {
                return DragSelector.#config ??= {
                    MODIFIERS: {
                        alt: { color: '40, 205, 65', emoji: '🐢', label: '2초 지연 열기' },
                        ctrl: { color: '0, 122, 255', emoji: '📋', label: '복사' },
                        shift: { color: '255, 45, 85', emoji: '🚀', label: '열기' }
                    },
                    STYLE: {
                        EMOJI_FONT_SIZE_PX: 24,
                        LABEL_FONT_SIZE_PX: 18,
                        LABEL_FONT_FAMILY: "'Lato', '나눔바른고딕', -apple-system, 'BlinkMacSystemFont', 'Segoe UI', 'Roboto', sans-serif"
                    },
                    CSS_CLASSES: {
                        FADE_OUT: 'ds-fade-out-final'
                    },
                    ATTRIBUTES: {
                        STYLE_OWNER: 'data-lunatools-drag-selector-style',
                        OVERLAY_OWNER: 'data-lunatools-drag-selector-overlay',
                        HIGHLIGHT_OWNER: 'data-lunatools-drag-selector-highlight'
                    },
                    BEHAVIOR: {
                        MIN_DRAG_DISTANCE: 10,
                        AUTO_SCROLL_ZONE: 50,
                        AUTO_SCROLL_SPEED: 15,
                        Z_INDEX: 2147483646
                    },
                    LIMITS: {
                        MAX_URLS_PER_ACTION: 100,
                        MAX_URL_LENGTH: 2048,
                        MAX_SCAN_ELEMENTS: 50000,
                        MAX_SCAN_LINKS: 10000
                    },
                    TIMING: {
                        FADE_OUT_DURATION_MS: 250,
                        DELAY_OPEN_INTERVAL_MS: 2000,
                        MAX_SYNC_WORK_MS: 32,
                        MAX_SCAN_SLICE_MS: 8,
                        MAX_SCAN_SLICE_ELEMENTS: 250,
                        OUTSIDE_DOCUMENT_RELEASE_MS: 1500,
                        // OS/Chromium이 포인터 해제·blur 계열 이벤트를 유실하더라도
                        // 확장 프로그램의 드래그 상태가 무기한 유지되지 않게 합니다.
                        MAX_GESTURE_DURATION_MS: 30000
                    }
                };
            }

            #isDragging = false;
            #startPos = { x: 0, y: 0 };
            #selectionBox = null;
            #actionIndicator = null;
            #modifier = null;
            #highlightedLinks = new Map();
            #previewFrame = 0;
            #allLinksOnPage = [];
            #animationFrameId = null;
            #lastMouseEvent = null;
            #indicatorLabel = null;
            #isTrustedSequence = false;
            #activeDelayedOpenController = null;
            #dragBody = null;
            #mouseDownEvent = null;
            #pointerReleaseTimer = null;
            #gestureWatchdogTimer = null;
            #outsideDocumentTimer = null;
            #pointerOutsideDocument = false;
            #gestureStartedAt = 0;
            #activeLinkScanTask = null;
            #pendingActionTask = null;

            #listenerOptions = { capture: true, passive: false };

            #boundHandlePointerMove;
            #boundHandleMouseMove;
            #boundHandleMouseUp;
            #boundHandlePointerUp;
            #boundHandleWheel;
            #boundHandleViewportChange;
            #boundHandleMouseOut;
            #boundHandleMouseOver;

            // The early, stable capture listeners call this only after a
            // qualifying press. All original cancellation paths remain registered.
            handleIdleEvent(event) {
                switch (event.type) {
                    case 'pointerdown': return this.#handlePointerDown(event);
                    case 'mousedown': return this.#handleMouseDown(event);
                    case 'keydown': return this.#handleKeyDown(event);
                    case 'keyup': return this.#handleKeyUp(event);
                    case 'blur':
                    case 'focus': return this.#handleFocusChange(event);
                    case 'focusin': return this.#handleEditableFocus(event);
                    case 'gotpointercapture':
                    case 'lostpointercapture': return this.#handlePointerCapture(event);
                    case 'visibilitychange': return this.#handleVisibilityChange();
                    default: return this.#handleInteractionAbort();
                }
            }

            destroy() {
                this.#abortDelayedOpen();
                const styleElement = document.querySelector(`style[${DragSelector.CONFIG.ATTRIBUTES.STYLE_OWNER}="true"]`);
                if (styleElement) styleElement.remove();
                this.#resetState();
            }

            #attachGestureListeners() {
                // Keep stable listener identities across drags, without creating
                // move, release and viewport callbacks on pages that never drag.
                this.#boundHandleViewportChange ??= this.#handleViewportChange.bind(this);
                this.#boundHandleWheel ??= this.#handleWheel.bind(this);
                this.#boundHandlePointerUp ??= this.#handlePointerUp.bind(this);
                this.#boundHandleMouseUp ??= this.#handleMouseUp.bind(this);
                this.#boundHandleMouseMove ??= this.#handleMouseMove.bind(this);
                this.#boundHandleMouseOver ??= this.#handleMouseOver.bind(this);
                this.#boundHandleMouseOut ??= this.#handleMouseOut.bind(this);
                this.#boundHandlePointerMove ??= this.#handlePointerMove.bind(this);
                document.addEventListener('pointermove', this.#boundHandlePointerMove, { capture: true, passive: true });
                document.addEventListener('mouseout', this.#boundHandleMouseOut, { capture: true, passive: true });
                document.addEventListener('mouseover', this.#boundHandleMouseOver, { capture: true, passive: true });
                document.addEventListener('mousemove', this.#boundHandleMouseMove, this.#listenerOptions);
                window.addEventListener('mouseup', this.#boundHandleMouseUp, this.#listenerOptions);
                window.addEventListener('pointerup', this.#boundHandlePointerUp, { capture: true, passive: true });
                this.#attachViewportListeners();
            }

            #attachViewportListeners() {
                window.addEventListener('wheel', this.#boundHandleWheel, { capture: true, passive: true });
                window.addEventListener('scroll', this.#boundHandleViewportChange, { capture: true, passive: true });
                window.addEventListener('resize', this.#boundHandleViewportChange, { passive: true });
            }

            #detachGestureListeners() {
                if (!this.#boundHandlePointerMove) return;
                document.removeEventListener('pointermove', this.#boundHandlePointerMove, true);
                document.removeEventListener('mouseout', this.#boundHandleMouseOut, true);
                document.removeEventListener('mouseover', this.#boundHandleMouseOver, true);
                document.removeEventListener('mousemove', this.#boundHandleMouseMove, this.#listenerOptions);
                window.removeEventListener('mouseup', this.#boundHandleMouseUp, this.#listenerOptions);
                window.removeEventListener('pointerup', this.#boundHandlePointerUp, true);
            }

            #detachViewportListeners() {
                if (!this.#boundHandleViewportChange) return;
                window.removeEventListener('wheel', this.#boundHandleWheel, true);
                window.removeEventListener('scroll', this.#boundHandleViewportChange, true);
                window.removeEventListener('resize', this.#boundHandleViewportChange);
            }

            #injectStyles() {
                const C = DragSelector.CONFIG;
                if (document.querySelector(`style[${C.ATTRIBUTES.STYLE_OWNER}="true"]`)) return;
                const style = document.createElement('style');
                style.setAttribute(C.ATTRIBUTES.STYLE_OWNER, 'true');
                const highlightColor = `rgba(${C.MODIFIERS.ctrl.color}, 0.15)`;
                const fadeOutDurationSeconds = C.TIMING.FADE_OUT_DURATION_MS / 1000;
                const overlaySelector = `[${C.ATTRIBUTES.OVERLAY_OWNER}]`;
                const selectionSelector = `[${C.ATTRIBUTES.OVERLAY_OWNER}="selection"]`;
                const indicatorSelector = `[${C.ATTRIBUTES.OVERLAY_OWNER}="indicator"]`;
                const labelSelector = `[${C.ATTRIBUTES.OVERLAY_OWNER}="label"]`;
                const highlightSelector = `[${C.ATTRIBUTES.HIGHLIGHT_OWNER}="true"]`;

                style.textContent = `
                @keyframes DS-PopIn-Overshoot { 0% { opacity: 0; transform: scale(0.8); } 80% { opacity: 1; transform: scale(1.05); } 100% { opacity: 1; transform: scale(1); } }
                @keyframes DS-Indicator-PopIn { 0% { opacity: 0; transform: translate(-50%, 0px) scale(0.8); } 80% { opacity: 1; transform: translate(-50%, 20px) scale(1.05); } 100% { opacity: 1; transform: translate(-50%, 15px) scale(1); } }
                @keyframes DS-Shimmer { 0%{border-image-source:linear-gradient(135deg,#007AFF,#FF2D55,#FFCC00)}25%{border-image-source:linear-gradient(135deg,#FFCC00,#007AFF,#FF2D55)}50%{border-image-source:linear-gradient(135deg,#FF2D55,#FFCC00,#007AFF)}100%{border-image-source:linear-gradient(135deg,#007AFF,#FF2D55,#FFCC00)} }
                @keyframes DS-FadeOut { from { opacity: 1; } to { opacity: 0; transform: scale(0.95); } }
                ${overlaySelector}.${C.CSS_CLASSES.FADE_OUT} { animation: DS-FadeOut ${fadeOutDurationSeconds}s ease-out forwards; }
                ${highlightSelector} { background-color: ${highlightColor} !important; border-radius: 7px; box-shadow: inset 0 0 0 1.5px rgba(${C.MODIFIERS.ctrl.color}, 0.25); transition: all 0.2s cubic-bezier(0.4,0,0.2,1); }
                
                ${selectionSelector} { 
                    position: fixed; 
                    z-index: ${C.BEHAVIOR.Z_INDEX}; 
                    border: 2px solid; 
                    border-image-slice: 1; 
                    border-radius: 18px; 
                    box-shadow: 0 8px 32px -8px rgba(0,0,0,0.2); 
                    pointer-events: none; 
                    transform-origin: center center;
                    animation: DS-PopIn-Overshoot 0.5s cubic-bezier(0.34,1.56,0.64,1), DS-Shimmer 3s linear infinite; 
                }

                ${indicatorSelector} { position: fixed; z-index: ${C.BEHAVIOR.Z_INDEX + 1}; padding: 10px 20px; background: radial-gradient(circle,rgba(255,255,255,0.7) 0%,rgba(240,240,240,0.6) 100%); color: #1d1d1f; border-radius: 999px; box-shadow: 0 16px 48px rgba(0,0,0,0.3); backdrop-filter: blur(20px) saturate(180%); -webkit-backdrop-filter: blur(20px) saturate(180%); border: 1px solid rgba(255,255,255,0.5); pointer-events: none; display: flex; align-items: center; gap: 10px; transform: translate(-50%, 15px); animation: DS-Indicator-PopIn 0.5s cubic-bezier(0.34,1.56,0.64,1); }
                ${indicatorSelector} > span:first-child { font-size: ${C.STYLE.EMOJI_FONT_SIZE_PX}px; }
                ${labelSelector} { font-size: ${C.STYLE.LABEL_FONT_SIZE_PX}px; font-weight: 600; font-family: ${C.STYLE.LABEL_FONT_FAMILY}; }
            `;
                const styleHost = document.head || document.documentElement;
                if (!styleHost) return;
                styleHost.appendChild(style);
            }

            #getModifier(e) { return e.altKey ? 'alt' : e.ctrlKey ? 'ctrl' : e.shiftKey ? 'shift' : null; }

            #hasOriginalModifier(e) {
                return Boolean(this.#modifier) && this.#getModifier(e) === this.#modifier;
            }

            #isEditableEvent(e) {
                if (lunaToolsIsProtectedInputEvent(e, { includeControls: true, includeActiveElement: false })) return true;
                if (document.designMode === 'on') return true;
                const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
                const candidates = [...path, e.target, e.target?.parentElement];
                const selector = 'input, textarea, select, [contenteditable], [role="textbox"], [role="searchbox"], [role="combobox"], .CodeMirror, .monaco-editor, .ace_editor';
                // closest()는 ShadowRoot를 넘지 않으므로 슬롯·호스트를 포함한
                // 이벤트 경로 전체를 확인합니다. 직전 activeElement만 검사하면
                // 입력란 밖에서 새로 시작하는 정상적인 링크 드래그도 막게 됩니다.
                return candidates.some(candidate => {
                    if (!(candidate instanceof Element)) return false;
                    if (candidate.isContentEditable) return true;
                    const editable = candidate.closest(selector);
                    if (!editable) return false;
                    if (editable.matches('input, textarea, select, [role="textbox"], [role="searchbox"], [role="combobox"], .CodeMirror, .monaco-editor, .ace_editor')) return true;
                    const value = editable.getAttribute('contenteditable');
                    return editable.isContentEditable || (value !== null && value.toLowerCase() !== 'false');
                });
            }

            #isDocumentActive() {
                return document.visibilityState !== 'hidden' && document.hasFocus();
            }

            #hasLiveDragContext() {
                const gestureAge = this.#gestureStartedAt > 0 ? Date.now() - this.#gestureStartedAt : Infinity;
                return gestureAge >= 0 && gestureAge <= DragSelector.CONFIG.TIMING.MAX_GESTURE_DURATION_MS &&
                    this.#isDocumentActive() &&
                    !this.#mouseDownEvent?.defaultPrevented &&
                    this.#dragBody === document.body && Boolean(this.#dragBody?.isConnected) &&
                    (!this.#isDragging || Boolean(this.#selectionBox?.isConnected && this.#actionIndicator?.isConnected));
            }

            #armGestureWatchdog() {
                if (this.#gestureWatchdogTimer !== null) clearTimeout(this.#gestureWatchdogTimer);
                const startEvent = this.#mouseDownEvent;
                this.#gestureWatchdogTimer = setTimeout(() => {
                    this.#gestureWatchdogTimer = null;
                    // 백그라운드 탭에서 타이머가 throttling 되더라도 복귀 후
                    // 첫 실행 시 같은 제스처가 남아 있으면 강제로 정리합니다.
                    if (this.#mouseDownEvent === startEvent && this.#hasStaleInteractionState()) {
                        this.#resetState();
                    }
                }, DragSelector.CONFIG.TIMING.MAX_GESTURE_DURATION_MS);
            }

            #isRectIntersecting(r1, r2) { return !(r2.right < r1.left || r2.left > r1.right || r2.bottom < r1.top || r2.top > r1.bottom); }

            #checkWorkBudget(deadline) {
                if (performance.now() >= deadline) throw DRAG_WORK_BUDGET_EXCEEDED;
            }

            #hasVisibleLinkRect(element, selectionRect = null, deadline = null) {
                if (!element?.isConnected) return false;
                const rects = element.getClientRects();
                for (let i = 0, count = rects.length; i < count; i++) {
                    const rect = rects[i];
                    if (deadline !== null) this.#checkWorkBudget(deadline);
                    if (rect.width <= 0 || rect.height <= 0 ||
                        (selectionRect && !this.#isRectIntersecting(rect, selectionRect))) continue;

                    if (typeof element.checkVisibility === 'function') {
                        return element.checkVisibility(visibilityOptions);
                    }
                    const style = window.getComputedStyle(element);
                    return style.display !== 'none' && style.visibility !== 'hidden' &&
                        style.visibility !== 'collapse' && style.opacity !== '0';
                }
                return false;
            }

            #hasDocumentAnchor(hash) {
                let name = hash.slice(1).split(':~:', 1)[0];
                try {
                    name = decodeURIComponent(name);
                } catch {
                    // 잘못된 퍼센트 인코딩도 실제 요소의 이름일 수 있습니다.
                }
                return Boolean(name && (document.getElementById(name) || document.anchors?.namedItem(name)));
            }

            #getLinkUrl(link, selectionRect = null, selected = null) {
                // HTML 앵커의 href는 문자열이지만 SVG 앵커는 SVGAnimatedString입니다.
                // 두 경우 모두 같은 기준 주소로 해석해 링크 하나의 형식 차이가
                // 페이지 전체의 드래그 선택을 중단시키지 않도록 합니다.
                // An empty href resolves to the document or <base> URL. Neither
                // is a link the user selected for copying or opening.
                const rawHref = link?.getAttribute?.('href');
                if (!rawHref?.trim()) return null;
                // Reading HTMLAnchorElement.href resolves the URL against the live base.
                const resolvedHref = link.href;
                const href = typeof resolvedHref === 'string' ? resolvedHref : rawHref;
                if (!href.trim()) return null;
                const nativeWebLink = link instanceof HTMLAnchorElement &&
                    (href.startsWith('https://') || href.startsWith('http://'));
                // Most anchors are outside the released rectangle. Test the
                // live geometry before parsing their URL. An exact duplicate
                // of an accepted native href needs neither operation.
                if (selectionRect && nativeWebLink &&
                    (selected.has(href) || !this.#hasVisibleLinkRect(link, selectionRect))) return null;

                let url;
                try {
                    // A native HTML anchor already serialized an absolute web
                    // URL. The base is unnecessary for this common case; SVG,
                    // unusual hrefs and relative inputs retain the original path.
                    url = nativeWebLink ? new URL(href) : new URL(href, link.baseURI || document.baseURI);
                    const urlHref = url.href;
                    const hashIndex = urlHref.indexOf('#');
                    if (hashIndex >= 0) {
                        const currentHref = window.location.href;
                        const currentHashIndex = currentHref.indexOf('#');
                        const documentHref = currentHashIndex < 0 ? currentHref : currentHref.slice(0, currentHashIndex);
                        if (urlHref.slice(0, hashIndex) === documentHref) {
                            if (urlHref === currentHref || !url.hash || /^#(?:top$|:~:text=)/i.test(url.hash)) return null;
                            // 문서 목차와 해시로 화면을 바꾸는 앱을 구분합니다.
                            if (!/^#!?\//.test(url.hash) && this.#hasDocumentAnchor(url.hash)) {
                                return null;
                            }
                        }
                    }
                } catch {
                    return null;
                }
                if (selectionRect) {
                    if ((url.protocol !== 'http:' && url.protocol !== 'https:') ||
                        url.username || url.password || !url.hostname ||
                        url.href.length > DragSelector.CONFIG.LIMITS.MAX_URL_LENGTH || selected.has(url.href)) return null;
                    if (!nativeWebLink && !this.#hasVisibleLinkRect(link, selectionRect)) return null;
                }
                return url;
            }

            #isLinkScanTaskUsable(task) {
                const viewport = task?.selectionViewport;
                return Boolean(task) && !task.cancelled && !task.error &&
                    task.body === document.body && Boolean(task.body?.isConnected) &&
                    task.href === window.location.href && document.visibilityState !== 'hidden' &&
                    document.hasFocus() && (!viewport || (
                        viewport.scrollX === window.scrollX && viewport.scrollY === window.scrollY &&
                        viewport.width === window.innerWidth && viewport.height === window.innerHeight
                    ));
            }

            async #yieldLinkScanTask(task) {
                await lunaToolsYieldScan();
                return this.#isLinkScanTaskUsable(task);
            }

            #startLinkScan(rootNode) {
                const task = {
                    cancelled: false,
                    error: null,
                    previewTruncated: false,
                    body: document.body,
                    href: window.location.href,
                    links: [],
                    promise: null
                };
                task.promise = this.#findAllLinksIncrementally(rootNode, task)
                    .catch(error => {
                        task.error = error;
                        if (this.#activeLinkScanTask === task) this.#resetState();
                        return task.links;
                    });
                return task;
            }

            async #findAllLinksIncrementally(rootNode, task) {
                const queue = [rootNode];
                let visitedElements = 0;
                let candidateLinks = 0;
                let sliceStartedAt = performance.now();
                let sliceElements = 0;
                const { MAX_SCAN_SLICE_MS, MAX_SCAN_SLICE_ELEMENTS } = DragSelector.CONFIG.TIMING;

                for (let index = 0; index < queue.length; index += 1) {
                    if (!this.#isLinkScanTaskUsable(task)) return task.links;
                    const node = queue[index];
                    queue[index] = null;
                    if (!node) continue;
                    // A live iterator keeps its place if the last visited element
                    // disappears between slices. It includes an element root.
                    const walker = document.createNodeIterator(node, NodeFilter.SHOW_ELEMENT);
                    let element = walker.nextNode();
                    while (element) {
                        // Non-links cannot contribute a URL. Check the live context
                        // at each candidate and after yielding, not for every span.
                        if (task.selectionViewport || task.cancelled || task.error) return task.links;
                        if (++visitedElements > DragSelector.CONFIG.LIMITS.MAX_SCAN_ELEMENTS) {
                            // 미리보기의 메모리·작업량은 제한하되, 큰 페이지라는
                            // 이유만으로 사용자가 선택한 작업을 취소하지 않습니다.
                            task.previewTruncated = true;
                            if (this.#isDragging && this.#activeLinkScanTask === task) this.#updateIndicatorText();
                            return task.links;
                        }
                        const shadowRoot = element.shadowRoot;
                        if (shadowRoot) queue.push(shadowRoot);
                        // A CSS type selector for a can only match a one-character local name.
                        // Preserve native matching for HTML/SVG/XML and unusual casing.
                        if (element.localName.length === 1 && element.matches('a[href]')) {
                            if (!this.#isLinkScanTaskUsable(task)) return task.links;
                            if (++candidateLinks > DragSelector.CONFIG.LIMITS.MAX_SCAN_LINKS) {
                                task.previewTruncated = true;
                                if (this.#isDragging && this.#activeLinkScanTask === task) this.#updateIndicatorText();
                                return task.links;
                            }
                            const url = this.#getLinkUrl(element);
                            if (url && (url.protocol === 'http:' || url.protocol === 'https:') && this.#hasVisibleLinkRect(element)) {
                                task.links.push(element);
                            }
                        }
                        element = walker.nextNode();
                        sliceElements += 1;
                        if (sliceElements >= MAX_SCAN_SLICE_ELEMENTS || performance.now() - sliceStartedAt >= MAX_SCAN_SLICE_MS) {
                            if (!(await this.#yieldLinkScanTask(task))) return task.links;
                            sliceElements = 0;
                            sliceStartedAt = performance.now();
                        }
                    }
                }
                return task.links;
            }

            async #rescanSelectedLinksIncrementally(selectionRect, task) {
                // Final hit testing uses the live document. Infinite scrolling can add or replace
                // visible anchors after the initial preview. Keep at most the action limit plus one.
                // The selected set already contains every accepted URL; a
                // second identical deduplication set provides no additional check.
                const selected = new Set();
                const queue = [task.body];
                const { MAX_SCAN_SLICE_MS, MAX_SCAN_SLICE_ELEMENTS } = DragSelector.CONFIG.TIMING;
                const { MAX_URLS_PER_ACTION } = DragSelector.CONFIG.LIMITS;
                let sliceStartedAt = performance.now();
                let sliceElements = 0;

                for (let index = 0; index < queue.length; index += 1) {
                    if (!this.#isLinkScanTaskUsable(task)) return null;
                    const node = queue[index];
                    queue[index] = null;
                    if (!node) continue;
                    const walker = document.createNodeIterator(node, NodeFilter.SHOW_ELEMENT);
                    let element = walker.nextNode();
                    while (element) {
                        if (task.cancelled || task.error) return null;
                        const shadowRoot = element.shadowRoot;
                        if (shadowRoot) queue.push(shadowRoot);
                        // A CSS type selector for a can only match a one-character local name.
                        // Preserve native matching for HTML/SVG/XML and unusual casing.
                        if (element.localName.length === 1 && element.matches('a[href]')) {
                            if (!this.#isLinkScanTaskUsable(task)) return null;
                            const url = this.#getLinkUrl(element, selectionRect, selected);
                            if (url) {
                                // Freeze the URL that actually passed hit testing.
                                // A yielded scan may outlive an href/DOM mutation.
                                // Re-reading element.href afterward can open a URL
                                // that never belonged to the selected rectangle.
                                selected.add(url.href);
                                if (selected.size > MAX_URLS_PER_ACTION) {
                                    task.rescanStoppedAtLimit = true;
                                    return selected;
                                }
                            }
                        }
                        element = walker.nextNode();
                        sliceElements += 1;
                        if (sliceElements >= MAX_SCAN_SLICE_ELEMENTS || performance.now() - sliceStartedAt >= MAX_SCAN_SLICE_MS) {
                            if (!(await this.#yieldLinkScanTask(task))) return null;
                            sliceElements = 0;
                            sliceStartedAt = performance.now();
                        }
                    }
                }
                return selected;
            }

            async #finalizeActionAfterLinkScan(task, selectionRect, modifier) {
                if (!task || !modifier) return;
                try {
                    await task.promise;
                    if (!this.#isLinkScanTaskUsable(task)) return;
                    const finalLinks = await this.#rescanSelectedLinksIncrementally(selectionRect, task);
                    if (finalLinks && this.#isLinkScanTaskUsable(task)) {
                        task.actionStarted = true;
                        await this.#performAction(finalLinks, modifier, {
                            limitCountIsMinimum: task.rescanStoppedAtLimit === true
                        });
                    }
                } catch (_) {
                } finally {
                    task.cancelled = true;
                    if (this.#pendingActionTask === task) {
                        this.#pendingActionTask = null;
                        if (!this.#isTrustedSequence) this.#detachViewportListeners();
                    }
                }
            }

            #createVisualElements() {
                this.#injectStyles();
                const C = DragSelector.CONFIG;
                const config = C.MODIFIERS[this.#modifier];
                this.#selectionBox = document.createElement('div');
                this.#selectionBox.setAttribute(C.ATTRIBUTES.OVERLAY_OWNER, 'selection');
                this.#actionIndicator = document.createElement('div');
                this.#actionIndicator.setAttribute(C.ATTRIBUTES.OVERLAY_OWNER, 'indicator');

                const emojiSpan = document.createElement('span');
                emojiSpan.textContent = config.emoji;
                const labelSpan = document.createElement('span');
                labelSpan.setAttribute(C.ATTRIBUTES.OVERLAY_OWNER, 'label');
                labelSpan.textContent = config.label;
                this.#indicatorLabel = labelSpan;

                // 페이지의 div/span CSS 때문에 투명한 입력 차단막이 되지 않게 합니다.
                // 자식 요소도 pointer-events를 재정의할 수 있으므로 각각 보호합니다.
                for (const element of [this.#selectionBox, this.#actionIndicator, emojiSpan, labelSpan]) {
                    element.style.setProperty('pointer-events', 'none', 'important');
                }
                this.#actionIndicator.append(emojiSpan, this.#indicatorLabel);
                document.body.append(this.#selectionBox, this.#actionIndicator);
            }

            #updateOnFrame() {
                this.#animationFrameId = null;
                if (!this.#isDragging) return;
                try {
                    // blur를 놓쳐도 실행 중인 기존 프레임에서 포커스 상실과
                    // DOM/UI 교체를 확인해 자동 스크롤이 계속되지 않게 합니다.
                    if (!this.#hasLiveDragContext()) { this.#resetState(); return; }
                    // 문서/iframe 밖에서는 마지막 좌표로 자동 스크롤하거나 하이라이트를
                    // 갱신하지 않습니다. 복귀 시 mouseover/pointermove가 새 좌표로 재개합니다.
                    if (this.#pointerOutsideDocument) return;
                    this.#handleAutoScroll();
                    try {
                        this.#updateLinkHighlights();
                    } catch (error) {
                        if (error !== DRAG_WORK_BUDGET_EXCEEDED) throw error;
                        // 링크가 많은 페이지에서 32ms 예산을 넘겨도 드래그 전체를
                        // 종료하지 않고 이번 프레임의 하이라이트 계산만 건너뜁니다.
                    }
                    this.#updateVisuals();
                    if (this.#isDragging) {
                        this.#animationFrameId = requestAnimationFrame(() => this.#updateOnFrame());
                    }
                } catch (_) {
                    // SPA DOM 교체나 페이지별 DOM 객체가 프레임 처리 중
                    // 실제 예외를 내면 전역 입력 잠금이 남지 않도록 복구합니다.
                    this.#resetState();
                    return;
                }
            }

            #handleAutoScroll() {
                const { clientY } = this.#lastMouseEvent;
                const C = DragSelector.CONFIG.BEHAVIOR;
                let scrollAmount = 0;
                if (clientY < C.AUTO_SCROLL_ZONE) scrollAmount = -C.AUTO_SCROLL_SPEED;
                else if (clientY > window.innerHeight - C.AUTO_SCROLL_ZONE) scrollAmount = C.AUTO_SCROLL_SPEED;
                if (scrollAmount !== 0) {
                    window.scrollBy(0, scrollAmount);
                }
            }

            #updateVisuals() {
                const { clientX, clientY } = this.#lastMouseEvent;
                const { left, right, top, bottom } = this.#getSelectionRect();
                const boxStyle = this.#selectionBox.style;
                const indicatorStyle = this.#actionIndicator.style;
                const boxLeft = `${left}px`, boxTop = `${top}px`;
                const boxWidth = `${right - left}px`, boxHeight = `${bottom - top}px`;
                const indicatorLeft = `${clientX}px`, indicatorTop = `${clientY}px`;
                // Read the current inline declarations, not a stale rectangle
                // cache: a page may change our overlay between animation frames.
                if (boxStyle.left !== boxLeft || boxStyle.getPropertyPriority('left')) boxStyle.left = boxLeft;
                if (boxStyle.top !== boxTop || boxStyle.getPropertyPriority('top')) boxStyle.top = boxTop;
                if (boxStyle.width !== boxWidth || boxStyle.getPropertyPriority('width')) boxStyle.width = boxWidth;
                if (boxStyle.height !== boxHeight || boxStyle.getPropertyPriority('height')) boxStyle.height = boxHeight;
                if (indicatorStyle.left !== indicatorLeft || indicatorStyle.getPropertyPriority('left')) indicatorStyle.left = indicatorLeft;
                if (indicatorStyle.top !== indicatorTop || indicatorStyle.getPropertyPriority('top')) indicatorStyle.top = indicatorTop;
            }

            #getSelectionRect() {
                const { clientX, clientY } = this.#lastMouseEvent;
                // The press belongs to a point in the document. Hit testing and
                // the fixed overlay both use its current viewport coordinates.
                const startX = this.#startPos.x - window.scrollX;
                const startY = this.#startPos.y - window.scrollY;
                return {
                    left: Math.min(startX, clientX),
                    right: Math.max(startX, clientX),
                    top: Math.min(startY, clientY),
                    bottom: Math.max(startY, clientY)
                };
            }
        
            #applyHighlightChanges(toAdd, toRemove) {
                const highlightAttribute = DragSelector.CONFIG.ATTRIBUTES.HIGHLIGHT_OWNER;
                if (toRemove) {
                    for (const link of toRemove) {
                        if (!this.#isDragging) return;
                        if (link.getAttribute(highlightAttribute) === 'true') link.removeAttribute(highlightAttribute);
                        this.#highlightedLinks.delete(link);
                    }
                }
                if (toAdd) {
                    for (const link of toAdd) {
                        if (!this.#isDragging) return;
                        // DOM 변경이 동기 포커스 이벤트를 일으켜도
                        // 해당 요소가 즉시 정리 대상에 포함되도록 먼저 기록합니다.
                        this.#highlightedLinks.set(link, this.#previewFrame);
                        link.setAttribute(highlightAttribute, 'true');
                    }
                }
            }
        
            #updateLinkHighlights() {
                const selectionRect = this.#getSelectionRect();
                // Measure every live rect, even on a stationary pointer. Mark
                // existing hits in place and allocate only for changes. An
                // interrupted frame never commits DOM edits or membership.
                const frame = ++this.#previewFrame;
                const highlighted = this.#highlightedLinks;
                const deadline = performance.now() + DragSelector.CONFIG.TIMING.MAX_SYNC_WORK_MS;
                let toRemove, toAdd;
                let retained = 0;
                for (const link of this.#allLinksOnPage) {
                    this.#checkWorkBudget(deadline);
                    if (!this.#hasVisibleLinkRect(link, selectionRect, deadline)) continue;
                    const seen = highlighted.get(link);
                    if (seen === undefined) {
                        // Live DOM movement between scan slices may repeat a link.
                        (toAdd ??= new Set()).add(link);
                    } else if (seen !== frame) {
                        highlighted.set(link, frame);
                        retained++;
                    }
                }
                this.#checkWorkBudget(deadline);
                if (retained !== highlighted.size) {
                    for (const link of highlighted.keys()) {
                        if (highlighted.get(link) !== frame) (toRemove ??= []).push(link);
                    }
                }

                if (toRemove || toAdd) {
                    this.#applyHighlightChanges(toAdd, toRemove);
                    if (this.#isDragging) this.#updateIndicatorText();
                }
            }

            #updateIndicatorText() {
                const config = DragSelector.CONFIG.MODIFIERS[this.#modifier];
                const count = this.#highlightedLinks.size;
                const maxUrls = DragSelector.CONFIG.LIMITS.MAX_URLS_PER_ACTION;
                if (this.#indicatorLabel) {
                    const text = count > maxUrls
                        ? `${count}개 선택됨 · 최대 ${maxUrls}개 ${config.label}`
                        : count > 0 ? `${count}개 ${config.label}` : config.label;
                    const label = text + (this.#activeLinkScanTask?.previewTruncated ? ' · 일부만 표시' : '');
                    // Swapping highlighted links without a count change must
                    // not recreate the label's text node or trigger observers.
                    if (this.#indicatorLabel.textContent !== label) this.#indicatorLabel.textContent = label;
                }
            }

            #normalizeActionUrls(links) {
                const urls = [];
                const seenUrls = new Set();
                const stats = { invalid: 0, duplicate: 0, overLimit: 0 };
                const { MAX_URLS_PER_ACTION, MAX_URL_LENGTH } = DragSelector.CONFIG.LIMITS;

                for (const selectedUrl of links) {
                    let parsed;
                    try { parsed = new URL(selectedUrl); } catch (_) { parsed = null; }
                    if (!parsed) {
                        stats.invalid += 1;
                        continue;
                    }

                    try {
                        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || !parsed.hostname) {
                            stats.invalid += 1;
                            continue;
                        }

                        const normalizedUrl = parsed.href;
                        if (normalizedUrl.length > MAX_URL_LENGTH) {
                            stats.invalid += 1;
                            continue;
                        }

                        if (seenUrls.has(normalizedUrl)) {
                            stats.duplicate += 1;
                            continue;
                        }

                        if (urls.length >= MAX_URLS_PER_ACTION) {
                            stats.overLimit += 1;
                            continue;
                        }

                        seenUrls.add(normalizedUrl);
                        urls.push(normalizedUrl);
                    } catch (_) {
                        stats.invalid += 1;
                    }
                }

                return { urls, ...stats };
            }

            async #copyTextToClipboard(text) {
                return lunaToolsWriteTextToClipboard(text);
            }

            #sendOpenTabsMessage(urls) {
                try {
                    chrome.runtime.sendMessage({ action: 'openTabsInNewTab', urls }, (response) => {
                        if (chrome.runtime.lastError) {
                            console.warn('LunaTools: 탭 열기 메시지 전송 실패', chrome.runtime.lastError.message);
                            return;
                        }

                        if (!response) return;

                        const failed = Number(response.failed || 0);
                        const safetySkipped = Number(response.invalid || 0) + Number(response.overLimit || 0);
                        if (failed > 0 || safetySkipped > 0) {
                            console.warn(`LunaTools: 탭 열기 결과 - 실패 ${failed}개, 안전 제한 제외 ${safetySkipped}개.`);
                        }
                    });
                } catch (error) {
                    console.warn('LunaTools: 탭 열기 메시지 전송 실패', error);
                }
            }

            #abortDelayedOpen() {
                if (!this.#activeDelayedOpenController) return;
                this.#activeDelayedOpenController.abort();
                this.#activeDelayedOpenController = null;
            }

            #sleep(ms, signal) {
                return new Promise(resolve => {
                    if (signal?.aborted) {
                        resolve(false);
                        return;
                    }

                    let timeoutId = null;
                    const cleanup = () => {
                        if (timeoutId !== null) clearTimeout(timeoutId);
                        signal?.removeEventListener('abort', onAbort);
                    };
                    const onAbort = () => {
                        cleanup();
                        resolve(false);
                    };

                    timeoutId = setTimeout(() => {
                        cleanup();
                        resolve(true);
                    }, ms);
                    signal?.addEventListener('abort', onAbort, { once: true });
                });
            }

            async #performAction(links, modifier = this.#modifier, { limitCountIsMinimum = false } = {}) {
                if (links.size === 0 || !modifier) return;
                const { urls, invalid, overLimit } = this.#normalizeActionUrls(links);
                const safetySkipped = invalid + overLimit;

                // 같은 URL을 가리키는 여러 링크 요소는 흔한 페이지 구조이므로 조용히 중복 제거합니다.
                if (safetySkipped > 0) {
                    const skippedCountText = limitCountIsMinimum ? `${safetySkipped}개 이상을` : `${safetySkipped}개를`;
                    console.warn(`LunaTools: 선택한 링크 중 ${skippedCountText} 안전 제한으로 제외했습니다.`);
                }
                if (urls.length === 0) return;

                if (modifier === 'ctrl') {
                    const copied = await this.#copyTextToClipboard(urls.join('\n'));
                    if (!copied) console.warn('LunaTools: 클립보드 복사 실패');
                } else if (modifier === 'shift') {
                    this.#sendOpenTabsMessage(urls);
                } else if (modifier === 'alt') {
                    this.#abortDelayedOpen();
                    const controller = new AbortController();
                    this.#activeDelayedOpenController = controller;
                    const sourceHref = window.location.href;
                    const sourceBody = document.body;

                    try {
                        for (let index = 0; index < urls.length; index += 1) {
                            // SPA navigation can replace the source page without
                            // firing pagehide, blur, or visibilitychange.
                            if (controller.signal.aborted || window.location.href !== sourceHref ||
                                document.body !== sourceBody || !this.#isDocumentActive()) break;
                            this.#sendOpenTabsMessage([urls[index]]);

                            if (index < urls.length - 1) {
                                const completed = await this.#sleep(
                                    DragSelector.CONFIG.TIMING.DELAY_OPEN_INTERVAL_MS,
                                    controller.signal
                                );
                                if (!completed) break;
                            }
                        }
                    } finally {
                        if (this.#activeDelayedOpenController === controller) {
                            this.#activeDelayedOpenController = null;
                        }
                    }
                }
            }

            #resetState(preservedLinkScanTask = null) {
                const frameId = this.#animationFrameId;
                const releaseTimer = this.#pointerReleaseTimer;
                const watchdogTimer = this.#gestureWatchdogTimer;
                const outsideDocumentTimer = this.#outsideDocumentTimer;
                const activeLinkScanTask = this.#activeLinkScanTask;
                const pendingActionTask = this.#pendingActionTask;
                const highlightedLinks = this.#highlightedLinks;
                const overlays = [this.#selectionBox, this.#actionIndicator];
                // DOM 조작보다 먼저 입력 상태를 해제합니다. 정리 중 예외나
                // 동기 이벤트 재진입 때문에 이전 캡처 상태가 남지 않게 합니다.
                this.#isDragging = false;
                this.#selectionBox = null;
                this.#actionIndicator = null;
                this.#modifier = null;
                this.#highlightedLinks = new Map();
                this.#previewFrame = 0;
                // The fulfilled preview promise also points at this array. Final
                // selection rescans the live document, so release the anchors now,
                // even if a delayed open will remain pending for several minutes.
                if (activeLinkScanTask) activeLinkScanTask.links.length = 0;
                this.#allLinksOnPage = [];
                this.#animationFrameId = null;
                this.#lastMouseEvent = null;
                this.#indicatorLabel = null;
                this.#isTrustedSequence = false;
                this.#dragBody = null;
                this.#mouseDownEvent = null;
                this.#pointerReleaseTimer = null;
                this.#gestureWatchdogTimer = null;
                this.#outsideDocumentTimer = null;
                this.#pointerOutsideDocument = false;
                this.#gestureStartedAt = 0;
                this.#activeLinkScanTask = null;
                // A normal mouseup releases pointer state, but its unfinished scan
                // must remain reachable by Escape, new input, lifecycle cleanup and
                // destroy(). Otherwise the released selection can execute later.
                this.#pendingActionTask = preservedLinkScanTask;
                this.#detachGestureListeners();
                if (!preservedLinkScanTask) this.#detachViewportListeners();
                if (activeLinkScanTask && activeLinkScanTask !== preservedLinkScanTask) {
                    activeLinkScanTask.cancelled = true;
                }
                if (pendingActionTask && pendingActionTask !== preservedLinkScanTask) {
                    pendingActionTask.cancelled = true;
                }

                const safely = action => { try { action(); } catch (_) {} };
                const C = DragSelector.CONFIG;
                if (frameId !== null) safely(() => cancelAnimationFrame(frameId));
                if (releaseTimer !== null) safely(() => clearTimeout(releaseTimer));
                if (watchdogTimer !== null) safely(() => clearTimeout(watchdogTimer));
                if (outsideDocumentTimer !== null) safely(() => clearTimeout(outsideDocumentTimer));
                highlightedLinks.forEach((_, link) => safely(() => {
                    if (link.getAttribute(C.ATTRIBUTES.HIGHLIGHT_OWNER) === 'true') {
                        link.removeAttribute(C.ATTRIBUTES.HIGHLIGHT_OWNER);
                    }
                }));
                for (const overlay of overlays) {
                    if (!overlay) continue;
                    safely(() => overlay.classList.add(C.CSS_CLASSES.FADE_OUT));
                    setTimeout(() => safely(() => overlay.remove()), C.TIMING.FADE_OUT_DURATION_MS);
                }
            }
        
            #hasStaleInteractionState() {
                return this.#isTrustedSequence || this.#isDragging || Boolean(this.#modifier);
            }

            #handlePointerDown(e) {
                if (!e.isTrusted || e.button !== 0) return;
                if (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;

                // 새 primary pointerdown은 이전 포인터 시퀀스와 동시에 존재할 수
                // 없습니다. 페이지가 compatibility mousedown을 억제하는 경우에도
                // textarea의 포커스 기본 동작 전에 잠금 상태를 복구합니다.
                // passive 리스너이므로 사이트의 pointerdown 기본 동작/전파에는
                // 전혀 개입하지 않습니다.
                if (this.#hasStaleInteractionState() || this.#pendingActionTask) this.#resetState();
            }

            #handlePointerCapture(e) {
                if (!e.isTrusted) return;
                // 사이트가 포인터 캡처를 시작하거나 잃은 슬라이더·드래그 UI에는
                // 개입하지 않습니다. 사이트의 캡처/이벤트는 그대로 두고
                // 확장 상태만 해제합니다.
                if (this.#hasStaleInteractionState()) this.#resetState();
            }

            #handlePointerMove(e) {
                if (!e.isTrusted || !this.#hasStaleInteractionState()) return;
                if (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;

                let resumedFromOutside = false;
                if (this.#pointerOutsideDocument) {
                    resumedFromOutside = true;
                    this.#pointerOutsideDocument = false;
                    if (this.#outsideDocumentTimer !== null) {
                        clearTimeout(this.#outsideDocumentTimer);
                        this.#outsideDocumentTimer = null;
                    }
                }

                // Chromium/사이트가 compatibility mousemove를 전달하지 못하는
                // 경로에서도 실제 왼쪽 버튼이 풀렸거나 보조키가 사라졌으면
                // 확장 상태만 즉시 해제합니다. 이 리스너는 passive입니다.
                if ((e.buttons & 1) === 0 || !this.#hasOriginalModifier(e) || !this.#hasLiveDragContext()) {
                    this.#resetState();
                    return;
                }
                if (resumedFromOutside && this.#isDragging && this.#animationFrameId === null) {
                    this.#lastMouseEvent = e;
                    this.#updateOnFrame();
                }
            }

            #handleMouseOut(e) {
                if (!e.isTrusted || !this.#hasStaleInteractionState()) return;

                const relatedTarget = e.relatedTarget;
                const crossedDocumentBoundary = relatedTarget === null || relatedTarget instanceof HTMLIFrameElement;
                if (!crossedDocumentBoundary) return;

                this.#pointerOutsideDocument = true;
                if (this.#animationFrameId !== null) {
                    cancelAnimationFrame(this.#animationFrameId);
                    this.#animationFrameId = null;
                }

                if (this.#outsideDocumentTimer !== null) clearTimeout(this.#outsideDocumentTimer);
                const startEvent = this.#mouseDownEvent;
                this.#outsideDocumentTimer = setTimeout(() => {
                    this.#outsideDocumentTimer = null;
                    if (this.#pointerOutsideDocument && this.#mouseDownEvent === startEvent && this.#hasStaleInteractionState()) {
                        this.#resetState();
                    }
                }, DragSelector.CONFIG.TIMING.OUTSIDE_DOCUMENT_RELEASE_MS);
            }

            #handleMouseOver(e) {
                if (!e.isTrusted || !this.#pointerOutsideDocument) return;

                this.#pointerOutsideDocument = false;
                if (this.#outsideDocumentTimer !== null) {
                    clearTimeout(this.#outsideDocumentTimer);
                    this.#outsideDocumentTimer = null;
                }

                if (!this.#hasStaleInteractionState()) return;
                if ((e.buttons & 1) === 0 || !this.#hasOriginalModifier(e) || !this.#hasLiveDragContext()) {
                    this.#resetState();
                    return;
                }

                this.#lastMouseEvent = e;
                if (this.#isDragging && this.#animationFrameId === null) this.#updateOnFrame();
            }

            #handleMouseDown(e) {
                if (!e.isTrusted) return;

                // 새 마우스 버튼 입력은 이전 드래그 시퀀스와 동시에 성립할 수 없다.
                // 페이지 밖에서 mouseup/keyup이 유실된 경우 남아 있던 상태를 먼저 정리한다.
                if (this.#hasStaleInteractionState() || this.#pendingActionTask) {
                    this.#resetState();
                }
                if (e.button !== 0 || e.buttons !== 1) return;
            
                const modifier = this.#getModifier(e);
                if (!modifier || e.defaultPrevented || !document.body || !this.#isDocumentActive()) return;
            
                // Shadow DOM 밖에서는 event.target이 입력란 대신 호스트로 바뀝니다.
                // 공개된 이벤트 경로의 실제 시작 요소를 사용해 입력 영역을 보호합니다.
                if (this.#isEditableEvent(e)) return;

                this.#pointerOutsideDocument = false;
                if (this.#outsideDocumentTimer !== null) {
                    clearTimeout(this.#outsideDocumentTimer);
                    this.#outsideDocumentTimer = null;
                }
                this.#abortDelayedOpen();
                this.#modifier = modifier;
                this.#isTrustedSequence = true;
                this.#attachGestureListeners();
                this.#dragBody = document.body;
                // 문서 캡처 이후 사이트의 mousedown 핸들러가 preventDefault()한
                // 경우도 다음 이동에서 확인할 수 있도록 시작 이벤트를 보관합니다.
                this.#mouseDownEvent = e;
                this.#gestureStartedAt = Date.now();
                this.#armGestureWatchdog();
                this.#startPos = { x: e.clientX + window.scrollX, y: e.clientY + window.scrollY };
                this.#lastMouseEvent = e;
            }

            #handleMouseMove(e) {
                if (!e.isTrusted || !this.#isTrustedSequence) return;
                if (!this.#modifier) return;
                if (e.buttons !== 1 || !this.#hasOriginalModifier(e) || !this.#hasLiveDragContext()) {
                    this.#resetState();
                    return;
                }

                this.#lastMouseEvent = e;
                if (this.#isDragging) {
                    e.preventDefault();
                    return;
                }
            
                const dragDistance = Math.hypot(e.clientX - this.#mouseDownEvent.clientX, e.clientY - this.#mouseDownEvent.clientY);
                if (dragDistance > DragSelector.CONFIG.BEHAVIOR.MIN_DRAG_DISTANCE) {
                    try {
                        // 링크가 많은 페이지에서도 한 이벤트 턴을 32ms 이상 점유하거나
                        // 작업 예산 초과로 드래그 전체를 취소하지 않도록 링크 수집을 작은
                        // task 조각으로 나눕니다. 수집된 링크는 다음 프레임부터 즉시 사용합니다.
                        this.#createVisualElements();
                        this.#isDragging = true;
                        this.#activeLinkScanTask = this.#startLinkScan(document.body);
                        this.#allLinksOnPage = this.#activeLinkScanTask.links;
                        if (!this.#isDragging) return;
                        // 페이지 body 전체에 user-select/cursor 잠금을 남기지 않습니다.
                        // 해당 mousemove의 기본 동작만 막아 확장 제스처 중 텍스트 선택을 억제합니다.
                        e.preventDefault();

                        if (!this.#animationFrameId) { this.#updateOnFrame(); }
                    } catch (_) {
                        // 링크 탐색·시각 요소 생성 중 예외가 발생해도
                        // 확장 드래그 상태와 임시 시각 요소를 즉시 해제합니다.
                        this.#resetState();
                    }
                }
            }

            #handlePointerUp(e) {
                if (!e.isTrusted || e.button !== 0 || !this.#isTrustedSequence) return;
                if (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
                const startEvent = this.#mouseDownEvent;
                if (this.#pointerReleaseTimer !== null) clearTimeout(this.#pointerReleaseTimer);
                // 호환 mouseup이 먼저 정상 처리될 기회를 준 뒤, 사이트가 mouseup의
                // 전파를 막아 해제만 유실된 경우 잠금/자동 스크롤을 복구합니다.
                this.#pointerReleaseTimer = setTimeout(() => {
                    this.#pointerReleaseTimer = null;
                    if (this.#mouseDownEvent === startEvent) this.#resetState();
                }, 0);
            }

            #handleMouseUp(e) {
                if (!e.isTrusted || !this.#isTrustedSequence) return;
                if (e.button !== 0) return;
                if (!this.#hasOriginalModifier(e) || !this.#hasLiveDragContext()) {
                    this.#resetState();
                    return;
                }

                // mousedown을 받은 사이트가 자체 드래그/스크롤 잠금을 해제할 수
                // 있도록 짝이 되는 mouseup의 기본 동작과 전파를 막지 않습니다.
                const modifier = this.#modifier;
                const linkScanTask = this.#activeLinkScanTask;
                let finalSelectionRect = null;
                try {
                    if (this.#isDragging) {
                        // mousemove 이후 다음 프레임 전에 놓아도 실제 해제 좌표를 사용합니다.
                        this.#lastMouseEvent = e;
                        finalSelectionRect = this.#getSelectionRect();
                        if (linkScanTask) {
                            // getClientRects() uses viewport coordinates. A later
                            // scroll/resize must not reuse this released rectangle
                            // against links that have moved into a different place.
                            linkScanTask.selectionViewport = {
                                scrollX: window.scrollX, scrollY: window.scrollY,
                                width: window.innerWidth, height: window.innerHeight
                            };
                        }
                    }
                } catch (_) {
                    finalSelectionRect = null;
                } finally {
                    // 정상 mouseup에서는 스캔 작업을 보존해 해제 시점의 선택 영역을
                    // 현재 문서에서 다시 판정합니다. blur/visibility/새 입력으로 정리되는
                    // 경로는 기존처럼 task를 취소합니다.
                    this.#resetState(finalSelectionRect ? linkScanTask : null);
                }
                if (finalSelectionRect && linkScanTask) {
                    void this.#finalizeActionAfterLinkScan(linkScanTask, finalSelectionRect, modifier);
                }
            }

            #handleKeyDown(e) {
                // After a completed drag, ordinary typing has nothing to cancel.
                if (!this.#pendingActionTask && !this.#activeDelayedOpenController && !this.#hasStaleInteractionState()) return;
                if (!e.isTrusted || e.key !== 'Escape') return;

                // 실제 링크 선택 드래그를 취소하는 Esc만 확장이 소비합니다.
                // 지연 열기만 진행 중인 경우에는 작업은 중단하되 페이지의 Esc
                // 기본 동작(모달/검색 오버레이 닫기 등)은 그대로 허용합니다.
                if (this.#isDragging) e.preventDefault();

                if (this.#hasStaleInteractionState() || this.#pendingActionTask) this.#resetState();
                this.#abortDelayedOpen();
            }

            #handleKeyUp(e) {
                if (!e.isTrusted) return;
                // 시작 보조키가 풀렸는데 다른 보조키가 눌려 있다는 이유로 이전
                // 드래그를 계속 유지하면 사이트의 다음 mousemove 기본 동작을
                // 잘못 막고, 처음 보조키의 동작까지 실행할 수 있습니다.
                if (this.#modifier && !this.#hasOriginalModifier(e)) {
                    this.#resetState();
                }
            }

            #handleInteractionAbort() {
                this.#abortDelayedOpen();
                if (this.#hasStaleInteractionState() || this.#pendingActionTask) {
                    this.#resetState();
                }
            }

            #handleFocusChange(e) {
                if (!e.isTrusted || e.target !== window) return;
                // Window focus/blur는 캡처 없이 등록해 페이지 내부 요소의 focus/blur
                // 수명주기에는 아예 참여하지 않습니다. 실제 브라우저 창 전환만
                // 상호작용 경계로 취급합니다.
                this.#handleInteractionAbort();
            }

            #handleEditableFocus(e) {
                if (!e.isTrusted || (!this.#hasStaleInteractionState() && !this.#pendingActionTask) || !this.#isEditableEvent(e)) return;
                // 입력 요소가 키보드/스크립트로 포커스를 얻은 경우에도 오래된
                // 드래그 상태는 버려야 합니다. 단, focus 이벤트 처리 도중 DOM을
                // 바꾸지 않고 현재 focus 작업이 완전히 끝난 다음 microtask에서
                // 정리하여 브라우저의 포커스 수명주기와 재진입하지 않게 합니다.
                queueMicrotask(() => {
                    if (this.#hasStaleInteractionState() || this.#pendingActionTask) this.#resetState();
                });
            }

            #handleViewportChange(event) {
                // Capture also sees scrolling inside ordinary page containers.
                // Only unfinished hit testing is cancelled: scrolling during a
                // live drag or an already-confirmed delayed-open queue stays valid.
                const task = this.#pendingActionTask;
                if (!task || task.actionStarted) return;
                // Auto-scroll can change scrollY before mouseup and dispatch its
                // scroll event afterward. The released rectangle already uses
                // those coordinates. Nested scrolls still invalidate hit testing.
                if (event?.type === 'scroll' && (event.target === document || event.target === window) &&
                    this.#isLinkScanTaskUsable(task)) return;
                this.#resetState();
            }

            #handleWheel(e) {
                if (!e.isTrusted) return;
                this.#handleViewportChange();
                if (!this.#isTrustedSequence) return;
                if ((e.buttons & 1) === 0 || !this.#hasOriginalModifier(e) || !this.#hasLiveDragContext()) {
                    this.#resetState();
                }
                // passive 리스너이므로 일반 스크롤의 기본 동작을 막지 않습니다.
            }

            #handleVisibilityChange() {
                // hidden 뿐 아니라 visible 복귀도 이전 창의 포인터 상태를
                // 이어받지 않도록 항상 새 상호작용 경계로 처리합니다.
                this.#handleInteractionAbort();
            }
        }
        return DragSelector;
    }

    const getCurrentHostname = () => {
        try {
            return window.location.hostname;
        } catch {
            return '';
        }
    };

    const isDragDisabledForCurrentSite = (disabledDragSites) => {
        const disabledSites = Array.isArray(disabledDragSites) ? disabledDragSites : [];
        if (!disabledSites.length) return false;
        const currentHostname = normalizeHostname(getCurrentHostname());
        return disabledSites.some(site => matchesHostnameRule(currentHostname, site));
    };

    // Preserve the original idle listener targets, order and capture/passive
    // flags. One shared callback replaces per-page bound methods and the entire
    // drag state until the first trusted modified primary press. Registering
    // lifecycle hooks only after that press would change their event ordering.
    const idleCapture = { capture: true, passive: false };
    const idlePassiveCapture = { capture: true, passive: true };
    let idleListenersInstalled = false;
    let dragSelectorInstance;
    const dispatchIdleEvent = event => {
        if (!dragSelectorInstance) {
            if (event.type !== 'mousedown' || !event.isTrusted || event.button !== 0 ||
                event.buttons !== 1 || event.defaultPrevented ||
                !(event.altKey || event.ctrlKey || event.shiftKey) || !document.body) return;
            dragSelectorClass ??= createDragSelectorClass();
            dragSelectorInstance = new dragSelectorClass();
            window.dragSelectorInstance = dragSelectorInstance;
        }
        dragSelectorInstance.handleIdleEvent(event);
    };
    const changeIdleListeners = method => {
        document[method]('pointerdown', dispatchIdleEvent, idlePassiveCapture);
        document[method]('mousedown', dispatchIdleEvent, idleCapture);
        document[method]('keydown', dispatchIdleEvent, idleCapture);
        document[method]('keyup', dispatchIdleEvent, idleCapture);
        window[method]('blur', dispatchIdleEvent);
        window[method]('focus', dispatchIdleEvent);
        document[method]('focusin', dispatchIdleEvent);
        window[method]('pagehide', dispatchIdleEvent, true);
        window[method]('pageshow', dispatchIdleEvent, true);
        document[method]('freeze', dispatchIdleEvent, true);
        document[method]('resume', dispatchIdleEvent, true);
        window[method]('pointercancel', dispatchIdleEvent, true);
        window[method]('gotpointercapture', dispatchIdleEvent, idlePassiveCapture);
        window[method]('lostpointercapture', dispatchIdleEvent, idlePassiveCapture);
        window[method]('dragstart', dispatchIdleEvent, true);
        window[method]('dragend', dispatchIdleEvent, true);
        document[method]('visibilitychange', dispatchIdleEvent, true);
    };
    const initializeDragSelector = () => {
        if (idleListenersInstalled) return;
        changeIdleListeners('addEventListener');
        idleListenersInstalled = true;
    };
    const destroyDragSelector = () => {
        if (idleListenersInstalled) {
            changeIdleListeners('removeEventListener');
            idleListenersInstalled = false;
        }
        if (!dragSelectorInstance) return;
        dragSelectorInstance.destroy();
        dragSelectorInstance = undefined;
        delete window.dragSelectorInstance;
    };

    const syncDragSelectorState = (disabledDragSites) => {
        if (isDragDisabledForCurrentSite(disabledDragSites)) {
            destroyDragSelector();
        } else {
            initializeDragSelector();
        }
    };

    const DRAG_SETTINGS_RETRY_INITIAL_MS = 1000;
    const DRAG_SETTINGS_RETRY_MAX_MS = 30000;
    let dragSettingsGeneration = 0;
    let dragSettingsRetryTimer = null;
    const clearDragSettingsRetry = () => {
        if (dragSettingsRetryTimer === null) return;
        clearTimeout(dragSettingsRetryTimer);
        dragSettingsRetryTimer = null;
    };

    const loadAndSyncDragSelectorState = async (retryDelay = DRAG_SETTINGS_RETRY_INITIAL_MS) => {
        clearDragSettingsRetry();
        const generation = ++dragSettingsGeneration;

        try {
            const { disabledDragSites } = await chrome.storage.sync.get({ disabledDragSites: [] });
            if (generation === dragSettingsGeneration) {
                syncDragSelectorState(disabledDragSites);
            }
        } catch {
            if (generation !== dragSettingsGeneration) return;
            destroyDragSelector();
            if (!chrome.runtime?.id) return;

            // Keep the site's own drag handling while settings are unavailable.
            // A newer storage event cancels this retry through the generation check.
            dragSettingsRetryTimer = setTimeout(() => {
                dragSettingsRetryTimer = null;
                if (generation === dragSettingsGeneration && chrome.runtime?.id) {
                    void loadAndSyncDragSelectorState(Math.min(retryDelay * 2, DRAG_SETTINGS_RETRY_MAX_MS));
                }
            }, retryDelay);
        }
    };

    void loadAndSyncDragSelectorState();

    try {
        lunaToolsOnSyncChange(changes => {
            if (!changes.disabledDragSites) return;

            // 초기 storage.get보다 최신인 설정 변경이 도착했다면, 늦게 도착한 초기 콜백이
            // 새 설정을 덮어쓰며 드래그 훅을 재활성화하지 못하도록 세대를 무효화합니다.
            ++dragSettingsGeneration;
            clearDragSettingsRetry();
            syncDragSelectorState(changes.disabledDragSites.newValue);
        });
    } catch {}
})();
