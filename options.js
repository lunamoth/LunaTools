// LunaTools 는 여러 창/탭에서 옵션 페이지를 열고 동시에 작업을 진행하는 것 자체를 지원하지 않고, 가정하지도 않습니다.

document.addEventListener('DOMContentLoaded', () => {
    'use strict';

    // --- DOM Elements ---
    const lockedSitesTextarea = document.getElementById('lockedSites');
    const blockedSitesTextarea = document.getElementById('blockedSites');
    const disabledDragSitesTextarea = document.getElementById('disabledDragSites');
    const saveButton = document.getElementById('save');
    const statusDiv = document.getElementById('status');
    const backupButton = document.getElementById('backupButton');
    const restoreButton = document.getElementById('restoreButton');
    const restoreFileInput = document.getElementById('restoreFileInput');
    
    // Tab Elements
    const tabButtons = document.querySelectorAll('.tab-btn');
    const tabContents = document.querySelectorAll('.tab-content');

    // Only the glass pseudo-element reads the pointer coordinates.
    const elementsWithHighlight = document.querySelectorAll('.liquid-glass');

    // --- Storage Keys ---
    const STORAGE_KEYS = {
        // Sync storage
        LOCKED: 'lockedSites',
        BLOCKED: 'blockedSites',
        DISABLED_DRAG: 'disabledDragSites',
        // Local storage
        MULTI_URL_OPTIONS: 'multiOpenUrlOptions',
        SAVED_URL_LISTS: 'savedUrlLists',
        SESSIONS: 'sessions'
    };
    const SYNC_KEYS = [STORAGE_KEYS.LOCKED, STORAGE_KEYS.BLOCKED, STORAGE_KEYS.DISABLED_DRAG];
    const LOCAL_KEYS = [STORAGE_KEYS.MULTI_URL_OPTIONS, STORAGE_KEYS.SAVED_URL_LISTS, STORAGE_KEYS.SESSIONS];
    const LOCAL_DATA_STORAGE_LOCK = 'lunatools-local-data-storage';
    const SESSION_RESTORE_PENDING_KEY = 'lunatools-session-restore-pending'; // legacy session marker
    const LOCAL_RESTORE_PENDING_KEY = 'lunatools-local-restore-pending'; // legacy local marker
    const LOCAL_RESTORE_SETTLED_MESSAGE = 'lunaToolsLocalRestoreSettled';
    const isRestoreJournalMarker = (value) => Boolean(value) && !Array.isArray(value) &&
        typeof value.journalId === 'string' && value.journalId.length > 0;

    const readPendingLocalRestoreKeys = async ({ includeLegacySession = true } = {}) => {
        const stored = await chrome.storage.local.get(LOCAL_RESTORE_PENDING_KEY);
        const value = await accessRestoreJournal(undefined, 'pending') ?? stored[LOCAL_RESTORE_PENDING_KEY];
        // An unexpected marker is not evidence of a completed transaction.
        const recordedKeys = isRestoreJournalMarker(value) ? value.keys : value;
        let keys = value === undefined ? [] : Array.isArray(recordedKeys) &&
            recordedKeys.every(key => LOCAL_KEYS.includes(key)) ? recordedKeys : LOCAL_KEYS;
        if (includeLegacySession) {
            const legacy = await chrome.storage.session.get(SESSION_RESTORE_PENDING_KEY);
            if (legacy[SESSION_RESTORE_PENDING_KEY]) keys = [...keys, STORAGE_KEYS.SESSIONS];
        }
        return [...new Set(keys)];
    };

    const runWithLocalDataStorageLock = async (operation, { requireLock = false } = {}) => {
        const lockManager = globalThis.navigator?.locks;
        if (!lockManager || typeof lockManager.request !== 'function') {
            if (requireLock) throw new Error('데이터 보호 잠금을 사용할 수 없어 작업을 중단했습니다.');
            return operation();
        }

        let operationStarted = false;
        try {
            return await lockManager.request(
                LOCAL_DATA_STORAGE_LOCK,
                { mode: 'exclusive' },
                () => {
                    operationStarted = true;
                    return operation();
                }
            );
        } catch (error) {
            // 일부 제한된 문맥에서 잠금 획득 자체가 거부되더라도 기존 저장 기능은 유지한다.
            // 콜백이 시작된 뒤의 오류는 작업 오류이므로 절대 재실행하지 않는다.
            if (operationStarted) throw error;
            if (requireLock) throw new Error('데이터 보호 잠금을 얻지 못해 작업을 중단했습니다.');
            return operation();
        }
    };
    
    const STATUS_VISIBLE_DURATION = 3000;
    const MAX_RESTORE_FILE_SIZE = 32 * 1024 * 1024;
    const BACKUP_FORMAT_VERSION = 2;
    const BACKUP_SNAPSHOT_MODE = 'known-keys-full';
    const MAX_SESSION_URL_LENGTH = 2048;
    const MAX_SESSION_ID_LENGTH = 256;
    const MAX_LIST_NAME_LENGTH = 200;
    const MAX_MULTI_URL_INTERVAL_SECONDS = Math.floor(0x7FFFFFFF / 1000);
    const MAX_BACKUP_SESSION_COUNT = 250000;
    const MAX_BACKUP_TABS_PER_SESSION = 300;
    const MAX_BACKUP_WINDOWS_PER_SESSION = 100;
    const MAX_BACKUP_TOTAL_SESSION_TABS = 550000;
    const SUPPORTED_TAB_GROUP_COLORS = new Set(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']);
    const RESERVED_OBJECT_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
    const HOSTNAME_REGEX = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
    const IPV4_HOSTNAME_REGEX = /^(?:\d{1,3}\.){3}\d{1,3}$/;
    const IPV6_HOSTNAME_REGEX = /^\[[0-9a-f:.]+\]$/i;
    const CONTROL_CHARACTER_REGEX = /[\u0000-\u001F\u007F]/u;
    const SESSION_URL_CONTROL_CHARACTER_REGEX = CONTROL_CHARACTER_REGEX;
    let statusHideTimer = null;
    let dataOperationInProgress = false;
    let loadedSiteSettings = null;
    const siteFields = {
        [STORAGE_KEYS.LOCKED]: lockedSitesTextarea,
        [STORAGE_KEYS.BLOCKED]: blockedSitesTextarea,
        [STORAGE_KEYS.DISABLED_DRAG]: disabledDragSitesTextarea
    };

    // --- Helper Functions ---

    const createDownloadInterruptedError = (reason) => new Error(
        reason
            ? `다운로드가 중단되었습니다. (${reason})`
            : '다운로드가 완료되기 전에 중단되었습니다.'
    );

    const createDownloadErasedError = () => new Error(
        '다운로드가 완료되기 전에 다운로드 기록이 삭제되었습니다.'
    );

    const downloadAndWaitForCompletion = (options) => new Promise((resolve, reject) => {
        let downloadId = null;
        let settled = false;
        // The API may deliver changes before it returns our download ID.
        // Buffer only those early events, then retain one reason for our ID.
        let earlyEvents = null;
        let interruptionReason = '';
        const earlyEvent = id => {
            earlyEvents ??= new Map();
            let entry = earlyEvents.get(id);
            if (!entry) {
                entry = { reason: '', terminal: null, erased: false };
                earlyEvents.set(id, entry);
            }
            return entry;
        };

        const cleanup = () => {
            try {
                chrome.downloads.onChanged.removeListener(handleDownloadChanged);
            } catch (_) {
            }
            try {
                chrome.downloads.onErased.removeListener(handleDownloadErased);
            } catch (_) {
            }
            earlyEvents = null;
            interruptionReason = '';
        };

        const settle = (handler, value) => {
            if (settled) return;
            settled = true;
            cleanup();
            handler(value);
        };

        const handleTerminalState = ({ state, reason = '' }) => {
            if (state === 'complete') {
                settle(resolve);
            } else if (state === 'interrupted') {
                settle(reject, createDownloadInterruptedError(reason));
            }
        };

        function handleDownloadChanged(delta) {
            if (settled || !Number.isInteger(delta?.id) ||
                (downloadId !== null && delta.id !== downloadId)) return;
            const state = delta.state?.current;
            const terminal = state === 'complete' || state === 'interrupted';
            const reason = delta.error?.current;
            if (!reason && !terminal) return;
            if (downloadId === null) {
                const entry = earlyEvent(delta.id);
                if (reason) entry.reason = String(reason);
                if (terminal) entry.terminal = { state, reason: entry.reason };
                return;
            }
            if (reason) interruptionReason = String(reason);
            if (terminal) handleTerminalState({ state, reason: interruptionReason });
        }

        function handleDownloadErased(erasedDownloadId) {
            if (settled || !Number.isInteger(erasedDownloadId)) return;

            if (downloadId === null) {
                earlyEvent(erasedDownloadId).erased = true;
            } else if (erasedDownloadId === downloadId) {
                settle(reject, createDownloadErasedError());
            }
        }

        try {
            chrome.downloads.onChanged.addListener(handleDownloadChanged);
            chrome.downloads.onErased.addListener(handleDownloadErased);
            chrome.downloads.download(options, (createdDownloadId) => {
                const downloadError = chrome.runtime.lastError;
                if (!Number.isInteger(createdDownloadId) || downloadError) {
                    settle(reject, new Error(downloadError?.message || '다운로드를 시작할 수 없습니다.'));
                    return;
                }

                downloadId = createdDownloadId;
                const early = earlyEvents?.get(downloadId);
                earlyEvents = null;
                interruptionReason = early?.reason || '';
                if (early?.terminal) {
                    handleTerminalState(early.terminal);
                    return;
                }
                if (early?.erased) {
                    settle(reject, createDownloadErasedError());
                    return;
                }

                // Very small Blob downloads can finish before the start callback
                // is delivered. Keep the listener above, and also inspect the
                // current item once so an already-terminal state is not missed.
                try {
                    chrome.downloads.search({ id: downloadId }, (items) => {
                        const searchError = chrome.runtime.lastError;
                        if (settled || searchError) return;
                        const item = Array.isArray(items) ? items[0] : null;
                        if (item?.state === 'complete' || item?.state === 'interrupted') {
                            handleTerminalState({
                                state: item.state,
                                reason: String(item.error || interruptionReason || '')
                            });
                        }
                    });
                } catch (_) {
                    // onChanged remains authoritative if the one-time state
                    // inspection is unavailable.
                }
            });
        } catch (error) {
            settle(reject, error instanceof Error ? error : new Error(String(error)));
        }
    });

    const setDataControlsDisabled = (disabled, { freezeSiteFields = false } = {}) => {
        if (saveButton) saveButton.disabled = disabled || !loadedSiteSettings;
        if (backupButton) backupButton.disabled = disabled;
        if (restoreButton) restoreButton.disabled = disabled;
        if (freezeSiteFields || !loadedSiteSettings || !disabled) {
            for (const key of SYNC_KEYS) siteFields[key].disabled = disabled;
        }
    };

    const beginDataOperation = (options) => {
        if (dataOperationInProgress) return false;
        dataOperationInProgress = true;
        setDataControlsDisabled(true, options);
        return true;
    };

    const finishDataOperation = () => {
        dataOperationInProgress = false;
        setDataControlsDisabled(false);
    };

    const showStatus = (message, isError = false, duration = STATUS_VISIBLE_DURATION) => {
        if (!statusDiv) return;
        if (statusHideTimer) clearTimeout(statusHideTimer);
        statusDiv.textContent = message;
        statusDiv.className = `status-toast liquid-glass ${isError ? 'error' : 'success'} show`;
        statusHideTimer = setTimeout(() => {
            statusDiv.classList.remove('show');
            statusHideTimer = null;
        }, duration);
    };

    const initializeDynamicHighlight = () => {
        elementsWithHighlight.forEach(element => {
            let previousX, previousY;
            element.addEventListener('mousemove', (e) => {
                const rect = element.getBoundingClientRect();
                const x = e.clientX - rect.left;
                const y = e.clientY - rect.top;
                // Re-read the current rectangle even if the pointer is still.
                if (x !== previousX) {
                    element.style.setProperty('--mouse-x', `${x}px`);
                    previousX = x;
                }
                if (y !== previousY) {
                    element.style.setProperty('--mouse-y', `${y}px`);
                    previousY = y;
                }
            });
        });
    };

    const initializeTabs = () => {
        tabButtons.forEach(tab => {
            tab.addEventListener('click', () => {
                // Remove active class from all
                tabButtons.forEach(t => t.classList.remove('active'));
                tabContents.forEach(c => c.classList.remove('active'));

                // Add active class to clicked tab and target content
                tab.classList.add('active');
                const targetId = tab.getAttribute('data-tab');
                const targetContent = document.getElementById(targetId);
                if (targetContent) {
                    targetContent.classList.add('active');
                }
            });
        });
    };

    const getValuesFromTextarea = (textarea) => {
        if (!textarea) return [];
        const lines = textarea.value.split('\n');
        let count = 0;
        for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed) lines[count++] = trimmed;
        }
        lines.length = count;
        return lines;
    };

    const normalizeStringArray = (value) => {
        if (value === undefined) return [];
        if (!Array.isArray(value)) {
            throw new Error('사이트 설정 목록 데이터의 형식이 올바르지 않습니다.');
        }
        const normalized = [];
        // forEach preserves the existing behavior for sparse arrays.
        value.forEach(item => {
            if (typeof item !== 'string') {
                throw new Error('사이트 설정 목록 데이터의 형식이 올바르지 않습니다.');
            }
            const trimmed = item.trim();
            if (trimmed) normalized.push(trimmed);
        });
        return normalized;
    };

    const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
    const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    const normalizeListName = (name) => String(name ?? '').trim().replace(/\s+/g, ' ');
    const isValidSessionId = (id) => {
        if (typeof id === 'number') return Number.isFinite(id);
        if (typeof id !== 'string') return false;
        return id.trim().length > 0 && id.length <= MAX_SESSION_ID_LENGTH && !CONTROL_CHARACTER_REGEX.test(id);
    };
    const isValidNormalizedListName = (normalizedName) => {
        return Boolean(normalizedName) &&
            normalizedName.length <= MAX_LIST_NAME_LENGTH &&
            !CONTROL_CHARACTER_REGEX.test(normalizedName) &&
            !RESERVED_OBJECT_KEYS.has(normalizedName);
    };


    const normalizeMultiUrlOptions = (value) => {
        if (!isRecord(value)) {
            throw new Error('여러 URL 열기 옵션 데이터의 형식이 올바르지 않습니다.');
        }

        const normalized = {};
        if (hasOwn(value, 'interval')) {
            if (typeof value.interval !== 'number' &&
                !(typeof value.interval === 'string' && /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.interval.trim()))) {
                throw new Error('URL 열기 간격은 숫자여야 합니다.');
            }
            const interval = Number(value.interval);
            if (!Number.isFinite(interval) || interval < 0.1 || interval > MAX_MULTI_URL_INTERVAL_SECONDS) {
                throw new Error('URL 열기 간격 옵션이 올바르지 않습니다.');
            }
            normalized.interval = interval;
        }

        for (const key of ['removeDuplicates', 'focusLock', 'delayLoading', 'sortUrlsBeforeRun', 'playSound']) {
            if (!hasOwn(value, key)) continue;
            if (typeof value[key] !== 'boolean') {
                throw new Error(`여러 URL 열기 옵션 '${key}'의 값이 올바르지 않습니다.`);
            }
            normalized[key] = value[key];
        }

        return normalized;
    };

    const normalizeSavedUrlLists = (value, validateOnly = false) => {
        if (!isRecord(value)) {
            throw new Error('저장된 URL 목록 데이터의 형식이 올바르지 않습니다.');
        }

        const normalized = Object.create(null);
        for (const name of Object.keys(value)) {
            const list = value[name];
            const normalizedName = normalizeListName(name);
            if (!isValidNormalizedListName(normalizedName) || !isRecord(list) || typeof list.urls !== 'string') {
                throw new Error(`URL 목록 '${name}'의 데이터가 올바르지 않습니다.`);
            }
            if (hasOwn(normalized, normalizedName)) {
                throw new Error(`URL 목록 '${name}'의 이름이 다른 목록과 충돌합니다.`);
            }
            if (hasOwn(list, 'createdAt') && typeof list.createdAt !== 'string') {
                throw new Error(`URL 목록 '${name}'의 생성 시각 데이터가 올바르지 않습니다.`);
            }
            // Export verifies the original data. Only the names are
            // needed for collision checks, never a second copy of each list.
            if (validateOnly) {
                normalized[normalizedName] = true;
                continue;
            }
            normalized[normalizedName] = {
                urls: list.urls,
                createdAt: typeof list.createdAt === 'string' ? list.createdAt : new Date().toISOString()
            };
        }
        if (!validateOnly) return { ...normalized };
    };

    const isValidBackupHostname = (hostname) => {
        // All callers pass an HTTP(S) URL.hostname. Keep the trailing-dot rule.
        const normalizedHostname = hostname.endsWith('.') ? hostname.replace(/\.+$/, '') : hostname;
        if (!normalizedHostname || normalizedHostname.length > 253) return false;
        if (normalizedHostname === 'localhost') return true;
        if (IPV6_HOSTNAME_REGEX.test(normalizedHostname)) return true;

        if (IPV4_HOSTNAME_REGEX.test(normalizedHostname)) {
            return normalizedHostname.split('.').every(part => {
                if (!/^\d+$/.test(part)) return false;
                const numericPart = Number(part);
                return Number.isInteger(numericPart) && numericPart >= 0 && numericPart <= 255;
            });
        }

        return HOSTNAME_REGEX.test(normalizedHostname);
    };

    const normalizeSafeSessionUrl = (url, validation) => {
        if (typeof url !== 'string') return null;
        const trimmedUrl = url.trim();
        if (!trimmedUrl || trimmedUrl.length > MAX_SESSION_URL_LENGTH || SESSION_URL_CONTROL_CHARACTER_REGEX.test(trimmedUrl)) return null;
        if (/^[\\/]/.test(trimmedUrl)) return null;
        try {
            const parsed = new URL(trimmedUrl);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
            if (parsed.href.length > MAX_SESSION_URL_LENGTH) return null;
            if (parsed.username || parsed.password) return null;
            const hostname = parsed.hostname;
            if (validation.validHost !== hostname) {
                if (!isValidBackupHostname(hostname)) return null;
                validation.validHost = hostname;
            }
            return parsed.href;
        } catch (_) {
            return null;
        }
    };

    const normalizeSessionGroupInfo = (value, contextMessage, { requireComplete = false } = {}) => {
        if (value === null || value === undefined) {
            if (requireComplete) {
                throw new Error(`${contextMessage}의 탭 그룹 데이터가 누락되었습니다.`);
            }
            return null;
        }
        if (!isRecord(value)) {
            throw new Error(`${contextMessage}의 탭 그룹 데이터가 올바르지 않습니다.`);
        }

        const normalized = {};
        if (hasOwn(value, 'title')) {
            if (typeof value.title !== 'string') {
                throw new Error(`${contextMessage}의 탭 그룹 제목 데이터가 올바르지 않습니다.`);
            }
            // The 200-character session-name limit does not apply to Chrome
            // tab group titles. A backup must preserve the entire title.
            normalized.title = value.title;
        }
        if (hasOwn(value, 'color')) {
            if (typeof value.color !== 'string') {
                throw new Error(`${contextMessage}의 탭 그룹 색상 데이터가 올바르지 않습니다.`);
            }
            if (!SUPPORTED_TAB_GROUP_COLORS.has(value.color)) {
                throw new Error(`${contextMessage}의 탭 그룹 색상 데이터가 올바르지 않습니다.`);
            }
            normalized.color = value.color;
        }
        if (hasOwn(value, 'collapsed')) {
            if (typeof value.collapsed !== 'boolean') {
                throw new Error(`${contextMessage}의 탭 그룹 접힘 상태 데이터가 올바르지 않습니다.`);
            }
            normalized.collapsed = value.collapsed;
        }

        if (requireComplete && (!hasOwn(normalized, 'color') || !hasOwn(normalized, 'collapsed'))) {
            throw new Error(`${contextMessage}의 탭 그룹 데이터가 불완전합니다.`);
        }

        return Object.keys(normalized).length > 0 ? normalized : null;
    };

    const validateSessionMetadata = (tabs, contextMessage) => {
        let groupMetadataByKey;
        // Single-window sessions need no per-window hash table.
        let firstWindow, firstPrivacy, otherWindows;

        for (const tab of tabs) {
            // Present IDs have already passed Number.isInteger.
            const windowKey = tab.windowId ?? 'single-window';
            const incognito = tab.incognito === true;
            if (firstWindow === undefined) {
                firstWindow = windowKey;
                firstPrivacy = incognito;
            }
            const previousPrivacy = windowKey === firstWindow
                ? firstPrivacy : otherWindows?.get(windowKey);
            if (previousPrivacy !== undefined && previousPrivacy !== incognito) {
                throw new Error(`${contextMessage}의 같은 창에 서로 다른 시크릿 모드 정보가 들어 있습니다.`);
            }
            if (previousPrivacy === undefined) (otherWindows ??= new Map()).set(windowKey, incognito);

            if (!Number.isSafeInteger(tab.groupId) || tab.groupId < 0) continue;

            // Group fields have already been normalized and type-checked.
            groupMetadataByKey ??= new Map();
            const groupKey = `${windowKey}:${tab.groupId}`;
            const info = tab.groupInfo;
            const previous = groupMetadataByKey.get(groupKey);
            if (!previous) {
                groupMetadataByKey.set(groupKey, info);
            } else if ((previous.title ?? '') !== (info.title ?? '') ||
                previous.color !== info.color || previous.collapsed !== info.collapsed) {
                throw new Error(`${contextMessage}의 같은 탭 그룹에 서로 다른 그룹 정보가 들어 있습니다.`);
            }
        }
        return firstWindow === undefined ? 0 : 1 + (otherWindows?.size ?? 0);
    };

    const normalizeSessions = (value, validateOnly = false) => {
        if (!Array.isArray(value)) {
            throw new Error('세션 데이터의 형식이 올바르지 않습니다.');
        }
        if (value.length > MAX_BACKUP_SESSION_COUNT) {
            throw new Error(`세션 데이터가 너무 큽니다. 세션은 최대 ${MAX_BACKUP_SESSION_COUNT}개까지 복원할 수 있습니다.`);
        }

        let totalTabCount = 0;
        const seenSessionIds = new Set();
        const urlCache = new Map();
        // Reuse only the last validated hostname within this backup.
        const validation = { validHost: null };
        // Export writes the untouched input. Validate one session at a time
        // without retaining a second database of normalized records.
        const normalizeSession = (session, sessionIndex) => {
            const sessionName = typeof session?.name === 'string' ? session.name.trim() : '';
            const validSession = isRecord(session) &&
                isValidSessionId(session.id) &&
                sessionName.length > 0 &&
                sessionName.length <= 200 &&
                Array.isArray(session.tabs) &&
                session.tabs.length > 0;

            if (validSession && session.tabs.length > MAX_BACKUP_TABS_PER_SESSION) {
                throw new Error(`${sessionIndex + 1}번째 세션의 탭 수가 너무 많습니다. 세션당 최대 ${MAX_BACKUP_TABS_PER_SESSION}개까지 복원할 수 있습니다.`);
            }
            if (validSession) {
                totalTabCount += session.tabs.length;
                if (totalTabCount > MAX_BACKUP_TOTAL_SESSION_TABS) {
                    throw new Error(`세션 탭 데이터가 너무 큽니다. 전체 탭은 최대 ${MAX_BACKUP_TOTAL_SESSION_TABS}개까지 복원할 수 있습니다.`);
                }
            }

            if (!validSession) {
                throw new Error(`${sessionIndex + 1}번째 세션의 형식이 올바르지 않습니다.`);
            }

            const sessionIdKey = String(session.id);
            if (seenSessionIds.has(sessionIdKey)) {
                throw new Error(`${sessionIndex + 1}번째 세션의 ID가 다른 세션과 충돌합니다.`);
            }
            seenSessionIds.add(sessionIdKey);

            const normalizeTab = (tab, tabIndex) => {
                if (!isRecord(tab)) {
                    throw new Error(`${sessionIndex + 1}번째 세션의 ${tabIndex + 1}번째 탭 데이터가 올바르지 않습니다.`);
                }

                // Repeated snapshots often contain many of the same tabs.
                let normalizedUrl = urlCache.get(tab.url);
                if (!normalizedUrl) {
                    normalizedUrl = normalizeSafeSessionUrl(tab.url, validation);
                    if (normalizedUrl && urlCache.size < 512) urlCache.set(tab.url, normalizedUrl);
                }
                const hasTitle = hasOwn(tab, 'title');
                const hasPinned = hasOwn(tab, 'pinned');
                const hasIncognito = hasOwn(tab, 'incognito');
                const hasGroupId = hasOwn(tab, 'groupId');
                const hasWindowId = hasOwn(tab, 'windowId');
                const validTab = normalizedUrl &&
                    (!hasTitle || typeof tab.title === 'string') &&
                    (!hasPinned || typeof tab.pinned === 'boolean') &&
                    (!hasIncognito || typeof tab.incognito === 'boolean') &&
                    (!hasGroupId || (Number.isSafeInteger(tab.groupId) && tab.groupId >= -1)) &&
                    (!hasWindowId || Number.isInteger(tab.windowId));

                if (!validTab) {
                    throw new Error(`${sessionIndex + 1}번째 세션의 ${tabIndex + 1}번째 탭 데이터가 올바르지 않습니다.`);
                }

                let groupInfo;
                const groupId = hasGroupId ? tab.groupId : -1;
                if (groupId >= 0) {
                    const tabContext = `${sessionIndex + 1}번째 세션의 ${tabIndex + 1}번째 탭`;
                    if (tab.pinned === true) {
                        throw new Error(`${tabContext}은 고정 탭과 탭 그룹 상태를 동시에 가질 수 없습니다.`);
                    }
                    groupInfo = normalizeSessionGroupInfo(
                        tab.groupInfo,
                        tabContext,
                        { requireComplete: true }
                    );
                } else if (hasOwn(tab, 'groupInfo')) {
                    if (tab.groupInfo !== null && tab.groupInfo !== undefined) {
                        const tabContext = `${sessionIndex + 1}번째 세션의 ${tabIndex + 1}번째 탭`;
                        throw new Error(`${tabContext}의 탭 그룹 데이터가 그룹 ID와 일치하지 않습니다.`);
                    }
                    groupInfo = null;
                }
                if (validateOnly) return;
                const normalizedTab = { url: normalizedUrl };
                if (hasTitle) normalizedTab.title = tab.title;
                if (hasPinned) normalizedTab.pinned = tab.pinned;
                if (hasIncognito) normalizedTab.incognito = tab.incognito;
                if (hasGroupId) normalizedTab.groupId = tab.groupId;
                if (hasWindowId) normalizedTab.windowId = tab.windowId;
                if (groupInfo !== undefined) normalizedTab.groupInfo = groupInfo;
                return normalizedTab;
            };

            // Window, privacy and group checks use only fields just validated
            // above. Export needs no URL/title copies. Restore still constructs
            // fresh allowlisted records, never passing the raw input to storage.
            let normalizedTabs;
            if (validateOnly) {
                session.tabs.forEach(normalizeTab);
                normalizedTabs = session.tabs;
            } else {
                normalizedTabs = session.tabs.map(normalizeTab);
            }
            const windowCount = validateSessionMetadata(normalizedTabs, `${sessionIndex + 1}번째 세션`);

            if (windowCount > MAX_BACKUP_WINDOWS_PER_SESSION) {
                throw new Error(`${sessionIndex + 1}번째 세션의 창 수가 너무 많습니다. 세션당 최대 ${MAX_BACKUP_WINDOWS_PER_SESSION}개까지 복원할 수 있습니다.`);
            }

            if (hasOwn(session, 'isPinned') && typeof session.isPinned !== 'boolean') {
                throw new Error(`${sessionIndex + 1}번째 세션의 고정 상태가 올바르지 않습니다.`);
            }

            if (validateOnly) return;
            const normalizedSession = {
                id: session.id,
                name: sessionName,
                tabs: normalizedTabs
            };
            if (hasOwn(session, 'isPinned')) normalizedSession.isPinned = session.isPinned;
            return normalizedSession;
        };
        if (validateOnly) return value.forEach(normalizeSession);
        return value.map(normalizeSession);
    };

    const getBackupEnvelopeMode = (rawBackupData) => {
        const hasFormatVersion = hasOwn(rawBackupData, 'formatVersion');

        // Backups created before the v2 envelope are restored with the original
        // partial-key semantics. Keep that compatibility, but never guess the
        // semantics of a declared current/future format: a wrong guess can
        // silently delete or retain unrelated user data.
        if (!hasFormatVersion) return 'legacy-partial';

        // The version selects the deletion scope. Never coerce an array,
        // a boolean or a hexadecimal string into a full snapshot version.
        const version = rawBackupData.formatVersion;
        const formatVersion = typeof version === 'string' && /^\d+$/.test(version.trim())
            ? Number(version) : version;
        if (!Number.isSafeInteger(formatVersion) || formatVersion < 1) {
            throw new Error('유효하지 않은 백업 파일 버전입니다.');
        }
        if (formatVersion > BACKUP_FORMAT_VERSION) {
            throw new Error(`이 백업은 더 새로운 형식(v${formatVersion})입니다. LunaTools를 업데이트한 뒤 다시 복원해주세요.`);
        }

        if (formatVersion === BACKUP_FORMAT_VERSION) {
            if (rawBackupData.snapshotMode !== BACKUP_SNAPSHOT_MODE) {
                throw new Error('현재 백업 형식의 스냅샷 정보가 올바르지 않습니다.');
            }
            return 'full-known-keys';
        }

        return 'legacy-partial';
    };

    const getRestoreKeyScope = (backupEnvelopeMode, rawArea, knownKeys) => {
        if (backupEnvelopeMode === 'full-known-keys') return [...knownKeys];
        return knownKeys.filter(key => hasOwn(rawArea, key));
    };

    const normalizeBackupData = (rawBackupData, { validateOnly = false } = {}) => {
        if (!rawBackupData || typeof rawBackupData !== 'object' || Array.isArray(rawBackupData)) {
            throw new Error('유효하지 않은 백업 파일 형식입니다.');
        }

        const backupEnvelopeMode = getBackupEnvelopeMode(rawBackupData);
        const syncRaw = rawBackupData.sync;
        const localRaw = rawBackupData.local;

        if (!syncRaw || typeof syncRaw !== 'object' || Array.isArray(syncRaw)) {
            throw new Error('유효하지 않은 백업 파일 형식입니다.');
        }
        if (!localRaw || typeof localRaw !== 'object' || Array.isArray(localRaw)) {
            throw new Error('유효하지 않은 백업 파일 형식입니다.');
        }

        const syncKeysToReplace = getRestoreKeyScope(backupEnvelopeMode, syncRaw, SYNC_KEYS);
        const localKeysToReplace = getRestoreKeyScope(backupEnvelopeMode, localRaw, LOCAL_KEYS);
        if (backupEnvelopeMode === 'full-known-keys') {
            // Absent keys in a full snapshot are deliberately cleared. A
            // misspelled or misplaced key must not look like an empty backup.
            if ([...SYNC_KEYS, ...LOCAL_KEYS].some(key => hasOwn(rawBackupData, key)) ||
                Object.keys(syncRaw).some(key => !SYNC_KEYS.includes(key)) ||
                Object.keys(localRaw).some(key => !LOCAL_KEYS.includes(key))) {
                throw new Error('전체 백업에 알 수 없거나 위치가 잘못된 항목이 있습니다. 기존 데이터는 유지됩니다.');
            }
        } else if (!syncKeysToReplace.length && !localKeysToReplace.length) {
            throw new Error('백업 파일에 복원할 수 있는 설정 또는 데이터가 없습니다.');
        }

        const normalizedSync = {};
        if (hasOwn(syncRaw, STORAGE_KEYS.LOCKED)) {
            normalizedSync[STORAGE_KEYS.LOCKED] = normalizeStringArray(syncRaw[STORAGE_KEYS.LOCKED]);
        }
        if (hasOwn(syncRaw, STORAGE_KEYS.BLOCKED)) {
            normalizedSync[STORAGE_KEYS.BLOCKED] = normalizeStringArray(syncRaw[STORAGE_KEYS.BLOCKED]);
        }
        if (hasOwn(syncRaw, STORAGE_KEYS.DISABLED_DRAG)) {
            normalizedSync[STORAGE_KEYS.DISABLED_DRAG] = normalizeStringArray(syncRaw[STORAGE_KEYS.DISABLED_DRAG]);
        }

        const normalizedLocal = {};
        if (hasOwn(localRaw, STORAGE_KEYS.MULTI_URL_OPTIONS)) {
            normalizedLocal[STORAGE_KEYS.MULTI_URL_OPTIONS] = normalizeMultiUrlOptions(localRaw[STORAGE_KEYS.MULTI_URL_OPTIONS]);
        }
        if (hasOwn(localRaw, STORAGE_KEYS.SAVED_URL_LISTS)) {
            normalizedLocal[STORAGE_KEYS.SAVED_URL_LISTS] = normalizeSavedUrlLists(localRaw[STORAGE_KEYS.SAVED_URL_LISTS], validateOnly);
        }
        if (hasOwn(localRaw, STORAGE_KEYS.SESSIONS)) {
            normalizedLocal[STORAGE_KEYS.SESSIONS] = normalizeSessions(localRaw[STORAGE_KEYS.SESSIONS], validateOnly);
        }

        if (validateOnly) return;
        return {
            sync: normalizedSync,
            local: normalizedLocal,
            syncKeysToReplace,
            localKeysToReplace
        };
    };

    const getEmptyStorageValue = (key) =>
        SYNC_KEYS.includes(key) || key === STORAGE_KEYS.SESSIONS ? [] : {};

    const sameStorageValue = (first, second) => {
        if (first === second) return true;
        if (!first || !second || typeof first !== 'object' || typeof second !== 'object' ||
            Array.isArray(first) !== Array.isArray(second)) return false;
        if (Array.isArray(first)) {
            if (first.length !== second.length) return false;
            for (let index = 0; index < first.length; index++) {
                if (index in first && !sameStorageValue(first[index], second[index])) return false;
            }
            return true;
        }
        const keys = Object.keys(first);
        if (keys.length !== Object.keys(second).length) return false;
        for (const key of keys) {
            if (!hasOwn(second, key) || !sameStorageValue(first[key], second[key])) return false;
        }
        return true;
    };

    const replaceKnownStorageKeys = async (storageArea, knownKeys, desiredData, previousData) => {
        const changes = {};
        const removals = [];
        for (const key of knownKeys) {
            if (hasOwn(desiredData, key)) {
                if (!sameStorageValue(desiredData[key], previousData[key])) {
                    changes[key] = desiredData[key];
                }
            } else if (hasOwn(previousData, key)) {
                removals.push(key);
            }
        }

        if (!Object.keys(changes).length) {
            if (removals.length) await storageArea.remove(removals);
            return { changed: removals.length > 0, retainedDefaults: false };
        }

        // Commit replacements and resets in one write. If the write is rejected,
        // earlier sessions and settings are still intact, even at the quota limit.
        for (const key of removals) {
            changes[key] = getEmptyStorageValue(key);
        }
        await storageArea.set(changes);
        // A second sync write could delete a list that another device just set.
        // The empty values are already the settings defaults.
        let retainedDefaults = storageArea === chrome.storage.sync && removals.length > 0;
        if (storageArea !== chrome.storage.sync && removals.length) {
            try {
                await storageArea.remove(removals);
            } catch (error) {
                // All consumers treat these empty lists/maps as the missing-key
                // default. The requested data is already in place.
                console.warn('LunaTools: 비어 있는 기본값의 키를 삭제하지 못했습니다.', error);
                retainedDefaults = true;
            }
        }
        return { changed: true, retainedDefaults };
    };

    // chrome.storage.local and .sync cannot share a transaction. Keep one
    // recoverable copy and its pending marker outside their quotas until both
    // writes have settled. Put or remove them in the same IndexedDB transaction.
    const accessRestoreJournal = async (record, key = 'active') => {
        const database = await new Promise((resolve, reject) => {
            const request = indexedDB.open('lunatools-backup-restore', 1);
            request.onupgradeneeded = () => request.result.createObjectStore('journal');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        try {
            return await new Promise((resolve, reject) => {
                const reading = record === undefined;
                const transaction = reading ? database.transaction('journal') :
                    database.transaction('journal', 'readwrite', { durability: 'strict' });
                const journal = transaction.objectStore('journal');
                const request = reading ? journal.get(key) :
                    record === null ? journal.delete('active') : journal.put(record, key);
                if (record === null) {
                    journal.delete('pending');
                    journal.delete('committed');
                } else if (!reading && key === 'active') {
                    journal.delete('committed');
                    journal.put({
                        journalId: record.id,
                        keys: [...new Set([...record.previouslyPending, ...record.localKeys])]
                    }, 'pending');
                }
                transaction.oncomplete = () => resolve(request.result);
                transaction.onabort = () => reject(transaction.error ||
                    new Error('복원 기록을 저장하거나 읽지 못했습니다.'));
            });
        } finally {
            database.close();
        }
    };

    const finishRestoreJournal = async (pendingKeys) => {
        const stored = await chrome.storage.local.get(LOCAL_RESTORE_PENDING_KEY);
        const legacyMarker = stored[LOCAL_RESTORE_PENDING_KEY];
        if (pendingKeys.length && !sameStorageValue(legacyMarker, pendingKeys)) {
            await chrome.storage.local.set({ [LOCAL_RESTORE_PENDING_KEY]: pendingKeys });
        } else if (!pendingKeys.length && legacyMarker !== undefined) {
            await chrome.storage.local.remove(LOCAL_RESTORE_PENDING_KEY);
        }
        await accessRestoreJournal(null);
        // An unchanged storage snapshot need not emit onChanged. Wake open panels
        // after the pending record is cleared so they can read under the lock.
        void chrome.runtime.sendMessage({ action: LOCAL_RESTORE_SETTLED_MESSAGE }).catch(() => {});
    };

    const recoverInterruptedRestore = async () => {
        const stored = await chrome.storage.local.get(LOCAL_RESTORE_PENDING_KEY);
        const marker = await accessRestoreJournal(undefined, 'pending') ?? stored[LOCAL_RESTORE_PENDING_KEY];
        if (!isRestoreJournalMarker(marker)) return null;
        const journal = await accessRestoreJournal();
        if (journal?.id !== marker.journalId) {
            throw new Error('중단된 복원의 이전 데이터 기록을 확인하지 못했습니다.');
        }

        const { localKeys, syncKeys, desiredLocal, desiredSync, previousLocal, previouslyPending } = journal;
        // A later sync from another device can differ from the backup even
        // though both writes had already completed before the page closed.
        let committed = await accessRestoreJournal(undefined, 'committed') === journal.id;
        if (!committed) {
            const currentLocal = await chrome.storage.local.get(localKeys);
            const currentSync = await chrome.storage.sync.get(syncKeys);
            const matchesRestoredValues = (keys, current, desired) => keys.every(key => {
                const defaultValue = getEmptyStorageValue(key);
                return sameStorageValue(hasOwn(current, key) ? current[key] : defaultValue,
                    hasOwn(desired, key) ? desired[key] : defaultValue);
            });
            committed = matchesRestoredValues(localKeys, currentLocal, desiredLocal) &&
                matchesRestoredValues(syncKeys, currentSync, desiredSync);
            if (!committed) {
                await replaceKnownStorageKeys(chrome.storage.local, localKeys, previousLocal, currentLocal);
            }
        }
        if (committed && localKeys.includes(STORAGE_KEYS.SESSIONS)) {
            await chrome.storage.session.remove(SESSION_RESTORE_PENDING_KEY);
        }
        await finishRestoreJournal(committed
            ? previouslyPending.filter(key => !localKeys.includes(key)) : previouslyPending);
        return committed ? 'committed' : 'rolled-back';
    };

    // --- Actions ---

    const saveOptions = async () => {
        if (!loadedSiteSettings || !beginDataOperation()) return;

        // Keep the raw draft so an edit made during an asynchronous write stays visible.
        const draft = Object.fromEntries(SYNC_KEYS.map(key => [key, siteFields[key].value]));
        const formValues = Object.fromEntries(SYNC_KEYS.map(key => [key, getValuesFromTextarea(siteFields[key])]));
        const baselineAtSave = loadedSiteSettings;
        const requestedValues = Object.fromEntries(SYNC_KEYS.map(key => [
            key, key === STORAGE_KEYS.BLOCKED ? formValues[key] : formValues[key].map(s => s.toLowerCase())
        ]));
        try {
            const saved = await runWithLocalDataStorageLock(async () => {
                // Recovery compares the current sync values with the journal's
                // desired values. A normal settings save must not overwrite
                // that evidence while recovery is still unresolved.
                await recoverInterruptedRestore();
                const stored = await chrome.storage.sync.get(SYNC_KEYS);
                const current = Object.fromEntries(SYNC_KEYS.map(key => [key, normalizeStringArray(stored[key])]));
                const changes = {};
                for (const key of SYNC_KEYS) {
                    // These are dense, normalized arrays of strings. Compare
                    // in order without serializing every list on each save.
                    const baseline = baselineAtSave[key];
                    if (sameStorageValue(formValues[key], baseline)) continue;
                    const requested = requestedValues[key];
                    const latest = current[key];
                    if (sameStorageValue(latest, requested)) continue;
                    if (!sameStorageValue(latest, baseline)) {
                        throw new Error('편집한 사이트 목록이 동기화 중에 변경되었습니다. 입력 내용을 복사한 뒤 설정을 다시 열어 비교해주세요.');
                    }
                    changes[key] = requested;
                }
                if (Object.keys(changes).length) await chrome.storage.sync.set(changes);
                return { ...current, ...changes };
            }, { requireLock: true });
            loadedSiteSettings = { ...baselineAtSave };
            for (const key of SYNC_KEYS) {
                if (siteFields[key].value === draft[key]) {
                    siteFields[key].value = saved[key].join('\n');
                    loadedSiteSettings[key] = saved[key];
                } else if (sameStorageValue(requestedValues[key], saved[key])) {
                    // Later edits build on the values visible at the time of
                    // the edit. A sync change the editor never showed remains
                    // a conflict on the next Save.
                    loadedSiteSettings[key] = saved[key];
                }
            }
            showStatus('설정이 저장되었습니다.');
        } catch (error) {
            showStatus(`저장 실패: ${error.message}`, true);
        } finally {
            finishDataOperation();
        }
    };

    const restoreOptions = () => {
        loadedSiteSettings = null;
        setDataControlsDisabled(true);

        if (chrome && chrome.storage && chrome.storage.sync) {
            try {
                chrome.storage.sync.get(SYNC_KEYS, (items) => {
                    if (chrome.runtime.lastError) {
                        setDataControlsDisabled(false);
                        showStatus('설정 불러오기 실패! 페이지를 새로고침해 주세요.', true);
                        return;
                    }

                    try {
                        if (!items || typeof items !== 'object' || Array.isArray(items)) {
                            throw new Error('동기화 설정 데이터의 형식이 올바르지 않습니다.');
                        }

                        // Validate every value before touching the form. A partial update
                        // could otherwise be saved back over settings that failed to load.
                        loadedSiteSettings = Object.fromEntries(
                            SYNC_KEYS.map(key => [key, normalizeStringArray(items[key])])
                        );
                        for (const key of SYNC_KEYS) siteFields[key].value = loadedSiteSettings[key].join('\n');
                        setDataControlsDisabled(false);
                    } catch (error) {
                        console.error('Failed to restore options:', error);
                        setDataControlsDisabled(false);
                        showStatus(`설정 불러오기 실패: ${error.message}`, true);
                    }
                });
            } catch (error) {
                console.error('Failed to access synchronized options:', error);
                setDataControlsDisabled(false);
                showStatus('설정 불러오기 실패! 페이지를 새로고침해 주세요.', true);
            }
        } else {
            console.error('Chrome Storage API is not available.');
            setDataControlsDisabled(false);
            showStatus('설정 불러오기 기능을 사용할 수 없습니다.', true);
        }
    };

    const handleBackup = async () => {
        if (!beginDataOperation()) {
            showStatus('다른 데이터 작업이 진행 중입니다.', true);
            return;
        }

        try {
            const { syncData, localData } = await runWithLocalDataStorageLock(async () => {
                if ((await readPendingLocalRestoreKeys()).length) {
                    throw new Error('전체 복원 후 로컬 데이터의 복구를 확인할 수 없습니다. 기존 백업을 보존하고 해당 데이터를 다시 복원해주세요.');
                }
                return {
                    syncData: await chrome.storage.sync.get(SYNC_KEYS),
                    localData: await chrome.storage.local.get(LOCAL_KEYS)
                };
            }, { requireLock: true });

            const backupData = {
                formatVersion: BACKUP_FORMAT_VERSION,
                snapshotMode: BACKUP_SNAPSHOT_MODE,
                extensionVersion: chrome.runtime.getManifest().version,
                exportedAt: new Date().toISOString(),
                sync: syncData,
                local: localData
            };

            // Keep a recovery copy even if a damaged legacy record cannot be
            // restored. Do not present that copy as a usable full backup.
            let validationError = null;
            try {
                normalizeBackupData(backupData, { validateOnly: true });
            } catch (error) {
                validationError = error;
            }
            const jsonString = JSON.stringify(backupData);
            const blob = new Blob([jsonString], { type: 'application/json' });
            if (blob.size > MAX_RESTORE_FILE_SIZE) {
                validationError = new Error('복원 파일 크기 제한(32MiB)을 초과했습니다.');
            }
            const url = URL.createObjectURL(blob);
            
            const now = new Date();
            const dateString = now.getFullYear().toString().slice(-2) +
                               ('0' + (now.getMonth() + 1)).slice(-2) +
                               ('0' + now.getDate()).slice(-2);
            const filename = validationError
                ? `${dateString}_LunaTools_Recovery.json`
                : `${dateString}_LunaTools_Backup.json`;

            try {
                await downloadAndWaitForCompletion({ url, filename });
                if (validationError) {
                    showStatus(`자동 복원이 불가능해 원본 보관용 파일만 저장했습니다. ${validationError.message}`, true, 10000);
                } else {
                    showStatus('데이터를 성공적으로 백업했습니다.');
                }
            } finally {
                URL.revokeObjectURL(url);
            }
        } catch (error) {
            console.error('Backup failed:', error);
            showStatus(`백업 실패: ${error.message}`, true);
        } finally {
            finishDataOperation();
        }
    };

    const handleRestoreFileSelect = (event) => {
        const file = event.target.files?.[0];
        if (!file) return;

        if (file.size > MAX_RESTORE_FILE_SIZE) {
            showStatus('복원 실패: 백업 파일이 너무 큽니다. (최대 32MiB)', true);
            if (restoreFileInput) restoreFileInput.value = '';
            return;
        }

        // A successful restore reloads the page. Prevent drafts from being
        // entered after the restore starts and silently lost on that reload.
        if (!beginDataOperation({ freezeSiteFields: true })) {
            showStatus('다른 데이터 작업이 진행 중입니다.', true);
            if (restoreFileInput) restoreFileInput.value = '';
            return;
        }

        const finishRestoreAttempt = () => {
            finishDataOperation();
            if (restoreFileInput) restoreFileInput.value = '';
        };

        const reader = new FileReader();
        reader.onerror = () => {
            showStatus('복원 실패: 백업 파일을 읽을 수 없습니다.', true);
            finishRestoreAttempt();
        };
        reader.onload = async (e) => {
            let reloadScheduled = false;
            let rollbackAttempted = false;
            let rollbackSucceeded = false;
            let restoreWritesCommitted = false;
            try {
                const backupData = normalizeBackupData(JSON.parse(e.target.result));

                // Confirm against a coherent snapshot. A session saved while
                // this dialog is open must not be silently replaced afterward.
                const confirmedSnapshot = await runWithLocalDataStorageLock(async () => {
                    await recoverInterruptedRestore();
                    return {
                        sync: await chrome.storage.sync.get(SYNC_KEYS),
                        local: await chrome.storage.local.get(LOCAL_KEYS)
                    };
                }, { requireLock: true });

                // Missing keys are reset only for a full snapshot. Show the
                // actual replacement scope before the user confirms a deletion.
                const preview = [
                    '복원 대상인 설정과 데이터는 백업 내용으로 교체됩니다.',
                    '개수가 같아도 내용은 달라질 수 있습니다.'
                ];
                for (const [key, label] of [[STORAGE_KEYS.SESSIONS, '세션'], [STORAGE_KEYS.SAVED_URL_LISTS, 'URL 목록']]) {
                    if (!backupData.localKeysToReplace.includes(key)) {
                        preview.push(`${label} 유지`);
                        continue;
                    }
                    const count = value => Array.isArray(value) ? value.length :
                        isRecord(value) ? Object.keys(value).length : value === undefined ? 0 : null;
                    const before = count(confirmedSnapshot.local[key]);
                    const after = count(backupData.local[key]);
                    const removal = before !== 0 && after === 0 ? ' (전체 삭제)' : '';
                    preview.push(`${label} ${before === null ? '개수 확인 불가' : before + '개'} → ${after}개${removal}`);
                }
                preview.push('', '계속하시겠습니까?');
                if (!confirm(preview.join('\n'))) {
                    if (restoreFileInput) restoreFileInput.value = ''; // Reset file input
                    return;
                }

                const restoreResult = await runWithLocalDataStorageLock(async () => {
                    await recoverInterruptedRestore();
                    const syncSnapshot = await chrome.storage.sync.get(SYNC_KEYS);
                    const localSnapshot = await chrome.storage.local.get(LOCAL_KEYS);

                    if (!sameStorageValue(syncSnapshot, confirmedSnapshot.sync) ||
                        !sameStorageValue(localSnapshot, confirmedSnapshot.local)) {
                        throw new Error('확인하는 동안 설정 또는 데이터가 변경되어 복원을 중단했습니다. 현재 상태를 확인한 뒤 다시 시도해주세요.');
                    }

                    // Commit sync last. A sync rate/size rejection cannot leave
                    // changed remote settings that would need another quota-limited write.
                    const localKeys = backupData.localKeysToReplace;
                    const syncKeys = backupData.syncKeysToReplace;
                    const previouslyPending = await readPendingLocalRestoreKeys({ includeLegacySession: false });
                    const journalId = localKeys.length ? crypto.randomUUID() : null;
                    if (journalId) {
                        await accessRestoreJournal({
                            id: journalId, localKeys, syncKeys, previouslyPending,
                            previousLocal: Object.fromEntries(localKeys
                                .filter(key => hasOwn(localSnapshot, key)).map(key => [key, localSnapshot[key]])),
                            desiredLocal: backupData.local, desiredSync: backupData.sync
                        });
                    }
                    let localResult;
                    try {
                        localResult = await replaceKnownStorageKeys(
                            chrome.storage.local, localKeys, backupData.local, localSnapshot
                        );
                        if (syncKeys.length) {
                            // Device sync can update these keys while the journal and local data are being written.
                            const latestSync = await chrome.storage.sync.get(syncKeys);
                            if (syncKeys.some(key => !sameStorageValue(latestSync[key], syncSnapshot[key]))) {
                                throw new Error('로컬 데이터를 복원하는 동안 동기화 설정이 변경되었습니다. 현재 상태를 확인한 뒤 다시 시도해주세요.');
                            }
                        }
                        const syncResult = await replaceKnownStorageKeys(
                            chrome.storage.sync, syncKeys, backupData.sync, syncSnapshot
                        );
                        restoreWritesCommitted = true;
                        return {
                            retainedDefaults: localResult.retainedDefaults || syncResult.retainedDefaults
                        };
                    } catch (restoreWriteError) {
                        if (localResult?.changed) {
                            rollbackAttempted = true;
                            try {
                                const localAfterWrite = await chrome.storage.local.get(localKeys);
                                await replaceKnownStorageKeys(
                                    chrome.storage.local, localKeys, localSnapshot, localAfterWrite
                                );
                                rollbackSucceeded = true;
                            } catch (rollbackError) {
                                console.error('LunaTools: 복원 전 로컬 데이터 복구 실패', rollbackError);
                            }
                        }
                        throw restoreWriteError;
                    } finally {
                        // A rejected initial atomic write leaves old data intact.
                        // Clear only the keys committed by this restore; successful
                        // rollback must not clear an earlier unresolved transaction.
                        if (journalId) {
                            if (restoreWritesCommitted) {
                                try {
                                    await accessRestoreJournal(journalId, 'committed');
                                } catch (journalError) {
                                    // Try to finish even if this extra record could not be written.
                                    console.warn('LunaTools: 복원 완료 기록을 저장하지 못했습니다.', journalError);
                                }
                                if (localKeys.includes(STORAGE_KEYS.SESSIONS)) {
                                    await chrome.storage.session.remove(SESSION_RESTORE_PENDING_KEY);
                                }
                                await finishRestoreJournal(previouslyPending.filter(key => !localKeys.includes(key)));
                            } else if (!localResult?.changed || rollbackSucceeded) {
                                await finishRestoreJournal(previouslyPending);
                            }
                        }
                    }
                }, { requireLock: true });

                const messages = ['데이터를 복원했습니다.'];
                if (restoreResult.retainedDefaults) messages.push('일부 빈 항목은 기본값으로 저장되었습니다.');
                messages.push('페이지가 새로고침됩니다.');
                showStatus(messages.join(' '));

                // 페이지를 새로고침하여 모든 변경사항을 완전히 적용
                setTimeout(() => {
                    location.reload();
                }, 1500);
                reloadScheduled = true;

            } catch (error) {
                console.error('Restore failed:', error);
                if (restoreWritesCommitted) {
                    showStatus(`데이터는 적용했지만 복원 기록을 정리하지 못했습니다: ${error.message} 옵션 페이지를 다시 열어 확인해주세요.`, true);
                } else if (rollbackAttempted) {
                    if (rollbackSucceeded) {
                        showStatus(`복원 실패: ${error.message} 기존 데이터는 복구되었습니다.`, true);
                    } else {
                        showStatus(`복원 실패 및 자동 복구 실패: ${error.message} 백업 파일과 현재 저장소를 확인해주세요.`, true);
                    }
                } else {
                    showStatus(`복원 실패: ${error.message}`, true);
                }
            } finally {
                if (!reloadScheduled) finishRestoreAttempt();
            }
        };
        try {
            reader.readAsText(file);
        } catch (error) {
            console.error('Restore file read failed:', error);
            showStatus('복원 실패: 백업 파일을 읽을 수 없습니다.', true);
            finishRestoreAttempt();
        }
    };

    const recoverAndLoadOptions = async () => {
        setDataControlsDisabled(true);
        try {
            const recovered = await runWithLocalDataStorageLock(
                recoverInterruptedRestore, { requireLock: true }
            );
            if (recovered === 'committed') showStatus('중단된 복원 절차를 확인했습니다. 복원된 데이터를 사용할 수 있습니다.');
            if (recovered === 'rolled-back') showStatus('중단된 복원 이전의 로컬 데이터를 복구했습니다.');
        } catch (error) {
            showStatus(`중단된 복원 확인 실패: ${error.message}`, true);
        }
        restoreOptions();
    };

    const init = () => {
        if (saveButton) {
            saveButton.addEventListener('click', saveOptions);
        }
        if (backupButton) {
            backupButton.addEventListener('click', handleBackup);
        }
        if (restoreButton) {
            restoreButton.addEventListener('click', () => {
                if (restoreFileInput) restoreFileInput.click();
            });
        }
        if (restoreFileInput) {
            restoreFileInput.addEventListener('change', handleRestoreFileSelect);
        }

        void recoverAndLoadOptions();
        initializeDynamicHighlight();
        initializeTabs();
    };

    init();
});
