// LunaTools 는 여러 창/탭에서 여러 URL 열기, 세션 매니저를 동시에 작업을 진행하는 것 자체를 지원하지 않고, 가정하지도 않습니다.
document.addEventListener('DOMContentLoaded', function() {
    'use strict';

    const LOCAL_DATA_STORAGE_LOCK = 'lunatools-local-data-storage';
    const SESSION_RESTORE_PENDING_KEY = 'lunatools-session-restore-pending';
    const LOCAL_RESTORE_PENDING_KEY = 'lunatools-local-restore-pending';
    const LOCAL_RESTORE_SETTLED_MESSAGE = 'lunaToolsLocalRestoreSettled';
    const TAB_CLOSE_RESPONSE_TIMEOUT_MS = 10000;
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

    const SESSION_RESTORE_UNRESOLVED_MESSAGE = '전체 복원 후 세션 데이터의 상태를 확인해야 합니다. 옵션 페이지에서 복구를 확인해주세요.';
    const LOCAL_RESTORE_UNRESOLVED_MESSAGE = '전체 복원 후 로컬 데이터의 상태를 확인해야 합니다. 옵션 페이지에서 복구를 확인해주세요.';

    const readRestoreJournalMarker = async () => {
        const database = await new Promise((resolve, reject) => {
            const request = indexedDB.open('lunatools-backup-restore', 1);
            request.onupgradeneeded = () => request.result.createObjectStore('journal');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        try {
            return await new Promise((resolve, reject) => {
                const transaction = database.transaction('journal');
                const request = transaction.objectStore('journal').get('pending');
                transaction.oncomplete = () => resolve(request.result);
                transaction.onabort = () => reject(transaction.error ||
                    new Error('복원 기록을 확인하지 못했습니다.'));
            });
        } finally {
            database.close();
        }
    };

    const assertLocalRestoreSettled = async (key) => {
        const pending = await chrome.storage.local.get(LOCAL_RESTORE_PENDING_KEY);
        const value = await readRestoreJournalMarker() ?? pending[LOCAL_RESTORE_PENDING_KEY];
        const keys = typeof value?.journalId === 'string' && value.journalId.length > 0
            ? value.keys : value;
        if (value !== undefined && (!Array.isArray(keys) ||
            keys.some(item => !['sessions', 'savedUrlLists', 'multiOpenUrlOptions'].includes(item)) ||
            keys.includes(key))) {
            throw new Error(key === 'sessions' ? SESSION_RESTORE_UNRESOLVED_MESSAGE : LOCAL_RESTORE_UNRESOLVED_MESSAGE);
        }
    };
    const assertSessionRestoreSettled = async () => {
        await assertLocalRestoreSettled('sessions');
        const pending = await chrome.storage.session.get(SESSION_RESTORE_PENDING_KEY);
        if (pending[SESSION_RESTORE_PENDING_KEY]) throw new Error(SESSION_RESTORE_UNRESOLVED_MESSAGE);
    };

    const removeTabWithTimeout = async (tabId) => {
        let closeTimeout;
        try {
            return await Promise.race([
                chrome.tabs.remove(tabId).then(() => true),
                new Promise(resolve => {
                    closeTimeout = setTimeout(() => resolve(false), TAB_CLOSE_RESPONSE_TIMEOUT_MS);
                })
            ]);
        } finally {
            clearTimeout(closeTimeout);
        }
    };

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

    // Lists that fit on screen or in one run need just the final stable sort.
    // Once the limit is exceeded, keep the worst accepted item at the root.
    const sinkWorstEntry = (entries, index, compare) => {
        const start = index;
        const entry = entries[index];
        // A replacement often belongs near a leaf. Follow the worse child
        // down, then find the insertion point on this path from below. This
        // avoids comparing a long URL against the new item on every level.
        let child = index * 2 + 1;
        while (child < entries.length) {
            const right = child + 1;
            if (right < entries.length && compare(entries[right], entries[child]) > 0) child = right;
            if (index === start && compare(entries[child], entry) <= 0) return;
            entries[index] = entries[child];
            index = child;
            child = index * 2 + 1;
        }
        while (index > start) {
            const parent = Math.floor((index - 1) / 2);
            if (parent === start || compare(entries[parent], entry) >= 0) break;
            entries[index] = entries[parent];
            index = parent;
        }
        entries[index] = entry;
    };
    const buildWorstFirstHeap = (entries, compare) => {
        for (let index = Math.floor(entries.length / 2) - 1; index >= 0; index--) {
            sinkWorstEntry(entries, index, compare);
        }
    };

    // --- Tab UI Control ---
    const tabButtons = document.querySelectorAll('.tab-button');
    const tabPanes = document.querySelectorAll('.tab-pane');

    tabButtons.forEach(button => {
        button.addEventListener('click', () => {
            const targetTab = button.dataset.tab;

            tabButtons.forEach(btn => btn.classList.remove('active'));
            button.classList.add('active');

            tabPanes.forEach(pane => {
                if (pane.id === `${targetTab}-pane`) {
                    pane.classList.add('active');
                } else {
                    pane.classList.remove('active');
                }
            });
        });
    });

    // --- App Initializer Function ---
    function initializeApp(appScope, paneId) {
        const pane = document.getElementById(paneId);
        if (pane) {
            appScope(pane);
        } else {
            console.error(`Pane with ID "${paneId}" not found.`);
        }
    }

    // Track explicit user tab/window switches while a destructive session
    // operation is in progress. Tab.lastAccessed is unavailable on older
    // supported Chrome versions and must not be the sole deletion safeguard.
    const createTabInteractionTracker = () => {
        const watchedTabIds = new Set();
        const watchedTabWindowIds = new Map();
        const movementWatchedTabIds = new Set();
        const watchedGroupTabIds = new Map();
        const interactedTabIds = new Set();
        const pendingInteractions = new Map();
        const pendingWindowFocusChecks = new Set();
        let focusGeneration = 0;
        let stopped = false;

        const beginPendingInteraction = (tabId) => {
            if (stopped || !Number.isInteger(tabId)) return false;
            let pending = pendingInteractions.get(tabId);
            if (!pending) {
                pending = { count: 0 };
                pending.finished = new Promise(resolve => { pending.resolve = resolve; });
                pendingInteractions.set(tabId, pending);
            }
            pending.count++;
            return true;
        };
        const finishPendingInteraction = (tabId) => {
            const pending = pendingInteractions.get(tabId);
            if (!pending || --pending.count > 0) return;
            pendingInteractions.delete(tabId);
            pending.resolve();
        };
        const rememberWatchedTab = (tabOrId) => {
            const tabId = Number.isInteger(tabOrId) ? tabOrId : tabOrId?.id;
            if (stopped || !Number.isInteger(tabId)) return null;
            watchedTabIds.add(tabId);
            if (Number.isInteger(tabOrId?.windowId)) {
                watchedTabWindowIds.set(tabId, tabOrId.windowId);
            }
            // A focus lookup may already be in flight when create() exposes
            // this ID. Join that pending check so deletion/navigation cannot
            // proceed before the user's selected tab has been identified.
            const watchedWindowId = watchedTabWindowIds.get(tabId);
            for (const check of pendingWindowFocusChecks) {
                if ((watchedWindowId === undefined || watchedWindowId === check.windowId) &&
                    !check.tabIds.has(tabId) && beginPendingInteraction(tabId)) {
                    check.tabIds.add(tabId);
                }
            }
            return tabId;
        };
        const rememberTabInteraction = (tabId) => {
            // Focus/activation can arrive before tabs.create()/windows.create()
            // resolves and lets the caller register the new ID. Retain these
            // user interactions for later watch() calls as well. Automatic
            // background activations are still filtered by the window checks.
            if (!stopped && Number.isInteger(tabId)) {
                interactedTabIds.add(tabId);
            }
        };
        const handleTabMoved = (tabId) => {
            if (!stopped && Number.isInteger(tabId) && movementWatchedTabIds.has(tabId)) {
                interactedTabIds.add(tabId);
            }
        };
        // Chrome reports cross-window moves as detach/attach, not onMoved.
        // Restore may itself move tabs within their new window while grouping,
        // but it never moves an owned tab between windows. Track cross-window
        // moves as soon as the ID is watched, even during layout setup.
        const handleCrossWindowTabMove = (tabId) => {
            if (!stopped && Number.isInteger(tabId) && watchedTabIds.has(tabId)) {
                interactedTabIds.add(tabId);
            }
        };
        const handleTabUpdated = (tabId, changeInfo) => {
            // Split View can change without activating or moving the tab.
            if (Number.isInteger(changeInfo?.splitViewId)) rememberTabInteraction(tabId);
            // Pinning and group membership can also change and be restored
            // before the final snapshot. Ignore the restore's own layout setup,
            // then treat later changes as user interaction even if reverted.
            if (movementWatchedTabIds.has(tabId) &&
                (typeof changeInfo?.pinned === 'boolean' || Number.isInteger(changeInfo?.groupId))) {
                rememberTabInteraction(tabId);
            }
        };
        const handleTabGroupUpdated = (group) => {
            if (stopped || !Number.isInteger(group?.id)) return;
            const protectedTabIds = watchedGroupTabIds.get(group.id);
            if (!protectedTabIds) return;
            for (const tabId of protectedTabIds) rememberTabInteraction(tabId);
        };
        const handleTabActivated = async ({ tabId, windowId } = {}) => {
            if (stopped || !Number.isInteger(tabId) || !Number.isInteger(windowId)) return;
            const focusGenerationAtEvent = focusGeneration;
            beginPendingInteraction(tabId);
            try {
                // Programmatic work in an unfocused restore window can activate
                // one of its tabs (for example while collapsing a group). A
                // stable, confirmed unfocused window does not count as a user
                // interaction; uncertainty keeps the tab protected.
                const windowInfo = await chrome.windows.get(windowId, { populate: false });
                // If focus changed during the lookup, an activation in the
                // previously focused window must not disappear from the record.
                if (windowInfo?.focused !== false || focusGeneration !== focusGenerationAtEvent) {
                    rememberTabInteraction(tabId);
                }
            } catch (_) {
                // A failed focus lookup cannot prove this was an automatic
                // background activation. Preserve the tab conservatively.
                rememberTabInteraction(tabId);
            } finally {
                finishPendingInteraction(tabId);
            }
        };
        const handleWindowFocusChanged = async (windowId) => {
            if (stopped) return;
            focusGeneration += 1;
            if (!Number.isInteger(windowId) ||
                windowId === chrome.windows.WINDOW_ID_NONE) return;
            const pendingTabIds = new Set();
            const pendingCheck = { windowId, tabIds: pendingTabIds };
            pendingWindowFocusChecks.add(pendingCheck);
            for (const tabId of watchedTabIds) {
                const watchedWindowId = watchedTabWindowIds.get(tabId);
                // An ID-only registration has no window metadata. Until the
                // active-tab lookup settles, it cannot safely be excluded from
                // this focus event (including the failed-lookup fallback).
                if ((watchedWindowId === undefined || watchedWindowId === windowId) &&
                    beginPendingInteraction(tabId)) {
                    pendingTabIds.add(tabId);
                }
            }
            try {
                const [activeTab] = await chrome.tabs.query({ active: true, windowId });
                rememberTabInteraction(activeTab?.id);
            } catch (_) {
                // If the active tab cannot be identified, keep the watched tabs
                // in this window instead of treating a focus change as absent.
                for (const tabId of pendingTabIds) rememberTabInteraction(tabId);
            } finally {
                pendingWindowFocusChecks.delete(pendingCheck);
                for (const tabId of pendingTabIds) finishPendingInteraction(tabId);
            }
        };
        const handleTabsHighlighted = async ({ tabIds, windowId } = {}) => {
            if (stopped || !Array.isArray(tabIds) || !Number.isInteger(windowId)) return;
            const focusGenerationAtEvent = focusGeneration;
            const pendingTabIds = tabIds.filter(beginPendingInteraction);
            try {
                // Ctrl/Shift 다중 선택은 active 탭을 바꾸지 않을 수 있습니다.
                // 비동기 삭제/복원 중 사용자가 선택한 탭은 이후 다시 선택 해제되더라도
                // 이번 작업의 소유물로 간주하지 않도록 명시적 상호작용으로 기록합니다.
                const windowInfo = await chrome.windows.get(windowId, { populate: false });
                if (windowInfo?.focused === false && focusGeneration === focusGenerationAtEvent) return;
                for (const tabId of tabIds) rememberTabInteraction(tabId);
            } catch (_) {
                for (const tabId of tabIds) rememberTabInteraction(tabId);
            } finally {
                for (const tabId of pendingTabIds) finishPendingInteraction(tabId);
            }
        };

        chrome.tabs.onActivated.addListener(handleTabActivated);
        if (chrome.tabs.onHighlighted) chrome.tabs.onHighlighted.addListener(handleTabsHighlighted);
        if (chrome.tabs.onMoved) chrome.tabs.onMoved.addListener(handleTabMoved);
        if (chrome.tabs.onDetached) chrome.tabs.onDetached.addListener(handleCrossWindowTabMove);
        if (chrome.tabs.onAttached) chrome.tabs.onAttached.addListener(handleCrossWindowTabMove);
        if (chrome.tabs.onUpdated) chrome.tabs.onUpdated.addListener(handleTabUpdated);
        if (chrome.tabGroups?.onUpdated) chrome.tabGroups.onUpdated.addListener(handleTabGroupUpdated);
        chrome.windows.onFocusChanged.addListener(handleWindowFocusChanged);

        return {
            watch(tabOrId) {
                rememberWatchedTab(tabOrId);
            },
            // Movement tracking is opt-in because session restore itself pins and
            // groups neutral tabs before navigation, which can legitimately move
            // them. Call this only after extension-initiated layout work is done.
            watchMovement(tabOrId) {
                const tabId = rememberWatchedTab(tabOrId);
                if (tabId !== null) movementWatchedTabIds.add(tabId);
            },
            watchGroup(tabOrId, groupId) {
                if (!Number.isInteger(groupId) || groupId < 0) return;
                const tabId = rememberWatchedTab(tabOrId);
                if (tabId === null) return;
                if (!watchedGroupTabIds.has(groupId)) watchedGroupTabIds.set(groupId, new Set());
                watchedGroupTabIds.get(groupId).add(tabId);
            },
            hasInteracted(tabId) {
                // Window focus checks are asynchronous. A destructive operation
                // must keep a tab while its highlight/activation is being checked.
                return interactedTabIds.has(tabId) || pendingInteractions.has(tabId);
            },
            getPendingInteraction(tabId) {
                return pendingInteractions.get(tabId)?.finished;
            },
            stop() {
                if (stopped) return;
                stopped = true;
                chrome.tabs.onActivated.removeListener(handleTabActivated);
                if (chrome.tabs.onHighlighted) chrome.tabs.onHighlighted.removeListener(handleTabsHighlighted);
                if (chrome.tabs.onMoved) chrome.tabs.onMoved.removeListener(handleTabMoved);
                if (chrome.tabs.onDetached) chrome.tabs.onDetached.removeListener(handleCrossWindowTabMove);
                if (chrome.tabs.onAttached) chrome.tabs.onAttached.removeListener(handleCrossWindowTabMove);
                if (chrome.tabs.onUpdated) chrome.tabs.onUpdated.removeListener(handleTabUpdated);
                if (chrome.tabGroups?.onUpdated) chrome.tabGroups.onUpdated.removeListener(handleTabGroupUpdated);
                chrome.windows.onFocusChanged.removeListener(handleWindowFocusChanged);
                watchedTabIds.clear();
                watchedTabWindowIds.clear();
                movementWatchedTabIds.clear();
                watchedGroupTabIds.clear();
                interactedTabIds.clear();
                for (const pending of pendingInteractions.values()) pending.resolve();
                pendingInteractions.clear();
                pendingWindowFocusChecks.clear();
            }
        };
    };

    // --- "여러 URL 열기" App Logic (Scoped IIFE) ---
    const lunaToolsApp = (function(pane) {
        const CONFIG = {
            TEXT: {
                RUN: '실행하기 (Ctrl+Enter)',
                RUN_COUNT: (count) => `🚀 ${count}개 URL 실행`,
                PAUSE: '⏸️ 일시 정지',
                RESUME: '▶️ 계속하기',
                RESTART: '🔄️ 새로 시작하기',
                IDLE: 'URL 목록을 입력하거나 붙여넣어 주세요.',
                EMPTY_INPUT: 'URL이 없습니다. 목록을 확인해주세요.',
                PAUSED_BY_USER: '⏸️ 사용자에 의해 일시 정지됨.',
                STOPPED_BY_USER: '작업이 사용자에 의해 종료되었습니다.',
                PROCESS_COMPLETE: (total, success, failed) => `🎉 총 ${total}개 실행 완료 (성공: ${success}, 실패: ${failed})`,
                PROGRESS: (opened, total, remaining) => `⏳ 총 ${total}개 | ${opened}개 열림 | ${remaining}개 남음`,
                SELECT_LIST_PLACEHOLDER: '저장된 목록 선택...'
            },
            CSS: {
                REMOVING_CLASS: 'removing', PROCESSING_CLASS: 'processing', ERROR_CLASS: 'error', COMPLETE_CLASS: 'complete', SUCCESS_BTN_CLASS: 'success'
            },
            SELECTOR: {
                MAIN_CONTAINER: '.main-container',
                HEADER: '.header',
                SECTION_CARD_CONTAINER: '.section-card-container',
                URL_INPUT: '#urlInput', INTERVAL_INPUT: '#intervalInput', REMOVE_DUPLICATES_CHECKBOX: '#removeDuplicates',
                SORT_URLS_BEFORE_RUN_CHECKBOX: '#sortUrlsBeforeRun',
                FOCUS_LOCK_CHECKBOX: '#focusLock', DELAY_LOADING_CHECKBOX: '#delayLoading',
                PLAY_SOUND_CHECKBOX: '#playSound',
                START_RUN_BUTTON: '#startRunButton',
                PAUSE_RESUME_BUTTON: '#pauseResumeButton',
                STOP_PROCESS_BUTTON: '#stopProcessButton',
                PROGRESS_STATS: '#progressStats', PROGRESS_BAR: '#progressBar',
                URL_QUEUE: '#urlQueue', OPTIONS_LIST: '.options-list',
                OPTIONS_LIST_WRAPPER: '.options-list-wrapper',
                CLEAR_BUTTON: '#clearButton',
                SORT_URLS_BUTTON: '#sortUrlsButton', DEDUPLICATE_URLS_BUTTON: '#deduplicateUrlsButton',
                CANCEL_EDIT_BUTTON: '#cancelEditButton',
                NEW_LIST_BUTTON: '#newListButton',
                SAVE_LIST_BUTTON: '#saveListButton', DELETE_LIST_BUTTON: '#deleteListButton',
                RENAME_LIST_BUTTON: '#renameListButton', SAVED_LISTS_DROPDOWN: '#savedListsDropdown',
                GET_ALL_TABS_BUTTON: '#getAllTabsButton',
                GET_CURRENT_TABS_BUTTON: '#getCurrentTabsButton', IMPORT_BUTTON: '#importButton', EXPORT_BUTTON: '#exportButton', IMPORT_FILE_INPUT: '#importFileInput',
                CURRENT_LIST_INDICATOR: '#currentListIndicator',
                MODAL_OVERLAY: '#modal-overlay', MODAL_HEADER: '#modal-header', MODAL_BODY: '#modal-body',
                MODAL_FOOTER: '.modal-footer', MODAL_CANCEL_BTN: '#modal-cancel-btn', MODAL_CONFIRM_BTN: '#modal-confirm-btn', TOAST_CONTAINER: '#toast-container',
                INPUT_WRAPPER: '.input-wrapper',
                INPUT_WRAPPER_CONTENT: '.input-wrapper-content',
                INPUT_CONTROL_BUTTONS_WRAPPER: '#input-control-buttons-wrapper',
                RUNNING_WRAPPER: '.running-wrapper',
                RUNNING_WRAPPER_STICKY_HEADER: '.running-wrapper-sticky-header',
                RUNNING_WRAPPER_SCROLLABLE_CONTENT: '.running-wrapper-scrollable-content'
            },
            STORAGE_KEY: 'multiOpenUrlOptions',
            URL_LISTS_KEY: 'savedUrlLists',
            DEFAULT_OPTIONS: {
                interval: 2, removeDuplicates: true, focusLock: true, delayLoading: false, sortUrlsBeforeRun: true, playSound: true
            },
            FADE_DURATION: 300,
            MAX_IMPORT_FILE_SIZE_BYTES: 32 * 1024 * 1024,
            // Import stores a list for editing; the smaller execution limit
            // applies only when opening tabs. Bound import separately so a
            // large text file cannot create an unbounded Set or output string.
            MAX_IMPORT_URLS: 100000,
            MAX_IMPORT_URL_TEXT_LENGTH: 32 * 1024 * 1024,
            MAX_URLS_PER_RUN: 300,
            MAX_URL_LENGTH: 2048,
            MAX_LIST_NAME_LENGTH: 200,
            DELAY_LOADING_NAVIGATION_WAIT_MS: 2500,
            MIN_INTERVAL_SECONDS: 0.1,
            // setTimeout() uses a signed 32-bit millisecond delay in Chromium.
            MAX_INTERVAL_SECONDS: Math.floor(0x7FFFFFFF / 1000)
        };

        const UI = Object.keys(CONFIG.SELECTOR).reduce((acc, key) => {
            const selector = CONFIG.SELECTOR[key];
            if (selector) {
                const element = pane.querySelector(selector);
                if (element) {
                     acc[key.toLowerCase().replace(/_([a-z])/g, g => g[1].toUpperCase())] = element;
                } else {
                    // console.warn(`UI element not found for selector: ${selector}`);
                    acc[key.toLowerCase().replace(/_([a-z])/g, g => g[1].toUpperCase())] = null;
                }
            }
            return acc;
        }, {});

        const state = {
            intervalId: null, isPaused: false, urlsToProcess: [], currentUrlIndex: 0, errorCount: 0,
            isDirty: false, loadedListName: null, originalLoadedListUrls: null,
            currentView: 'input',
            isInitialLoad: true,
            currentRunId: 0,
            // Keep every tab of one run in the browser window that owns this panel.
            targetWindowId: null,
            isPreparingRun: false,
            runOptionsReady: false,
            runEditorSnapshot: null,
            processingRunId: null,
            completionRunId: null,
            unprocessedInputCount: 0
        };
        let savedListMutationQueue = Promise.resolve();
        let savedListLoadGeneration = 0;
        let listEditorGeneration = 0;
        let listLoadGeneration = 0;
        let listSortGeneration = 0;
        let pendingRunOptionWrites = 0;
        let runOptionRefreshNeeded = false;
        let runOptionRefreshGeneration = 0;

        const captureListEditorState = () => ({
            generation: listEditorGeneration,
            loadedListName: state.loadedListName,
            urls: UI.urlInput ? UI.urlInput.value : ''
        });

        const isSameListEditor = (snapshot) =>
            snapshot.generation === listEditorGeneration &&
            snapshot.loadedListName === state.loadedListName;

        const isListEditorUnchanged = (snapshot) =>
            isSameListEditor(snapshot) &&
            snapshot.urls === (UI.urlInput ? UI.urlInput.value : '');

        const applySavedListToEditor = (snapshot, listName, savedUrls) => {
            if (!isSameListEditor(snapshot)) return false;

            // Storage completes asynchronously. Only the captured input was
            // saved; later edits must retain their unsaved-change protection.
            const hasLaterEdits = !isListEditorUnchanged(snapshot);
            if (state.loadedListName !== listName) listEditorGeneration++;
            state.loadedListName = listName;
            state.originalLoadedListUrls = savedUrls;
            state.isDirty = hasLaterEdits;
            return true;
        };

        const canAutoFocusUrlInput = () => (
            UI.urlInput &&
            !UI.urlInput.disabled &&
            state.currentView === 'input' &&
            pane.classList.contains('active') &&
            (!UI.modalOverlay || !UI.modalOverlay.classList.contains('visible')) &&
            document.visibilityState !== 'hidden'
        );

        const focusUrlInput = () => {
            if (!canAutoFocusUrlInput()) return;

            try {
                UI.urlInput.focus({ preventScroll: true });
            } catch (_) {
                UI.urlInput.focus();
            }

            const cursorPosition = UI.urlInput.value.length;
            try {
                UI.urlInput.setSelectionRange(cursorPosition, cursorPosition);
            } catch (_) {
                // 일부 브라우저/상태에서 selectionRange가 실패해도 포커스 자체는 유지합니다.
            }
        };

        let urlInputAutoFocusGeneration = 0;

        const cancelPendingUrlInputAutoFocus = () => {
            urlInputAutoFocusGeneration++;
        };

        const hasUserFocusedAnotherControl = () => {
            const activeElement = document.activeElement;
            return Boolean(
                activeElement &&
                activeElement !== document.body &&
                activeElement !== document.documentElement &&
                activeElement !== UI.urlInput
            );
        };

        const focusUrlInputWhenPanelIsReady = ({ force = false } = {}) => {
            const generation = ++urlInputAutoFocusGeneration;
            const attemptFocus = () => {
                if (generation !== urlInputAutoFocusGeneration) return;
                if (!force && hasUserFocusedAnotherControl()) {
                    cancelPendingUrlInputAutoFocus();
                    return;
                }
                focusUrlInput();
            };

            requestAnimationFrame(attemptFocus);
            setTimeout(attemptFocus, 80);
            setTimeout(attemptFocus, 250);
            setTimeout(attemptFocus, 600);
        };

        // 예약된 재포커스보다 사용자의 직접 조작을 항상 우선합니다.
        // URL 입력칸 자체의 클릭·드래그·Ctrl+A도 사용자의 편집입니다.
        // 예약된 setSelectionRange()가 선택 영역이나 커서를 끝으로 되돌리지 않습니다.
        pane.addEventListener('pointerdown', cancelPendingUrlInputAutoFocus, true);
        pane.addEventListener('keydown', cancelPendingUrlInputAutoFocus, true);
        pane.addEventListener('focusin', (event) => {
            if (event.target !== UI.urlInput) {
                cancelPendingUrlInputAutoFocus();
            }
        }, true);

        const HTML_ESCAPE_VALUES = Object.freeze({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;',
            '`': '&#96;'
        });
        const escapeHtml = (value) => String(value ?? '').replace(/[&<>"'`]/g, ch => HTML_ESCAPE_VALUES[ch]);

        const OPENABLE_URL_PROTOCOLS = new Set(['http:', 'https:']);
        const URL_CONTROL_CHARACTER_REGEX = /[\u0000-\u001F\u007F]/u;
        const HOSTNAME_REGEX = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
        const IPV4_HOSTNAME_REGEX = /^(?:\d{1,3}\.){3}\d{1,3}$/;
        const IPV6_HOSTNAME_REGEX = /^\[[0-9a-f:.]+\]$/i;

        const isValidOpenableHostname = (hostname) => {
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

        const normalizeUrlForOpening = (rawUrl, listState = null) => {
            if (typeof rawUrl !== 'string') return null;
            const trimmed = rawUrl.trim();
            if (!trimmed || trimmed.length > CONFIG.MAX_URL_LENGTH || URL_CONTROL_CHARACTER_REGEX.test(trimmed)) return null;
            // Relative paths and protocol-relative URLs must not be reinterpreted as external domains.
            if (/^[\\/]/.test(trimmed)) return null;

            const hasOpenableScheme = /^https?:\/\//i.test(trimmed);
            const protocolMatch = !hasOpenableScheme && trimmed.match(/^([a-z][a-z0-9+.-]*):/i);

            // Bare host:port values are accepted, but explicit unsafe schemes are rejected.
            if (protocolMatch) {
                const candidateScheme = protocolMatch[1].toLowerCase();
                const valueAfterColon = trimmed.slice(protocolMatch[0].length);
                const looksLikeBareHostWithPort =
                    (candidateScheme.includes('.') || candidateScheme === 'localhost') && /^\d+(?:[/?#]|$)/.test(valueAfterColon);
                if (!looksLikeBareHostWithPort) return null;
            }

            const candidate = hasOpenableScheme ? trimmed : `https://${trimmed}`;
            try {
                const parsed = new URL(candidate);
                if (!OPENABLE_URL_PROTOCOLS.has(parsed.protocol)) return null;
                const hostname = parsed.hostname;
                if (hostname !== listState?.validHost) {
                    if (!isValidOpenableHostname(hostname)) return null;
                    if (listState) listState.validHost = hostname;
                }
                const href = parsed.href;
                if (href.length > CONFIG.MAX_URL_LENGTH) return null;
                if (parsed.username || parsed.password) return null;
                return href;
            } catch (_) {
                return null;
            }
        };

        // One bounded cache per list operation. Only exact trimmed input
        // shares a result. Duplicate counting still uses the canonical URL.
        const createListUrlNormalizer = () => {
            const state = { validHost: null };
            let cache = new Map();
            let misses = 0;
            return trimmed => {
                if (!cache) return normalizeUrlForOpening(trimmed, state);
                if (!trimmed || trimmed.length > CONFIG.MAX_URL_LENGTH) return null;
                const cached = cache.get(trimmed);
                if (cached !== undefined) {
                    misses = 0;
                    return cached;
                }
                const normalized = normalizeUrlForOpening(trimmed, state);
                // Stop hashing whole lines on long, mostly distinct lists.
                if (++misses > 256) cache = null;
                else if (cache.size < 256) cache.set(trimmed, normalized);
                return normalized;
            };
        };

        const getTabNavigationUrlForImport = (tab) => {
            const pendingUrl = typeof tab?.pendingUrl === 'string' ? tab.pendingUrl.trim() : '';
            const committedUrl = typeof tab?.url === 'string' ? tab.url.trim() : '';

            // pendingUrl is the tab's current navigation target; url is only
            // the last committed page. Never fall back while a navigation is
            // in flight, even when that pending target is unsupported.
            return pendingUrl || committedUrl;
        };

        // Read LF, CRLF and CR without copying a large file just to normalize it.
        // Yield between batches so a maximum-size TXT file cannot monopolize the panel.
        const visitUrlTextLines = async (inputText, visitLine, isCancelled = () => false) => {
            const text = String(inputText ?? '');
            // Textarea values use LF. Only mixed/CR input needs regex matches.
            const lineBreak = text.includes('\r') ? /\r\n?|\n/g : null;
            let start = 0;
            let lineCount = 0;
            let lastYieldAt = performance.now();

            // Only a yield can admit a user edit. Reading the full textarea
            // every 256 lines can otherwise copy a large value many times.
            // The synchronous visitor can still stop immediately at an import cap.
            if (isCancelled()) return false;
            while (start <= text.length) {
                const end = lineBreak ? (lineBreak.exec(text)?.index ?? -1) : text.indexOf('\n', start);
                if (visitLine(text.slice(start, end < 0 ? text.length : end)) === false) return false;
                if (end < 0) break;
                start = lineBreak ? lineBreak.lastIndex : end + 1;
                lineCount++;

                if ((lineCount & 255) === 0 && performance.now() - lastYieldAt >= 12) {
                    await new Promise(resolve => setTimeout(resolve, 0));
                    if (isCancelled()) return false;
                    lastYieldAt = performance.now();
                }
            }
            return !isCancelled();
        };

        const sortUrlEditor = async () => {
            if (!UI.urlInput || state.currentView !== 'input' || state.isPreparingRun) return;
            const generation = ++listSortGeneration;
            const snapshot = captureListEditorState();
            const runId = state.currentRunId;
            const isCancelled = () => generation !== listSortGeneration ||
                state.currentView !== 'input' || state.isPreparingRun ||
                state.currentRunId !== runId || !isListEditorUnchanged(snapshot);

            try {
                let urls = [];
                const compare = new Intl.Collator(undefined, { sensitivity: 'base' }).compare;
                let runLength = 0;
                let descending = false;
                const completed = await visitUrlTextLines(snapshot.urls, line => {
                    const url = line.trim();
                    if (!url) return;
                    // A descending run must be strict. Reversing ties would
                    // change the relative order of case- or accent-equivalent URLs.
                    if (!urls.length) runLength = 1;
                    else if (runLength === urls.length) {
                        const falls = compare(urls[urls.length - 1], url) > 0;
                        if (urls.length === 1) descending = falls;
                        if (falls === descending) runLength++;
                    }
                    urls.push(url);
                }, isCancelled);
                if (!completed || urls.length === 0) return;

                // Reuse one collator and yield during a stable merge sort.
                // Per-comparison localeCompare options and one synchronous
                // full sort can otherwise block this panel for many seconds.
                // Native stable sort avoids allocating a second array and
                // walking merge passes for ordinary short URL lists. Keep the
                // sliced merge path for large counts or very long input.
                if (runLength !== urls.length && urls.length <= 512 && snapshot.urls.length <= 262144) {
                    urls.sort(compare);
                    runLength = urls.length;
                    descending = false;
                }
                let operations = 0;
                let lastYieldAt = performance.now();
                if (descending) {
                    for (let i = 0, j = runLength - 1; i < j; i++, j--) {
                        const entry = urls[i];
                        urls[i] = urls[j];
                        urls[j] = entry;
                        if ((++operations & 2047) === 0 && performance.now() - lastYieldAt >= 12) {
                            await new Promise(resolve => setTimeout(resolve, 0));
                            if (isCancelled()) return;
                            lastYieldAt = performance.now();
                        }
                    }
                }
                // Seed the ordered prefix into both buffers once. At each
                // width, complete merge blocks inside that prefix are already
                // correct in either buffer. Only boundary/tail blocks need work.
                let buffer = runLength === urls.length ? null : new Array(urls.length);
                if (buffer) {
                    const seededPrefixLength = runLength - (runLength % 2);
                    for (let i = 0; i < seededPrefixLength; i++) {
                        buffer[i] = urls[i];
                        if ((++operations & 2047) === 0 && performance.now() - lastYieldAt >= 12) {
                            await new Promise(resolve => setTimeout(resolve, 0));
                            if (isCancelled()) return;
                            lastYieldAt = performance.now();
                        }
                    }
                }
                for (let width = 1; buffer && width < urls.length; width *= 2) {
                    const firstMergeStart = Math.floor(runLength / (width * 2)) * (width * 2);
                    for (let start = firstMergeStart; start < urls.length; start += width * 2) {
                        const middle = Math.min(start + width, urls.length);
                        const end = Math.min(start + width * 2, urls.length);
                        // Both halves are sorted already. When their
                        // boundary is ordered, copy without per-item collation.
                        const inOrder = end <= runLength || middle === end ||
                            compare(urls[middle - 1], urls[middle]) <= 0;
                        let left = start;
                        let right = inOrder ? end : middle;
                        for (let output = start; output < end; output++) {
                            buffer[output] = right >= end ||
                                (left < middle && compare(urls[left], urls[right]) <= 0)
                                ? urls[left++] : urls[right++];
                            if ((++operations & 2047) === 0 && performance.now() - lastYieldAt >= 12) {
                                await new Promise(resolve => setTimeout(resolve, 0));
                                if (isCancelled()) return;
                                lastYieldAt = performance.now();
                            }
                        }
                    }
                    const previousBuffer = urls;
                    urls = buffer;
                    buffer = previousBuffer;
                }

                if (isCancelled()) return;
                const newValue = urls.join('\n') + '\n';
                if (UI.urlInput.value !== newValue) {
                    UI.urlInput.value = newValue;
                    state.isDirty = true;
                    if (!state.loadedListName) state.originalLoadedListUrls = null;
                    updateButtonState();
                    scheduleSetCardHeight();
                }
            } catch (error) {
                console.error('Failed to sort URL list:', error);
                Toast.show('목록 정렬에 실패했습니다. 입력 내용은 유지됩니다.', 'error', 5000);
            }
        };

        const deduplicateUrlEditor = async () => {
            if (!UI.urlInput || state.currentView !== 'input' || state.isPreparingRun) return;
            // Share the generation with sorting so only the latest editor
            // operation may apply its result after yielding to user input.
            const generation = ++listSortGeneration;
            const snapshot = captureListEditorState();
            const runId = state.currentRunId;
            const isCancelled = () => generation !== listSortGeneration ||
                state.currentView !== 'input' || state.isPreparingRun ||
                state.currentRunId !== runId || !isListEditorUnchanged(snapshot);

            try {
                // Do not split/map/filter the entire input into several arrays.
                // Blank and repeated lines need no storage; retain only the
                // first occurrence of each trimmed line, in its original order.
                const uniqueUrls = new Set();
                let lineCount = 0;
                let trimmedAny = false;
                const completed = await visitUrlTextLines(snapshot.urls, line => {
                    const url = line.trim();
                    lineCount++;
                    if (url.length !== line.length) trimmedAny = true;
                    if (url) uniqueUrls.add(url);
                }, isCancelled);
                if (!completed || isCancelled() || uniqueUrls.size === 0) return;

                // An unchanged LF list needs no second array or full-size join.
                // Any internal blank, duplicate, trimming or CR forces a rebuild.
                const endsWithLF = snapshot.urls.endsWith('\n');
                const unchangedLines = !trimmedAny && uniqueUrls.size === lineCount - (endsWithLF ? 1 : 0) &&
                    !snapshot.urls.includes('\r');
                const newValue = unchangedLines
                    ? (endsWithLF ? snapshot.urls : snapshot.urls + '\n')
                    : [...uniqueUrls].join('\n') + '\n';
                if (UI.urlInput.value !== newValue) {
                    UI.urlInput.value = newValue;
                    state.isDirty = true;
                    if (!state.loadedListName) state.originalLoadedListUrls = null;
                    updateButtonState();
                    scheduleSetCardHeight();
                }
            } catch (error) {
                console.error('Failed to deduplicate URL list:', error);
                Toast.show('중복 제거에 실패했습니다. 입력 내용은 유지됩니다.', 'error', 5000);
            }
        };

        const prepareUrlsForRun = async (rawText, isCancelled = () => false) => {
            const urls = [];
            const stats = { invalid: 0, tooLong: 0, duplicate: 0, overLimit: 0 };
            const shouldSort = Boolean(UI.sortUrlsBeforeRunCheckbox?.checked);
            const normalizeLine = createListUrlNormalizer();
            const seenUrls = UI.removeDuplicatesCheckbox?.checked ? new Set() : null;
            const compareUrls = shouldSort ? new Intl.Collator(undefined, { sensitivity: 'base' }).compare : null;
            const compareEntries = (a, b) => compareUrls(a.url, b.url) || a.order - b.order;
            let acceptedCount = 0;

            const completed = await visitUrlTextLines(rawText, (rawUrl) => {
                if (typeof rawUrl !== 'string') {
                    stats.invalid += 1;
                    return;
                }

                const trimmed = rawUrl.trim();
                if (!trimmed) return;
                if (trimmed.length > CONFIG.MAX_URL_LENGTH) {
                    stats.tooLong += 1;
                    return;
                }

                const normalizedUrl = normalizeLine(trimmed);
                if (!normalizedUrl) {
                    stats.invalid += 1;
                    return;
                }
                if (seenUrls) {
                    if (seenUrls.has(normalizedUrl)) {
                        stats.duplicate += 1;
                        return;
                    }
                    seenUrls.add(normalizedUrl);
                }

                const order = acceptedCount++;
                if (!shouldSort) {
                    if (urls.length < CONFIG.MAX_URLS_PER_RUN) urls.push(normalizedUrl);
                    return;
                }

                // A worst-first heap retains the same first 300 entries as a
                // stable full sort, including URLs equal under base collation.
                if (urls.length < CONFIG.MAX_URLS_PER_RUN) {
                    urls.push({ url: normalizedUrl, order });
                    return;
                }
                if (order === CONFIG.MAX_URLS_PER_RUN) buildWorstFirstHeap(urls, compareEntries);
                // A later collation tie cannot improve the worst entry.
                const worst = urls[0];
                if (compareUrls(normalizedUrl, worst.url) < 0) {
                    worst.url = normalizedUrl;
                    worst.order = order;
                    sinkWorstEntry(urls, 0, compareEntries);
                }
            }, isCancelled);
            if (!completed) return null;

            stats.overLimit = Math.max(0, acceptedCount - CONFIG.MAX_URLS_PER_RUN);
            return {
                urls: shouldSort ? urls.sort(compareEntries).map(entry => entry.url) : urls,
                ...stats
            };
        };

        let urlDisplayCountCache = null;
        const countRunnableUrlsForDisplay = (text) => {
            const removeDuplicates = Boolean(UI.removeDuplicatesCheckbox?.checked);
            const previous = urlDisplayCountCache;
            if (previous && previous.removeDuplicates === removeDuplicates) {
                if (previous.text === text) return previous;
                // A completed prefix ending in LF already fills the display cap.
                // Any edit after that boundary cannot affect this count. The
                // actual run still validates and sorts the entire current text.
                if (previous.cappedEnd && text.length >= previous.cappedEnd &&
                    text.startsWith(previous.text.slice(0, previous.cappedEnd))) {
                    previous.text = text;
                    return previous;
                }
            }

            if (previous?.pending) clearTimeout(previous.timerId);
            const scan = { text, removeDuplicates, count: 0, hasText: false, pending: true, timerId: null, cappedEnd: 0 };
            urlDisplayCountCache = scan;
            // One line cannot have a duplicate, and needs no chunk scheduler.
            const firstBreak = text.indexOf('\n');
            if (firstBreak < 0 || firstBreak === text.length - 1) {
                const line = text.trim();
                scan.hasText = Boolean(line);
                scan.count = line && normalizeUrlForOpening(line) ? 1 : 0;
                scan.pending = false;
                return scan;
            }
            // Keep only the completed LF-terminated lines of the last count.
            // Editing the final line must be able to *remove* its old URL.
            // A changed prefix, option change or unfinished scan starts fresh.
            const prefix = previous?.removeDuplicates === removeDuplicates && !previous.pending
                ? previous.prefix : null;
            const reuse = prefix && text.length >= prefix.end &&
                text.startsWith(previous.text.slice(0, prefix.end));
            const normalizeLine = createListUrlNormalizer();
            const seenUrls = removeDuplicates ? (reuse ? prefix.seenUrls : new Set()) : null;
            let start = 0;
            if (reuse) {
                start = prefix.end;
                scan.count = prefix.count;
                scan.hasText = prefix.hasText;
            }
            const processChunk = () => {
                if (urlDisplayCountCache !== scan) return;
                scan.timerId = null;
                const startedAt = performance.now();
                let lines = 0;
                while (start <= text.length) {
                    const end = start === 0 ? firstBreak : text.indexOf('\n', start);
                    if (end < 0) {
                        // The private set transfers to the next scan. It never
                        // includes the editable tail and holds at most 299 URLs.
                        scan.prefix = { end: start, count: scan.count, hasText: scan.hasText, seenUrls };
                    }
                    const trimmed = text.slice(start, end < 0 ? text.length : end).trim();
                    if (trimmed) {
                        scan.hasText = true;
                        const normalizedUrl = normalizeLine(trimmed);
                        if (normalizedUrl) {
                            if (!seenUrls) scan.count++;
                            else if (end >= 0) scan.count = seenUrls.add(normalizedUrl).size;
                            else if (!seenUrls.has(normalizedUrl)) scan.count++;
                        }
                    }

                    if (end < 0 || scan.count === CONFIG.MAX_URLS_PER_RUN) {
                        if (end >= 0) scan.cappedEnd = end + 1;
                        scan.pending = false;
                        return;
                    }
                    start = end + 1;
                    // The 300-URL cap does not bound duplicate/invalid lines.
                    // Yield while counting those too, and abandon obsolete scans.
                    if ((++lines & 63) === 0 && performance.now() - startedAt >= 8) break;
                }
                scan.timerId = setTimeout(() => {
                    if (urlDisplayCountCache !== scan) return;
                    processChunk();
                    if (!scan.pending) updateButtonState();
                }, 0);
            };
            processChunk();
            return scan;
        };

        const showSkippedUrlNotice = ({ invalid = 0, tooLong = 0, duplicate = 0, overLimit = 0 }) => {
            const parts = [];
            if (invalid > 0) parts.push(`형식 오류 ${invalid}개`);
            if (tooLong > 0) parts.push(`길이 초과 ${tooLong}개`);
            if (duplicate > 0) parts.push(`중복 제외 ${duplicate}개`);
            if (overLimit > 0) parts.push(`최대 ${CONFIG.MAX_URLS_PER_RUN}개 초과 ${overLimit}개`);
            if (parts.length > 0) {
                Toast.show(`일부 URL을 제외했습니다. (${parts.join(', ')})`, 'info', 6000);
            }
        };

        const RESERVED_OBJECT_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
        const CONTROL_CHARACTER_REGEX = /[\u0000-\u001F\u007F]/;
        const hasOwnListKey = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
        const isReservedObjectKey = (key) => RESERVED_OBJECT_KEYS.has(String(key));
        const normalizeListName = (name) => String(name ?? '').trim().replace(/\s+/g, ' ');
        const generateUniqueListName = (baseName, usedNames, nextSuffixByBase = null) => {
            const used = usedNames instanceof Set ? usedNames : new Set(usedNames || []);
            const maxLength = CONFIG.MAX_LIST_NAME_LENGTH;
            const fallbackName = 'URL 목록';
            const normalizedBase = normalizeListName(baseName).slice(0, maxLength).trim() || fallbackName;

            if (!used.has(normalizedBase)) return normalizedBase;

            // Reuse the next suffix within an additive import batch. Starting
            // at 2 for every collision repeatedly scans all earlier names.
            let counter = nextSuffixByBase?.get(normalizedBase) || 2;
            let candidate;
            do {
                const suffix = ` (${counter++})`;
                const availableLength = Math.max(1, maxLength - suffix.length);
                const truncatedBase = normalizedBase.slice(0, availableLength).trimEnd() || fallbackName.slice(0, availableLength);
                candidate = `${truncatedBase}${suffix}`;
            } while (used.has(candidate));

            nextSuffixByBase?.set(normalizedBase, counter);
            return candidate;
        };
        const isValidNormalizedListName = (normalizedName) => {
            return Boolean(normalizedName) &&
                normalizedName.length <= CONFIG.MAX_LIST_NAME_LENGTH &&
                !CONTROL_CHARACTER_REGEX.test(normalizedName) &&
                !isReservedObjectKey(normalizedName);
        };

        const toSafeListMap = (value) => {
            const safeMap = Object.create(null);
            if (!value || typeof value !== 'object' || Array.isArray(value)) return safeMap;

            let usedNames, nextSuffixByBase;
            for (const key of Object.keys(value)) {
                const list = value[key];
                let normalizedName = normalizeListName(key);
                if (!isValidNormalizedListName(normalizedName)) continue;
                if (!list || typeof list !== 'object' || Array.isArray(list) || typeof list.urls !== 'string') continue;
                if (hasOwnListKey(safeMap, normalizedName)) {
                    usedNames ??= new Set(Object.keys(safeMap));
                    nextSuffixByBase ??= new Map();
                    normalizedName = generateUniqueListName(normalizedName, usedNames, nextSuffixByBase);
                }
                usedNames?.add(normalizedName);
                safeMap[normalizedName] = {
                    urls: list.urls,
                    createdAt: typeof list.createdAt === 'string' ? list.createdAt : new Date().toISOString()
                };
            }
            return safeMap;
        };

        const countStoredUrlLines = (urlsText) => {
            if (typeof urlsText !== 'string' || urlsText.length === 0) return 0;

            // URL editor text normally uses LF. Native indexOf skips a long
            // URL in one operation, with no per-line substring allocation.
            let count = 0;
            if (!urlsText.includes('\r')) {
                let start = 0;
                let end;
                while ((end = urlsText.indexOf('\n', start)) !== -1) {
                    if (end > start) count++;
                    start = end + 1;
                }
                return count + (start < urlsText.length ? 1 : 0);
            }
            // Mixed legacy CR/LF input keeps the original boundary behavior.
            // Both characters in CRLF are boundaries; the empty line is ignored.
            let lineStart = 0;
            for (let index = 0; index < urlsText.length; index += 1) {
                const character = urlsText.charCodeAt(index);
                if (character !== 10 && character !== 13) continue;
                if (index > lineStart) count += 1;
                lineStart = index + 1;
            }
            return count + (lineStart < urlsText.length ? 1 : 0);
        };

        const parseStoredListMap = (value) => {
            const safeMap = Object.create(null);
            if (value === undefined) return safeMap;
            if (!value || typeof value !== 'object' || Array.isArray(value)) {
                throw new Error('저장된 URL 목록 데이터의 형식이 올바르지 않습니다.');
            }

            for (const key of Object.keys(value)) {
                const list = value[key];
                const normalizedName = normalizeListName(key);
                if (!isValidNormalizedListName(normalizedName)) {
                    throw new Error(`저장된 URL 목록 '${key}'의 이름이 올바르지 않습니다.`);
                }
                if (!list || typeof list !== 'object' || Array.isArray(list) || typeof list.urls !== 'string') {
                    throw new Error(`저장된 URL 목록 '${key}'의 데이터가 손상되었습니다.`);
                }
                if (hasOwnListKey(safeMap, normalizedName)) {
                    throw new Error(`저장된 URL 목록 '${key}'의 이름이 다른 목록과 충돌합니다.`);
                }
                safeMap[normalizedName] = {
                    urls: list.urls,
                    createdAt: typeof list.createdAt === 'string' ? list.createdAt : new Date().toISOString()
                };
            }
            return safeMap;
        };

        const assertSafeListName = (name) => {
            const normalizedName = normalizeListName(name);
            if (!normalizedName) {
                Toast.show('목록 이름은 비워둘 수 없습니다.', 'error');
                return false;
            }
            if (normalizedName.length > CONFIG.MAX_LIST_NAME_LENGTH) {
                Toast.show(`목록 이름은 ${CONFIG.MAX_LIST_NAME_LENGTH}자를 초과할 수 없습니다.`, 'error');
                return false;
            }
            if (CONTROL_CHARACTER_REGEX.test(normalizedName)) {
                Toast.show('목록 이름에 제어 문자는 사용할 수 없습니다.', 'error');
                return false;
            }
            if (isReservedObjectKey(normalizedName)) {
                Toast.show('사용할 수 없는 목록 이름입니다. 다른 이름을 입력해주세요.', 'error');
                return false;
            }
            return true;
        };

        const parseHtmlFragmentWithNativeSanitizer = (html, sanitizerConfig) => {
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
        };

        const MODAL_HTML_SANITIZER_CONFIG = {
            elements: ['strong', 'br', 'input'],
            attributes: ['id', 'type', 'value', 'placeholder', 'maxlength', 'min', 'max', 'step', 'class', 'autocomplete'],
            comments: false,
            dataAttributes: false
        };

        const createSafeModalFragment = (html) => {
            const fragment = document.createDocumentFragment();
            const sourceFragment = parseHtmlFragmentWithNativeSanitizer(html, MODAL_HTML_SANITIZER_CONFIG);

            const allowedTags = new Set(['STRONG', 'BR', 'INPUT']);
            const allowedInputAttributes = new Set(['id', 'value', 'placeholder', 'maxlength', 'min', 'max', 'step', 'class', 'autocomplete']);
            const allowedInputTypes = new Set(['text', 'search', 'number']);

            const sanitizeNode = (node) => {
                if (node.nodeType === Node.TEXT_NODE) {
                    return document.createTextNode(node.textContent || '');
                }
                if (node.nodeType !== Node.ELEMENT_NODE) {
                    return document.createDocumentFragment();
                }

                const tagName = node.tagName;
                if (!allowedTags.has(tagName)) {
                    const childFragment = document.createDocumentFragment();
                    Array.from(node.childNodes).forEach(child => {
                        const safeChild = sanitizeNode(child);
                        if (safeChild) childFragment.appendChild(safeChild);
                    });
                    return childFragment;
                }

                if (tagName === 'BR') {
                    return document.createElement('br');
                }

                if (tagName === 'INPUT') {
                    const input = document.createElement('input');
                    const requestedType = String(node.getAttribute('type') || 'text').toLowerCase();
                    input.type = allowedInputTypes.has(requestedType) ? requestedType : 'text';
                    for (const attr of allowedInputAttributes) {
                        const value = node.getAttribute(attr);
                        if (value !== null) input.setAttribute(attr, value);
                    }
                    input.setAttribute('type', input.type);
                    return input;
                }

                const clone = document.createElement('strong');
                Array.from(node.childNodes).forEach(child => {
                    const safeChild = sanitizeNode(child);
                    if (safeChild) clone.appendChild(safeChild);
                });
                return clone;
            };

            Array.from(sourceFragment.childNodes).forEach(child => {
                const safeChild = sanitizeNode(child);
                if (safeChild) fragment.appendChild(safeChild);
            });
            return fragment;
        };

        const setSafeModalBody = (element, html) => {
            if (!element) return;
            element.replaceChildren(createSafeModalFragment(html));
        };

        const Modal = {
            resolve: null,
            _keydownListener: null,
            _returnFocus: null,
            isOpen() {
                return UI.modalOverlay.classList.contains('visible');
            },
            show(config) {
                // Resolve any previous modal before replacing it. Otherwise the
                // previous caller can remain suspended forever.
                if (this.resolve || this.isOpen()) {
                    this.hide(undefined);
                }
                UI.modalHeader.textContent = config.title;
                setSafeModalBody(UI.modalBody, config.body);
                UI.modalConfirmBtn.textContent = config.confirmText || '확인';
                UI.modalCancelBtn.textContent = config.cancelText || '취소';
                UI.modalConfirmBtn.className = 'modal-confirm-btn' + (config.danger ? ' danger' : '');
                const confirmBtn = UI.modalConfirmBtn;
                const cancelBtn = UI.modalCancelBtn;
                confirmBtn.style.display = 'inline-block';
                cancelBtn.style.display = 'inline-block';
                if (config.hideConfirm) confirmBtn.style.display = 'none';
                if (config.hideCancel) cancelBtn.style.display = 'none';
                const customButtonWrapper = UI.modalFooter.querySelector('.custom-buttons');
                if (customButtonWrapper) customButtonWrapper.remove();
                if (config.buttons && config.buttons.length > 0) {
                    confirmBtn.style.display = 'none';
                    cancelBtn.style.display = 'none';
                    const newButtonWrapper = document.createElement('div');
                    newButtonWrapper.className = 'custom-buttons';
                    newButtonWrapper.style.display = 'flex';
                    newButtonWrapper.style.gap = 'var(--spacing-sm)';
                    newButtonWrapper.style.justifyContent = 'flex-end';
                    config.buttons.forEach(buttonConfig => {
                        const button = document.createElement('button');
                        button.textContent = buttonConfig.text;
                        button.className = buttonConfig.className || '';
                        if (buttonConfig.isDefaultCancel) {
                            button.dataset.defaultAction = 'cancel';
                            button.style.backgroundColor = 'var(--bg-control)';
                            button.style.color = 'var(--text-secondary)';
                        } else if (buttonConfig.isDanger) {
                             button.dataset.dangerAction = 'true';
                             button.style.backgroundColor = 'var(--danger-color)';
                             button.style.color = 'white';
                        } else {
                            if (buttonConfig.isDefaultConfirm) {
                                button.dataset.defaultAction = 'confirm';
                            }
                            button.style.backgroundColor = 'var(--accent-color)';
                            button.style.color = 'white';
                        }
                        button.addEventListener('click', () => this.hide(buttonConfig.value));
                        newButtonWrapper.appendChild(button);
                    });
                    UI.modalFooter.appendChild(newButtonWrapper);
                }
                this._returnFocus = UI.mainContainer.contains(document.activeElement) ? document.activeElement : null;
                UI.mainContainer.inert = true;
                UI.modalOverlay.tabIndex = -1;
                UI.modalOverlay.classList.add('visible');
                const input = UI.modalBody.querySelector('input');
                (input || UI.modalOverlay).focus({ preventScroll: true });
                if (this._keydownListener) {
                    document.removeEventListener('keydown', this._keydownListener);
                }
                this._keydownListener = (e) => {
                    if (!pane.classList.contains('active') || !this.isOpen() ||
                        e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter') {
                        if (!(e.target instanceof Element) || !pane.contains(e.target)) return;
                        // Keep native Enter activation for the focused button,
                        // especially Cancel and explicit import-conflict choices.
                        const focusedButton = e.target.closest('button');
                        if (focusedButton && UI.modalOverlay.contains(focusedButton)) return;
                        e.preventDefault();
                        const customButtonWrapper = UI.modalFooter.querySelector('.custom-buttons');
                        const confirmButton = UI.modalConfirmBtn.style.display !== 'none'
                            ? UI.modalConfirmBtn
                            : customButtonWrapper?.querySelector('button[data-default-action="confirm"]') ||
                              customButtonWrapper?.querySelector('button:not([data-default-action="cancel"]):not([data-danger-action="true"])');
                        if (confirmButton) confirmButton.click();
                    } else if (e.key === 'Escape') {
                        e.preventDefault();
                        const cancelButton = UI.modalCancelBtn.style.display !== 'none'
                            ? UI.modalCancelBtn
                            : UI.modalFooter.querySelector('.custom-buttons button[data-default-action="cancel"]');
                        if (cancelButton) cancelButton.click();
                        else this.hide(undefined);
                    }
                };
                document.addEventListener('keydown', this._keydownListener);
                return new Promise(resolve => { this.resolve = resolve; });
            },
            hide(result) {
                const returnFocus = UI.modalOverlay.contains(document.activeElement) ? this._returnFocus : null;
                this._returnFocus = null;
                UI.modalOverlay.classList.remove('visible');
                UI.mainContainer.inert = false;
                if (this._keydownListener) {
                    document.removeEventListener('keydown', this._keydownListener);
                    this._keydownListener = null;
                }
                const customButtonWrapper = UI.modalFooter.querySelector('.custom-buttons');
                if (customButtonWrapper) customButtonWrapper.remove();
                if (returnFocus?.isConnected && pane.classList.contains('active')) {
                    returnFocus.focus({ preventScroll: true });
                }
                if (this.resolve) this.resolve(result);
                this.resolve = null;
            }
        };

        const Toast = {
            show(message, type = 'info', duration = 3000) {
                if (!UI.toastContainer) return;
                const toast = document.createElement('div');
                toast.className = `toast ${type}`;
                toast.textContent = message;
                UI.toastContainer.appendChild(toast);
                setTimeout(() => toast.classList.add('show'), 10);
                setTimeout(() => {
                    // A transition may be cancelled or never run. Do not let a
                    // hidden toast and its listener remain in the container forever.
                    let removalTimeout = null;
                    const removeToast = () => {
                        if (removalTimeout !== null) clearTimeout(removalTimeout);
                        toast.removeEventListener('transitionend', removeToast);
                        toast.remove();
                    };
                    toast.addEventListener('transitionend', removeToast, { once: true });
                    toast.classList.remove('show');
                    // The default fade lasts 400 ms. This fallback also handles
                    // disabled animations and transitioncancel without changing
                    // the normal animation's timing.
                    removalTimeout = setTimeout(removeToast, 1000);
                }, duration);
            }
        };

		const SoundEffect = {
            _currentContext: null,
            _stopTimer: null,

            async _stopCurrentContext() {
                if (this._stopTimer) {
                    clearTimeout(this._stopTimer);
                    this._stopTimer = null;
                }
                if (this._currentContext) {
                    try { await this._currentContext.close(); } catch (error) {}
                    this._currentContext = null;
                }
            },

            async playSuccess() {
                const TOTAL_SECONDS = 5.0;

                try {
                    const AudioContext = window.AudioContext || window.webkitAudioContext;
                    if (!AudioContext) return;

                    await this._stopCurrentContext();

                    const ctx = new AudioContext();
                    this._currentContext = ctx;
                    if (ctx.state === 'suspended') await ctx.resume();

                    const midiToHz = (midi) => 440 * Math.pow(2, (midi - 69) / 12);
                    const cents = (value) => Math.pow(2, value / 1200);

                    const createImpulseResponse = (seconds = 2.85, decay = 4.2) => {
                        const length = Math.floor(ctx.sampleRate * seconds);
                        const impulse = ctx.createBuffer(2, length, ctx.sampleRate);
                        for (let channel = 0; channel < 2; channel += 1) {
                            const data = impulse.getChannelData(channel);
                            for (let i = 0; i < length; i += 1) {
                                const x = i / length;
                                const early = Math.exp(-x * decay);
                                const late = Math.exp(-x * (decay * 0.62));
                                const shimmer = Math.sin(i * 0.017 + channel) * 0.14 + Math.sin(i * 0.041) * 0.06;
                                data[i] = (Math.random() * 2 - 1) * (early * 0.68 + late * 0.22) * (0.82 + shimmer);
                            }
                        }
                        return impulse;
                    };

                    const envelope = (gainParam, time, attack, peak, decayTime, sustainLevel, releaseStart, releaseEnd) => {
                        gainParam.cancelScheduledValues(time);
                        gainParam.setValueAtTime(0.0001, time);
                        gainParam.exponentialRampToValueAtTime(Math.max(peak, 0.0001), time + attack);
                        gainParam.exponentialRampToValueAtTime(Math.max(sustainLevel, 0.0001), time + attack + decayTime);
                        gainParam.setValueAtTime(Math.max(sustainLevel, 0.0001), releaseStart);
                        gainParam.exponentialRampToValueAtTime(0.0001, releaseEnd);
                    };

                    const createAudioGraph = (startTime) => {
                        const master = ctx.createGain();
                        const dry = ctx.createGain();
                        const reverbSend = ctx.createGain();
                        const reverb = ctx.createConvolver();
                        const reverbTone = ctx.createBiquadFilter();
                        const wet = ctx.createGain();
                        const highpass = ctx.createBiquadFilter();
                        const safety = ctx.createDynamicsCompressor();

                        reverb.buffer = createImpulseResponse();
                        reverbTone.type = 'lowpass';
                        reverbTone.frequency.value = 6900;
                        reverbTone.Q.value = 0.35;

                        highpass.type = 'highpass';
                        highpass.frequency.value = 120;
                        highpass.Q.value = 0.55;

                        safety.threshold.value = -9;
                        safety.knee.value = 18;
                        safety.ratio.value = 8.5;
                        safety.attack.value = 0.004;
                        safety.release.value = 0.18;

                        dry.gain.value = 0.98;
                        reverbSend.gain.value = 0.44;
                        wet.gain.value = 0.34;

                        const volumeGain = 0.88;
                        master.gain.setValueAtTime(0.0001, startTime);
                        master.gain.exponentialRampToValueAtTime(0.86 * volumeGain + 0.0001, startTime + 0.035);
                        master.gain.setValueAtTime(0.86 * volumeGain + 0.0001, startTime + 4.22);
                        master.gain.exponentialRampToValueAtTime(0.0001, startTime + TOTAL_SECONDS);

                        dry.connect(master);
                        reverbSend.connect(reverb);
                        reverb.connect(reverbTone);
                        reverbTone.connect(wet);
                        wet.connect(master);
                        master.connect(highpass);
                        highpass.connect(safety);
                        safety.connect(ctx.destination);

                        return {
                            route(node, dryLevel = 1, wetLevel = 1) {
                                const dryGain = ctx.createGain();
                                const wetGain = ctx.createGain();
                                dryGain.gain.value = dryLevel;
                                wetGain.gain.value = wetLevel;
                                node.connect(dryGain);
                                node.connect(wetGain);
                                dryGain.connect(dry);
                                wetGain.connect(reverbSend);
                            }
                        };
                    };

                    const playBell = (graph, options) => {
                        const {
                            midi,
                            time,
                            duration = 1.25,
                            gain = 0.22,
                            pan = 0,
                            detuneCents = 0,
                            bright = 1
                        } = options;

                        const out = ctx.createGain();
                        const tone = ctx.createBiquadFilter();
                        const panner = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
                        tone.type = 'highpass';
                        tone.frequency.value = 360;
                        tone.Q.value = 0.35;
                        out.connect(tone);

                        if (panner) {
                            tone.connect(panner);
                            panner.pan.setValueAtTime(pan, time);
                            graph.route(panner, 1, 0.95);
                        } else {
                            graph.route(tone, 1, 0.95);
                        }

                        const base = midiToHz(midi) * cents(detuneCents);
                        const partials = [
                            { ratio: 1.000, amp: 1.00 },
                            { ratio: 2.002, amp: 0.30 * bright },
                            { ratio: 3.006, amp: 0.105 * bright },
                            { ratio: 4.018, amp: 0.035 * bright }
                        ];

                        partials.forEach((partial, index) => {
                            const osc = ctx.createOscillator();
                            const g = ctx.createGain();
                            osc.type = index === 0 ? 'sine' : 'triangle';
                            osc.frequency.setValueAtTime(base * partial.ratio, time);
                            envelope(
                                g.gain,
                                time,
                                0.006 + index * 0.002,
                                gain * partial.amp,
                                0.16 + index * 0.08,
                                gain * partial.amp * 0.10,
                                time + duration * (0.48 + index * 0.03),
                                time + duration
                            );
                            osc.connect(g);
                            g.connect(out);
                            osc.start(time);
                            osc.stop(time + duration + 0.08);
                        });
                    };

                    const playCelesteChord = (graph, time, notes, baseGain = 0.10) => {
                        notes.forEach((note) => {
                            playBell(graph, {
                                midi: note.midi,
                                time: time + note.delay,
                                duration: note.duration || 2.65,
                                gain: baseGain * (note.weight || 1),
                                pan: note.pan || 0,
                                detuneCents: note.detune || 0,
                                bright: note.bright || 0.9
                            });
                        });
                    };

                    const playSoftPad = (graph, midi, time, duration, gain, pan, detune = 0) => {
                        const out = ctx.createGain();
                        const filter = ctx.createBiquadFilter();
                        const panner = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
                        const oscA = ctx.createOscillator();
                        const oscB = ctx.createOscillator();
                        const gA = ctx.createGain();
                        const gB = ctx.createGain();

                        oscA.type = 'triangle';
                        oscB.type = 'sine';
                        oscA.frequency.setValueAtTime(midiToHz(midi) * cents(detune), time);
                        oscB.frequency.setValueAtTime(midiToHz(midi + 12) * cents(detune - 4), time);
                        gA.gain.value = 0.70;
                        gB.gain.value = 0.22;

                        filter.type = 'lowpass';
                        filter.frequency.setValueAtTime(760, time);
                        filter.frequency.exponentialRampToValueAtTime(1850, time + 1.35);
                        filter.frequency.exponentialRampToValueAtTime(980, time + duration);
                        filter.Q.value = 0.48;

                        envelope(out.gain, time, 0.38, gain, 0.75, gain * 0.56, time + duration - 1.65, time + duration);

                        oscA.connect(gA); gA.connect(filter);
                        oscB.connect(gB); gB.connect(filter);
                        filter.connect(out);

                        if (panner) {
                            out.connect(panner);
                            panner.pan.setValueAtTime(pan, time);
                            graph.route(panner, 0.72, 1.05);
                        } else {
                            graph.route(out, 0.72, 1.05);
                        }

                        oscA.start(time);
                        oscB.start(time);
                        oscA.stop(time + duration + 0.08);
                        oscB.stop(time + duration + 0.08);
                    };

                    const playAirLift = (graph, time, duration, gain) => {
                        const length = Math.floor(ctx.sampleRate * duration);
                        const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
                        const data = buffer.getChannelData(0);
                        for (let i = 0; i < length; i += 1) {
                            const x = i / length;
                            const fadeIn = Math.min(1, x / 0.08);
                            const fadeOut = Math.pow(1 - x, 1.9);
                            data[i] = (Math.random() * 2 - 1) * fadeIn * fadeOut;
                        }

                        const source = ctx.createBufferSource();
                        const band = ctx.createBiquadFilter();
                        const high = ctx.createBiquadFilter();
                        const g = ctx.createGain();
                        source.buffer = buffer;
                        band.type = 'bandpass';
                        band.frequency.setValueAtTime(4800, time);
                        band.frequency.exponentialRampToValueAtTime(7600, time + duration * 0.42);
                        band.Q.value = 0.7;
                        high.type = 'highpass';
                        high.frequency.value = 2300;
                        g.gain.setValueAtTime(0.0001, time);
                        g.gain.exponentialRampToValueAtTime(gain, time + 0.055);
                        g.gain.exponentialRampToValueAtTime(0.0001, time + duration);
                        source.connect(band);
                        band.connect(high);
                        high.connect(g);
                        graph.route(g, 0.42, 1.35);
                        source.start(time);
                    };

                    const playGentleAccent = (graph, time) => {
                        const out = ctx.createGain();
                        const filter = ctx.createBiquadFilter();
                        const panner = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
                        filter.type = 'bandpass';
                        filter.frequency.value = 760;
                        filter.Q.value = 0.88;
                        out.connect(filter);

                        if (panner) {
                            filter.connect(panner);
                            panner.pan.value = 0;
                            graph.route(panner, 0.64, 0.62);
                        } else {
                            graph.route(filter, 0.64, 0.62);
                        }

                        [60, 67, 72].forEach((midi, index) => {
                            const osc = ctx.createOscillator();
                            const g = ctx.createGain();
                            osc.type = 'sine';
                            osc.frequency.setValueAtTime(midiToHz(midi), time);
                            envelope(g.gain, time, 0.012, [0.040, 0.034, 0.030][index], 0.09, 0.006, time + 0.24, time + 0.50);
                            osc.connect(g);
                            g.connect(out);
                            osc.start(time);
                            osc.stop(time + 0.62);
                        });
                    };

                    const start = ctx.currentTime + 0.055;
                    const graph = createAudioGraph(start);

                    // 정석적인 완료 인지감: E → G → C로 올라가는 맑은 3음 상승 차임.
                    playBell(graph, { midi: 76, time: start + 0.00, duration: 0.92, gain: 0.235, pan: -0.08, bright: 1.05 });
                    playBell(graph, { midi: 79, time: start + 0.18, duration: 1.06, gain: 0.255, pan:  0.08, bright: 1.00 });
                    playBell(graph, { midi: 84, time: start + 0.43, duration: 1.86, gain: 0.315, pan:  0.00, bright: 0.93 });

                    // 완료 확정감은 살리되, 뭉툭한 저음 임팩트는 쓰지 않는 짧은 중역 어택.
                    playGentleAccent(graph, start + 0.43);

                    // 예술적 업그레이드: C major 9 / 6 색채의 투명한 화성.
                    playCelesteChord(graph, start + 0.69, [
                        { midi: 72, delay: 0.000, weight: 0.98, pan: -0.28, duration: 2.65, bright: 0.74 },
                        { midi: 76, delay: 0.025, weight: 0.74, pan: -0.08, duration: 2.48, bright: 0.72 },
                        { midi: 79, delay: 0.050, weight: 0.70, pan:  0.12, duration: 2.54, bright: 0.72 },
                        { midi: 83, delay: 0.072, weight: 0.46, pan:  0.28, duration: 2.35, bright: 0.65 },
                        { midi: 86, delay: 0.096, weight: 0.40, pan:  0.02, duration: 2.22, bright: 0.60 },
                        { midi: 81, delay: 0.122, weight: 0.28, pan: -0.20, duration: 2.10, bright: 0.58 }
                    ], 0.112);

                    // 짧고 따뜻한 현악/합창 질감의 잔향 배경.
                    const padStart = start + 0.18;
                    const padDur = 4.45;
                    playSoftPad(graph, 60, padStart,        padDur,        0.052, -0.38, -5);
                    playSoftPad(graph, 64, padStart + 0.04, padDur - 0.06, 0.046,  0.34,  4);
                    playSoftPad(graph, 67, padStart + 0.08, padDur - 0.10, 0.044, -0.10, -2);
                    playSoftPad(graph, 71, padStart + 0.16, padDur - 0.18, 0.032,  0.22,  3);
                    playSoftPad(graph, 74, padStart + 0.24, padDur - 0.25, 0.027, -0.18, -4);

                    // 맑고 고급스러운 공기감.
                    playAirLift(graph, start + 0.36, 2.90, 0.018);

                    this._stopTimer = window.setTimeout(async () => {
                        if (this._currentContext === ctx) {
                            await this._stopCurrentContext();
                        }
                    }, TOTAL_SECONDS * 1000 + 650);
                } catch (e) {
                    console.error('Audio playback failed', e);
                }
            }
        };


        const setInlineStyleIfChanged = (element, propertyName, value) => {
            if (!element || element.style[propertyName] === value) return;
            element.style[propertyName] = value;
        };

        const getElementHeightWithMargins = (element) => {
            if (!element) return 0;
            const style = getComputedStyle(element);
            if (style.display === 'none') return 0;
            let height = element.offsetHeight;
            height += parseFloat(style.marginTop) || 0;
            height += parseFloat(style.marginBottom) || 0;
            return height;
        };

        let setCardHeightTimeout = null;
        const scheduleSetCardHeight = () => {
            // Read live layout once per frame, even when input, controls and
            // the observer all request measurement in the same task.
            if (setCardHeightTimeout !== null) return;
            setCardHeightTimeout = requestAnimationFrame(() => {
                setCardHeightTimeout = null;
                _setCardHeightInternal();
            });
        };

        const _setCardHeightInternal = () => {
            if (!UI.sectionCardContainer || !UI.inputWrapper || !UI.runningWrapper) return;

            if (state.currentView === 'input') {
                setInlineStyleIfChanged(UI.sectionCardContainer, 'height', '');
                setInlineStyleIfChanged(UI.sectionCardContainer, 'overflowY', 'auto');
            } else if (state.currentView === 'running' || state.currentView === 'complete') {
                let totalContentHeight = 0;
                if (UI.runningWrapper.style.display !== 'none') {
                    if (UI.runningWrapperStickyHeader) totalContentHeight += getElementHeightWithMargins(UI.runningWrapperStickyHeader);

                    let scrollableContentActualHeight = 0;
                    if (UI.runningWrapperScrollableContent) {
                        if (UI.urlQueue) {
                            scrollableContentActualHeight = UI.urlQueue.scrollHeight;
                            const urlQueueStyle = getComputedStyle(UI.urlQueue);
                            scrollableContentActualHeight += parseFloat(urlQueueStyle.marginTop) || 0;
                            scrollableContentActualHeight += parseFloat(urlQueueStyle.marginBottom) || 0;
                        }
                         const scrollableContainerStyle = getComputedStyle(UI.runningWrapperScrollableContent);
                        scrollableContentActualHeight += parseFloat(scrollableContainerStyle.paddingTop) || 0;
                        scrollableContentActualHeight += parseFloat(scrollableContainerStyle.paddingBottom) || 0;
                    }
                    totalContentHeight += scrollableContentActualHeight;

                    const wrapperStyle = getComputedStyle(UI.runningWrapper);
                    totalContentHeight += parseFloat(wrapperStyle.paddingTop) || 0;
                    totalContentHeight += parseFloat(wrapperStyle.paddingBottom) || 0;
                }

                const cssMinHeight = parseFloat(getComputedStyle(UI.sectionCardContainer).minHeight) || 50;
                let newHeight = Math.max(totalContentHeight, cssMinHeight);

                const mainContainerHeight = UI.mainContainer ? UI.mainContainer.clientHeight : window.innerHeight;
                const headerHeight = UI.header ? getElementHeightWithMargins(UI.header) : 0;
                const mainContainerStyle = UI.mainContainer ? getComputedStyle(UI.mainContainer) : null;
                const availableHeight = mainContainerHeight - headerHeight
                    - (parseFloat(mainContainerStyle?.gap) || 0)
                    - (parseFloat(mainContainerStyle?.paddingTop) || 0)
                    - (parseFloat(mainContainerStyle?.paddingBottom) || 0);

                newHeight = Math.min(newHeight, Math.max(cssMinHeight, availableHeight));


                if (totalContentHeight > 0) {
                    setInlineStyleIfChanged(UI.sectionCardContainer, 'height', `${newHeight}px`);
                } else {
                    setInlineStyleIfChanged(UI.sectionCardContainer, 'height', 'auto');
                }
                setInlineStyleIfChanged(UI.sectionCardContainer, 'overflowY', 'hidden');
            } else {
                setInlineStyleIfChanged(UI.sectionCardContainer, 'height', 'auto');
                setInlineStyleIfChanged(UI.sectionCardContainer, 'overflowY', 'hidden');
            }
        };

        let viewTransitionGeneration = 0;
        const setView = (viewState) => {
            if (!UI.inputWrapper || !UI.runningWrapper) return;

            const previousViewState = state.currentView;
            const staysInRunningWrapper = !state.isInitialLoad &&
                previousViewState !== 'input' &&
                viewState !== 'input';

            // Running and complete use the same wrapper. Updating only the
            // logical state avoids an unnecessary transition lock that could
            // otherwise reject an immediate restart click.
            if (staysInRunningWrapper) {
                state.currentView = viewState;
                if (UI.sectionCardContainer) UI.sectionCardContainer.dataset.viewState = viewState;
                updateButtonState();
                scheduleSetCardHeight();
                return;
            }

            const isActuallySwitching = state.currentView !== viewState || state.isInitialLoad;
            state.currentView = viewState;

            if (!isActuallySwitching && !state.isInitialLoad) {
                scheduleSetCardHeight();
                updateButtonState();
                return;
            }

            // An immediate stop or restart supersedes an unfinished fade.
            // Keep the active view in sync with the queue even before paint.
            const generation = ++viewTransitionGeneration;
            if(UI.sectionCardContainer) UI.sectionCardContainer.dataset.viewState = viewState;

            const wrapperToShow = viewState === 'input' ? UI.inputWrapper : UI.runningWrapper;
            const wrapperToHide = viewState === 'input' ? UI.runningWrapper : UI.inputWrapper;

            if (state.isInitialLoad) {
                wrapperToHide.style.display = 'none';
                wrapperToHide.style.opacity = '0';
                wrapperToHide.style.transform = 'translateY(10px)';
                wrapperToHide.style.pointerEvents = 'none';

                wrapperToShow.style.display = 'flex';
                wrapperToShow.style.opacity = '1';
                wrapperToShow.style.transform = 'translateY(0px)';
                wrapperToShow.style.pointerEvents = 'auto';

                state.isInitialLoad = false;
                scheduleSetCardHeight();
            } else {
                wrapperToHide.style.opacity = '0';
                wrapperToHide.style.transform = 'translateY(10px)';
                wrapperToHide.style.pointerEvents = 'none';

                setTimeout(() => {
                    if (generation !== viewTransitionGeneration) return;
                    wrapperToHide.style.display = 'none';

                    wrapperToShow.style.display = 'flex';
                    requestAnimationFrame(() => {
                        if (generation !== viewTransitionGeneration) return;
                        wrapperToShow.style.opacity = '1';
                        wrapperToShow.style.transform = 'translateY(0px)';
                        wrapperToShow.style.pointerEvents = 'auto';
                        scheduleSetCardHeight();
                    });
                }, CONFIG.FADE_DURATION);
            }
            updateButtonState();
        };

        const setControlsEnabled = (isEnabled) => {
            if(UI.urlInput) UI.urlInput.disabled = !isEnabled;
            if(UI.optionsList) UI.optionsList.querySelectorAll('input, button').forEach(el => {
                el.disabled = !isEnabled || !state.runOptionsReady;
            });

            [UI.savedListsDropdown, UI.importButton, UI.exportButton, UI.clearButton,
             UI.sortUrlsButton, UI.deduplicateUrlsButton, UI.getAllTabsButton, UI.getCurrentTabsButton,
             UI.cancelEditButton, UI.newListButton].forEach(el => {
                if (el) el.disabled = !isEnabled;
            });

            if (isEnabled) {
                updateListControlStates();
            } else {
                [UI.saveListButton, UI.renameListButton, UI.deleteListButton].forEach(b => {
                    if (b) b.disabled = true;
                });
            }
        };

        const canResetCompletedAdHocRunWithoutWarning = () => (
            state.currentView === 'complete' &&
            state.runEditorSnapshot?.loadedListName === null &&
            isListEditorUnchanged(state.runEditorSnapshot) &&
            state.urlsToProcess.length > 0 &&
            state.currentUrlIndex === state.urlsToProcess.length &&
            state.errorCount === 0 &&
            state.unprocessedInputCount === 0 &&
            state.processingRunId === null &&
            state.completionRunId === null
        );

        const resetToIdle = async (message = CONFIG.TEXT.IDLE, preserveEditor = false) => {
            const runId = state.currentRunId;
            if (!preserveEditor && state.currentView === 'complete' && state.loadedListName && !state.isDirty) {
                // 전체 복원으로 원본 목록이 사라져도 저장소 변경 알림보다 먼저 입력을 지우지 않습니다.
                const refreshed = await loadSavedLists();
                if (state.currentRunId !== runId || state.currentView !== 'complete') return;
                if (!refreshed) preserveEditor = true;
            }
            if (!preserveEditor && !state.isInitialLoad && state.isDirty && !canResetCompletedAdHocRunWithoutWarning()) {
                const editorSnapshot = captureListEditorState();
                const safeListName = escapeHtml(state.loadedListName || '현재');
                const choice = await Modal.show({
                    title: '저장되지 않은 변경사항',
                    body: `<strong>${safeListName}</strong> 목록에 저장되지 않은 내용이 있습니다. 입력을 유지하고 편집을 계속하시겠습니까?`,
                    buttons: [
                        { text: '취소', value: 'cancel', isDefaultCancel: true },
                        { text: '편집 계속하기', value: 'edit', isDefaultConfirm: true },
                        { text: '입력 지우기', value: 'discard', isDanger: true }
                    ]
                });
                if (state.currentRunId !== runId || (choice !== 'edit' && choice !== 'discard')) return;
                preserveEditor = choice === 'edit' || !isListEditorUnchanged(editorSnapshot);
            }

            listLoadGeneration++;
            if (!preserveEditor) {
                listEditorGeneration++;
                Object.assign(state, { isDirty: false, loadedListName: null, originalLoadedListUrls: null });
                if (UI.urlInput) UI.urlInput.value = '';
                if (UI.savedListsDropdown) UI.savedListsDropdown.value = '';
            }
            Object.assign(state, {
                urlsToProcess: [], currentUrlIndex: 0, isPaused: false, errorCount: 0,
                processingRunId: null, completionRunId: null, unprocessedInputCount: 0, runEditorSnapshot: null
            });
            state.currentRunId += 1;
            clearTimeout(state.intervalId); state.intervalId = null;

            if(UI.urlQueue) UI.urlQueue.replaceChildren();
            if(UI.progressBar) UI.progressBar.value = 0;
            if(UI.progressStats) {
                UI.progressStats.textContent = message;
                UI.progressStats.className = '';
            }

            setView('input');
            setControlsEnabled(true);
            if (runOptionRefreshNeeded) void loadOptions();
            if (!state.isInitialLoad) {
                 loadSavedLists();
            }
        };

        const handleStopProcess = () => resetToIdle(CONFIG.TEXT.STOPPED_BY_USER, true);

        const setLabel = (element, label) => {
            if (element.textContent !== label) element.textContent = label;
        };

        const updateCurrentListIndicator = () => {
            if (!UI.currentListIndicator) return;
            if (state.loadedListName) {
                let text = `현재 편집 중: ${state.loadedListName}`;
                if (state.isDirty) {
                    text += ' (수정됨)';
                }
                setLabel(UI.currentListIndicator, text);
                setInlineStyleIfChanged(UI.currentListIndicator, 'display', 'block');
            } else {
                setLabel(UI.currentListIndicator, '');
                setInlineStyleIfChanged(UI.currentListIndicator, 'display', 'none');
            }
             scheduleSetCardHeight();
        };

        const updateButtonState = () => {
            const viewState = state.currentView;
            const { count: displayCount, hasText, pending: isCounting } = countRunnableUrlsForDisplay(UI.urlInput?.value || '');

            if (UI.startRunButton) {
                UI.startRunButton.classList.remove(CONFIG.CSS.SUCCESS_BTN_CLASS);
                if (viewState === 'input') {
                    setLabel(UI.startRunButton, isCounting ? `${CONFIG.TEXT.RUN} (집계 중…)` :
                        (displayCount > 0 ? CONFIG.TEXT.RUN_COUNT(displayCount) : CONFIG.TEXT.RUN));
                    UI.startRunButton.disabled = !state.runOptionsReady || runOptionRefreshNeeded ||
                        pendingRunOptionWrites > 0 || state.isPreparingRun || isCounting || displayCount === 0;
                } else if (viewState === 'complete') {
                     UI.startRunButton.textContent = CONFIG.TEXT.RESTART;
                     UI.startRunButton.classList.add(CONFIG.CSS.SUCCESS_BTN_CLASS);
                     UI.startRunButton.disabled = false;
                }
            }

            if (UI.pauseResumeButton) {
                UI.pauseResumeButton.classList.remove(CONFIG.CSS.SUCCESS_BTN_CLASS);
                if (viewState === 'running') {
                    UI.pauseResumeButton.textContent = state.isPaused ? CONFIG.TEXT.RESUME : CONFIG.TEXT.PAUSE;
                    UI.pauseResumeButton.disabled = false;
                } else if (viewState === 'complete') {
                    UI.pauseResumeButton.textContent = CONFIG.TEXT.RESTART;
                    UI.pauseResumeButton.classList.add(CONFIG.CSS.SUCCESS_BTN_CLASS);
                    UI.pauseResumeButton.disabled = false;
                }
            }

            if (UI.stopProcessButton) {
                UI.stopProcessButton.style.display = viewState === 'complete' ? 'none' : '';
            }

            if (UI.saveListButton) {
                if (state.loadedListName && state.isDirty) {
                    setLabel(UI.saveListButton, '🔄️');
                    UI.saveListButton.title = '현재 목록 업데이트';
                    UI.saveListButton.disabled = false;
                } else {
                    setLabel(UI.saveListButton, '💾');
                    UI.saveListButton.title = '새 목록으로 저장 / 현재 목록 업데이트';
                    UI.saveListButton.disabled = !hasText;
                }
            }
            // Only a pending scan of leading whitespace may not yet know
            // whether a nonblank line exists further down.
            updateListControlStates(isCounting && !hasText ? undefined : hasText);
        };

        const updateListControlStates = (hasText = UI.urlInput && UI.urlInput.value.trim().length > 0) => {
            const listSelected = UI.savedListsDropdown && UI.savedListsDropdown.value !== '';

            [UI.sortUrlsButton, UI.deduplicateUrlsButton].forEach(btn => {
                if(btn) btn.disabled = !hasText;
            });

            if(UI.renameListButton) UI.renameListButton.disabled = !listSelected;
            if(UI.deleteListButton) UI.deleteListButton.disabled = !listSelected;

            if(UI.exportButton && UI.savedListsDropdown) {
                UI.exportButton.disabled = UI.savedListsDropdown.options.length <= 1;
            }

            if (UI.cancelEditButton) {
                UI.cancelEditButton.disabled = !(state.isDirty && state.loadedListName && state.originalLoadedListUrls !== null);
            }
            if (UI.newListButton) UI.newListButton.disabled = false;

            updateCurrentListIndicator();
        };

        // Only a superseded dropdown refresh can skip work. Exports,
        // editor reads and mutations always read the committed snapshot.
        const isStaleListRefresh = generation =>
            generation !== undefined && generation !== savedListLoadGeneration;

        const getSavedListData = async (generation) => {
            try {
                if (isStaleListRefresh(generation)) return null;
                await assertLocalRestoreSettled(CONFIG.URL_LISTS_KEY);
                if (isStaleListRefresh(generation)) return null;
                const data = await chrome.storage.local.get(CONFIG.URL_LISTS_KEY);
                if (isStaleListRefresh(generation)) return null;
                const rawLists = data[CONFIG.URL_LISTS_KEY];
                return { lists: parseStoredListMap(rawLists), rawLists };
            } catch (e) {
                console.error('Error getting saved lists:', e);
                Toast.show(e.message === LOCAL_RESTORE_UNRESOLVED_MESSAGE
                    ? e.message : '저장된 목록을 불러오지 못했습니다. 기존 데이터를 보호하기 위해 작업을 중단했습니다.', 'error', 5000);
                return null;
            }
        };

        const saveLists = async (lists) => {
            try {
                const safeLists = { ...toSafeListMap(lists) };
                await chrome.storage.local.set({ [CONFIG.URL_LISTS_KEY]: safeLists });
                return true;
            } catch (e) {
                console.error('Error saving lists:', e);
                const message = e.message && e.message.includes('QUOTA_BYTES')
                    ? '저장 공간이 부족합니다. (최대 약 5MB)'
                    : '목록 저장에 실패했습니다.';
                Modal.show({ title: '오류', body: message, hideCancel: true });
                return false;
            }
        };

        const enqueueSavedListMutation = (operation) => {
            const queuedOperation = savedListMutationQueue
                .catch(() => {})
                .then(operation);
            savedListMutationQueue = queuedOperation.catch(() => {});
            return queuedOperation;
        };

        const mutateSavedLists = (mutator) => enqueueSavedListMutation(() =>
            runWithLocalDataStorageLock(async () => {
                const data = await getSavedListData();
                if (!data) return { saved: false, unavailable: true, lists: null };
                const { lists, rawLists } = data;

                const result = await mutator(lists, rawLists) || {};
                if (result.skipSave) {
                    return { ...result, saved: false, lists };
                }

                const saved = await saveLists(lists);
                return { ...result, saved, lists };
            }, { requireLock: true })
        ).catch(error => {
            Toast.show(error.message || '저장된 목록을 변경할 수 없습니다.', 'error', 5000);
            return { saved: false, unavailable: true, lists: null };
        });

        const readSavedListsAfterPendingOperations = async (generation) => {
            try {
                const data = await enqueueSavedListMutation(() => {
                    if (isStaleListRefresh(generation)) return null;
                    return runWithLocalDataStorageLock(() => getSavedListData(generation), { requireLock: true });
                });
                return data?.lists ?? null;
            } catch (error) {
                Toast.show(error.message || '저장된 목록을 확인할 수 없습니다.', 'error', 5000);
                return null;
            }
        };

        const mergeIncomingLists = async (incoming, askAboutConflicts, editingName = null, expectedUrls = null) => {
            const names = Object.keys(incoming);
            const targetNames = new Set(names);
            targetNames.delete(editingName);
            let confirmedConflicts;
            let choice;

            const merge = (lists, rawLists) => {
                if (editingName !== null && lists[editingName]?.urls !== expectedUrls) {
                    return { skipSave: true, changed: true };
                }
                const conflicts = new Map();
                for (const rawName of Object.keys(rawLists || {})) {
                    const name = normalizeListName(rawName);
                    if (targetNames.has(name)) {
                        // Use the stored record so a missing legacy timestamp stays stable across reads.
                        conflicts.set(name, JSON.stringify([rawName, rawLists[rawName]]));
                    }
                }
                if (!confirmedConflicts && conflicts.size) return { skipSave: true, conflicts };
                if (choice === 'overwrite' && (conflicts.size !== confirmedConflicts.size ||
                    [...conflicts].some(([name, signature]) => confirmedConflicts.get(name) !== signature))) {
                    return { skipSave: true, changed: true };
                }
                let anySaved = false;
                for (const name of names) {
                    if (choice === 'skip' && (confirmedConflicts.has(name) || conflicts.has(name))) continue;
                    lists[name] = incoming[name];
                    anySaved = true;
                }
                return anySaved ? {} : { skipSave: true, skippedAll: true };
            };

            const first = await mutateSavedLists(merge);
            if (!first.conflicts) return first;
            // Waiting for the user's choice must leave both the panel queue and the shared data lock free.
            confirmedConflicts = first.conflicts;
            choice = await askAboutConflicts([...confirmedConflicts.keys()]);
            if (choice !== 'overwrite' && choice !== 'skip') return { saved: false, cancelled: true };
            return mutateSavedLists(merge);
        };

        // Capture the actual stored record, including its original key and
        // metadata. parseStoredListMap() supplies a current timestamp for
        // legacy records without createdAt, so comparing its synthesized value
        // across reads would incorrectly block an unchanged legacy list.
        const getStoredListSignature = (rawLists, listName) => {
            const rawName = Object.keys(rawLists).find(name => normalizeListName(name) === listName);
            if (rawName === undefined) throw new Error('저장된 목록을 확인할 수 없습니다.');
            return JSON.stringify([rawName, rawLists[rawName]]);
        };

        const getSavedListSnapshot = async (listName) => {
            await assertLocalRestoreSettled(CONFIG.URL_LISTS_KEY);
            const data = await chrome.storage.local.get(CONFIG.URL_LISTS_KEY);
            const rawLists = data[CONFIG.URL_LISTS_KEY];
            const lists = parseStoredListMap(rawLists);
            if (!hasOwnListKey(lists, listName)) return null;

            return {
                urls: lists[listName].urls,
                signature: getStoredListSignature(rawLists, listName)
            };
        };

        const readSavedListSnapshotAfterPendingOperations = (listName) =>
            enqueueSavedListMutation(() => runWithLocalDataStorageLock(() => getSavedListSnapshot(listName), { requireLock: true }));

        const loadSavedLists = async () => {
            const loadGeneration = ++savedListLoadGeneration;
            const lists = await readSavedListsAfterPendingOperations(loadGeneration);
            if (!lists || loadGeneration !== savedListLoadGeneration) return false;
            const listNames = Object.keys(lists);
            const currentSelectionInDropdown = UI.savedListsDropdown ? UI.savedListsDropdown.value : '';
            const loadedListWasRemoved = Boolean(state.loadedListName) && !hasOwnListKey(lists, state.loadedListName);

            if (loadedListWasRemoved) {
                // A backup restore or another pending operation can remove the
                // stored record while its old contents remain in this editor.
                // Those contents are now an unsaved draft, even if the user had
                // not typed since loading the list.
                listEditorGeneration++;
                listLoadGeneration++;
                state.loadedListName = null;
                state.originalLoadedListUrls = null;
                const hasEditorContents = Boolean(UI.urlInput?.value);
                state.isDirty = state.isDirty || hasEditorContents;
                if (hasEditorContents) {
                    Toast.show('저장된 목록이 없어 현재 입력을 저장되지 않은 새 목록으로 유지했습니다.', 'info', 7000);
                }
            } else if (state.loadedListName && UI.urlInput && state.currentView === 'input' && !state.isDirty) {
                const storedUrls = lists[state.loadedListName].urls;
                if (storedUrls !== state.originalLoadedListUrls) {
                    listEditorGeneration++;
                    listLoadGeneration++;
                    UI.urlInput.value = storedUrls;
                    state.originalLoadedListUrls = storedUrls;
                }
            }

            if (UI.savedListsDropdown) {
                const options = document.createDocumentFragment();
                options.appendChild(new Option(CONFIG.TEXT.SELECT_LIST_PLACEHOLDER, ''));
                listNames.sort().forEach(name => {
                    const urlCount = countStoredUrlLines(lists[name]?.urls);
                    const option = document.createElement('option');
                    option.value = name;
                    option.textContent = `${name} (${urlCount}개)`;
                    options.appendChild(option);
                });
                UI.savedListsDropdown.replaceChildren(options);

                if (state.loadedListName && hasOwnListKey(lists, state.loadedListName)) {
                    UI.savedListsDropdown.value = state.loadedListName;
                } else if (!loadedListWasRemoved && hasOwnListKey(lists, currentSelectionInDropdown)) {
                     UI.savedListsDropdown.value = currentSelectionInDropdown;
                }
            }
            updateButtonState();
            scheduleSetCardHeight();
            return true;
        };

        const _switchToNewListState = () => {
            listEditorGeneration++;
            listLoadGeneration++;
            if(UI.urlInput) UI.urlInput.value = '';
            state.loadedListName = null;
            state.originalLoadedListUrls = null;
            state.isDirty = false;
            if (UI.savedListsDropdown) UI.savedListsDropdown.value = '';
            updateButtonState();
            if(UI.urlInput) UI.urlInput.focus();
            Toast.show('새 URL 목록 작성을 시작합니다.', 'info');
            scheduleSetCardHeight();
        };

        const handleStartNewList = async () => {
            if (state.isDirty) {
                const editorSnapshot = captureListEditorState();
                const initialRunId = state.currentRunId;
                const safeListName = escapeHtml(state.loadedListName || '현재');
                const choice = await Modal.show({
                    title: '저장되지 않은 변경사항',
                    body: `<strong>${safeListName}</strong> 목록에 저장되지 않은 변경사항이 있습니다. 어떻게 하시겠습니까?`,
                    buttons: [
                        { text: '취소', value: 'cancel', isDefaultCancel: true },
                        { text: '변경사항 버리고 새로 작성', value: 'discard', isDanger: true },
                        { text: '저장 후 새로 작성', value: 'save_and_new', isDefaultConfirm: true }
                    ]
                });

                if (choice === 'cancel' || choice === undefined || choice === null) return;

                // A previously started tab/file import or run can finish while
                // this dialog is open. The user's choice only applies to the
                // editor and run state shown when the dialog was displayed.
                if (state.currentView !== 'input' || state.currentRunId !== initialRunId ||
                    !state.isDirty || !isListEditorUnchanged(editorSnapshot)) {
                    Toast.show('확인하는 동안 목록이나 실행 상태가 변경되어 현재 입력을 유지했습니다. 다시 시도해주세요.', 'info', 5000);
                    return;
                }

                if (choice === 'discard') {
                    _switchToNewListState();
                    return;
                }

                if (choice === 'save_and_new') {
                    const editorSnapshot = captureListEditorState();
                    const urlsToSave = editorSnapshot.urls.trim();
                    let savedListName = editorSnapshot.loadedListName;
                    const expectedSavedUrls = state.originalLoadedListUrls;
                    let savedSuccessfully = false;
                    if (savedListName) {
                        const loadedListName = savedListName;
                        const mutationResult = await mutateSavedLists((lists) => {
                            if (!hasOwnListKey(lists, loadedListName)) {
                                return { skipSave: true, missing: true };
                            }
                            // 백업 복원 등으로 저장된 목록이 바뀌었다면 예전 편집기로 덮어쓰지 않습니다.
                            if (typeof expectedSavedUrls !== 'string' || lists[loadedListName].urls !== expectedSavedUrls) {
                                return { skipSave: true, changed: true };
                            }
                            lists[loadedListName].urls = urlsToSave;
                            return {};
                        });
                        if (mutationResult.saved) {
                            Toast.show(`'${loadedListName}' 목록이 업데이트되었습니다.`, 'success');
                            savedSuccessfully = true;
                        } else if (mutationResult.missing) {
                            Toast.show(`'${loadedListName}' 목록을 찾을 수 없어 저장하지 못했습니다.`, 'error');
                        } else if (mutationResult.changed) {
                            Toast.show('저장된 목록이 바뀌어 덮어쓰기를 중단했습니다. 현재 입력을 별도로 보관하고 저장된 목록을 확인해주세요.', 'error', 7000);
                        }
                    } else {
                        const now = new Date(); const year = now.getFullYear(); const month = String(now.getMonth() + 1).padStart(2, '0'); const day = String(now.getDate()).padStart(2, '0'); let hours = now.getHours(); const minutes = String(now.getMinutes()).padStart(2, '0'); const ampm = hours >= 12 ? '오후' : '오전'; hours = hours % 12; hours = hours ? hours : 12;
                        const defaultListName = `${year}-${month}-${day} ${ampm} ${String(hours).padStart(2, '0')}:${minutes}`;

                        const result = await Modal.show({
                            title: '새 목록으로 저장',
                            body: `<input type="text" id="modal-input" value="${defaultListName}" placeholder="저장할 목록의 이름을 입력하세요." />`,
                            confirmText: '저장'
                        });
                        const rawListName = document.getElementById('modal-input')?.value;

                        if (result && rawListName) {
                            const listName = normalizeListName(rawListName);
                            if (!listName) {
                                Toast.show('목록 이름은 비워둘 수 없습니다. 현재 편집 내용은 유지됩니다.', 'error');
                            } else if (!assertSafeListName(listName)) {
                                return;
                            } else {
                                const mutationResult = await mutateSavedLists((lists) => {
                                    if (hasOwnListKey(lists, listName)) {
                                        return { skipSave: true, alreadyExists: true };
                                    }
                                    lists[listName] = { urls: urlsToSave, createdAt: new Date().toISOString() };
                                    return {};
                                });
                                if (mutationResult.alreadyExists) {
                                    Toast.show(`'${listName}' 목록이 이미 존재합니다. 현재 편집 내용은 유지됩니다.`, 'error');
                                } else if (mutationResult.saved) {
                                    Toast.show(`'${listName}' 목록이 저장되었습니다.`, 'success');
                                    savedListName = listName;
                                    savedSuccessfully = true;
                                }
                            }
                        } else {
                            Toast.show('저장이 취소되었습니다. 현재 편집 내용은 유지됩니다.', 'info');
                        }
                    }
                    if (!savedSuccessfully) return;
                    const editorUnchanged = isListEditorUnchanged(editorSnapshot);
                    applySavedListToEditor(editorSnapshot, savedListName, urlsToSave);
                    if (editorUnchanged) {
                        _switchToNewListState();
                    } else {
                        Toast.show('저장 중 편집 내용이 변경되어 현재 입력을 유지했습니다.', 'info', 5000);
                    }
                    await loadSavedLists();
                }
            } else {
                _switchToNewListState();
            }
        };

        const handleUpdateList = async () => {
            if (!state.loadedListName || !state.isDirty) return;

            const editorSnapshot = captureListEditorState();
            const loadedListName = editorSnapshot.loadedListName;
            const urlsToSave = editorSnapshot.urls.trim();
            const expectedSavedUrls = state.originalLoadedListUrls;
            const mutationResult = await mutateSavedLists((lists) => {
                if (!hasOwnListKey(lists, loadedListName)) {
                    return { skipSave: true, missing: true };
                }
                if (typeof expectedSavedUrls !== 'string' || lists[loadedListName].urls !== expectedSavedUrls) {
                    return { skipSave: true, changed: true };
                }
                lists[loadedListName].urls = urlsToSave;
                return {};
            });
            if (mutationResult.missing) {
                Toast.show(`'${loadedListName}' 목록을 찾을 수 없어 업데이트할 수 없습니다. 새 목록으로 저장해보세요.`, 'error');
                if (isSameListEditor(editorSnapshot)) {
                    listEditorGeneration++;
                    state.loadedListName = null;
                    state.originalLoadedListUrls = null;
                    state.isDirty = true;
                }
                await loadSavedLists();
                return;
            }
            if (mutationResult.changed) {
                Toast.show('저장된 목록이 바뀌어 덮어쓰기를 중단했습니다. 현재 입력을 별도로 보관하고 저장된 목록을 확인해주세요.', 'error', 7000);
                return;
            }
            if (mutationResult.saved) {
                applySavedListToEditor(editorSnapshot, loadedListName, urlsToSave);
                Toast.show(`'${loadedListName}' 목록이 업데이트되었습니다.`, 'success');
                await loadSavedLists();
                if (UI.savedListsDropdown) UI.savedListsDropdown.blur();
            }
        };

        const handleSaveAsNewList = async () => {
            // Bind the name dialog to the editor contents it was opened for.
            // An earlier import/restore can change the editor while it waits.
            const editorSnapshot = captureListEditorState();
            const initialRunId = state.currentRunId;
            const expectedSavedUrls = state.originalLoadedListUrls;
            const now = new Date(); const year = now.getFullYear(); const month = String(now.getMonth() + 1).padStart(2, '0'); const day = String(now.getDate()).padStart(2, '0'); let hours = now.getHours(); const minutes = String(now.getMinutes()).padStart(2, '0'); const ampm = hours >= 12 ? '오후' : '오전'; hours = hours % 12; hours = hours ? hours : 12;
            const defaultListName = `${year}-${month}-${day} ${ampm} ${String(hours).padStart(2, '0')}:${minutes}`;

            const result = await Modal.show({
                title: '새 목록으로 저장',
                body: `<input type="text" id="modal-input" value="${defaultListName}" placeholder="저장할 목록의 이름을 입력하세요." />`,
                confirmText: '저장'
            });
            const rawListName = document.getElementById('modal-input')?.value;

            if (!result || !rawListName) {
                Toast.show('저장이 취소되었습니다.', 'info');
                return false;
            }

            const listName = normalizeListName(rawListName);
            if (!listName) {
                Toast.show('목록 이름은 비워둘 수 없습니다.', 'error');
                return false;
            }
            if (!assertSafeListName(listName)) {
                return false;
            }

            if (state.currentView !== 'input' || state.currentRunId !== initialRunId ||
                !isListEditorUnchanged(editorSnapshot)) {
                Toast.show('이름을 입력하는 동안 목록이나 실행 상태가 변경되어 저장을 중단했습니다. 다시 시도해주세요.', 'info', 5000);
                return false;
            }
            const urlsToSave = editorSnapshot.urls.trim();
            const loadedListName = editorSnapshot.loadedListName;
            const mutationResult = await mergeIncomingLists(
                { [listName]: { urls: urlsToSave, createdAt: new Date().toISOString() } },
                async () => {
                    const safeListName = escapeHtml(listName);
                    const overwrite = await Modal.show({
                        title: '덮어쓰기 확인',
                        body: `<strong>'${safeListName}'</strong> 목록이 이미 있습니다. 덮어쓰시겠습니까?`,
                        danger: true,
                        confirmText: '덮어쓰기'
                    });
                    return overwrite ? 'overwrite' : null;
                },
                listName === loadedListName ? listName : null,
                expectedSavedUrls
            );

            if (mutationResult.saved) {
                applySavedListToEditor(editorSnapshot, listName, urlsToSave);
                Toast.show(`'${listName}' 목록이 저장되었습니다.`, 'success');
                await loadSavedLists();
                if (UI.savedListsDropdown) UI.savedListsDropdown.blur();
                return true;
            }
            if (mutationResult.changed) {
                Toast.show('저장된 목록이 바뀌어 덮어쓰기를 중단했습니다. 현재 입력을 별도로 보관하고 저장된 목록을 확인해주세요.', 'error', 7000);
            }
            return false;
        };

        const handleLoadList = async () => {
            if (state.currentView !== 'input') return;
            const listNameToLoad = UI.savedListsDropdown ? UI.savedListsDropdown.value : null;
            const loadGeneration = ++listLoadGeneration;
            const loadRunId = state.currentRunId;
            const editorSnapshot = captureListEditorState();

            // Enter on the currently selected list also reloads its saved data.
            // It needs the same discard confirmation as loading another list.
            if (state.isDirty) {
                const safeCurrentName = escapeHtml(state.loadedListName || '현재 편집 중인');
                const safeTargetName = escapeHtml(listNameToLoad || '');
                let modalMessage = `<strong>${safeCurrentName}</strong> 목록에 저장되지 않은 변경사항이 있습니다. `;
                if (listNameToLoad) {
                    modalMessage += `정말 <strong>'${safeTargetName}'</strong> 목록을 불러오시겠습니까? (변경사항은 사라집니다)`;
                } else {
                    modalMessage += `선택을 해제하고 새 목록 상태로 전환하시겠습니까? (변경사항은 사라집니다)`;
                }


                const confirmed = await Modal.show({
                    title: '저장되지 않은 변경사항',
                    body: modalMessage,
                    danger: true,
                    confirmText: listNameToLoad ? '불러오기' : '새로 시작',
                    cancelText: '취소'
                });
                if (!confirmed) {
                    if (loadGeneration === listLoadGeneration && UI.savedListsDropdown) {
                        UI.savedListsDropdown.value = state.loadedListName || '';
                    }
                    return;
                }
            }

            const canApplyLoadedList = () => {
                if (loadGeneration !== listLoadGeneration) return false;
                if (state.currentView === 'input' && state.currentRunId === loadRunId &&
                    isListEditorUnchanged(editorSnapshot)) return true;
                if (UI.savedListsDropdown) UI.savedListsDropdown.value = state.loadedListName || '';
                Toast.show('목록을 불러오는 동안 편집 또는 실행 상태가 변경되어 현재 입력을 유지했습니다. 다시 시도해주세요.', 'info', 5000);
                return false;
            };
            if (!canApplyLoadedList()) return;

            if (!listNameToLoad) {
                _switchToNewListState();
                return;
            }

            const lists = await readSavedListsAfterPendingOperations();
            if (!canApplyLoadedList()) return;
            if (!lists) {
                if (UI.savedListsDropdown) UI.savedListsDropdown.value = state.loadedListName || '';
                return;
            }
            const loadedData = lists[listNameToLoad];
            if (!loadedData) {
                Toast.show(`'${listNameToLoad}' 목록을 찾을 수 없습니다. 목록이 삭제되었을 수 있습니다.`, 'error');
                listEditorGeneration++;
                state.loadedListName = null;
                state.originalLoadedListUrls = null;
                state.isDirty = (UI.urlInput && UI.urlInput.value.trim() !== '');
                await loadSavedLists();
                return;
            }
            const loadedUrls = loadedData.urls || '';
            listEditorGeneration++;
            if (UI.urlInput) UI.urlInput.value = loadedUrls;

            state.originalLoadedListUrls = loadedUrls;
            state.isDirty = false;
            state.loadedListName = listNameToLoad;

            // Storage events may have rebuilt the dropdown while this load
            // was pending. Keep actions on the list just applied to the editor.
            if (UI.savedListsDropdown) UI.savedListsDropdown.value = listNameToLoad;
            updateButtonState();
            Toast.show(`'${listNameToLoad}' 목록을 불러왔습니다.`, 'info');
            if (UI.savedListsDropdown) UI.savedListsDropdown.blur();
            scheduleSetCardHeight();
        };

        const handleDeleteList = async () => {
            const listName = UI.savedListsDropdown ? UI.savedListsDropdown.value : null;
            if (!listName) return;
            const safeListName = escapeHtml(listName);
            const editorSnapshot = captureListEditorState();

            let confirmedSnapshot;
            try {
                confirmedSnapshot = await readSavedListSnapshotAfterPendingOperations(listName);
            } catch (error) {
                console.error('Error checking list before deletion:', error);
                Toast.show('저장된 목록을 확인하지 못해 삭제를 중단했습니다.', 'error', 5000);
                return;
            }
            if (!confirmedSnapshot) {
                Toast.show(`'${listName}' 목록을 찾을 수 없습니다. 목록이 이미 삭제되었을 수 있습니다.`, 'error');
                await loadSavedLists();
                return;
            }
            if (UI.savedListsDropdown?.value !== listName || !isListEditorUnchanged(editorSnapshot)) {
                Toast.show('목록을 확인하는 동안 편집 상태가 변경되어 삭제를 중단했습니다.', 'info', 5000);
                return;
            }
            // A backup may have replaced the selected list before this click,
            // while its older contents are still displayed in the editor.
            if (state.loadedListName === listName &&
                typeof state.originalLoadedListUrls === 'string' &&
                state.originalLoadedListUrls !== confirmedSnapshot.urls) {
                Toast.show('저장된 목록이 바뀌어 삭제를 중단했습니다. 편집 내용을 보관한 뒤 목록을 다시 불러와 확인해주세요.', 'error', 7000);
                return;
            }

            const confirmed = await Modal.show({
                title: '목록 삭제 확인',
                body: `<strong>'${safeListName}'</strong> 목록을 정말 삭제하시겠습니까? 이 작업은 되돌릴 수 없습니다.`,
                danger: true,
                confirmText: '삭제'
            });
            if (!confirmed) return;

            let mutationResult;
            try {
                mutationResult = await mutateSavedLists(async (lists) => {
                    if (!hasOwnListKey(lists, listName)) {
                        return { skipSave: true, missing: true };
                    }
                    // Check again inside the same storage lock as the deletion.
                    // A confirmation for an older record must never delete a
                    // newly restored or otherwise replaced same-named list.
                    const currentSnapshot = await getSavedListSnapshot(listName);
                    if (!currentSnapshot || currentSnapshot.signature !== confirmedSnapshot.signature) {
                        return { skipSave: true, changed: true };
                    }
                    delete lists[listName];
                    return {};
                });
            } catch (error) {
                console.error('Error checking list during deletion:', error);
                Toast.show('저장된 목록을 확인하지 못해 삭제를 중단했습니다.', 'error', 5000);
                return;
            }

            if (mutationResult.saved) {
                const wasCurrentlyLoaded = state.loadedListName === listName;
                if (wasCurrentlyLoaded && !state.isDirty && isListEditorUnchanged(editorSnapshot)) {
                    _switchToNewListState();
                    Toast.show(`'${listName}' 목록이 삭제되었고, 새 목록 상태로 전환합니다.`, 'success');
                } else if (wasCurrentlyLoaded) {
                    // Deletion applies to the saved record. Preserve unsaved
                    // edits made before or during deletion as a separate draft.
                    listEditorGeneration++;
                    listLoadGeneration++;
                    state.loadedListName = null;
                    state.originalLoadedListUrls = null;
                    state.isDirty = true;
                    if (UI.savedListsDropdown) UI.savedListsDropdown.value = '';
                    updateButtonState();
                    Toast.show(`'${listName}' 목록은 삭제했으며, 편집 중인 입력은 저장되지 않은 새 목록으로 유지했습니다.`, 'info', 5000);
                } else {
                    Toast.show(`'${listName}' 목록이 삭제되었습니다.`, 'success');
                }
                await loadSavedLists();
            } else if (mutationResult.changed) {
                Toast.show('확인하는 동안 저장된 목록이 바뀌어 삭제를 중단했습니다. 목록을 다시 불러와 확인해주세요.', 'error', 7000);
            } else if (mutationResult.missing) {
                Toast.show(`'${listName}' 목록을 찾을 수 없습니다. 목록이 이미 삭제되었을 수 있습니다.`, 'error');
                await loadSavedLists();
            } else if (!mutationResult.unavailable) {
                Toast.show(`'${listName}' 목록 삭제에 실패했습니다. 변경사항이 저장되지 않았습니다.`, 'error');
                await loadSavedLists();
            }
            if (UI.savedListsDropdown) UI.savedListsDropdown.blur();
        };

        const handleRenameList = async () => {
            const oldName = UI.savedListsDropdown ? UI.savedListsDropdown.value : null;
            if (!oldName) return;

            const editorSnapshot = captureListEditorState();
            const stillSelected = () => state.currentView === 'input' && UI.savedListsDropdown.value === oldName &&
                isSameListEditor(editorSnapshot);
            let stored;
            try {
                stored = await readSavedListSnapshotAfterPendingOperations(oldName);
            } catch (error) {
                Toast.show('저장된 목록을 확인하지 못해 이름 변경을 중단했습니다.', 'error', 5000);
                return;
            }
            if (!stillSelected()) return;
            if (!stored || (state.loadedListName === oldName && state.originalLoadedListUrls !== stored.urls)) {
                Toast.show('저장된 목록이 바뀌어 이름 변경을 중단했습니다. 현재 목록을 다시 확인해 주세요.', 'info', 5000);
                await loadSavedLists();
                return;
            }

            const result = await Modal.show({
                title: '이름 변경',
                body: `<input type="text" id="modal-input" value="${escapeHtml(oldName)}" />`,
                confirmText: '변경'
            });
            const rawNewName = document.getElementById('modal-input')?.value;
            if (!result || !rawNewName) return;

            const newName = normalizeListName(rawNewName);
            if (!newName) {
                Toast.show('목록 이름은 비워둘 수 없습니다.', 'error');
                return;
            }
            if (!assertSafeListName(newName)) return;
            if (newName === oldName) return;

            const mutationResult = await mutateSavedLists((lists, rawLists) => {
                if (!hasOwnListKey(lists, oldName)) {
                    return { skipSave: true, missing: true };
                }
                if (!stillSelected() || getStoredListSignature(rawLists, oldName) !== stored.signature) {
                    return { skipSave: true, changed: true };
                }
                if (hasOwnListKey(lists, newName)) {
                    return { skipSave: true, alreadyExists: true };
                }

                lists[newName] = lists[oldName];
                delete lists[oldName];
                return {};
            });
            if (mutationResult.changed) {
                Toast.show('이름을 입력하는 동안 목록이 바뀌어 기존 이름을 유지했습니다.', 'info', 5000);
                await loadSavedLists();
                return;
            }
            if (mutationResult.missing) {
                Toast.show(`'${oldName}' 목록을 찾을 수 없어 이름을 변경하지 못했습니다.`, 'error');
                await loadSavedLists();
                return;
            }
            if (mutationResult.alreadyExists) {
                await Modal.show({ title: '오류', body: '같은 이름의 목록이 이미 존재합니다.', hideCancel: true });
                return;
            }

            if (mutationResult.saved) {
                if (state.loadedListName === oldName && isSameListEditor(editorSnapshot)) {
                    listEditorGeneration++;
                    state.loadedListName = newName;
                }
                if (UI.savedListsDropdown?.value === oldName) UI.savedListsDropdown.value = newName;
                Toast.show('이름이 변경되었습니다.', 'success');
                await loadSavedLists();
                if (UI.savedListsDropdown) UI.savedListsDropdown.blur();
            }
        };

        const handleCancelEdit = async () => {
            if (state.currentView !== 'input' || !state.loadedListName || !state.isDirty) return;
            const editorSnapshot = captureListEditorState();
            const runId = state.currentRunId;
            let stored;
            try {
                stored = await readSavedListSnapshotAfterPendingOperations(editorSnapshot.loadedListName);
            } catch (error) {
                Toast.show('저장된 목록을 확인하지 못해 편집 내용을 유지했습니다.', 'error', 5000);
                return;
            }
            if (!isListEditorUnchanged(editorSnapshot) || state.currentView !== 'input' ||
                state.currentRunId !== runId || !state.isDirty) return;
            if (!stored) {
                await loadSavedLists();
                return;
            }
            listEditorGeneration++;
            state.originalLoadedListUrls = stored.urls;
            UI.urlInput.value = stored.urls;
            state.isDirty = false;
            updateButtonState();
            Toast.show(`'${state.loadedListName}' 목록의 변경사항이 취소되었습니다.`, 'info');
            scheduleSetCardHeight();
        };

        const showTabImportCancelledNotice = () => Toast.show(
            '탭을 가져오는 동안 실행 상태 또는 편집 대상이 변경되어 현재 목록을 유지했습니다. 입력 화면에서 다시 가져와 주세요.',
            'info',
            5000
        );

        const fetchAndApplyTabs = async (mode, queryOptions) => {
            if (state.currentView !== 'input') {
                showTabImportCancelledNotice();
                return;
            }
            const editorSnapshot = captureListEditorState();
            const importRunId = state.currentRunId;
            const isDirtyAtStart = state.isDirty;

            try {
                const tabs = await chrome.tabs.query(queryOptions);
                // A run can start, finish, or stop while the query is pending.
                // Never add unprocessed URLs to its hidden editor: a successful
                // ad-hoc run may clear that input on restart without a warning.
                // The generation also rejects a different editor with identical text.
                if (state.currentView !== 'input' || state.currentRunId !== importRunId ||
                    !isListEditorUnchanged(editorSnapshot) || state.isDirty !== isDirtyAtStart) {
                    showTabImportCancelledNotice();
                    return;
                }
                let skippedTabs = 0;
                let newUrls = tabs.reduce((urls, tab) => {
                    const effectiveUrl = getTabNavigationUrlForImport(tab);
                    const normalizedUrl = normalizeUrlForOpening(effectiveUrl);
                    if (normalizedUrl) {
                        urls.push(normalizedUrl);
                    } else if (effectiveUrl) {
                        skippedTabs += 1;
                    }
                    return urls;
                }, []);

                if (newUrls.length === 0) {
                    Toast.show('가져올 수 있는 탭이 없습니다. (http, https 프로토콜만 지원)', 'info');
                    return;
                }

                let urlString = newUrls.join('\n');
                if (UI.urlInput) {
                    if (mode === 'overwrite') {
                        UI.urlInput.value = urlString + (urlString.length > 0 ? '\n' : '');
                    } else if (mode === 'append') {
                        const existingText = UI.urlInput.value.trim();
                        UI.urlInput.value = (existingText ? existingText + '\n' : '') + urlString + '\n';
                    }
                }

                state.isDirty = true;
                if (!state.loadedListName) {
                    state.originalLoadedListUrls = null;
                }
                updateButtonState();
                const skippedSuffix = skippedTabs > 0 ? ` (지원하지 않는/민감한 URL ${skippedTabs}개 제외)` : '';
                Toast.show(`${newUrls.length}개의 탭을 ${mode === 'overwrite' ? '가져왔습니다' : '추가했습니다'}${skippedSuffix}.`, 'success');
                scheduleSetCardHeight();
            } catch (e) {
                console.error('Error fetching tabs:', e);
                Toast.show('탭을 불러오는 데 실패했습니다.', 'error');
            }
        };

        const createTabFetchHandler = (queryOptions, modalTitle) => {
            return async () => {
                if (state.currentView !== 'input') {
                    showTabImportCancelledNotice();
                    return;
                }
                if (UI.urlInput && UI.urlInput.value.trim() === '' && !state.loadedListName && !state.isDirty) {
                    return fetchAndApplyTabs('overwrite', queryOptions);
                }

                const editorSnapshot = captureListEditorState();
                const importRunId = state.currentRunId;
                const choice = await Modal.show({
                    title: modalTitle,
                    body: '기존 목록을 지우고 새로 가져오거나, 현재 목록의 끝에 추가할 수 있습니다.',
                    buttons: [
                        { text: '취소', value: 'cancel', isDefaultCancel: true },
                        { text: '추가하기', value: 'append' },
                        { text: '덮어쓰기', value: 'overwrite', isDanger: true }
                    ]
                });

                if (choice !== 'append' && choice !== 'overwrite') return;
                // Apply the dialog choice only to the editor it described, even
                // if another pending action completed while the dialog was open.
                if (state.currentView !== 'input' || state.currentRunId !== importRunId ||
                    !isListEditorUnchanged(editorSnapshot)) {
                    showTabImportCancelledNotice();
                    return;
                }
                return fetchAndApplyTabs(choice, queryOptions);
            };
        };

        const handleExportLists = async () => {
            const lists = await readSavedListsAfterPendingOperations();
            if (!lists) return;
            if (Object.keys(lists).length === 0) {
                Toast.show('내보낼 목록이 없습니다.', 'error');
                return;
            }
            const dataStr = JSON.stringify(lists);
            const blob = new Blob([dataStr], {type: "application/json"});
            const url = URL.createObjectURL(blob);
            const now = new Date();
            const year = now.getFullYear().toString().slice(-2);
            const month = String(now.getMonth() + 1).padStart(2, '0');
            const day = String(now.getDate()).padStart(2, '0');
            const filename = `${year}${month}${day}_LunaTools_Multi_URL_Opener_Lists.json`;

            try {
                await downloadAndWaitForCompletion({ url, filename });
                Toast.show('모든 목록을 내보냈습니다.', 'success');
            } catch (downloadError) {
                const detail = downloadError?.message ? ` (${downloadError.message})` : '';
                Toast.show(`목록 내보내기에 실패했습니다.${detail}`, 'error', 5000);
            } finally {
                URL.revokeObjectURL(url);
            }
        };

        const normalizeImportedUrlListText = async (urlsText, isCancelled = () => false) => {
            const normalizedUrls = [];
            const normalizeLine = createListUrlNormalizer();
            const seenUrls = new Set();
            const stats = { invalid: 0, tooLong: 0, duplicate: 0, overLimit: 0 };
            let normalizedTextLength = 0;
            let importLimitExceeded = false;

            const completed = await visitUrlTextLines(urlsText, (rawLine) => {
                const trimmed = rawLine.trim();
                if (!trimmed) return;
                if (trimmed.length > CONFIG.MAX_URL_LENGTH) {
                    stats.tooLong += 1;
                    return;
                }

                const normalizedUrl = normalizeLine(trimmed);
                if (!normalizedUrl) {
                    stats.invalid += 1;
                    return;
                }
                if (seenUrls.has(normalizedUrl)) {
                    stats.duplicate += 1;
                    return;
                }
                // Do not apply the 300-tab execution limit to a text-file import.
                // If the import's own bounds are exceeded, reject the whole
                // import before it can overwrite or append to the editor.
                if (normalizedUrls.length >= CONFIG.MAX_IMPORT_URLS ||
                    normalizedTextLength + normalizedUrl.length + 1 > CONFIG.MAX_IMPORT_URL_TEXT_LENGTH) {
                    importLimitExceeded = true;
                    return false;
                }

                seenUrls.add(normalizedUrl);
                normalizedUrls.push(normalizedUrl);
                normalizedTextLength += normalizedUrl.length + 1;
            }, isCancelled);
            if (importLimitExceeded) return { importLimitExceeded: true };
            if (!completed) return null;

            return {
                urls: normalizedUrls.length > 0 ? `${normalizedUrls.join('\n')}\n` : '',
                count: normalizedUrls.length,
                ...stats
            };
        };

        async function processJsonImport(jsonString) {
            let importedJson;
            try {
                importedJson = JSON.parse(jsonString);
                if (typeof importedJson !== 'object' || importedJson === null || Array.isArray(importedJson)) {
                    throw new Error('Invalid JSON structure. Expected an object of lists.');
                }
            } catch (err) {
                console.error("JSON parsing error:", err);
                await Modal.show({ title: '가져오기 실패', body: '유효하지 않은 JSON 파일이거나, 올바른 목록 구조가 아닙니다 (최상위는 객체여야 합니다).', hideCancel: true });
                return;
            }

            const validImportedLists = Object.create(null);
            const importedListNames = new Set();
            const nextSuffixByBase = new Map();
            let skippedInvalidListNames = 0;
            let renamedDuplicateListNames = 0;
            let skippedInvalidListStructures = 0;

            for (const key of Object.keys(importedJson)) {
                const importedList = importedJson[key];
                const normalizedName = normalizeListName(key);
                if (!isValidNormalizedListName(normalizedName)) {
                    skippedInvalidListNames += 1;
                    console.warn(`Skipping unsafe or invalid list name during import: ${key}`);
                    continue;
                }
                if (typeof importedList === 'object' &&
                    importedList !== null &&
                    !Array.isArray(importedList) &&
                    'urls' in importedList &&
                    typeof importedList.urls === 'string') {
                    let finalName = normalizedName;
                    if (importedListNames.has(finalName)) {
                        finalName = generateUniqueListName(finalName, importedListNames, nextSuffixByBase);
                        renamedDuplicateListNames += 1;
                    }
                    importedListNames.add(finalName);

                    validImportedLists[finalName] = {
                        // JSON 내보내기 파일은 백업이므로 중복·빈 줄·300개 초과 항목을 포함한 원문을 보존합니다.
                        // 실행 시의 안전 검증과 300개 제한은 prepareUrlsForRun()에서 별도로 적용합니다.
                        urls: importedList.urls,
                        createdAt: typeof importedList.createdAt === 'string' ? importedList.createdAt : new Date().toISOString()
                    };
                } else {
                    skippedInvalidListStructures += 1;
                    console.warn(`Skipping invalid list structure for key: ${key} during import.`);
                }
            }

            if (Object.keys(validImportedLists).length === 0) {
                Toast.show('JSON 파일에 유효한 목록 데이터가 없습니다.', 'info');
                return;
            }

            const mutationResult = await mergeIncomingLists(validImportedLists, conflicts => {
                const safeConflicts = conflicts.map(name => escapeHtml(name)).join(', ');
                return Modal.show({
                    title: '목록 충돌 발생',
                    body: `다음 목록이 이미 존재합니다: <strong>${safeConflicts}</strong>.<br>충돌하는 목록을 덮어쓰시겠습니까, 건너뛰시겠습니까? (충돌하지 않는 목록은 항상 추가됩니다)`,
                    buttons: [
                        { text: '가져오기 취소', value: 'cancel_import', isDefaultCancel: true },
                        { text: '모두 건너뛰기', value: 'skip' },
                        { text: '모두 덮어쓰기', value: 'overwrite', isDanger: true },
                    ]
                });
            });

            if (mutationResult.saved) {
                const newListsData = mutationResult.lists;
                const skippedDetails = [];
                if (skippedInvalidListNames > 0) skippedDetails.push(`이름 오류 ${skippedInvalidListNames}개 제외`);
                if (renamedDuplicateListNames > 0) skippedDetails.push(`중복 이름 ${renamedDuplicateListNames}개 자동 변경`);
                if (skippedInvalidListStructures > 0) skippedDetails.push(`무효 목록 ${skippedInvalidListStructures}개 제외`);
                const skippedSuffix = skippedDetails.length > 0 ? ` (${skippedDetails.join(', ')} 제외)` : '';
                Toast.show(`JSON 목록을 성공적으로 가져왔습니다.${skippedSuffix}`, 'success');

                if (state.loadedListName && newListsData[state.loadedListName]) {
                    const persistedUrls = newListsData[state.loadedListName].urls;
                    if (state.isDirty) {
                        // Keep the editor's original baseline. Advancing it to
                        // an imported replacement would allow a later Save to
                        // silently overwrite content the draft never contained.
                        if (state.originalLoadedListUrls !== persistedUrls) {
                            Toast.show('가져온 목록과 편집 중인 내용이 다릅니다. 편집 내용을 별도로 보관한 뒤 저장된 목록을 다시 확인해주세요.', 'info', 7000);
                        }
                    }
                    // Never assign an earlier import result directly to the
                    // editor. loadSavedLists() reads the latest committed data,
                    // changes the editor generation, and does not replace an
                    // editor hidden by a running/completed URL operation.
                }
                await loadSavedLists();
            } else if (mutationResult.changed) {
                Toast.show('확인하는 동안 대상 목록이 변경되어 가져오기를 중단했습니다. 저장된 목록을 확인한 뒤 다시 시도해주세요.', 'error', 7000);
            } else if (mutationResult.skippedAll) {
                Toast.show('모든 목록을 건너뛰었습니다.', 'info');
            } else if (mutationResult.cancelled) {
                Toast.show('JSON 가져오기가 취소되었거나 변경사항이 없습니다.', 'info');
            }
        }

        const isFileImportEditorAvailable = () => state.currentView === 'input';

        const showFileImportCancelledNotice = () => Toast.show(
            '파일 가져오기를 취소했습니다. 입력 화면으로 돌아와 현재 목록을 확인한 뒤 다시 가져와 주세요.',
            'info',
            5000
        );

        async function processTextImport(textContent) {
            if (!isFileImportEditorAvailable()) {
                showFileImportCancelledNotice();
                return;
            }
            const importEditorSnapshot = captureListEditorState();
            const importRunId = state.currentRunId;
            const importCancelled = () => !isFileImportEditorAvailable() ||
                state.currentRunId !== importRunId || !isListEditorUnchanged(importEditorSnapshot);
            const normalizedImport = await normalizeImportedUrlListText(textContent, importCancelled);
            if (normalizedImport?.importLimitExceeded) {
                Toast.show('텍스트 목록이 너무 커서 가져오기를 중단했습니다. 파일을 나누어 다시 가져와 주세요. 기존 입력은 유지됩니다.', 'error', 7000);
                return;
            }
            if (!normalizedImport || importCancelled()) {
                showFileImportCancelledNotice();
                return;
            }
            const urlString = normalizedImport.urls.trimEnd();
            const importedCount = normalizedImport.count;

            if (importedCount === 0) {
                Toast.show('텍스트 파일에 유효한 URL이 없거나 지원하는 형식(http, https, 도메인 주소)이 아닙니다.', 'info');
                showSkippedUrlNotice(normalizedImport);
                return;
            }

            showSkippedUrlNotice(normalizedImport);

            if (UI.urlInput && UI.urlInput.value.trim() !== '') {
                const choice = await Modal.show({
                    title: '텍스트 파일 가져오기',
                    body: '현재 편집 중인 URL 목록이 있습니다. 가져온 URL 목록으로 덮어쓰시겠습니까, 아니면 뒤에 추가하시겠습니까?',
                    buttons: [
                        { text: '취소', value: 'cancel', isDefaultCancel: true },
                        { text: '뒤에 추가', value: 'append' },
                        { text: '덮어쓰기', value: 'overwrite', isDanger: true },
                    ]
                });

                // A modal can wait while an earlier asynchronous editor action
                // completes. Apply its choice only to the editor/run it described.
                if (!isFileImportEditorAvailable() || state.currentRunId !== importRunId ||
                    !isListEditorUnchanged(importEditorSnapshot)) {
                    showFileImportCancelledNotice();
                    return;
                }

                if (choice === 'overwrite') {
                    if (UI.urlInput) UI.urlInput.value = urlString + '\n';
                    Toast.show(`텍스트 파일에서 ${importedCount}개의 URL을 가져와 덮어썼습니다.`, 'success');
                } else if (choice === 'append') {
                    if (UI.urlInput) UI.urlInput.value += (UI.urlInput.value.endsWith('\n') || UI.urlInput.value.trim() === '' ? '' : '\n') + urlString + '\n';
                    Toast.show(`텍스트 파일에서 ${importedCount}개의 URL을 추가했습니다.`, 'success');
                } else {
                    Toast.show('텍스트 파일 가져오기가 취소되었습니다.', 'info');
                    return;
                }
            } else {
                if (UI.urlInput) UI.urlInput.value = urlString + '\n';
                Toast.show(`텍스트 파일에서 ${importedCount}개의 URL을 가져왔습니다.`, 'success');
            }

            state.isDirty = true;
            if (!state.loadedListName) {
                state.originalLoadedListUrls = null;
            }
            updateButtonState();
            scheduleSetCardHeight();
            if (UI.urlInput) {
                UI.urlInput.focus();
                UI.urlInput.scrollTop = UI.urlInput.scrollHeight;
            }
        }

        const processImportedFile = (file) => {
            if (!file) return;
            // Running/complete hide and disable the editor. A drop must obey the
            // same restriction as the import button, especially after a completed
            // ad-hoc run whose restart may clear the already-processed input.
            if (!isFileImportEditorAvailable()) {
                showFileImportCancelledNotice();
                return;
            }
            if (file.size > CONFIG.MAX_IMPORT_FILE_SIZE_BYTES) {
                Toast.show('가져오기 파일은 32MiB를 초과할 수 없습니다.', 'error', 5000);
                return;
            }
            const importRunId = state.currentRunId;
            const importEditorSnapshot = captureListEditorState();
            const reader = new FileReader();

            reader.onload = async (e) => {
                // Reading is asynchronous: the user may start and even stop a
                // run before it finishes. Do not add unprocessed URLs to that run.
                if (!isFileImportEditorAvailable() || state.currentRunId !== importRunId) {
                    showFileImportCancelledNotice();
                    return;
                }
                const fileContent = e.target.result;
                const fileName = file.name.toLowerCase();
                const fileType = file.type;

                if (fileType === 'application/json' || fileName.endsWith('.json')) {
                    await processJsonImport(fileContent);
                } else if (fileType === 'text/plain' || fileName.endsWith('.txt')) {
                    // A TXT import belongs to the editor that initiated the
                    // file read, not whichever list happens to be open when
                    // FileReader finishes. JSON list imports are global.
                    if (!isListEditorUnchanged(importEditorSnapshot)) {
                        showFileImportCancelledNotice();
                        return;
                    }
                    await processTextImport(fileContent);
                } else {
                    Toast.show('지원하지 않는 파일 형식입니다. (.json 또는 .txt 파일만 가능)', 'error');
                }
            };
            reader.onerror = () => {
                console.error('File reading error');
                Toast.show('파일을 읽는 중 오류가 발생했습니다.', 'error');
            };
            reader.readAsText(file);
        };
        const handleImportLists = (event) => {
            if (!event.target.files || event.target.files.length === 0) return;
            const file = event.target.files[0];
            if (!file) return;
            processImportedFile(file);
            event.target.value = '';
        };

        const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

        const normalizeBrowserTabUrl = (url) => {
            return typeof url === 'string' && /^https?:\/\//i.test(url)
                ? normalizeUrlForOpening(url)
                : null;
        };

        const hasCommittedTabNavigation = (tab) => !tab?.pendingUrl &&
            Boolean(normalizeBrowserTabUrl(tab?.url));

        async function waitForTabUrlAssignment(tabId, initialTab, isCancelled) {
            const deadline = performance.now() + CONFIG.DELAY_LOADING_NAVIGATION_WAIT_MS;
            let latestTab = initialTab;

            // Wait for Chrome to commit a web URL before considering discard.
            while (!hasCommittedTabNavigation(latestTab) && performance.now() < deadline) {
                if (isCancelled()) return;
                await wait(100);
                if (isCancelled()) return;
                latestTab = await chrome.tabs.get(tabId);
            }

            if (isCancelled()) return;
            if (!normalizeBrowserTabUrl(latestTab?.pendingUrl || latestTab?.url)) {
                throw new Error('새 탭에 대상 URL이 할당되지 않았습니다.');
            }
        }

        const isUntouchedRunTab = (
            currentTab,
            createdTab,
            expectedUrl,
            interactionTracker = null
        ) => {
            if (!Number.isInteger(createdTab?.id) || currentTab?.id !== createdTab.id) return false;

            const currentUrl = normalizeBrowserTabUrl(currentTab.pendingUrl || currentTab.url);
            const committedUrl = currentTab.url;
            const hasOriginalCommittedUrl = !committedUrl || committedUrl === 'about:blank' ||
                normalizeBrowserTabUrl(committedUrl) === expectedUrl;
            const createdGroupId = Number.isInteger(createdTab.groupId) ? createdTab.groupId : -1;
            const currentGroupId = Number.isInteger(currentTab.groupId) ? currentTab.groupId : -1;
            const isInSplitView = Number.isInteger(currentTab.splitViewId) && currentTab.splitViewId >= 0;
            const wasAccessedAfterCreation = Number.isFinite(createdTab.lastAccessed) &&
                Number.isFinite(currentTab.lastAccessed) &&
                currentTab.lastAccessed > createdTab.lastAccessed;
            // A tab that has been used or repurposed must keep both its contents
            // and its place in the user's layout, even after it becomes inactive.
            return !createdTab.active && !createdTab.highlighted &&
                !currentTab.active && !currentTab.highlighted && !currentTab.pinned &&
                !isInSplitView && !wasAccessedAfterCreation &&
                !interactionTracker?.hasInteracted(createdTab.id) &&
                currentTab.windowId === createdTab.windowId &&
                currentTab.index === createdTab.index &&
                Boolean(currentTab.pinned) === Boolean(createdTab.pinned) &&
                currentGroupId === createdGroupId && currentGroupId < 0 &&
                currentUrl === expectedUrl && hasOriginalCommittedUrl;
        };

        async function createAndDiscardTab(url, targetWindowId, interactionTracker, isCancelled) {
            const normalizedUrl = normalizeUrlForOpening(url);
            if (!normalizedUrl) {
                throw new Error('지원하지 않는 URL 형식입니다.');
            }

            let createdTab = null;
            const successors = new Map();
            const onTabReplaced = (addedId, removedId) => {
                if (Number.isInteger(addedId) && Number.isInteger(removedId) && addedId !== removedId) {
                    successors.set(removedId, { tabId: addedId });
                }
            };
            const onDuplicateRemoved = (message, sender, sendResponse) => {
                if (message?.action !== 'duplicateTabRemoved' ||
                    sender?.id !== chrome.runtime.id || sender?.tab ||
                    message.windowId !== targetWindowId ||
                    !Number.isInteger(message.tabId) || !Number.isInteger(message.keptTabId) ||
                    message.tabId === message.keptTabId) return false;
                successors.set(message.tabId, {
                    tabId: message.keptTabId, url: normalizeBrowserTabUrl(message.url)
                });
                sendResponse({ ok: true });
                return false;
            };
            const hasConfirmedLiveSuccessor = async (tabId) => {
                if (!Number.isInteger(tabId)) return false;
                // A prerender replacement can precede or follow a duplicate
                // removal. Follow only observed ID changes, never a URL search.
                const visited = new Set();
                let confirmedUrl;
                let waited = false;
                while (!isCancelled()) {
                    if (visited.has(tabId)) return false;
                    const next = successors.get(tabId);
                    if (next) {
                        visited.add(tabId);
                        if (next.url !== undefined) {
                            if (!next.url || (confirmedUrl && confirmedUrl !== next.url)) return false;
                            confirmedUrl = next.url;
                        }
                        tabId = next.tabId;
                        continue;
                    }
                    if (visited.size) {
                        try {
                            const survivor = await chrome.tabs.get(tabId);
                            if (successors.has(tabId)) continue;
                            return survivor.windowId === targetWindowId && !survivor.pendingUrl &&
                                normalizeBrowserTabUrl(survivor.url) === (confirmedUrl || normalizedUrl);
                        } catch (_) {
                            if (successors.has(tabId)) continue;
                        }
                    }
                    // Closing can precede delivery of the cleaner's notification.
                    if (waited) return false;
                    waited = true;
                    try {
                        await chrome.runtime.sendMessage({
                            action: 'waitForDuplicateTabOperations', windowId: targetWindowId, tabId
                        });
                    } catch (_) {}
                }
                return false;
            };

            chrome.runtime.onMessage.addListener(onDuplicateRemoved);
            chrome.tabs.onReplaced?.addListener(onTabReplaced);
            try {
                const newTab = await chrome.tabs.create({
                    windowId: targetWindowId, url: normalizedUrl, active: false
                });
                if (!Number.isInteger(newTab?.id)) {
                    throw new Error('새 탭의 식별자를 확인할 수 없습니다.');
                }
                createdTab = newTab;
                const tabId = newTab.id;
                // No layout moves are initiated for a newly opened URL tab.
                // A user move must protect it from cancellation cleanup.
                interactionTracker?.watchMovement(newTab);

                await waitForTabUrlAssignment(tabId, newTab, isCancelled);
                if (isCancelled()) return createdTab;

                const currentTab = await chrome.tabs.get(tabId);
                if (isCancelled()) return createdTab;
                if (!normalizeBrowserTabUrl(currentTab?.pendingUrl || currentTab?.url)) {
                    throw new Error('새 탭에서 열 수 있는 웹 URL을 확인하지 못했습니다.');
                }
                // The tabs API cannot distinguish a redirected URL from a new
                // navigation into this background tab. Keep either one loaded.
                if (!hasCommittedTabNavigation(currentTab) || !isUntouchedRunTab(
                    currentTab,
                    createdTab,
                    normalizedUrl,
                    interactionTracker
                )) {
                    return createdTab;
                }

                try {
                    const discardResult = await chrome.tabs.discard(tabId);
                    const verifiedTab = discardResult?.discarded === true
                        ? discardResult
                        : await chrome.tabs.get(tabId);

                    if (verifiedTab?.discarded !== true) {
                        console.warn(`Tab ${tabId} was opened but could not be discarded immediately. Keeping it as an inactive tab.`);
                    }

                    // Cancellation must compare against the original creation
                    // snapshot, not a later result that already includes user changes.
                    return createdTab;
                } catch (discardError) {
                    // A missing tab is not an inactive tab that can be left
                    // loaded. Apply the confirmed-duplicate check below.
                    if (/no tab with id|invalid tab id|tab id not found/i.test(String(discardError?.message || discardError))) {
                        throw discardError;
                    }
                    console.warn(`Discard failed for tab ${tabId}. Keeping the inactive tab instead:`, discardError);
                    return createdTab;
                }
            } catch (error) {
                // The run's caller already owns cancellation cleanup. Do not
                // keep a stopped run waiting for duplicate-tab reconciliation.
                if (isCancelled()) return createdTab;
                const missingTab = /no tab with id|invalid tab id|tab id not found/i
                    .test(String(error?.message || error));
                if (missingTab && await hasConfirmedLiveSuccessor(createdTab?.id)) {
                    // The requested page is already open. Return only the
                    // original creation ID: cancellation must never remove the
                    // existing survivor, which belongs to the user.
                    return createdTab;
                }
                console.error(`Error creating delay-loaded tab for ${normalizedUrl}:`, error);
                // A lookup/assignment error does not prove that the tab is still
                // ours to close. Use the same live-state guard as cancellation.
                await removeCancelledRunTabIfUnchanged(createdTab, normalizedUrl, interactionTracker);
                throw error;
            } finally {
                chrome.runtime.onMessage.removeListener(onDuplicateRemoved);
                chrome.tabs.onReplaced?.removeListener(onTabReplaced);
            }
        }

        async function removeCancelledRunTabIfUnchanged(
            createdTab,
            expectedUrl,
            interactionTracker = null
        ) {
            if (!Number.isInteger(createdTab?.id)) return;

            try {
                const currentTab = await chrome.tabs.get(createdTab.id);
                // Keep tabs the user has interacted with and tabs whose address
                // changed after this run opened them.
                if (!isUntouchedRunTab(
                    currentTab,
                    createdTab,
                    expectedUrl,
                    interactionTracker
                )) return;

                if (!(await removeTabWithTimeout(createdTab.id))) {
                    console.warn('LunaTools: 종료된 URL 실행의 탭 닫기를 확인하지 못했습니다.', createdTab.id);
                }
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                if (!/No tab with id|Invalid tab ID/i.test(message)) {
                    console.warn(`Failed to remove tab ${createdTab.id} from a cancelled run:`, error);
                }
            }
        }

        const finalizeProcessedQueueItem = (span) => {
            if (!span) return;

            span.classList.remove(CONFIG.CSS.PROCESSING_CLASS);
            if (!span.classList.contains(CONFIG.CSS.ERROR_CLASS)) {
                span.classList.add(CONFIG.CSS.REMOVING_CLASS);
            }
        };

        // The confirmation dialog is asynchronous. Hold only the next timer
        // that actually expires while it is open, including the final step.
        // A cancelled stop must not resume a user pause or reset the interval.
        let pendingStop = null;
        const scheduleRunStep = (runId, step, delay) => {
            clearTimeout(state.intervalId);
            state.intervalId = setTimeout(() => {
                if (runId !== state.currentRunId) return;
                state.intervalId = null;
                if (pendingStop?.runId === runId) {
                    pendingStop.resume = step;
                    return;
                }
                step();
            }, delay);
        };

        const requestRunStop = async () => {
            if (pendingStop || state.currentView !== 'running') return;
            const request = { runId: state.currentRunId, resume: null };
            pendingStop = request;
            let confirmed = false;
            try {
                confirmed = await Modal.show({
                    title: '실행 종료 확인',
                    body: '다음 URL 열기를 보류했습니다. 현재 작업을 종료하시겠습니까?',
                    danger: true,
                    confirmText: '종료'
                });
            } finally {
                pendingStop = null;
                if (request.runId === state.currentRunId && state.currentView === 'running') {
                    if (confirmed) await handleStopProcess();
                    else request.resume?.();
                }
            }
        };

        const scheduleRunCompletion = (runId) => {
            if (runId !== state.currentRunId || state.completionRunId === runId) return;

            state.completionRunId = runId;
            scheduleRunStep(runId, () => {
                if (state.completionRunId === runId) state.completionRunId = null;
                if (runId === state.currentRunId) handleCompletion();
            }, 400);
        };

        const processNextUrl = async (runId) => {
            if (runId !== state.currentRunId || state.processingRunId === runId) return;

            if (state.currentUrlIndex >= state.urlsToProcess.length) {
                if (state.urlsToProcess.length > 0) scheduleRunCompletion(runId);
                return;
            }
            if (state.isPaused) return;

            state.processingRunId = runId;
            updateProgress();

            const previousSpan = UI.urlQueue ? UI.urlQueue.querySelector(`.${CONFIG.CSS.PROCESSING_CLASS}`) : null;
            finalizeProcessedQueueItem(previousSpan);

            const url = state.urlsToProcess[state.currentUrlIndex];

            const currentSpan = UI.urlQueue && UI.urlQueue.children[state.currentUrlIndex] ? UI.urlQueue.children[state.currentUrlIndex] : null;
            if (currentSpan) {
                currentSpan.classList.add(CONFIG.CSS.PROCESSING_CLASS);
                currentSpan.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }

            const tabInteractionTracker = createTabInteractionTracker();
            try {
                const urlToOpen = normalizeUrlForOpening(url);
                if (!urlToOpen) throw new Error('지원하지 않는 URL 형식입니다.');
                let createdTab;
                if (UI.delayLoadingCheckbox && UI.delayLoadingCheckbox.checked) {
                    createdTab = await createAndDiscardTab(
                        urlToOpen, state.targetWindowId, tabInteractionTracker,
                        () => runId !== state.currentRunId
                    );
                } else {
                    createdTab = await chrome.tabs.create({
                        windowId: state.targetWindowId,
                        url: urlToOpen,
                        active: (UI.focusLockCheckbox ? !UI.focusLockCheckbox.checked : true)
                    });
                    tabInteractionTracker.watchMovement(createdTab);
                }

                if (runId !== state.currentRunId) {
                    await removeCancelledRunTabIfUnchanged(
                        createdTab,
                        urlToOpen,
                        tabInteractionTracker
                    );
                    return;
                }
            } catch (e) {
                if (runId !== state.currentRunId) return;
                console.error(`Error processing URL ${url}:`, e);
                state.errorCount++;
                if (currentSpan) {
                    currentSpan.classList.remove(CONFIG.CSS.PROCESSING_CLASS);
                    currentSpan.classList.add(CONFIG.CSS.ERROR_CLASS);
                    currentSpan.textContent = `⚠️ ${url}`;
                    currentSpan.title = `오류: ${e.message}`;
                }
            } finally {
                tabInteractionTracker.stop();
                if (state.processingRunId === runId) state.processingRunId = null;
            }

            if (runId !== state.currentRunId) return;

            state.currentUrlIndex++;
            updateProgress();

            if (state.currentUrlIndex >= state.urlsToProcess.length) {
                scheduleRunCompletion(runId);
                return;
            }

            // A pause may occur while chrome.tabs.create() is pending. Do not
            // schedule a second callback; resume will continue exactly once.
            if (state.isPaused) return;

            const value = UI.intervalInput ? Number(UI.intervalInput.value) : CONFIG.DEFAULT_OPTIONS.interval;
            const intervalSeconds = Number.isFinite(value) && value >= CONFIG.MIN_INTERVAL_SECONDS
                ? Math.min(value, CONFIG.MAX_INTERVAL_SECONDS)
                : CONFIG.DEFAULT_OPTIONS.interval;
            scheduleRunStep(runId, () => processNextUrl(runId), intervalSeconds * 1000);
        };

        const startProcess = async () => {
            if (!UI.urlInput || !state.runOptionsReady || runOptionRefreshNeeded ||
                pendingRunOptionWrites > 0 || state.isPreparingRun || state.currentView !== 'input' || Modal.isOpen()) return;
            const editorSnapshot = captureListEditorState();
            const verifyStoredList = Boolean(editorSnapshot.loadedListName) && !state.isDirty;
            const expectedStoredUrls = state.originalLoadedListUrls;
            const initialRunId = state.currentRunId;
            const sortAtStart = Boolean(UI.sortUrlsBeforeRunCheckbox?.checked);
            const deduplicateAtStart = Boolean(UI.removeDuplicatesCheckbox?.checked);
            const preparationCancelled = () => state.currentView !== 'input' || Modal.isOpen() || runOptionRefreshNeeded ||
                pendingRunOptionWrites > 0 ||
                state.currentRunId !== initialRunId || !isListEditorUnchanged(editorSnapshot) ||
                Boolean(UI.sortUrlsBeforeRunCheckbox?.checked) !== sortAtStart ||
                Boolean(UI.removeDuplicatesCheckbox?.checked) !== deduplicateAtStart;
            state.isPreparingRun = true;
            if (UI.startRunButton) UI.startRunButton.disabled = true;
            try {
                const prepared = await prepareUrlsForRun(editorSnapshot.urls, preparationCancelled);
                if (!prepared || preparationCancelled()) {
                    Toast.show('입력 목록이 변경되어 실행 준비를 취소했습니다. 다시 실행해 주세요.', 'info');
                    return;
                }

                state.urlsToProcess = prepared.urls;
                // Duplicates are deliberately excluded when that option is enabled.
                // Invalid, overlong, or over-limit entries were not processed and
                // must keep the unsaved-change warning active after completion.
                state.unprocessedInputCount = prepared.invalid + prepared.tooLong + prepared.overLimit;
                if (state.urlsToProcess.length === 0) {
                    if (UI.progressStats) {
                        UI.progressStats.textContent = CONFIG.TEXT.EMPTY_INPUT;
                        UI.progressStats.className = CONFIG.CSS.ERROR_CLASS;
                    }
                    if (UI.progressBar) UI.progressBar.value = 0;
                    updateButtonState();
                    showSkippedUrlNotice(prepared);
                    return;
                }

                showSkippedUrlNotice(prepared);

                // Resolve this panel's current browser window explicitly, rather
                // than relying on implicit current-window resolution inside each
                // asynchronous tab creation. Keep a long or paused run bound to
                // the same window, even if that window is closed mid-run.
                let targetWindow;
                try {
                    targetWindow = await chrome.windows.getCurrent({ populate: false });
                } catch (error) {
                    console.warn('LunaTools: URL 실행 대상 창 조회 실패', error);
                }
                if (preparationCancelled()) {
                    Toast.show('입력 목록이 변경되어 실행 준비를 취소했습니다. 다시 실행해 주세요.', 'info');
                    return;
                }
                if (!Number.isInteger(targetWindow?.id) || targetWindow.type !== 'normal') {
                    Toast.show('URL을 열 일반 브라우저 창을 확인하지 못했습니다. 다시 시도해 주세요.', 'error', 5000);
                    return;
                }

                // A restored list can change before its storage event reaches this panel.
                if (verifyStoredList) {
                    let stored;
                    try {
                        stored = await readSavedListSnapshotAfterPendingOperations(editorSnapshot.loadedListName);
                    } catch (error) {
                        console.warn('LunaTools: 실행 전 저장 목록 확인 실패', error);
                        Toast.show('저장된 URL 목록을 확인할 수 없어 실행을 중단했습니다.', 'error', 5000);
                        return;
                    }
                    if (preparationCancelled() || !stored || stored.urls !== expectedStoredUrls) {
                        if (!preparationCancelled()) await loadSavedLists();
                        Toast.show('목록이 변경되어 실행을 중단했습니다. 현재 내용을 확인한 뒤 다시 실행해 주세요.', 'info', 5000);
                        return;
                    }
                }

                clearTimeout(state.intervalId);
                state.intervalId = null;
                Object.assign(state, {
                    currentUrlIndex: 0, isPaused: false, errorCount: 0,
                    targetWindowId: targetWindow.id,
                    runEditorSnapshot: editorSnapshot,
                    processingRunId: null, completionRunId: null
                });
                state.currentRunId += 1;
                const runId = state.currentRunId;

                if (UI.urlQueue) {
                    const fragment = document.createDocumentFragment();
                    state.urlsToProcess.forEach(url => {
                        const span = document.createElement('span');
                        span.textContent = url;
                        fragment.appendChild(span);
                    });
                    UI.urlQueue.replaceChildren(fragment);
                }

                setView('running');
                setControlsEnabled(false);
                updateProgress();
                processNextUrl(runId);
            } finally {
                state.isPreparingRun = false;
                if (state.currentView === 'input') updateButtonState();
            }
        };

        const togglePause = () => {
            state.isPaused = !state.isPaused;
            updateButtonState();
            updateProgress();

            if (state.isPaused) {
                clearTimeout(state.intervalId);
                state.intervalId = null;
                if (state.completionRunId === state.currentRunId) state.completionRunId = null;
            } else {
                processNextUrl(state.currentRunId);
            }
        };

        const handleCompletion = () => {
            const total = state.urlsToProcess.length;
            const success = total - state.errorCount;
            const activeProcessingSpan = UI.urlQueue ? UI.urlQueue.querySelector(`.${CONFIG.CSS.PROCESSING_CLASS}`) : null;

            finalizeProcessedQueueItem(activeProcessingSpan);

            if (UI.progressStats) {
                UI.progressStats.textContent = CONFIG.TEXT.PROCESS_COMPLETE(total, success, state.errorCount);
                UI.progressStats.className = state.errorCount > 0 ? CONFIG.CSS.ERROR_CLASS : CONFIG.CSS.COMPLETE_CLASS;
            }
            if (UI.progressBar) UI.progressBar.value = 100;
            if (UI.urlQueue && state.errorCount === 0) UI.urlQueue.replaceChildren();
            
            if (UI.playSoundCheckbox && UI.playSoundCheckbox.checked) {
                SoundEffect.playSuccess();
            }

            setView('complete');
        };

        const handleStartRunButtonClick = async () => {
            const viewState = state.currentView;
            if (viewState === 'input') {
                await startProcess();
            } else if (viewState === 'complete') {
                await resetToIdle();
            }
        };

        const handleUrlInputKeydown = (event) => {
            const isCtrlEnter = event.key === 'Enter' && event.ctrlKey &&
                !event.altKey && !event.shiftKey && !event.metaKey;

            if (!isCtrlEnter || event.isComposing || event.repeat) return;

            event.preventDefault();
            event.stopPropagation();

            if (state.currentView !== 'input') return;

            // 실행 버튼과 동일한 검증 및 옵션 처리를 거쳐 현재 URL 목록을 실행합니다.
            updateButtonState();
            if (UI.startRunButton && !UI.startRunButton.disabled) {
                UI.startRunButton.click();
            }
        };

        const updateProgress = () => {
            if (!UI.progressBar || !UI.progressStats) return;

            const total = state.urlsToProcess.length;
            const processed = state.currentUrlIndex;
            const opened = processed - state.errorCount;
            const remaining = total - processed;

            UI.progressBar.value = total > 0 ? (processed / total) * 100 : 0;

            let progressMessage;
            const listDisplayName = state.loadedListName ? `'${state.loadedListName}'` : '현재 목록';

            if (state.isPaused) {
                progressMessage = `${listDisplayName} | ${CONFIG.TEXT.PAUSED_BY_USER}`;
            } else {
                const percentage = total > 0 ? Math.floor((processed / total) * 100) : 0;
                const failures = state.errorCount ? ` | ${state.errorCount}개 실패` : '';
                progressMessage = `${listDisplayName} | ⏳ 총 ${total}개 | ${opened}개 열림${failures} | ${remaining}개 남음 | ${percentage}% 진행`;
            }
            UI.progressStats.textContent = progressMessage;
            UI.progressStats.className = '';
            scheduleSetCardHeight();
        };

        const normalizeRunOptions = (rawOptions = {}) => {
            const normalized = { ...CONFIG.DEFAULT_OPTIONS };
            const interval = Number(rawOptions.interval);
            if (Number.isFinite(interval) && interval >= CONFIG.MIN_INTERVAL_SECONDS) {
                normalized.interval = Math.min(interval, CONFIG.MAX_INTERVAL_SECONDS);
            }

            for (const key of ['removeDuplicates', 'focusLock', 'delayLoading', 'sortUrlsBeforeRun', 'playSound']) {
                if (typeof rawOptions[key] === 'boolean') {
                    normalized[key] = rawOptions[key];
                }
            }
            return normalized;
        };

        const saveOptions = async (changedElement) => {
            if (!state.runOptionsReady) return;
            if (!UI.intervalInput || !UI.removeDuplicatesCheckbox || !UI.focusLockCheckbox || !UI.delayLoadingCheckbox || !UI.sortUrlsBeforeRunCheckbox || !UI.playSoundCheckbox) return;
            const changedKey = [
                ['interval', UI.intervalInput],
                ['removeDuplicates', UI.removeDuplicatesCheckbox],
                ['focusLock', UI.focusLockCheckbox],
                ['delayLoading', UI.delayLoadingCheckbox],
                ['sortUrlsBeforeRun', UI.sortUrlsBeforeRunCheckbox],
                ['playSound', UI.playSoundCheckbox]
            ].find(([, element]) => element === changedElement)?.[0];
            if (!changedKey) return;

            const options = normalizeRunOptions({
                interval: UI.intervalInput.value,
                removeDuplicates: UI.removeDuplicatesCheckbox.checked,
                focusLock: UI.focusLockCheckbox.checked,
                delayLoading: UI.delayLoadingCheckbox.checked,
                sortUrlsBeforeRun: UI.sortUrlsBeforeRunCheckbox.checked,
                playSound: UI.playSoundCheckbox.checked
            });
            if (changedKey === 'interval') UI.intervalInput.value = options.interval;

            // A backup can replace the stored options while this panel remains
            // open, or while this write is waiting for the shared storage lock.
            // Merge only the control the user actually changed into the latest
            // stored value, rather than writing every potentially stale control.
            pendingRunOptionWrites += 1;
            runOptionRefreshNeeded = true;
            runOptionRefreshGeneration += 1;
            updateButtonState();
            try {
                await runWithLocalDataStorageLock(async () => {
                    await assertLocalRestoreSettled(CONFIG.STORAGE_KEY);
                    const data = await chrome.storage.local.get(CONFIG.STORAGE_KEY);
                    const latestOptions = normalizeRunOptions(data[CONFIG.STORAGE_KEY]);
                    latestOptions[changedKey] = options[changedKey];
                    await chrome.storage.local.set({ [CONFIG.STORAGE_KEY]: latestOptions });
                }, { requireLock: true });
            } catch (e) {
                console.error('Failed to save options:', e);
                Toast.show('실행 옵션 저장에 실패했습니다. 저장 공간 또는 권한 상태를 확인해주세요.', 'error', 5000);
            } finally {
                pendingRunOptionWrites -= 1;
                runOptionRefreshNeeded = true;
                if (pendingRunOptionWrites === 0) void loadOptions();
            }
        };
        const loadOptions = async () => {
            if (!UI.intervalInput || !UI.removeDuplicatesCheckbox || !UI.focusLockCheckbox || !UI.delayLoadingCheckbox || !UI.sortUrlsBeforeRunCheckbox || !UI.playSoundCheckbox) return;
            // Do not change the interval during a run or while it is being
            // edited. Nor may an older read overwrite a pending user change.
            if (pendingRunOptionWrites > 0 || state.currentView !== 'input' ||
                document.activeElement === UI.intervalInput) {
                runOptionRefreshNeeded = true;
                return;
            }
            const refreshGeneration = ++runOptionRefreshGeneration;
            runOptionRefreshNeeded = true;
            updateButtonState();
            try {
                // Backup restoration can remove and then replace keys while
                // holding this lock. Read only after that transaction ends.
                const data = await runWithLocalDataStorageLock(async () => {
                    await assertLocalRestoreSettled(CONFIG.STORAGE_KEY);
                    return chrome.storage.local.get(CONFIG.STORAGE_KEY);
                }, { requireLock: true });
                if (refreshGeneration !== runOptionRefreshGeneration) return;
                if (pendingRunOptionWrites > 0 || state.currentView !== 'input' ||
                    document.activeElement === UI.intervalInput) {
                    runOptionRefreshNeeded = true;
                    return;
                }
                const options = normalizeRunOptions(data[CONFIG.STORAGE_KEY]);
                UI.intervalInput.value = options.interval;
                UI.removeDuplicatesCheckbox.checked = options.removeDuplicates;
                UI.focusLockCheckbox.checked = options.focusLock;
                UI.delayLoadingCheckbox.checked = options.delayLoading;
                UI.sortUrlsBeforeRunCheckbox.checked = options.sortUrlsBeforeRun;
                UI.playSoundCheckbox.checked = options.playSound;
                state.runOptionsReady = true;
                runOptionRefreshNeeded = false;
            } catch (e) {
                if (refreshGeneration !== runOptionRefreshGeneration) return;
                state.runOptionsReady = false;
                console.error('Failed to load options:', e);
                Toast.show(e.message === LOCAL_RESTORE_UNRESOLVED_MESSAGE
                    ? e.message : '실행 옵션을 불러오지 못해 기존 설정 보호를 위해 실행과 옵션 변경을 중단했습니다. 패널을 다시 열어주세요.', 'error', 5000);
            } finally {
                if (UI.optionsList) UI.optionsList.querySelectorAll('input, button').forEach(el => {
                    el.disabled = !state.runOptionsReady || state.currentView !== 'input';
                });
                updateButtonState();
            }
        };

        async function initialize() {
            const handleGetAllTabs = createTabFetchHandler(
                { windowType: 'normal' },
                '모든 창의 탭 가져오기'
            );
            const handleGetCurrentTabs = createTabFetchHandler(
                { currentWindow: true, windowType: 'normal' },
                '현재 창의 탭 가져오기'
            );

            if (UI.startRunButton) UI.startRunButton.addEventListener('click', handleStartRunButtonClick);
            if (UI.pauseResumeButton) {
                UI.pauseResumeButton.addEventListener('click', async () => {
                    if (state.currentView === 'complete') {
                        await resetToIdle();
                    } else if (state.currentView === 'running') {
                        togglePause();
                    }
                });
            }
            if (UI.stopProcessButton) {
                UI.stopProcessButton.addEventListener('click', requestRunStop);
            }

            if(UI.urlInput) {
                UI.urlInput.addEventListener('keydown', handleUrlInputKeydown);
                let pendingPasteRefresh = null;
                const markUrlInputChanged = () => {
                    if (pendingPasteRefresh !== null) {
                        clearTimeout(pendingPasteRefresh);
                        pendingPasteRefresh = null;
                    }
                    state.isDirty = true;
                    if (!state.loadedListName) state.originalLoadedListUrls = null;
                    updateButtonState();
                    if (state.currentView === 'input') scheduleSetCardHeight();
                };
                UI.urlInput.addEventListener('input', markUrlInputChanged);
                UI.urlInput.addEventListener('paste', () => {
                    // Normal pastes dispatch input before this fallback runs.
                    // Do not mark a replacement editor or a new run as dirty.
                    if (pendingPasteRefresh !== null) clearTimeout(pendingPasteRefresh);
                    const generation = listEditorGeneration;
                    const runId = state.currentRunId;
                    pendingPasteRefresh = setTimeout(() => {
                        pendingPasteRefresh = null;
                        if (generation === listEditorGeneration && runId === state.currentRunId) markUrlInputChanged();
                    }, 0);
                });
            }
            if(UI.removeDuplicatesCheckbox) UI.removeDuplicatesCheckbox.addEventListener('change', updateButtonState);

            if (UI.clearButton) {
                UI.clearButton.addEventListener('click', () => {
                    if (UI.urlInput) UI.urlInput.value = '';
                    state.isDirty = true;
                    if (!state.loadedListName) state.originalLoadedListUrls = null;
                    updateButtonState();
                    if (UI.urlInput) UI.urlInput.focus();
                    if (state.currentView === 'input') scheduleSetCardHeight();
                });
            }
            if (UI.sortUrlsButton) {
                UI.sortUrlsButton.addEventListener('click', sortUrlEditor);
            }
            if (UI.deduplicateUrlsButton) {
                UI.deduplicateUrlsButton.addEventListener('click', deduplicateUrlEditor);
            }

            if (UI.newListButton) UI.newListButton.addEventListener('click', handleStartNewList);
            if (UI.cancelEditButton) UI.cancelEditButton.addEventListener('click', handleCancelEdit);

            if(UI.urlQueue) {
                UI.urlQueue.addEventListener('transitionend', (e) => {
                    if (e.target.classList.contains(CONFIG.CSS.REMOVING_CLASS)) {
                        e.target.style.display = 'none';
                    }
                });
            }

            if(UI.optionsList) {
                UI.optionsList.addEventListener('change', (e) => {
                    void saveOptions(e.target);
                    if (e.target.id === 'removeDuplicates') updateButtonState();
                    if (state.currentView === 'input') scheduleSetCardHeight();
                });
                UI.optionsList.addEventListener('click', (e) => {
                    if (!state.runOptionsReady || state.currentView !== 'input') return;
                    const item = e.target.closest('.option-item');
                    if (!item) return;

                    const checkbox = item.querySelector('input[type="checkbox"]');
                    if (!checkbox) return;
                    
                    if (e.target.closest('.switch')) {
                        return; 
                    }

                    if (e.target !== checkbox) {
                        checkbox.checked = !checkbox.checked;
                        checkbox.dispatchEvent(new Event('change', { bubbles: true }));
                    }
                });
                const presetButtons = UI.optionsList.querySelectorAll('.preset-btn');
                presetButtons.forEach(button => {
                    button.addEventListener('click', () => {
                        if (UI.intervalInput) {
                            UI.intervalInput.value = button.dataset.value;
                            UI.intervalInput.dispatchEvent(new Event('change', { bubbles: true }));
                        }
                    });
                });
            }
            if (UI.intervalInput) UI.intervalInput.addEventListener('blur', () => {
                if (runOptionRefreshNeeded) void loadOptions();
            });
            const refreshRunOptionsFromStorage = () => {
                runOptionRefreshNeeded = true;
                updateButtonState();
                void loadOptions();
            };
            chrome.storage.onChanged.addListener((changes, area) => {
                if (area !== 'local') return;
                if (Object.prototype.hasOwnProperty.call(changes, CONFIG.URL_LISTS_KEY) ||
                    Object.prototype.hasOwnProperty.call(changes, LOCAL_RESTORE_PENDING_KEY)) {
                    // Refresh through the same storage queue/lock as writes so
                    // a restored or removed list is reflected in the editor.
                    void loadSavedLists();
                }
                if (Object.prototype.hasOwnProperty.call(changes, CONFIG.STORAGE_KEY) ||
                    Object.prototype.hasOwnProperty.call(changes, LOCAL_RESTORE_PENDING_KEY)) {
                    refreshRunOptionsFromStorage();
                }
            });
            chrome.runtime.onMessage.addListener(message => {
                if (message?.action !== LOCAL_RESTORE_SETTLED_MESSAGE) return;
                void loadSavedLists();
                refreshRunOptionsFromStorage();
            });

            if (UI.saveListButton) {
                UI.saveListButton.addEventListener('click', () => {
                    if (state.loadedListName && state.isDirty) {
                        handleUpdateList();
                    } else {
                        handleSaveAsNewList();
                    }
                });
            }
            if (UI.deleteListButton) UI.deleteListButton.addEventListener('click', handleDeleteList);
            if (UI.renameListButton) UI.renameListButton.addEventListener('click', handleRenameList);
            if (UI.savedListsDropdown) {
                UI.savedListsDropdown.addEventListener('change', async () => await handleLoadList());
                UI.savedListsDropdown.addEventListener('keydown', async (e) => {
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        await handleLoadList();
                        UI.savedListsDropdown.blur();
                    }
                });
            }

            if (UI.getAllTabsButton) UI.getAllTabsButton.addEventListener('click', handleGetAllTabs);
            if (UI.getCurrentTabsButton) UI.getCurrentTabsButton.addEventListener('click', handleGetCurrentTabs);
            if (UI.exportButton) UI.exportButton.addEventListener('click', handleExportLists);
            if (UI.importButton) UI.importButton.addEventListener('click', () => { if (UI.importFileInput) UI.importFileInput.click(); });
            if (UI.importFileInput) UI.importFileInput.addEventListener('change', handleImportLists);

            if(UI.mainContainer) {
                UI.mainContainer.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); UI.mainContainer.classList.add('dragover'); });
                UI.mainContainer.addEventListener('dragleave', (e) => { e.preventDefault(); e.stopPropagation(); UI.mainContainer.classList.remove('dragover'); });
                UI.mainContainer.addEventListener('drop', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    UI.mainContainer.classList.remove('dragover');
                    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                        const file = e.dataTransfer.files[0];
                        processImportedFile(file);
                    }
                });
            }

            if(UI.modalConfirmBtn) UI.modalConfirmBtn.addEventListener('click', () => Modal.hide(true));
            if(UI.modalCancelBtn) UI.modalCancelBtn.addEventListener('click', () => Modal.hide(false));
            if(UI.modalOverlay) UI.modalOverlay.addEventListener('click', (e) => { if (e.target === UI.modalOverlay) Modal.hide(undefined); });

            // Both wrappers and all observed controls are permanent children
            // of the same card. The native filter already selects every change
            // that can request a layout update.
            const observer = new MutationObserver(scheduleSetCardHeight);
            if (UI.sectionCardContainer) {
                observer.observe(UI.sectionCardContainer, {
                    childList: true, subtree: true, characterData: true,
                    attributes: true, attributeFilter: ['style', 'class', 'value']
                });
            }
            window.addEventListener('resize', scheduleSetCardHeight);
            await resetToIdle();
            await Promise.all([loadOptions(), loadSavedLists()]);
            focusUrlInputWhenPanelIsReady();
            requestAnimationFrame(() => {
                 scheduleSetCardHeight();
            });

            const multiUrlTabButton = document.querySelector('.tab-button[data-tab="multi-url-opener"]');
            if (multiUrlTabButton) {
                multiUrlTabButton.addEventListener('click', () => {
                    focusUrlInputWhenPanelIsReady({ force: true });
                });
            }
            window.addEventListener('focus', focusUrlInputWhenPanelIsReady);
            window.addEventListener('pageshow', focusUrlInputWhenPanelIsReady);
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'visible') {
                    focusUrlInputWhenPanelIsReady();
                }
            });

            // Expose a public method for TabHaiku integration
            window.lunaToolsURLOpener = {
                openUrls: async (urls) => {
                    if (state.currentView !== 'input' || state.isPreparingRun) return;
                    const editorSnapshot = captureListEditorState();
                    const initialRunId = state.currentRunId;
                    const importCancelled = () => state.currentView !== 'input' ||
                        state.currentRunId !== initialRunId || !isListEditorUnchanged(editorSnapshot);
                    const inputUrls = Array.isArray(urls) ? urls : [];
                    // A programmatic entry must remain one URL: embedded line breaks
                    // were invalid before this async scanner and must not create extra tabs.
                    const validInputLines = inputUrls.filter(url =>
                        typeof url === 'string' && !/[\r\n]/.test(url)
                    );
                    const invalidEntries = inputUrls.length - validInputLines.length;
                    const prepared = await prepareUrlsForRun(
                        validInputLines.join('\n'), importCancelled
                    );
                    if (!prepared || importCancelled()) return;
                    prepared.invalid += invalidEntries;
                    if (prepared.urls.length === 0) {
                        showSkippedUrlNotice(prepared);
                        Toast.show('열 수 있는 유효한 URL이 없습니다.', 'error');
                        return;
                    }

                    showSkippedUrlNotice(prepared);
                    if (UI.urlInput) {
                        UI.urlInput.value = prepared.urls.join('\n');
                        UI.urlInput.dispatchEvent(new Event('input', { bubbles: true }));
                    }

                    const importedEditor = captureListEditorState();
                    const multiUrlTabButton = document.querySelector('.tab-button[data-tab="multi-url-opener"]');
                    if (multiUrlTabButton) multiUrlTabButton.click();

                    setTimeout(() => {
                        if (state.currentView === 'input' && state.currentRunId === initialRunId &&
                            isListEditorUnchanged(importedEditor) &&
                            UI.startRunButton && !UI.startRunButton.disabled) {
                            UI.startRunButton.click();
                        }
                    }, 100);
                }
            };
        }

        initialize().catch(err => {
            console.error("LunaTools Multi URL Opener initialization failed:", err);
            Toast.show("URL 열기 앱 초기화에 실패했습니다.", "error", 5000);
        });
    });

    // --- "세션 매니저" App Logic (Scoped IIFE from TabHaiku) ---
    const tabHaikuApp = (function(pane) {
      const CONSTANTS = {
        UI: { TOAST_DURATION: 4000, SESSION_NAME_MAX_LENGTH: 200, SEARCH_DEBOUNCE_TIME: 200, SESSION_RENDER_LIMIT: 500 },
        DEFAULTS: { SESSION_PREFIX: '' },
        PROTOCOLS: { SAFE: ['http:', 'https:'] },
        RESTORE: { PLACEHOLDER_URL: 'about:blank' },
        LIMITS: {
            TAB_URL_MAX_LENGTH: 2048,
            MAX_IMPORT_SESSIONS: 250000,
            MAX_TABS_PER_IMPORTED_SESSION: 300,
            MAX_IMPORT_TOTAL_TABS: 550000,
            MAX_IMPORT_FILE_SIZE_BYTES: 32 * 1024 * 1024,
            MAX_SAVE_TABS: 300,
            MAX_RESTORE_TABS: 300,
            MAX_RESTORE_WINDOWS: 100,
            RESTORE_CONFIRM_TAB_THRESHOLD: 50,
            SESSION_ID_MAX_LENGTH: 256
        },
        STORAGE_KEYS: { SESSIONS: 'sessions' },
        ACTIONS: { RESTORE: 'restore', COPY: 'copy', UPDATE: 'update', RENAME: 'rename', PIN: 'pin', DELETE: 'delete' },
        SAVE_SCOPES: { CURRENT_WINDOW: 'current', ALL_WINDOWS: 'all' },
        MESSAGES: {
            STORAGE_ERROR: '저장 공간이 부족하거나 쓰기 오류가 발생했습니다.', GET_TABS_FAILED: '⚠️ 탭 정보를 가져오는데 실패했습니다.',
            GET_TAB_GROUPS_FAILED: '⚠️ 탭 그룹 정보를 가져오지 못했습니다.',
            SESSION_TAB_GROUP_CAPTURE_FAILED: '⚠️ 탭 그룹 정보를 완전하게 가져오지 못해 세션 저장을 중단했습니다. 다시 시도해주세요.',
            SESSION_TAB_GROUP_UNSUPPORTED_MEMBER: '⚠️ 지원하지 않는 URL의 탭이 포함된 탭 그룹은 완전하게 복원할 수 없어 세션 저장을 중단했습니다. 해당 탭을 그룹에서 분리한 뒤 다시 시도해주세요.',
            SESSION_TAB_GROUP_RESTORE_FAILED: '탭 그룹 정보를 복원하지 못했습니다.',
            NO_VALID_TABS_TO_SAVE: '⚠️ 저장할 유효한 탭이 없습니다.',
            UPDATE_SESSION_NOT_FOUND: '⚠️ 업데이트할 세션을 찾을 수 없습니다.', SESSION_SAVE_FAILED: '세션 저장 실패',
            SESSION_UPDATE_CHANGED: '⚠️ 확인 후 세션이 변경되어 덮어쓰기를 중단했습니다. 현재 세션을 확인한 뒤 다시 시도해주세요.',
            SESSION_DELETE_CHANGED: '⚠️ 삭제를 처리하는 동안 세션이 변경되어 삭제를 중단했습니다. 현재 세션을 확인한 뒤 다시 시도해주세요.',
            SESSION_NOT_FOUND: '⚠️ 세션을 찾을 수 없습니다.', createSessionDeletedMessage: (name) => `🗑️ '${escapeHtml(name)}' 세션을 삭제했습니다.`,
            SESSION_RESTORED: '✅ 세션을 복원했습니다.', DELETE_FAILED: '삭제 실패', NAME_CANNOT_BE_EMPTY: '⚠️ 이름은 비워둘 수 없습니다.',
            RENAME_FAILED: '이름 변경 실패', SESSION_PINNED: '📍 세션을 고정했습니다.', SESSION_UNPINNED: '📌 고정을 해제했습니다.',
            PIN_FAILED: '고정 실패', NO_URLS_TO_COPY: '⚠️ 복사할 URL이 없습니다.', URLS_COPIED: '📋 모든 URL을 클립보드에 복사했습니다.',
            COPY_FAILED: '❌ 클립보드 복사에 실패했습니다.', NO_SESSIONS_TO_EXPORT: '⚠️ 내보낼 세션이 없습니다.',
            EXPORT_SUCCESS: '📤 모든 세션을 내보냈습니다.', EXPORT_FAILED: '❌ 세션 내보내기에 실패했습니다.',
            EXPORT_BLOCKED_CORRUPTED: '❌ 저장된 세션 데이터에 유효하지 않은 항목이 있어 불완전한 백업 생성을 막았습니다. 옵션 페이지의 전체 백업 기능으로 원본 데이터를 먼저 보존해주세요.',
            IMPORT_FILE_TOO_LARGE: '❌ 파일이 너무 큽니다 (최대 32MiB)',
            IMPORT_FILE_READ_ERROR: '❌ 파일을 읽는 중 오류가 발생했습니다.', IMPORT_INVALID_FORMAT: '❌ 잘못된 파일 형식입니다.',
            IMPORT_NO_VALID_SESSIONS: '유효한 세션이 없습니다.',
            IMPORT_TOO_MANY_SESSIONS: (max) => `가져오기 제한 초과: 세션은 최대 ${max}개까지 가져올 수 있습니다.`,
            IMPORT_TOO_MANY_TABS_IN_SESSION: (max) => `가져오기 제한 초과: 세션당 탭은 최대 ${max}개까지 가져올 수 있습니다.`,
            IMPORT_TOO_MANY_TOTAL_TABS: (max) => `가져오기 제한 초과: 전체 가져오기 탭은 최대 ${max}개까지 허용됩니다.`,
            RESTORE_TOO_MANY_TABS: (max) => `복원 제한 초과: 한 번에 복원할 수 있는 탭은 최대 ${max}개입니다.`,
            RESTORE_TOO_MANY_WINDOWS: (max) => `복원 제한 초과: 한 세션에서 복원할 수 있는 창은 최대 ${max}개입니다.`,
            IMPORT_TOO_MANY_WINDOWS_IN_SESSION: (max) => `가져오기 제한 초과: 세션당 창은 최대 ${max}개까지 허용됩니다.`,
            SAVE_TOO_MANY_TABS: (max) => `저장 제한 초과: 한 세션에 저장할 수 있는 탭은 최대 ${max}개입니다.`,
            SAVE_TOO_MANY_WINDOWS: (max) => `저장 제한 초과: 한 세션에 저장할 수 있는 창은 최대 ${max}개입니다.`,
            SESSION_DATA_CORRUPTED: '저장된 세션 데이터에 유효하지 않은 항목이 있습니다. 기존 데이터를 보호하기 위해 저장·편집 작업을 중단했습니다.',
            SESSION_DATA_WARNING: '⚠️ 저장된 세션 데이터에 유효하지 않은 항목이 있습니다. 유효한 세션만 표시하며, 기존 데이터 보호를 위해 저장·편집을 차단합니다.',
            SESSION_TABS_CHANGED_DURING_CONFIRM: '⚠️ 확인하는 동안 탭 구성이 변경되어 저장·닫기를 중단했습니다. 현재 상태를 확인한 뒤 다시 시도해주세요.',
            SESSION_SAVED_AND_TABS_CLOSED: (name, count) => `✅ '${escapeHtml(name)}'으로 저장하고 ${count}개의 탭을 닫았습니다.`,
            SESSION_SAVED_TABS_CLOSE_FAILED: (name) => `⚠️ 탭 닫기 실패. '${escapeHtml(name)}' 세션은 저장되었습니다.`,
            SESSION_SAVED_TABS_CLOSE_TIMEOUT: (name, closed) => `⚠️ '${escapeHtml(name)}' 세션을 저장했고 ${closed}개 탭이 닫혔습니다. Chrome의 닫기 응답이 지연되어 이후 닫기를 중단했습니다.`,
            SESSION_SAVED_TABS_PARTIALLY_CLOSED: (name, closed, remaining) => `⚠️ '${escapeHtml(name)}' 세션은 저장했습니다. ${closed}개 탭을 닫았고 ${remaining}개는 Split View·공유 탭 그룹 보호, 상태 변경 또는 닫기 오류로 남아 있습니다.`,
            createDuplicateNameWarning: (name) => `⚠️ 중복된 이름입니다. '${name}'(으)로 저장합니다.`,
            createSessionUpdatedMessage: (name) => `🔄 '${escapeHtml(name)}' 세션을 업데이트했습니다.`,
            createSessionSavedMessage: (name) => `💾 '${escapeHtml(name)}' 세션을 저장했습니다.`,
            createSessionRestoreStartedMessage: (name) => `🚀 '${escapeHtml(name)}' 복원을 시작합니다...`,
            createConfirmUpdateMessage: (name) => `'${escapeHtml(name)}' 세션을 현재 열린 모든 창의 탭으로 덮어씁니까?`,
            createConfirmLargeRestoreMessage: (name, count) => `'${escapeHtml(name)}' 세션은 ${count}개의 탭을 새 창으로 엽니다. 계속하시겠습니까?`,
            createNameTooLongMessage: (max) => `⚠️ 이름은 ${max}자를 초과할 수 없습니다.`,
            createNameAlreadyExistsMessage: (name) => `⚠️ '${escapeHtml(name)}' 이름이 이미 존재합니다.`,
            createNameChangedMessage: (name) => `✅ 이름이 '${escapeHtml(name)}'(으)로 변경되었습니다.`,
            createImportSuccessMessage: (count) => `📥 ${count}개의 세션을 가져왔습니다.`,
            createConfirmSaveAndCloseMessage: (count, snapshot) =>
              `현재 탭, Split View 탭 및 공유 탭 그룹의 탭을 제외한 다른 저장 가능한 탭을 닫고, ${count}개의 탭을 새 세션으로 저장하시겠습니까?` +
              (snapshot.skippedTabCount > 0 ? `\n\n저장할 수 없는 탭 ${snapshot.skippedTabCount}개는 세션에 포함되지 않으며 닫지 않습니다.` : '') +
              (snapshot.splitViewTabCount > 0 ? `\nSplit View 탭 ${snapshot.splitViewTabCount}개의 주소는 저장되지만 분할 화면은 복원되지 않습니다.` : '') +
              (snapshot.sharedGroupCount > 0 ? `\n공유 탭 그룹 ${snapshot.sharedGroupCount}개의 공유 상태는 복원되지 않습니다.` : ''),
            createSnapshotNotice: (snapshot) => {
              const details = [];
              if (snapshot.skippedTabCount > 0) details.push(`저장할 수 없는 탭 ${snapshot.skippedTabCount}개는 세션에 포함되지 않았습니다.`);
              if (snapshot.splitViewTabCount > 0) details.push(`Split View 탭 ${snapshot.splitViewTabCount}개의 분할 화면은 복원되지 않습니다.`);
              if (snapshot.sharedGroupCount > 0) details.push(`탭 그룹 ${snapshot.sharedGroupCount}개의 공유 상태는 복원되지 않습니다.`);
              return details.length ? ` ⚠️ ${details.join(' ')}` : '';
            }
        }
      };

      const sessionInput = pane.querySelector('#session-input');
      const saveCurrentWindowBtn = pane.querySelector('#save-current-window-btn');
      const saveAllWindowsBtn = pane.querySelector('#save-all-windows-btn');
      const sessionListEl = pane.querySelector('#session-list');
      const toastEl = pane.querySelector('#session-manager-toast');
      const sessionItemTemplate = pane.querySelector('#session-item-template');
      const importBtn = pane.querySelector('#import-btn');
      const importFileInput = pane.querySelector('#import-file-input');
      const exportBtn = pane.querySelector('#export-btn');
      const saveAndCloseBtn = pane.querySelector('#save-and-close-btn');

      let allSessions = [];
      let sessionDataUnavailable = false;
      let sessionRefreshGeneration = 0;
      let toastTimeout;
      let toastCleanupTimer;
      let inputDebounce;
      let sessionMutationQueue = Promise.resolve();
      // Keep action state independent of disposable rows and search results.
      const activeSessionActions = new Set();

      const storage = {
        get: async (key, defaultValue = []) => {
          const result = await chrome.storage.local.get(key);
          return Object.prototype.hasOwnProperty.call(result, key) ? result[key] : defaultValue;
        },
        set: async (key, value) => {
          try {
            await chrome.storage.local.set({ [key]: value });
          } catch (error) {
            throw new Error(CONSTANTS.MESSAGES.STORAGE_ERROR);
          }
        },
      };

      const createSessionDateFormatter = () => new Intl.DateTimeFormat('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit' });
      const formatDate = (timestamp, formatter = null) => {
        const numericTimestamp = Number(timestamp);
        if (!Number.isFinite(numericTimestamp) || numericTimestamp <= 0) {
          return '날짜 없음';
        }
        const d = new Date(numericTimestamp);
        if (Number.isNaN(d.getTime())) {
          return '날짜 없음';
        }
        const datePart = (formatter || createSessionDateFormatter()).format(d);
        let hours = d.getHours();
        const minutes = String(d.getMinutes()).padStart(2, '0');
        const ampm = hours >= 12 ? '오후' : '오전';
        hours %= 12;
        if (hours === 0) hours = 12;
        const timePart = `${ampm} ${hours}시 ${minutes}분`;
        return `${datePart} ${timePart}`;
      };

      const showToast = (message, duration = CONSTANTS.UI.TOAST_DURATION, undoCallback = null) => {
        clearTimeout(toastTimeout);
        clearTimeout(toastCleanupTimer);
        toastCleanupTimer = null;
        toastEl.replaceChildren();

        const hideToast = () => {
          toastEl.classList.remove('show');
          clearTimeout(toastCleanupTimer);
          // Keep the exit animation intact, then release the undo button and
          // the deleted session captured by its click handler. A later toast
          // cancels this cleanup before installing its own contents.
          toastCleanupTimer = setTimeout(() => {
            toastEl.replaceChildren();
            toastCleanupTimer = null;
          }, 350);
        };
        
        const messageSpan = document.createElement('span');
        messageSpan.textContent = message;
        toastEl.appendChild(messageSpan);

        if (undoCallback) {
            const undoButton = document.createElement('button');
            undoButton.textContent = '실행 취소';
            undoButton.className = 'toast-undo-btn';
            let undoStarted = false;
            undoButton.onclick = () => {
                if (undoStarted) return;
                undoStarted = true;
                undoButton.disabled = true;
                clearTimeout(toastTimeout);
                toastTimeout = null;
                hideToast();
                void undoCallback();
            };
            toastEl.appendChild(undoButton);
        }
        
        toastEl.classList.add('show');
        toastTimeout = setTimeout(() => {
            toastTimeout = null;
            hideToast();
        }, duration);
      };
      
      const escapeHtml = (str) => String(str).replace(/[&<>"'\/]/g, s => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;', '/': '&#x2F;' }[s]));
      const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
      const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
      
      const writeTextToClipboard = async (text) => {
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(String(text));
            return true;
          }
        } catch (_) {
        }

        const textArea = document.createElement('textarea');
        textArea.value = String(text);
        textArea.setAttribute('readonly', '');
        textArea.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
        (document.body || document.documentElement).appendChild(textArea);
        textArea.focus();
        textArea.select();
        try {
          return document.execCommand('copy');
        } catch (_) {
          return false;
        } finally {
          textArea.remove();
        }
      };
      
      const SESSION_HOSTNAME_REGEX = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
      const SESSION_IPV4_HOSTNAME_REGEX = /^(?:\d{1,3}\.){3}\d{1,3}$/;
      const SESSION_IPV6_HOSTNAME_REGEX = /^\[[0-9a-f:.]+\]$/i;
      const SESSION_URL_CONTROL_CHARACTER_REGEX = /[\u0000-\u001F\u007F]/u;
      const SUPPORTED_TAB_GROUP_COLORS = new Set(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']);

      const isValidSessionGroupInfo = (value, { requireComplete = false } = {}) => {
        if (value === null || value === undefined) return !requireComplete;
        if (!isRecord(value)) return false;
        if (hasOwn(value, 'title') && typeof value.title !== 'string') return false;
        if (hasOwn(value, 'color') && !SUPPORTED_TAB_GROUP_COLORS.has(value.color)) return false;
        if (hasOwn(value, 'collapsed') && typeof value.collapsed !== 'boolean') return false;

        return !requireComplete || (
          hasOwn(value, 'color') &&
          SUPPORTED_TAB_GROUP_COLORS.has(value.color) &&
          hasOwn(value, 'collapsed') &&
          typeof value.collapsed === 'boolean'
        );
      };

      const normalizeSessionGroupInfo = (value, options) => {
        if (value === null || value === undefined) return null;
        if (!isValidSessionGroupInfo(value, options)) return null;

        const normalized = {};
        if (hasOwn(value, 'title') && typeof value.title === 'string') {
          // A tab group title is browser data, not a session name. Preserve it
          // exactly so saving, restoring and change detection cannot silently
          // lose or overlook characters after the session-name UI limit.
          normalized.title = value.title;
        }
        if (hasOwn(value, 'color')) {
          normalized.color = value.color;
        }
        if (hasOwn(value, 'collapsed') && typeof value.collapsed === 'boolean') {
          normalized.collapsed = value.collapsed;
        }

        return Object.keys(normalized).length > 0 ? normalized : null;
      };

      const isValidSessionTabGroupState = (tab) => {
        const groupId = hasOwn(tab, 'groupId') ? tab.groupId : -1;
        if (!Number.isSafeInteger(groupId) || groupId < -1) return false;

        if (groupId >= 0) {
          return tab.pinned !== true &&
            hasOwn(tab, 'groupInfo') &&
            isValidSessionGroupInfo(tab.groupInfo, { requireComplete: true });
        }

        return !hasOwn(tab, 'groupInfo') || tab.groupInfo === null || tab.groupInfo === undefined;
      };

      // Return the window count, or -1 for conflicting metadata. Callers
      // either pass normalized tabs or request validation of stored records.
      const inspectSessionWindows = (tabs, urlCache = null) => {
        let groupMetadataByKey;
        // Single-window sessions need no per-window hash table.
        let firstWindow, firstPrivacy, otherWindows;

        for (const tab of tabs) {
          if (urlCache && !getValidatedSessionTabUrl(tab, urlCache)) return -1;
          // The validated or normalized tab has an integer ID if present.
          const windowKey = tab.windowId ?? 'single-window';
          // Legacy records without incognito belong to normal windows.
          const incognito = tab.incognito === true;
          if (firstWindow === undefined) {
            firstWindow = windowKey;
            firstPrivacy = incognito;
          }
          const previousPrivacy = windowKey === firstWindow
            ? firstPrivacy : otherWindows?.get(windowKey);
          if (previousPrivacy !== undefined && previousPrivacy !== incognito) return -1;
          if (previousPrivacy === undefined) (otherWindows ??= new Map()).set(windowKey, incognito);

          if (!Number.isSafeInteger(tab.groupId) || tab.groupId < 0) continue;
          // The per-tab check has validated the field types and required
          // fields. Compare them directly, without serializing every title.
          groupMetadataByKey ??= new Map();
          const groupKey = `${windowKey}:${tab.groupId}`;
          const info = tab.groupInfo;
          const previous = groupMetadataByKey.get(groupKey);
          if (!previous) {
            groupMetadataByKey.set(groupKey, info);
          } else if ((previous.title ?? '') !== (info.title ?? '') ||
              previous.color !== info.color || previous.collapsed !== info.collapsed) {
            return -1;
          }
        }
        return firstWindow === undefined ? 0 : 1 + (otherWindows?.size ?? 0);
      };

      const isValidSessionHostname = (hostname) => {
        // All callers pass an HTTP(S) URL.hostname. Keep the trailing-dot rule.
        const normalizedHostname = hostname.endsWith('.') ? hostname.replace(/\.+$/, '') : hostname;
        if (!normalizedHostname || normalizedHostname.length > 253) return false;
        if (normalizedHostname === 'localhost') return true;
        if (SESSION_IPV6_HOSTNAME_REGEX.test(normalizedHostname)) return true;

        if (SESSION_IPV4_HOSTNAME_REGEX.test(normalizedHostname)) {
          return normalizedHostname.split('.').every(part => {
            if (!/^\d+$/.test(part)) return false;
            const numericPart = Number(part);
            return Number.isInteger(numericPart) && numericPart >= 0 && numericPart <= 255;
          });
        }

        return SESSION_HOSTNAME_REGEX.test(normalizedHostname);
      };

      const createSessionUrlCache = () => ({ urls: new Map(), validHost: null });
      const normalizeSessionUrl = (url, validation = null) => {
        if (typeof url !== 'string') return null;
        const trimmedUrl = url.trim();
        if (!trimmedUrl || trimmedUrl.length > CONSTANTS.LIMITS.TAB_URL_MAX_LENGTH || SESSION_URL_CONTROL_CHARACTER_REGEX.test(trimmedUrl)) return null;
        if (/^[\\/]/.test(trimmedUrl)) return null;
        try {
          const parsed = new URL(trimmedUrl);
          if (!CONSTANTS.PROTOCOLS.SAFE.includes(parsed.protocol)) return null;
          if (parsed.href.length > CONSTANTS.LIMITS.TAB_URL_MAX_LENGTH) return null;
          if (parsed.username || parsed.password) return null;
          const hostname = parsed.hostname;
          if (validation?.validHost !== hostname) {
            if (!isValidSessionHostname(hostname)) return null;
            if (validation) validation.validHost = hostname;
          }
          return parsed.href;
        } catch (_) {
          return null;
        }
      };

      const getSessionTabNavigationState = (tab) => {
        const rawCommittedUrl = typeof tab?.url === 'string' ? tab.url.trim() : '';
        const rawPendingUrl = typeof tab?.pendingUrl === 'string' ? tab.pendingUrl.trim() : '';
        const hasPendingUrl = rawPendingUrl.length > 0;

        const committedUrl = normalizeSessionUrl(rawCommittedUrl);
        return {
          committedUrl,
          // Identical raw strings have identical validation results, including
          // null for an invalid address. Never reuse for a different URL.
          pendingUrl: hasPendingUrl
            ? (rawPendingUrl === rawCommittedUrl ? committedUrl : normalizeSessionUrl(rawPendingUrl))
            : null,
          hasPendingUrl
        };
      };

      const isRestorePlaceholder = (tab) =>
        (tab?.pendingUrl || tab?.url) === CONSTANTS.RESTORE.PLACEHOLDER_URL &&
        (!tab.url || tab.url === CONSTANTS.RESTORE.PLACEHOLDER_URL);

      const hasRestoreOwnedNavigation = (tab, restoreTab) => {
        if (!restoreTab.navigationApplied) return isRestorePlaceholder(tab);

        const { committedUrl, pendingUrl, hasPendingUrl } = getSessionTabNavigationState(tab);
        if (!hasPendingUrl) return committedUrl === restoreTab.expectedUrl;
        // Only the requested navigation from our placeholder is known to
        // belong to the restore. A different destination may be a redirect or
        // a separate navigation, so keep that tab during failure cleanup.
        return pendingUrl === restoreTab.expectedUrl &&
          (!tab.url || tab.url === CONSTANTS.RESTORE.PLACEHOLDER_URL ||
            committedUrl === restoreTab.expectedUrl);
      };

      const getSessionTabGroupId = (tab) => Number.isInteger(tab?.groupId) ? tab.groupId : -1;
      const getSessionTabGroupShared = (tab) =>
        getSessionTabGroupId(tab) >= 0 && tab?.groupShared === true;
      const getSessionTabSplitViewId = (tab) =>
        Number.isInteger(tab?.splitViewId) && tab.splitViewId >= 0 ? tab.splitViewId : -1;

      const getSessionGroupInfoSignature = (groupInfo) => {
        const normalizedGroupInfo = normalizeSessionGroupInfo(groupInfo);
        if (!isValidSessionGroupInfo(normalizedGroupInfo, { requireComplete: true })) return null;
        return JSON.stringify([
          typeof normalizedGroupInfo.title === 'string' ? normalizedGroupInfo.title : '',
          normalizedGroupInfo.color,
          normalizedGroupInfo.collapsed
        ]);
      };

      // Restoring a saved group always creates a private group. A subsequent
      // share or metadata edit must protect it during navigation and rollback.
      const isUnchangedRestoreGroup = async (restoreTab) => {
        try {
          const group = await chrome.tabGroups.get(restoreTab.expectedGroupId);
          return group?.windowId === restoreTab.windowId && group.shared !== true &&
            (!restoreTab.expectedGroupSignature ||
              getSessionGroupInfoSignature(group) === restoreTab.expectedGroupSignature);
        } catch (_) {
          return false;
        }
      };

      const isStableSessionClosingCandidate = (
        liveTab,
        candidate,
        { expectedIndex = candidate?.index } = {}
      ) => {
        const navigationState = getSessionTabNavigationState(liveTab);
        const wasAccessedAfterSnapshot = Number.isFinite(candidate?.lastAccessed) &&
          Number.isFinite(liveTab?.lastAccessed) &&
          liveTab.lastAccessed > candidate.lastAccessed;
        return liveTab?.windowId === candidate?.windowId &&
          Number.isInteger(expectedIndex) &&
          liveTab?.index === expectedIndex &&
          Boolean(liveTab?.active) === Boolean(candidate?.active) &&
          Boolean(liveTab?.pinned) === Boolean(candidate?.pinned) &&
          getSessionTabGroupId(liveTab) === getSessionTabGroupId(candidate) &&
          getSessionTabSplitViewId(liveTab) === getSessionTabSplitViewId(candidate) &&
          !wasAccessedAfterSnapshot &&
          !navigationState.hasPendingUrl &&
          navigationState.committedUrl === candidate?.url;
      };

      const isStableSessionClosingCandidateWithGroup = async (
        liveTab,
        candidate,
        options = {}
      ) => {
        if (!isStableSessionClosingCandidate(liveTab, candidate, options)) return false;

        const groupId = getSessionTabGroupId(candidate);
        if (groupId < 0) return true;
        if (typeof chrome.tabGroups?.get !== 'function') return false;

        const expectedGroupSignature = getSessionGroupInfoSignature(candidate?.groupInfo);
        if (!expectedGroupSignature) return false;

        const isExpectedGroupState = (liveGroup) =>
          Number.isInteger(liveGroup?.windowId) &&
          liveGroup.windowId === candidate.windowId &&
          getSessionGroupInfoSignature(liveGroup) === expectedGroupSignature &&
          Boolean(liveGroup.shared) === getSessionTabGroupShared(candidate);

        try {
          const liveGroup = await chrome.tabGroups.get(groupId);
          if (!isExpectedGroupState(liveGroup)) return false;
        } catch (_) {
          return false;
        }

        // 그룹 조회를 기다리는 동안 탭이 활성화되거나 이동·탐색될 수 있습니다.
        // 삭제 직전 판단에는 그룹 조회 뒤 다시 읽은 최신 탭 상태를 사용합니다.
        // tabs.get() 실패는 호출자가 이미 닫힌 탭과 실제 오류를 구분하도록 전달합니다.
        const latestLiveTab = await chrome.tabs.get(candidate.id);
        if (!isStableSessionClosingCandidate(latestLiveTab, candidate, options)) return false;

        // 위 tabs.get()을 기다리는 동안에도 사용자가 그룹 제목·색상·접힘 상태를
        // 바꿀 수 있습니다. 파괴적 삭제 직전에 그룹을 한 번 더 확인하여 저장된
        // 스냅샷 이후의 그룹 편집을 오래된 상태로 덮어쓰지 않습니다.
        try {
          const latestLiveGroup = await chrome.tabGroups.get(groupId);
          if (!isExpectedGroupState(latestLiveGroup)) return false;
        } catch (_) {
          return false;
        }

        // The second group read can also outlive a navigation or a new pending
        // destination. Keep the tab read last so an address absent from the
        // saved session is not closed using the earlier tab snapshot. The
        // caller's group/interaction tracker protects edits during this read.
        const finalLiveTab = await chrome.tabs.get(candidate.id);
        return isStableSessionClosingCandidate(finalLiveTab, candidate, options);
      };

      const getSessionClosingCandidateSignature = (snapshot) => JSON.stringify(
        (Array.isArray(snapshot?.closingCandidates) ? snapshot.closingCandidates : [])
          .map(candidate => [
            candidate.id,
            candidate.windowId,
            candidate.index,
            candidate.url,
            Boolean(candidate.active),
            Boolean(candidate.pinned),
            getSessionTabGroupId(candidate),
            getSessionTabGroupShared(candidate),
            getSessionTabSplitViewId(candidate),
            getSessionTabGroupId(candidate) >= 0
              ? getSessionGroupInfoSignature(candidate.groupInfo)
              : null,
            Number.isFinite(candidate.lastAccessed) ? candidate.lastAccessed : null
          ])
          .sort((left, right) => left[0] - right[0])
      );

      const isValidUrl = (url) => Boolean(normalizeSessionUrl(url));

      const getValidatedSessionTabUrl = (tab, urlCache) => {
        if (!isRecord(tab) || typeof tab.url !== 'string') return null;

        // This bounded cache lives only for one inspection/import. All
        // non-URL fields are checked even when the exact URL is repeated.
        let normalizedUrl = urlCache?.urls.get(tab.url);
        if (!normalizedUrl) {
          normalizedUrl = normalizeSessionUrl(tab.url, urlCache);
          if (!normalizedUrl) return null;
          if (urlCache && urlCache.urls.size < 512) urlCache.urls.set(tab.url, normalizedUrl);
        }

        if ((hasOwn(tab, 'title') && typeof tab.title !== 'string') ||
            (hasOwn(tab, 'pinned') && typeof tab.pinned !== 'boolean') ||
            (hasOwn(tab, 'incognito') && typeof tab.incognito !== 'boolean') ||
            (hasOwn(tab, 'groupId') && (!Number.isSafeInteger(tab.groupId) || tab.groupId < -1)) ||
            (hasOwn(tab, 'windowId') && !Number.isInteger(tab.windowId))) {
          return null;
        }

        return isValidSessionTabGroupState(tab) ? normalizedUrl : null;
      };

      const normalizeSessionTab = (tab, urlCache = null) => {
        const normalizedUrl = getValidatedSessionTabUrl(tab, urlCache);
        if (!normalizedUrl) return null;
        const normalizedTab = { url: normalizedUrl };
        if (hasOwn(tab, 'title')) normalizedTab.title = tab.title;
        if (hasOwn(tab, 'pinned')) normalizedTab.pinned = tab.pinned;
        if (hasOwn(tab, 'incognito')) normalizedTab.incognito = tab.incognito;
        if (hasOwn(tab, 'groupId')) normalizedTab.groupId = tab.groupId;
        if (hasOwn(tab, 'windowId')) normalizedTab.windowId = tab.windowId;
        if (hasOwn(tab, 'groupInfo')) normalizedTab.groupInfo = normalizeSessionGroupInfo(tab.groupInfo);

        return normalizedTab;
      };

      const getSessionRestoreWindowCount = (tabs) => {
        const windowKeys = new Set();
        for (const tab of tabs) {
          const windowKey = tab.windowId === undefined || tab.windowId === null
            ? 'single-window'
            : String(tab.windowId);
          windowKeys.add(windowKey);
        }
        return windowKeys.size;
      };

      const isValidTab = (tab) => Boolean(normalizeSessionTab(tab));

      const isValidSessionId = (id) => {
        if (typeof id === 'number') return Number.isFinite(id);
        if (typeof id !== 'string') return false;
        return id.trim().length > 0 &&
          id.length <= CONSTANTS.LIMITS.SESSION_ID_MAX_LENGTH &&
          !SESSION_URL_CONTROL_CHARACTER_REGEX.test(id);
      };

      const isValidSession = (session, urlCache = createSessionUrlCache()) => {
        if (!session ||
            typeof session !== 'object' ||
            Array.isArray(session) ||
            !isValidSessionId(session.id) ||
            typeof session.name !== 'string' ||
            session.name.trim().length === 0 ||
            session.name.length > CONSTANTS.UI.SESSION_NAME_MAX_LENGTH ||
            (hasOwn(session, 'isPinned') && typeof session.isPinned !== 'boolean') ||
            !Array.isArray(session.tabs) ||
            session.tabs.length === 0 ||
            session.tabs.length > CONSTANTS.LIMITS.MAX_TABS_PER_IMPORTED_SESSION) {
          return false;
        }

        // 저장/가져오기/복원에서 이미 사용하는 동일한 안전 상한을 기존
        // chrome.storage.local 데이터에도 적용합니다. 먼저 개수를 거른 뒤
        // 최대 300개만 정규화하므로 손상된 대용량 세션이 UI를 멈추게 하지 않습니다.
        const windowCount = inspectSessionWindows(session.tabs, urlCache);
        return windowCount >= 0 && windowCount <= CONSTANTS.LIMITS.MAX_RESTORE_WINDOWS;
      };

      const inspectStoredSessions = (value) => {
        if (value === undefined) {
          return { sessions: [], hasInvalidData: false };
        }
        if (!Array.isArray(value)) {
          return { sessions: [], hasInvalidData: true };
        }

        const sessions = [];
        const seenSessionIds = new Set();
        const urlCache = createSessionUrlCache();
        let hasInvalidData = value.length > CONSTANTS.LIMITS.MAX_IMPORT_SESSIONS;
        let totalTabCount = 0;
        const inspectionCount = Math.min(value.length, CONSTANTS.LIMITS.MAX_IMPORT_SESSIONS);

        for (let index = 0; index < inspectionCount; index += 1) {
          const session = value[index];
          // Only a previously accepted ID can be rejected early. An invalid
          // first record never hides a later valid record with the same ID.
          const rawId = session?.id;
          const sessionIdKey = typeof rawId === 'string' || typeof rawId === 'number'
            ? String(rawId) : null;
          if ((sessionIdKey !== null && seenSessionIds.has(sessionIdKey)) ||
              !isValidSession(session, urlCache)) {
            hasInvalidData = true;
            continue;
          }

          // 가져오기와 전체 백업 복원은 전체 55만 탭에서 중단하지만, 과거
          // 버전/손상 데이터는 이 경로를 우회할 수 있었습니다. 유효한 앞부분만
          // 표시하고 이후 데이터는 읽지 않아 패널 가용성과 원본 데이터를 모두 보호합니다.
          if (totalTabCount + session.tabs.length > CONSTANTS.LIMITS.MAX_IMPORT_TOTAL_TABS) {
            hasInvalidData = true;
            break;
          }

          totalTabCount += session.tabs.length;
          seenSessionIds.add(sessionIdKey);
          sessions.push(session);
        }

        return {
          sessions,
          hasInvalidData
        };
      };

      // Copy/restore acts on the first valid occurrence of one ID. Other
      // records can hide it only through the total tab cap. Count even bad
      // and duplicate rows towards a conservative upper bound. If that cap
      // could matter, defer to the full validator for the exact cutoff.
      const findStoredSession = (value, id) => {
        if (!Array.isArray(value)) return;
        const { MAX_IMPORT_SESSIONS, MAX_IMPORT_TOTAL_TABS } = CONSTANTS.LIMITS;
        const end = Math.min(value.length, MAX_IMPORT_SESSIONS);
        let upperBound = 0;
        for (let i = 0; i < end; i++) {
          const session = value[i];
          if (!Array.isArray(session?.tabs)) continue;
          upperBound += session.tabs.length;
          if (upperBound > MAX_IMPORT_TOTAL_TABS) {
            return inspectStoredSessions(value).sessions.find(item => String(item.id) === id);
          }
          const key = session.id;
          if ((typeof key === 'string' || typeof key === 'number') &&
              String(key) === id && isValidSession(session)) return session;
        }
      };

      const parseSessionsForMutation = (value) => {
        const inspected = inspectStoredSessions(value);
        if (inspected.hasInvalidData) {
          throw new Error(CONSTANTS.MESSAGES.SESSION_DATA_CORRUPTED);
        }
        return inspected.sessions;
      };

      // Storage events can expose provisional data written by a full restore.
      // Read the final snapshot under the same lock, never from event.newValue.
      const refreshCommittedSessions = async () => {
        const generation = ++sessionRefreshGeneration;
        try {
          await runWithLocalDataStorageLock(async () => {
            if (generation !== sessionRefreshGeneration) return;
            await assertSessionRestoreSettled();
            if (generation !== sessionRefreshGeneration) return;
            const stored = await storage.get(CONSTANTS.STORAGE_KEYS.SESSIONS, []);
            if (generation !== sessionRefreshGeneration) return;
            const inspected = inspectStoredSessions(stored);
            allSessions = inspected.sessions;
            sessionDataUnavailable = false;
            renderSessions();
            if (inspected.hasInvalidData) {
              showToast(CONSTANTS.MESSAGES.SESSION_DATA_WARNING, CONSTANTS.UI.TOAST_DURATION * 2);
            }
          }, { requireLock: true });
        } catch (error) {
          if (generation !== sessionRefreshGeneration) return;
          sessionDataUnavailable = true;
          allSessions = [];
          renderSessions();
          showToast(`❌ 세션 목록 확인 실패: ${error.message}`, CONSTANTS.UI.TOAST_DURATION * 2);
        }
      };

      chrome.storage.onChanged.addListener((changes, area) => {
        if ((area === 'local' && (changes[CONSTANTS.STORAGE_KEYS.SESSIONS] || changes[LOCAL_RESTORE_PENDING_KEY])) ||
            (area === 'session' && changes[SESSION_RESTORE_PENDING_KEY])) {
          void refreshCommittedSessions();
        }
      });
      chrome.runtime.onMessage.addListener(message => {
        if (message?.action === LOCAL_RESTORE_SETTLED_MESSAGE) void refreshCommittedSessions();
      });

      const isDuplicateSessionName = (name, excludeId = null, sessions = allSessions) =>
        sessions.some(s => String(s.id) !== String(excludeId) && s.name === name);
      const generateUniqueId = () => `${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;

      const findSessionById = (id) => {
        const key = String(id);
        return allSessions.find(s => String(s.id) === key);
      };
      const findSessionIndexById = (id) => {
        const key = String(id);
        return allSessions.findIndex(s => String(s.id) === key);
      };
      const findSessionDataOrShowError = (id) => {
        const index = findSessionIndexById(id);
        if (index === -1) {
          showToast(CONSTANTS.MESSAGES.SESSION_NOT_FOUND);
          return null;
        }
        return { session: allSessions[index], index };
      };
      const getSessionTimestamp = (session) => {
        const id = session?.id;
        const separator = typeof id === 'string' ? id.indexOf('-') : -1;
        const rawTimestamp = separator >= 0 ? id.slice(0, separator) : id;
        const timestamp = Number(rawTimestamp);
        return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0;
      };

      const createActionButton = (action, title, icon) => {
        const button = document.createElement('button');
        button.className = `beos-icon-button ${action.toLowerCase()}-btn`;
        button.dataset.action = action;
        button.title = title;
        button.textContent = icon;
        return button;
      };

      const withLoadingState = async (elements, asyncFunc) => {
        const elementsArray = Array.isArray(elements) || elements instanceof NodeList ? Array.from(elements) : [elements];
        if (elementsArray.some(el => !el || el.disabled)) return;
        const previousDisabledStates = new Map(elementsArray.map(el => [el, el.disabled]));
        elementsArray.forEach(el => { el.disabled = true; });
        pane.style.cursor = 'wait';
        try {
          await asyncFunc();
        } finally {
          elementsArray.forEach(el => {
            if (pane.contains(el)) {
              el.disabled = previousDisabledStates.get(el) ?? false;
            }
          });
          pane.style.cursor = 'default';
        }
      };

      const compareSessionRenderEntries = (a, b) => {
        // Legacy sessions omit isPinned; they have the same priority as false.
        const aPinned = a.session.isPinned === true;
        const bPinned = b.session.isPinned === true;
        if (aPinned !== bPinned) {
          return aPinned ? -1 : 1;
        }
        const timestampCompare = b.timestamp - a.timestamp;
        return timestampCompare || a.index - b.index;
      };

      // Storage reads and copy-on-write mutations publish a new array.
      // A refinement may reuse only a complete result from that same array.
      // Never retain an old session database after a refresh.
      const sessionSearchResults = new WeakMap();
      // Bound extra memory even for a 250,000-session database; never cache
      // a partial index. A truncated result can still accelerate refinement.
      const SESSION_SEARCH_INDEX_LIMIT = 8192;
      const selectSessionsForRender = (searchTerm) => {
        const limit = CONSTANTS.UI.SESSION_RENDER_LIMIT;
        const previous = sessionSearchResults.get(allSessions);
        // Exact hits need neither heap storage nor scan/comparator closures.
        if (previous?.term === searchTerm) return previous.result;
        // Retain only the bounded first screen for a large, unchanged
        // snapshot. Clearing the input drops all filtered indices at once.
        if (!searchTerm && previous?.unfiltered) {
          const result = previous.unfiltered;
          sessionSearchResults.set(allSessions, { term: searchTerm, result });
          return result;
        }
        const unfiltered = searchTerm
          ? (previous?.term === '' ? previous.result : previous?.unfiltered) : undefined;
        const refinesPrevious = previous && searchTerm.includes(previous.term);

        const matchesSearch = (session) => {
          if (!searchTerm) return true;
          if (session.name.toLowerCase().includes(searchTerm)) return true;
          for (const tab of session.tabs) {
            if (tab.url.toLowerCase().includes(searchTerm) ||
                (tab.title && tab.title.toLowerCase().includes(searchTerm))) return true;
          }
          return false;
        };

        // When a complete unfiltered list is already ordered, unrelated
        // queries (including backspace and replacement) also need no heap
        // or repeated timestamp parsing. Never use a truncated list here.
        const orderedSource = refinesPrevious && previous.result.matchCount <= limit
          ? previous.result : unfiltered?.matchCount === allSessions.length &&
            unfiltered.matchCount <= limit ? unfiltered : null;
        if (orderedSource) {
          // Filtering preserves pin/date/storage order, even for equal dates.
          const sessions = orderedSource.sessions.filter(matchesSearch);
          const result = { sessions, matchCount: sessions.length };
          sessionSearchResults.set(allSessions, { term: searchTerm, result, unfiltered });
          return result;
        }

        const heap = [];
        let matchCount = 0;

        // Keep only the best `limit` entries in a worst-first binary heap. This
        // avoids sorting/copying as many as 250,000 imported sessions merely to
        // render the first screenful. compareSessionRenderEntries() follows the
        // previous pinned-first/newest-first/stable-storage-order semantics.
        // A refined query must see every previous match, including hidden rows.
        const previousIndices = refinesPrevious && previous.indices ? previous.indices : null;
        const scanCount = previousIndices ? previousIndices.length : allSessions.length;
        let matchingIndices = null;
        for (let position = 0; position < scanCount; position += 1) {
          const index = previousIndices ? previousIndices[position] : position;
          const session = allSessions[index];
          if (!matchesSearch(session)) continue;
          matchCount += 1;
          if (heap.length < limit) {
            heap.push({ session, index, timestamp: getSessionTimestamp(session) });
          } else {
            if (matchCount === limit + 1) {
              // Until overflow, refinement filters the complete rendered list.
              // Copy storage indices before heapifying so ties remain stable.
              if (searchTerm) matchingIndices = heap.map(entry => entry.index);
              buildWorstFirstHeap(heap, compareSessionRenderEntries);
            }
            if (matchingIndices) {
              if (matchingIndices.length < SESSION_SEARCH_INDEX_LIMIT) matchingIndices.push(index);
              else matchingIndices = null; // Never refine a partial index.
            }
            const worst = heap[0];
            const pinned = session.isPinned === true;
            const worstPinned = worst.session.isPinned === true;
            // A later unpinned session cannot outrank a pinned worst entry.
            // Avoid parsing its ID or allocating a rejected heap entry.
            if (!pinned && worstPinned) continue;
            const timestamp = getSessionTimestamp(session);
            if ((pinned && !worstPinned) || timestamp > worst.timestamp) {
              // Equal timestamps preserve the earlier storage index.
              worst.session = session;
              worst.index = index;
              worst.timestamp = timestamp;
              sinkWorstEntry(heap, 0, compareSessionRenderEntries);
            }
          }
        }

        heap.sort(compareSessionRenderEntries);
        const sessions = heap.map(entry => entry.session);
        const result = { sessions, matchCount };
        sessionSearchResults.set(allSessions, { term: searchTerm, result, indices: matchingIndices, unfiltered });
        return result;
      };

      const createSessionRenderLimitNotice = (matchCount) => {
        const notice = document.createElement('li');
        notice.className = 'session-render-limit-notice';
        notice.style.cssText = 'padding:8px;text-align:center;line-height:1.45;';
        notice.textContent = `성능 보호를 위해 ${matchCount.toLocaleString()}개 중 ${CONSTANTS.UI.SESSION_RENDER_LIMIT.toLocaleString()}개만 표시합니다. 검색하면 표시되지 않은 세션도 찾을 수 있습니다.`;
        return notice;
      };

      const renderSessions = () => {
        const fragment = document.createDocumentFragment();
        if (sessionDataUnavailable) {
          const p = document.createElement('p');
          p.style.cssText = 'text-align:center;padding:20px 0;';
          p.textContent = '세션 데이터의 안전한 상태를 확인하지 못했습니다. 옵션의 전체 복원 상태를 확인하거나 패널을 다시 열어주세요.';
          sessionListEl.replaceChildren(p);
          return;
        }
        const searchTerm = sessionInput.value.trim().toLowerCase();
        const { sessions: sessionsToRender, matchCount } = selectSessionsForRender(searchTerm);

        if (matchCount === 0) {
          const p = document.createElement('p');
          p.style.textAlign = 'center';
          p.style.padding = '20px 0';
          p.textContent = allSessions.length === 0 ? "저장된 세션이 없습니다." : "검색 결과가 없습니다.";
          sessionListEl.replaceChildren(p);
          return;
        }

        if (matchCount > CONSTANTS.UI.SESSION_RENDER_LIMIT) {
          fragment.appendChild(createSessionRenderLimitNotice(matchCount));
        }
        const dateFormatter = createSessionDateFormatter();
        sessionsToRender.forEach(session => fragment.appendChild(createSessionListItem(session, dateFormatter)));
        sessionListEl.replaceChildren(fragment);
      };
      
      // Group metadata is immutable for a published session array. Cache only
      // rows that were actually rendered, with a bound and per-snapshot reset.
      // Do not cache localized date strings: timezone or locale may change.
      const sessionRowMetadataBySnapshot = new WeakMap();
      const getSessionRowMetadata = session => {
        let metadataCache = sessionRowMetadataBySnapshot.get(allSessions);
        if (!metadataCache) {
          metadataCache = { rows: new WeakMap(), count: 0 };
          sessionRowMetadataBySnapshot.set(allSessions, metadataCache);
        }
        const cached = metadataCache.rows.get(session);
        if (cached) return cached;
        let groupIds;
        for (const tab of session.tabs) {
          if (Number.isInteger(tab.groupId) && tab.groupId >= 0) (groupIds ??= new Set()).add(tab.groupId);
        }
        const metadata = { groupCount: groupIds?.size ?? 0, timestamp: getSessionTimestamp(session) };
        if (metadataCache.count < 4096) {
          metadataCache.rows.set(session, metadata);
          metadataCache.count++;
        }
        return metadata;
      };

      // Keep the same listener phase and session snapshot. Only expanded
      // rows need to locate their details and materialize the URL list.
      const tabsBySessionHeader = new WeakMap();
      const toggleSessionDetails = (event) => {
        if (event.target.closest('.beos-icon-button')) return;
        const header = event.currentTarget;
        const item = header.closest('.session-item');
        const details = item.querySelector('.session-details');
        const willOpen = details.style.display !== 'block';
        if (willOpen) {
          const list = item.querySelector('.session-details-list');
          if (list.dataset.loaded !== 'true') {
            const fragment = document.createDocumentFragment();
            for (const tab of tabsBySessionHeader.get(header)) {
              const tabItem = document.createElement('li');
              tabItem.textContent = tab.url;
              fragment.appendChild(tabItem);
            }
            list.replaceChildren(fragment);
            list.dataset.loaded = 'true';
          }
        }
        details.style.display = willOpen ? 'block' : 'none';
      };

      // Prepare the static action subtree once. A detached prototype never
      // contains session data or listeners; every row gets its own fresh clone.
      let sessionRowPrototype;
      const createSessionListItem = (session, dateFormatter) => {
        if (!sessionRowPrototype) {
          sessionRowPrototype = sessionItemTemplate.content.cloneNode(true).firstElementChild;
          const actions = sessionRowPrototype.querySelector('.session-actions');
          actions.append(
            createActionButton(CONSTANTS.ACTIONS.RESTORE, '복원(열기)', '🚀'),
            createActionButton(CONSTANTS.ACTIONS.COPY, 'URL 복사', '📋'),
            createActionButton(CONSTANTS.ACTIONS.UPDATE, '덮어쓰기', '🔄'),
            createActionButton(CONSTANTS.ACTIONS.RENAME, '이름 변경', '✏️'),
            createActionButton(CONSTANTS.ACTIONS.PIN, '세션 고정', '📌'),
            createActionButton(CONSTANTS.ACTIONS.DELETE, '삭제', '🗑️')
          );
        }
        const item = sessionRowPrototype.cloneNode(true);
        item.dataset.sessionId = session.id;
        if (session.isPinned) item.classList.add('pinned');
        const { groupCount, timestamp } = getSessionRowMetadata(session);
        const dateMeta = formatDate(timestamp, dateFormatter);
        const countMeta = `탭: ${session.tabs.length}${groupCount > 0 ? `, 그룹: ${groupCount}` : ''}`;
        const sessionNameEl = item.querySelector('.session-name');
        sessionNameEl.textContent = session.name;
        sessionNameEl.title = session.name;
        item.querySelector('.session-meta-date').textContent = dateMeta;
        item.querySelector('.session-meta-count').textContent = countMeta;
        const busy = activeSessionActions.has(String(session.id));
        if (session.isPinned || busy) {
          const actions = item.querySelector('.session-actions');
          if (session.isPinned) {
            const pinButton = actions.querySelector('.pin-btn');
            pinButton.title = '고정 해제';
            pinButton.textContent = '📍';
          }
          if (busy) {
            for (const button of actions.children) button.disabled = true;
          }
        }
        const header = item.querySelector('.session-header');
        tabsBySessionHeader.set(header, session.tabs);
        header.addEventListener('click', toggleSessionDetails);
        return item;
      };

      const enqueueSessionMutation = (operation) => {
        const queuedOperation = sessionMutationQueue
          .catch(() => {})
          .then(operation);
        sessionMutationQueue = queuedOperation.catch(() => {});
        return queuedOperation;
      };

      const mutateAndPersistSessions = (mutator, { afterPersist = null, clearMatchingInput = null } = {}) => enqueueSessionMutation(() =>
        runWithLocalDataStorageLock(async () => {
          await assertSessionRestoreSettled();
          const persistedSessions = parseSessionsForMutation(
            await storage.get(CONSTANTS.STORAGE_KEYS.SESSIONS, [])
          );
          // Mutations only need a private array container. Deep-cloning the entire
          // session database here duplicated up to the full imported data set before
          // every rename/pin/delete/save operation, causing avoidable main-thread and
          // memory spikes on large databases. Existing session objects stay shared and
          // individual mutators use copy-on-write before changing an existing record.
          const workingSessions = persistedSessions.slice();
          let persisted = false;
          sessionDataUnavailable = false;

          try {
            const result = await mutator(workingSessions);
            if (result?.skipSave) {
              allSessions = persistedSessions;
              renderSessions();
              return result;
            }

            // Validate aggregate bounds after every mutation, not only the
            // imported batch. Otherwise adding individually valid sessions to
            // an already large collection can make the stored collection fail
            // its own reader on the next load. Do this before storage.set so
            // an exceeded bound leaves the original data untouched.
            if (workingSessions.length > CONSTANTS.LIMITS.MAX_IMPORT_SESSIONS) {
              throw new Error(`저장 제한 초과: 전체 세션은 최대 ${CONSTANTS.LIMITS.MAX_IMPORT_SESSIONS}개입니다.`);
            }
            let totalSessionTabs = 0;
            for (const session of workingSessions) {
              totalSessionTabs += session.tabs.length;
              if (totalSessionTabs > CONSTANTS.LIMITS.MAX_IMPORT_TOTAL_TABS) {
                throw new Error(`저장 제한 초과: 전체 세션 탭은 최대 ${CONSTANTS.LIMITS.MAX_IMPORT_TOTAL_TABS}개입니다.`);
              }
            }

            await storage.set(CONSTANTS.STORAGE_KEYS.SESSIONS, workingSessions);
            persisted = true;
            allSessions = workingSessions;
            // Apply a successful save/rename and its final filter in one render.
            // A failed write or a later edit must never clear the user's text.
            if (clearMatchingInput !== null && sessionInput.value === clearMatchingInput) {
              sessionInput.value = '';
            }
            renderSessions();
            if (typeof afterPersist === 'function') await afterPersist(result);
            return result;
          } catch (error) {
            // A post-save action cannot undo a successful storage write.
            allSessions = persisted ? workingSessions : persistedSessions;
            renderSessions();
            throw error;
          }
        }, { requireLock: true })
      );

      const updateAndSaveSessions = async (updateFunction, {
        errorMessagePrefix,
        clearMatchingInput = null,
        successDuration = CONSTANTS.UI.TOAST_DURATION
      }) => {
        try {
          const result = await mutateAndPersistSessions(async (sessions) => {
            const successMessage = await updateFunction(sessions);
            if (successMessage === null) {
              return { skipSave: true, successMessage: null };
            }
            return { successMessage };
          }, { clearMatchingInput });
          if (result?.successMessage) showToast(result.successMessage, successDuration);
          return !result?.skipSave;
        } catch (e) {
          showToast(`❌ ${errorMessagePrefix}: ${escapeHtml(e.message)}`);
          return false;
        }
      };

      const getTabsSnapshot = async (scope, includeClosingCandidates = false) => {
        try {
          // 세션과 URL 목록은 일반 브라우저 창만 대상으로 합니다. 필터가
          // 없으면 popup/app/devtools 창의 탭까지 저장·닫기 대상에 섞입니다.
          const queryInfo = scope === CONSTANTS.SAVE_SCOPES.CURRENT_WINDOW
            ? { currentWindow: true, windowType: 'normal' }
            : { windowType: 'normal' };
          const tabs = await chrome.tabs.query(queryInfo);
          if (tabs.length === 0) return { tabs: [], closingCandidates: [], captureFailed: false };

          // The snapshot consumes only the effective URL. Re-check both URLs
          // inside the separate restore and removal safeguards as before.
          const validTabEntries = [];
          const groups = new Map();
          const groupedWindows = new Set();
          const validation = { validHost: null };
          let splitViewTabCount = 0;
          let invalidGroupWindow = false;
          for (const tab of tabs) {
            const pending = typeof tab.pendingUrl === 'string' ? tab.pendingUrl.trim() : '';
            const normalizedUrl = normalizeSessionUrl(pending || tab.url, validation);
            const grouped = Number.isInteger(tab.groupId) && tab.groupId >= 0;
            if (!normalizedUrl) {
              // Never publish a group without one of its members.
              if (grouped) {
                showToast(CONSTANTS.MESSAGES.SESSION_TAB_GROUP_UNSUPPORTED_MEMBER);
                return { tabs: [], closingCandidates: [], captureFailed: true };
              }
              continue;
            }
            let group = null;
            if (grouped) {
              // Share work only inside this snapshot. A group ID is scoped
              // to its window and every member must have complete metadata.
              const key = `${tab.windowId}:${tab.groupId}`;
              group = groups.get(key);
              if (!group) {
                group = { captured: null, info: null, shared: false };
                groups.set(key, group);
              }
              if (Number.isInteger(tab.windowId)) groupedWindows.add(tab.windowId);
              else invalidGroupWindow = true;
            }
            const splitViewId = getSessionTabSplitViewId(tab);
            validTabEntries.push({ tab, normalizedUrl, group, splitViewId });
            if (splitViewId >= 0) splitViewTabCount++;
          }
          const skippedTabCount = tabs.length - validTabEntries.length;
          let sharedGroupCount = 0;
          if (groups.size) {
            const failedGroupCapture = () => {
              showToast(CONSTANTS.MESSAGES.SESSION_TAB_GROUP_CAPTURE_FAILED);
              return { tabs: [], closingCandidates: [], captureFailed: true };
            };
            if (invalidGroupWindow || typeof chrome.tabGroups?.query !== 'function') return failedGroupCapture();
            const results = await Promise.allSettled(
              Array.from(groupedWindows, windowId => chrome.tabGroups.query({ windowId }))
            );
            for (const result of results) {
              if (result.status === 'rejected') return failedGroupCapture();
              if (!Array.isArray(result.value)) continue;
              for (const captured of result.value) {
                if (!Number.isInteger(captured.id) || !Number.isInteger(captured.windowId)) continue;
                const group = groups.get(`${captured.windowId}:${captured.id}`);
                if (group) group.captured = captured;
              }
            }
            for (const group of groups.values()) {
              group.info = normalizeSessionGroupInfo(group.captured, { requireComplete: true });
              if (!group.info) return failedGroupCapture();
              group.shared = group.captured.shared === true;
              if (group.shared) sharedGroupCount++;
            }
          }

          return {
            tabs: validTabEntries.map(({ tab, normalizedUrl, group }) => ({
              url: normalizedUrl,
              title: typeof tab.title === 'string' ? tab.title : '',
              pinned: Boolean(tab.pinned),
              incognito: tab.incognito === true,
              groupId: Number.isInteger(tab.groupId) ? tab.groupId : -1,
              groupInfo: group ? { ...group.info } : null,
              windowId: Number.isInteger(tab.windowId) ? tab.windowId : undefined
            })),
            // Ordinary save/update never closes tabs or uses a second copy
            // of their layout, access times and group metadata.
            closingCandidates: includeClosingCandidates ? validTabEntries
              .filter(({ tab }) => Number.isInteger(tab.id) &&
                Number.isInteger(tab.windowId) &&
                Number.isInteger(tab.index))
              .map(({ tab, normalizedUrl, group, splitViewId }) => ({
                id: tab.id,
                windowId: tab.windowId,
                index: tab.index,
                url: normalizedUrl,
                active: Boolean(tab.active),
                pinned: Boolean(tab.pinned),
                groupId: Number.isInteger(tab.groupId) ? tab.groupId : -1,
                groupShared: group?.shared === true,
                splitViewId,
                groupInfo: group ? { ...group.info } : null,
                lastAccessed: Number.isFinite(tab.lastAccessed) ? tab.lastAccessed : null
              })) : [],
            skippedTabCount,
            splitViewTabCount,
            sharedGroupCount,
            captureFailed: false
          };
        } catch (error) {
          showToast(CONSTANTS.MESSAGES.GET_TABS_FAILED);
          return { tabs: [], closingCandidates: [], captureFailed: true };
        }
      };

      const canSaveTabCount = (tabCount) => {
        if (tabCount <= CONSTANTS.LIMITS.MAX_SAVE_TABS) return true;
        showToast(`❌ ${CONSTANTS.MESSAGES.SAVE_TOO_MANY_TABS(CONSTANTS.LIMITS.MAX_SAVE_TABS)}`);
        return false;
      };

      const canSaveWindowCount = (tabs) => {
        if (getSessionRestoreWindowCount(tabs) <= CONSTANTS.LIMITS.MAX_RESTORE_WINDOWS) return true;
        showToast(`❌ ${CONSTANTS.MESSAGES.SAVE_TOO_MANY_WINDOWS(CONSTANTS.LIMITS.MAX_RESTORE_WINDOWS)}`);
        return false;
      };
      
      const restoreTabGroupsForWindow = async (
        createdTabs,
        windowId,
        onGroupCreated = null,
        onGroupConfigured = null,
        verifyGroupTabs
      ) => {
        const groupsToRestore = new Map();
        createdTabs.forEach(({ savedTab, createdTabId }) => {
          if (!Number.isInteger(createdTabId) || savedTab.pinned || typeof savedTab.groupId !== 'number' || savedTab.groupId < 0) return;
          const groupKey = String(savedTab.groupId);
          if (!groupsToRestore.has(groupKey)) {
            groupsToRestore.set(groupKey, { info: savedTab.groupInfo || null, tabIds: [] });
          }
          groupsToRestore.get(groupKey).tabIds.push(createdTabId);
        });

        if (groupsToRestore.size === 0) return;
        if (!chrome.tabs?.group || !chrome.tabGroups?.update || !chrome.tabGroups.get) {
          throw new Error(CONSTANTS.MESSAGES.SESSION_TAB_GROUP_RESTORE_FAILED);
        }

        for (const { info, tabIds } of groupsToRestore.values()) {
          if (!tabIds.length) continue;
          const groupInfo = normalizeSessionGroupInfo(info);
          if (!isValidSessionGroupInfo(groupInfo, { requireComplete: true })) {
            throw new Error(CONSTANTS.MESSAGES.SESSION_TAB_GROUP_RESTORE_FAILED);
          }
          try {
            // Grouping can move a tab out of a different window or group.
            // Validate before each layout change, not just before navigation.
            const currentTabIds = await verifyGroupTabs(tabIds, -1);
            const newGroupId = await chrome.tabs.group({ tabIds: currentTabIds, createProperties: { windowId } });
            if (typeof onGroupCreated === 'function') {
              tabIds.forEach(tabId => onGroupCreated(tabId, newGroupId));
            }
            const updateProperties = {};
            if (groupInfo && typeof groupInfo.title === 'string') updateProperties.title = groupInfo.title;
            if (groupInfo && SUPPORTED_TAB_GROUP_COLORS.has(groupInfo.color)) updateProperties.color = groupInfo.color;
            if (groupInfo && typeof groupInfo.collapsed === 'boolean') updateProperties.collapsed = groupInfo.collapsed;
            if (Object.keys(updateProperties).length > 0) {
              await verifyGroupTabs(tabIds, newGroupId);
              await chrome.tabGroups.update(newGroupId, updateProperties);
            }
            if (typeof onGroupConfigured === 'function') {
              const expectedGroupSignature = getSessionGroupInfoSignature(groupInfo);
              tabIds.forEach(tabId => onGroupConfigured(tabId, newGroupId, expectedGroupSignature));
            }
          } catch (groupError) {
            console.warn('Failed to restore tab group:', groupError);
            // A session layout is incomplete when any saved group cannot be
            // reconstructed. Propagate the failure so restoreSessionTabs() can
            // roll back the tabs created by this restore instead of reporting
            // a misleading success.
            throw new Error(CONSTANTS.MESSAGES.SESSION_TAB_GROUP_RESTORE_FAILED);
          }
        }
      };

      // The caller passes its own normalized records, including any invalid
      // slot. Never restore a filtered subset after confirming the count.
      const restoreSessionTabs = async (normalizedTabs) => {
        const restoreWindowCount = normalizedTabs.some(tab => !tab) ? -1 : inspectSessionWindows(normalizedTabs);
        if (restoreWindowCount < 0) {
          throw new Error('세션 데이터의 탭·그룹 또는 창 정보가 올바르지 않습니다.');
        }
        const validTabs = normalizedTabs;
        if (validTabs.length === 0) {
          showToast(CONSTANTS.MESSAGES.NO_VALID_TABS_TO_SAVE);
          return;
        }
        if (validTabs.length > CONSTANTS.LIMITS.MAX_RESTORE_TABS) {
          throw new Error(CONSTANTS.MESSAGES.RESTORE_TOO_MANY_TABS(CONSTANTS.LIMITS.MAX_RESTORE_TABS));
        }
        if (restoreWindowCount > CONSTANTS.LIMITS.MAX_RESTORE_WINDOWS) {
          throw new Error(CONSTANTS.MESSAGES.RESTORE_TOO_MANY_WINDOWS(CONSTANTS.LIMITS.MAX_RESTORE_WINDOWS));
        }

        const tabsByWindow = new Map();
        validTabs.forEach((tab, index) => {
          const windowKey = tab.windowId === undefined || tab.windowId === null ? 'single-window' : String(tab.windowId);
          if (!tabsByWindow.has(windowKey)) tabsByWindow.set(windowKey, []);
          tabsByWindow.get(windowKey).push({ ...tab, originalIndex: index });
        });

        const createdWindowIds = [];
        const createdRestoreTabs = [];
        // Original IDs are immutable; keep a separate index from the live-ID
        // ownership map, which changes when Chrome replaces a tab.
        const createdRestoreTabsByOriginalId = new Map();
        const tabInteractionTracker = createTabInteractionTracker();
        // Track only tabs that this restore actually created. Chrome can replace
        // a tab ID (for example after prerender activation). Rollback must then
        // follow the new ID, while a duplicate-cleaner survivor that belonged to
        // the user must never become owned by this restore.
        const restoreOwnedTabsById = new Map();
        // Only completed common-cleaner operations (or Chrome's own tab
        // replacement event) may replace a missing restoration reference.
        // These short-lived result links never exempt any tab from cleanup.
        const tabReplacements = new Map();
        const handleDuplicateTabRemoved = (message, sender, sendResponse) => {
          if (message?.action !== 'duplicateTabRemoved' ||
              sender?.id !== chrome.runtime.id || sender?.tab) return false;
          if (createdWindowIds.includes(message.windowId) &&
              Number.isInteger(message.tabId) && Number.isInteger(message.keptTabId) &&
              message.tabId !== message.keptTabId && typeof message.url === 'string' && message.url) {
            tabReplacements.set(message.tabId, { tabId: message.keptTabId, duplicateUrl: message.url });
          }
          sendResponse({ ok: true });
          return false;
        };
        const handleRestoreTabReplaced = (addedTabId, removedTabId) => {
          const ownedRestoreTab = restoreOwnedTabsById.get(removedTabId);
          const isTrackedTab = Boolean(ownedRestoreTab) ||
            createdRestoreTabsByOriginalId.has(removedTabId) ||
            [...tabReplacements.values()].some(replacement => replacement.tabId === removedTabId);
          if (isTrackedTab && Number.isInteger(addedTabId) && Number.isInteger(removedTabId) && addedTabId !== removedTabId) {
            tabReplacements.set(removedTabId, { tabId: addedTabId });

            if (ownedRestoreTab) {
              ownedRestoreTab.interactedBeforeReplacement =
                ownedRestoreTab.interactedBeforeReplacement === true ||
                tabInteractionTracker.hasInteracted(removedTabId);
              // A replacement tab may receive a fresh lastAccessed timestamp as
              // part of Chrome's internal swap. Do not treat that system change
              // itself as user interaction; subsequent real interaction is
              // tracked on the replacement ID below.
              ownedRestoreTab.initialLastAccessed = null;
              restoreOwnedTabsById.delete(removedTabId);
              restoreOwnedTabsById.set(addedTabId, ownedRestoreTab);
              ownedRestoreTab.currentTabId = addedTabId;
              const replacementTab = { id: addedTabId, windowId: ownedRestoreTab.windowId };
              tabInteractionTracker.watch(replacementTab);
              if (ownedRestoreTab.movementTrackingStarted === true) {
                tabInteractionTracker.watchMovement(replacementTab);
              }
              if (ownedRestoreTab.expectedGroupSignature) {
                tabInteractionTracker.watchGroup(replacementTab, ownedRestoreTab.expectedGroupId);
              }
            }
          }
        };
        chrome.runtime.onMessage.addListener(handleDuplicateTabRemoved);
        if (chrome.tabs.onReplaced) chrome.tabs.onReplaced.addListener(handleRestoreTabReplaced);
        try {
          for (const windowTabs of tabsByWindow.values()) {
            const [firstTab, ...remainingTabs] = windowTabs;
            // Build groups and pin states on neutral tabs before navigation.
            // Once real URLs are assigned, the common window-scoped duplicate
            // cleaner applies exactly as it does to ordinary browsing.
            const createdWindow = await chrome.windows.create({
              url: CONSTANTS.RESTORE.PLACEHOLDER_URL,
              focused: false,
              incognito: firstTab.incognito === true
            });
            if (!Number.isInteger(createdWindow?.id)) {
              throw new Error('복원된 창의 식별자를 확인할 수 없습니다.');
            }
            const createdWindowId = createdWindow.id;
            createdWindowIds.push(createdWindowId);

            const createdTabs = [];
            const windowRestoreTabs = [];
            const initialTabs = createdWindow.tabs?.length ? createdWindow.tabs :
              await chrome.tabs.query({ windowId: createdWindowId });
            let createdFirstTab = initialTabs.length === 1 ? initialTabs[0] : null;
            // The creation snapshot can precede URL assignment. Refresh it
            // before pinning, and never guess which tab owns a blank URL.
            if (Number.isInteger(createdFirstTab?.id) &&
                (firstTab.pinned || (!createdFirstTab.url && !createdFirstTab.pendingUrl))) {
              createdFirstTab = await chrome.tabs.get(createdFirstTab.id);
            }
            if (!Number.isInteger(createdFirstTab?.id) || createdFirstTab.windowId !== createdWindowId ||
                !isRestorePlaceholder(createdFirstTab) || createdFirstTab.pinned ||
                getSessionTabGroupId(createdFirstTab) >= 0 || getSessionTabSplitViewId(createdFirstTab) >= 0) {
              throw new Error('복원된 창의 첫 번째 탭을 확인할 수 없습니다.');
            }

            createdTabs.push({ savedTab: firstTab, createdTabId: createdFirstTab.id });
            const firstRestoreTab = {
              tabId: createdFirstTab.id,
              currentTabId: createdFirstTab.id,
              windowId: createdWindowId,
              expectedUrl: firstTab.url,
              expectedPinned: Boolean(createdFirstTab.pinned),
              expectedGroupId: -1,
              expectedGroupSignature: null,
              initialLastAccessed: Number.isFinite(createdFirstTab.lastAccessed)
                ? createdFirstTab.lastAccessed
                : null
            };
            createdRestoreTabs.push(firstRestoreTab);
            createdRestoreTabsByOriginalId.set(firstRestoreTab.tabId, firstRestoreTab);
            windowRestoreTabs.push(firstRestoreTab);
            restoreOwnedTabsById.set(createdFirstTab.id, firstRestoreTab);
            tabInteractionTracker.watch(createdFirstTab);
            if (firstTab.pinned) {
              const pinnedFirstTab = await chrome.tabs.update(createdFirstTab.id, { pinned: true });
              firstRestoreTab.expectedPinned = true;
              if (Number.isFinite(pinnedFirstTab?.lastAccessed)) {
                firstRestoreTab.initialLastAccessed = pinnedFirstTab.lastAccessed;
              }
            }

            for (const savedTab of remainingTabs) {
              const createdTab = await chrome.tabs.create({
                windowId: createdWindowId,
                url: CONSTANTS.RESTORE.PLACEHOLDER_URL,
                active: false,
                pinned: Boolean(savedTab.pinned)
              });
              if (!Number.isInteger(createdTab?.id)) {
                throw new Error('복원된 탭의 식별자를 확인할 수 없습니다.');
              }
              createdTabs.push({ savedTab, createdTabId: createdTab.id });
              const createdRestoreTab = {
                tabId: createdTab.id,
                currentTabId: createdTab.id,
                windowId: createdWindowId,
                expectedUrl: savedTab.url,
                expectedPinned: Boolean(createdTab.pinned),
                expectedGroupId: -1,
                expectedGroupSignature: null,
                initialLastAccessed: Number.isFinite(createdTab.lastAccessed)
                  ? createdTab.lastAccessed
                  : null
              };
              createdRestoreTabs.push(createdRestoreTab);
              createdRestoreTabsByOriginalId.set(createdRestoreTab.tabId, createdRestoreTab);
              windowRestoreTabs.push(createdRestoreTab);
              restoreOwnedTabsById.set(createdTab.id, createdRestoreTab);
              tabInteractionTracker.watch(createdTab);
            }

            await restoreTabGroupsForWindow(
              createdTabs,
              createdWindowId,
              (tabId, groupId) => {
                const restoreTab = restoreOwnedTabsById.get(tabId) ||
                  createdRestoreTabsByOriginalId.get(tabId);
                if (restoreTab) restoreTab.expectedGroupId = groupId;
              },
              (tabId, groupId, expectedGroupSignature) => {
                const restoreTab = restoreOwnedTabsById.get(tabId) ||
                  createdRestoreTabsByOriginalId.get(tabId);
                if (restoreTab) {
                  restoreTab.expectedGroupId = groupId;
                  restoreTab.expectedGroupSignature = expectedGroupSignature;
                  // Protect each finished group while later groups are built.
                  tabInteractionTracker.watchGroup(restoreTab.currentTabId, groupId);
                }
              },
              async (originalIds, groupId) => {
                const members = originalIds.map(id => createdRestoreTabsByOriginalId.get(id));
                for (let attempt = 0; attempt < CONSTANTS.LIMITS.MAX_RESTORE_TABS; attempt++) {
                  const ids = members.map(item => item.currentTabId);
                  const [tabs, group] = await Promise.all([
                    chrome.tabs.query({ windowId: createdWindowId, groupId }),
                    groupId >= 0 ? chrome.tabGroups.get(groupId) : null
                  ]);
                  // A replacement or a pending focus check invalidates this snapshot.
                  if (members.some((item, i) => item.currentTabId !== ids[i])) continue;
                  const pending = ids.map(id => tabInteractionTracker.getPendingInteraction(id)).filter(Boolean);
                  if (pending.length) {
                    await Promise.all(pending);
                    continue;
                  }
                  const liveById = new Map(tabs.map(tab => [tab.id, tab]));
                  const changedGroup = groupId >= 0 && (group?.windowId !== createdWindowId ||
                    group.shared === true || tabs.length !== ids.length);
                  let changed = false;
                  for (const item of members) {
                    const id = item.currentTabId;
                    const live = liveById.get(id);
                    if (changedGroup || restoreOwnedTabsById.get(id) !== item ||
                        !isRestorePlaceholder(live) || live.pinned || getSessionTabGroupId(live) !== groupId ||
                        getSessionTabSplitViewId(live) >= 0 || item.interactedBeforeReplacement ||
                        tabInteractionTracker.hasInteracted(id)) {
                      item.changedBeforeNavigation = true;
                      changed = true;
                    }
                  }
                  if (changed) break;
                  return ids;
                }
                throw new Error('복원 중 탭 상태가 변경되어 그룹 구성을 중단했습니다.');
              }
            );

            // Pinning/grouping can legitimately move tabs, so movement tracking
            // starts only after all extension-initiated layout work is complete.
            // From this point on, a same-window drag is explicit user interaction
            // and must prevent delayed URL overwrite or rollback deletion.
            for (const [ownedTabId, restoreTab] of restoreOwnedTabsById.entries()) {
              if (restoreTab.windowId !== createdWindowId) continue;
              restoreTab.movementTrackingStarted = true;
              const trackedTab = { id: ownedTabId, windowId: restoreTab.windowId };
              tabInteractionTracker.watchMovement(trackedTab);
            }

            // With the structural layout in place, assign the real URLs. Verify
            // every placeholder immediately beforehand so a tab that the user
            // selected, moved, pinned, regrouped, or navigated during restoration
            // is never overwritten by the delayed URL assignment.
            for (const restoreTab of windowRestoreTabs) {
              // The original ID stays immutable for reconciliation of duplicate
              // removals. Only Chrome's onReplaced event can transfer ownership
              // of the placeholder to a new ID; never follow a duplicate survivor
              // to assign a URL, since that tab may belong to the user.
              for (let attempt = 0; ; attempt += 1) {
                if (attempt >= CONSTANTS.LIMITS.MAX_RESTORE_TABS) {
                  throw new Error('복원 중 탭 상태를 안정적으로 확인하지 못해 URL 적용을 중단했습니다.');
                }
                const tabId = restoreTab.currentTabId;
                try {
                  if (restoreTab.expectedGroupId >= 0 && !(await isUnchangedRestoreGroup(restoreTab))) {
                    restoreTab.changedBeforeNavigation = true;
                    throw new Error('복원 중 탭 그룹의 상태를 확인할 수 없거나 변경되어 URL 적용을 중단했습니다.');
                  }
                  const livePlaceholderTab = await chrome.tabs.get(tabId);
                  if (restoreTab.currentTabId !== tabId) continue;
                  const pendingInteraction = tabInteractionTracker.getPendingInteraction(tabId);
                  if (pendingInteraction) {
                    // A newly created window can activate its first tab while
                    // staying unfocused. Wait for the event's focus check,
                    // then re-read the placeholder before assigning any URL.
                    await pendingInteraction;
                    continue;
                  }
                  const placeholderStateIsSafe =
                    livePlaceholderTab.windowId === restoreTab.windowId &&
                    Boolean(livePlaceholderTab.pinned) === restoreTab.expectedPinned &&
                    getSessionTabGroupId(livePlaceholderTab) === restoreTab.expectedGroupId &&
                    getSessionTabSplitViewId(livePlaceholderTab) < 0 &&
                    isRestorePlaceholder(livePlaceholderTab) &&
                    restoreTab.interactedBeforeReplacement !== true &&
                    !tabInteractionTracker.hasInteracted(tabId);

                  if (!placeholderStateIsSafe) {
                    restoreTab.changedBeforeNavigation = true;
                    throw new Error('복원 중 탭 상태가 변경되어 URL 적용을 중단했습니다.');
                  }

                  const navigatedTab = await chrome.tabs.update(tabId, {
                    url: restoreTab.expectedUrl
                  });
                  if (!Number.isInteger(navigatedTab?.id) ||
                      (navigatedTab.id !== tabId && navigatedTab.id !== restoreTab.currentTabId)) {
                    throw new Error('복원된 탭에 URL을 적용하지 못했습니다.');
                  }
                  restoreTab.navigationApplied = true;
                  break;
                } catch (navigationError) {
                  const message = String(navigationError?.message || '').toLowerCase();
                  const tabAlreadyGone = message.includes('no tab with id') ||
                    message.includes('invalid tab id') || message.includes('tab id not found');
                  if (!tabAlreadyGone) throw navigationError;
                  if (restoreTab.currentTabId !== tabId) continue;
                  // Defer only missing-tab errors. Final verification requires
                  // a confirmed replacement and its live same-window survivor;
                  // an unrelated disappearance or API error is still fatal.
                  restoreTab.navigationFailed = true;
                  break;
                }
              }
            }
          }

          for (let attempt = 0; ; attempt += 1) {
            const references = createdRestoreTabs.map(restoreTab => {
              let tabId = restoreTab.tabId;
              let confirmedDuplicateUrl;
              const visited = new Set();
              while (tabReplacements.has(tabId)) {
                if (visited.has(tabId)) throw new Error('중복 탭 정리 결과가 올바르지 않습니다.');
                visited.add(tabId);
                const replacement = tabReplacements.get(tabId);
                if (replacement.duplicateUrl) {
                  if (confirmedDuplicateUrl && replacement.duplicateUrl !== confirmedDuplicateUrl) {
                    throw new Error('중복 탭 정리 후 복원된 탭의 주소가 변경되어 확인하지 못했습니다.');
                  }
                  confirmedDuplicateUrl = replacement.duplicateUrl;
                }
                tabId = replacement.tabId;
              }
              return {
                tabId, windowId: restoreTab.windowId,
                url: restoreTab.expectedUrl,
                confirmedDuplicateUrl,
                navigationFailed: restoreTab.navigationFailed === true && tabId === restoreTab.currentTabId
              };
            });
            const knownReplacementCount = tabReplacements.size;
            const verification = await chrome.runtime.sendMessage({ action: 'reconcileTabReferences', tabs: references });
            // Cleanup can finish while this request waits for the common
            // queue. Follow its newly confirmed result, with a bounded retry;
            // never retry an unexplained missing tab or ignore an API error.
            if (tabReplacements.size > knownReplacementCount && attempt < createdRestoreTabs.length) continue;
            if (!verification?.ok || !Array.isArray(verification.tabs) ||
                verification.tabs.length !== createdRestoreTabs.length) {
              throw new Error(verification?.error || '복원된 탭의 중복 정리 결과를 확인하지 못했습니다.');
            }
            break;
          }

        } catch (error) {
          let rollbackFailureCount = 0;
          let rollbackCloseTimedOut = false;
          let preservedChangedTabCount = 0;
          let focusedWindowId = null;

          try {
            const focusedWindow = await chrome.windows.getLastFocused();
            if (Number.isInteger(focusedWindow?.id)) focusedWindowId = focusedWindow.id;
          } catch (_) {
          }

          // 창 전체를 닫으면 복원 도중 사용자가 그 창에 추가하거나 이동한 탭까지
          // 함께 사라질 수 있습니다. 이번 복원에서 만든 탭만, 사용 흔적과 구조가 그대로일 때만 정리합니다.
          const processedRollbackTabIds = new Set();
          while (!rollbackCloseTimedOut) {
            // onReplaced can fire while an awaited rollback API call is pending.
            // Re-read the ownership map after every pass so a newly assigned tab
            // ID cannot escape cleanup merely because the first pass snapshotted
            // the old ID.
            const rollbackCandidates = [...restoreOwnedTabsById.entries()]
              .filter(([tabId]) => !processedRollbackTabIds.has(tabId))
              .reverse();
            if (rollbackCandidates.length === 0) break;

            for (const [ownedTabId, restoreTab] of rollbackCandidates) {
              processedRollbackTabIds.add(ownedTabId);
              try {
                const liveTab = await chrome.tabs.get(ownedTabId);
                const isStillInRestoreWindow = liveTab.windowId === restoreTab.windowId;
                const isSelectedInFocusedWindow = liveTab.windowId === focusedWindowId &&
                  (liveTab.active === true || liveTab.highlighted === true);
                const wasAccessedAfterCreation = Number.isFinite(restoreTab.initialLastAccessed) &&
                  Number.isFinite(liveTab.lastAccessed) &&
                  liveTab.lastAccessed > restoreTab.initialLastAccessed;
                const hasPinnedStateChanged = Boolean(liveTab.pinned) !== restoreTab.expectedPinned;
                const hasSplitViewStateChanged = getSessionTabSplitViewId(liveTab) >= 0;
                const currentGroupId = getSessionTabGroupId(liveTab);
                const expectedGroupId = Number.isInteger(restoreTab.expectedGroupId)
                  ? restoreTab.expectedGroupId
                  : -1;
                const hasGroupMembershipChanged = currentGroupId !== expectedGroupId;
                const hasGroupMetadataChanged = !hasGroupMembershipChanged && expectedGroupId >= 0 &&
                  !(await isUnchangedRestoreGroup(restoreTab));
                const hasUserInteraction = restoreTab.preserveFromRollback === true ||
                  restoreTab.changedBeforeNavigation === true ||
                  restoreTab.interactedBeforeReplacement === true ||
                  tabInteractionTracker.hasInteracted(ownedTabId);

                if (!hasRestoreOwnedNavigation(liveTab, restoreTab) ||
                    !isStillInRestoreWindow ||
                    isSelectedInFocusedWindow ||
                    hasUserInteraction ||
                    wasAccessedAfterCreation ||
                    hasPinnedStateChanged ||
                    hasSplitViewStateChanged ||
                    hasGroupMembershipChanged ||
                    hasGroupMetadataChanged) {
                  if (restoreTab.preserveFromRollback !== true) {
                    preservedChangedTabCount += 1;
                  }
                  restoreTab.preserveFromRollback = true;
                  continue;
                }

                // The group query above is asynchronous. Re-read the tab as
                // the final state check so a move/pin/regroup/selection that happened
                // while waiting cannot be erased by this rollback.
                const finalLiveTab = await chrome.tabs.get(ownedTabId);
                const finalStateIsSafe =
                  hasRestoreOwnedNavigation(finalLiveTab, restoreTab) &&
                  finalLiveTab.windowId === restoreTab.windowId &&
                  Boolean(finalLiveTab.pinned) === restoreTab.expectedPinned &&
                  getSessionTabGroupId(finalLiveTab) === expectedGroupId &&
                  getSessionTabSplitViewId(finalLiveTab) < 0 &&
                  !(finalLiveTab.windowId === focusedWindowId &&
                    (finalLiveTab.active === true || finalLiveTab.highlighted === true)) &&
                  !tabInteractionTracker.hasInteracted(ownedTabId) &&
                  !(Number.isFinite(restoreTab.initialLastAccessed) &&
                    Number.isFinite(finalLiveTab.lastAccessed) &&
                    finalLiveTab.lastAccessed > restoreTab.initialLastAccessed);
                if (!finalStateIsSafe) {
                  if (restoreTab.preserveFromRollback !== true) preservedChangedTabCount += 1;
                  restoreTab.preserveFromRollback = true;
                  continue;
                }

                if (!(await removeTabWithTimeout(ownedTabId))) {
                  rollbackFailureCount += 1;
                  rollbackCloseTimedOut = true;
                  break;
                }
                if (restoreOwnedTabsById.get(ownedTabId) === restoreTab) {
                  restoreOwnedTabsById.delete(ownedTabId);
                }
              } catch (rollbackError) {
                const rollbackErrorMessage = String(rollbackError?.message || '').toLowerCase();
                const tabAlreadyGone = rollbackErrorMessage.includes('no tab with id') ||
                  rollbackErrorMessage.includes('invalid tab id') ||
                  rollbackErrorMessage.includes('tab id not found');
                if (tabAlreadyGone) {
                  // Duplicate cleanup removes a restore-owned ID without making
                  // its survivor restore-owned. Drop only that stale ownership.
                  // If onReplaced already transferred ownership, the old key is
                  // absent and the new key remains for the next pass.
                  if (restoreOwnedTabsById.get(ownedTabId) === restoreTab) {
                    restoreOwnedTabsById.delete(ownedTabId);
                  }
                } else {
                  rollbackFailureCount += 1;
                  console.error(`Failed to roll back restored tab ${ownedTabId}.`, rollbackError);
                }
              }
            }
          }

          const reason = error instanceof Error ? error.message : String(error);
          let rollbackStatus = rollbackFailureCount === 0
            ? ' 변경되지 않은 복원 탭은 모두 정리했습니다.'
            : ` 복원 탭 중 ${rollbackFailureCount}개를 정리하지 못했습니다.`;
          if (rollbackCloseTimedOut) {
            rollbackStatus += ' Chrome의 닫기 응답이 지연되어 이후 자동 정리를 중단했습니다.';
          }
          if (preservedChangedTabCount > 0) {
            rollbackStatus += ` 상태 변경·사용자 조작이 확인된 복원 탭 ${preservedChangedTabCount}개는 보존했습니다.`;
          }
          throw new Error(`${reason}${rollbackStatus}`);
        } finally {
          chrome.runtime.onMessage.removeListener(handleDuplicateTabRemoved);
          if (chrome.tabs.onReplaced) chrome.tabs.onReplaced.removeListener(handleRestoreTabReplaced);
          tabInteractionTracker.stop();
        }

        if (createdWindowIds.length > 0) {
          try {
            await chrome.windows.update(createdWindowIds[0], { focused: true });
          } catch (error) {
            console.warn('LunaTools: 복원 후 창 활성화 실패', error);
            showToast('탭 복원을 마쳤습니다. 첫 번째 창을 활성화하지 못했습니다.');
            return;
          }
        }
        showToast(CONSTANTS.MESSAGES.SESSION_RESTORED);
      };

      const generateUniqueSessionName = (
        baseName,
        sessions = allSessions,
        { showWarning = false, usedNames = null, nextSuffixByBase = null } = {}
      ) => {
        const maxLength = CONSTANTS.UI.SESSION_NAME_MAX_LENGTH;
        const normalizedBase = String(baseName ?? '').trim().slice(0, maxLength) ||
          `세션 ${formatDate(Date.now())}`.slice(0, maxLength);

        // A single new name normally needs one comparison pass and no
        // database-sized set. Keep the index for suffixes and bulk imports.
        let existingNames = usedNames;
        if (!(existingNames instanceof Set)) {
          if (!sessions.some(session => session.name === normalizedBase)) return normalizedBase;
          existingNames = new Set();
          for (const session of sessions) existingNames.add(session.name);
        }
        if (!existingNames.has(normalizedBase)) return normalizedBase;

        let counter = nextSuffixByBase?.get(normalizedBase) || 2;
        let newName;
        do {
          const suffix = ` (${counter++})`;
          const availableLength = Math.max(1, maxLength - suffix.length);
          const truncatedBase = normalizedBase.slice(0, availableLength).trimEnd();
          newName = `${truncatedBase}${suffix}`;
        } while (existingNames.has(newName));
        nextSuffixByBase?.set(normalizedBase, counter);

        if (showWarning) showToast(CONSTANTS.MESSAGES.createDuplicateNameWarning(newName));
        return newName;
      };

      const generateUniqueSessionId = (sessions, usedIds = null) => {
        let id = generateUniqueId();
        let existingIds = usedIds;
        if (!(existingIds instanceof Set)) {
          if (!sessions.some(session => String(session.id) === id)) return id;
          existingIds = new Set();
          for (const session of sessions) existingIds.add(String(session.id));
        }
        while (existingIds.has(id)) id = generateUniqueId();
        return id;
      };

      const handleSaveSession = async (scope, overwriteId = null, expectedSessionSignature = null) => {
        const inputAtStart = sessionInput.value;
        const requestedName = inputAtStart.trim();
        const snapshot = await getTabsSnapshot(scope);
        if (snapshot.captureFailed) return;
        const tabs = snapshot.tabs;
        if (tabs.length === 0) {
          showToast(CONSTANTS.MESSAGES.NO_VALID_TABS_TO_SAVE);
          return;
        }
        if (!canSaveTabCount(tabs.length) || !canSaveWindowCount(tabs)) return;
        const snapshotNotice = CONSTANTS.MESSAGES.createSnapshotNotice(snapshot);
        if (overwriteId && snapshotNotice &&
            !confirm(`이 구성에는 복원할 수 없는 탭 또는 레이아웃이 있습니다.${snapshotNotice}\n\n기존 세션을 이 구성으로 덮어쓰시겠습니까?`)) {
          return;
        }

        await updateAndSaveSessions(
          (sessions) => {
            if (overwriteId) {
              const sessionIndex = sessions.findIndex(s => String(s.id) === String(overwriteId));
              if (sessionIndex === -1) {
                showToast(CONSTANTS.MESSAGES.UPDATE_SESSION_NOT_FOUND);
                return null;
              }
              // The tab snapshot and storage lock are asynchronous. Another
              // action can re-render the list and update this same session in
              // the meantime. Do not overwrite a version the user did not
              // confirm, including a changed name or changed tab contents.
              if (JSON.stringify(sessions[sessionIndex]) !== expectedSessionSignature) {
                showToast(CONSTANTS.MESSAGES.SESSION_UPDATE_CHANGED);
                return null;
              }
              const name = sessions[sessionIndex].name;
              sessions[sessionIndex] = { ...sessions[sessionIndex], tabs };
              return CONSTANTS.MESSAGES.createSessionUpdatedMessage(name) + snapshotNotice;
            }

            let name = requestedName;
            if (!name) name = `${CONSTANTS.DEFAULTS.SESSION_PREFIX} ${formatDate(Date.now())}`.trim();
            name = generateUniqueSessionName(name, sessions);
            sessions.push({ id: generateUniqueSessionId(sessions), name, tabs, isPinned: false });
            return CONSTANTS.MESSAGES.createSessionSavedMessage(name) + snapshotNotice;
          },
          {
            errorMessagePrefix: CONSTANTS.MESSAGES.SESSION_SAVE_FAILED,
            clearMatchingInput: overwriteId ? null : inputAtStart,
            successDuration: snapshotNotice ? CONSTANTS.UI.TOAST_DURATION * 2 : CONSTANTS.UI.TOAST_DURATION
          }
        );
      };

      // Count earlier successful closes in this window. Inactive tabs are
      // processed in ascending order. The active tab can come last at any index.
      const countClosedBefore = (indices, index) => {
        if (!indices.length || indices[indices.length - 1] < index) return indices.length;
        let low = 0;
        let high = indices.length;
        while (low < high) {
          const middle = Math.floor((low + high) / 2);
          if (indices[middle] < index) low = middle + 1;
          else high = middle;
        }
        return low;
      };

      const handleSaveAndCloseAll = async () => {
        const inputAtStart = sessionInput.value;
        const requestedName = inputAtStart.trim();
        // Capture the panel window's active tab on invocation. Focus can move
        // to another window while the confirmation or storage write is pending.
        let originalTabId = null;
        try {
          const [originalTab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (Number.isInteger(originalTab?.id) && originalTab.id >= 0) originalTabId = originalTab.id;
        } catch (error) {
          console.warn('LunaTools: 세션 정리를 시작한 탭을 확인하지 못했습니다.', error);
        }
        const initialSnapshot = await getTabsSnapshot(CONSTANTS.SAVE_SCOPES.ALL_WINDOWS, true);
        if (initialSnapshot.captureFailed) return;
        if (initialSnapshot.tabs.length === 0) {
          showToast(CONSTANTS.MESSAGES.NO_VALID_TABS_TO_SAVE);
          return;
        }
        if (!canSaveTabCount(initialSnapshot.tabs.length) || !canSaveWindowCount(initialSnapshot.tabs)) return;

        const tabInteractionTracker = createTabInteractionTracker();
        // Closing a saved session does not move tabs itself. Start recording
        // movement and group edits before confirmation, including changes later
        // reverted to the same visible snapshot.
        initialSnapshot.closingCandidates.forEach(candidate => {
          tabInteractionTracker.watchMovement(candidate);
          tabInteractionTracker.watchGroup(candidate, getSessionTabGroupId(candidate));
        });
        try {
          if (!confirm(CONSTANTS.MESSAGES.createConfirmSaveAndCloseMessage(
            initialSnapshot.tabs.length, initialSnapshot
          ))) return;

          // Re-capture after confirmation, but never expand or change the
          // destructive target set without renewed user consent.
          const snapshot = await getTabsSnapshot(CONSTANTS.SAVE_SCOPES.ALL_WINDOWS, true);
          if (snapshot.captureFailed) return;
          if (snapshot.tabs.length === 0) {
            showToast(CONSTANTS.MESSAGES.NO_VALID_TABS_TO_SAVE);
            return;
          }
          if (initialSnapshot.skippedTabCount !== snapshot.skippedTabCount ||
              getSessionClosingCandidateSignature(initialSnapshot) !==
                getSessionClosingCandidateSignature(snapshot)) {
            showToast(
              CONSTANTS.MESSAGES.SESSION_TABS_CHANGED_DURING_CONFIRM,
              CONSTANTS.UI.TOAST_DURATION * 1.5
            );
            return;
          }
          if (!canSaveTabCount(snapshot.tabs.length) || !canSaveWindowCount(snapshot.tabs)) return;
          snapshot.closingCandidates.forEach(candidate => {
            tabInteractionTracker.watch(candidate);
            tabInteractionTracker.watchMovement(candidate);
            tabInteractionTracker.watchGroup(candidate, getSessionTabGroupId(candidate));
          });

          try {
            await mutateAndPersistSessions((sessions) => {
              let name = requestedName;
              if (!name) name = `${CONSTANTS.DEFAULTS.SESSION_PREFIX} ${formatDate(Date.now())}`.trim();
              name = generateUniqueSessionName(name, sessions);
              sessions.push({
                id: generateUniqueSessionId(sessions),
                name, tabs: snapshot.tabs, isPinned: false
              });
              return { name };
            }, {
              // Keep the shared storage lock until every verified tab has been
              // handled. A backup restore must not replace this session while
              // the tabs that depend on it are still being closed.
              clearMatchingInput: inputAtStart,
              afterPersist: async (savedSession) => {
                const name = savedSession.name;
                if (originalTabId === null) {
                  showToast(`⚠️ '${name}' 세션을 저장했습니다. 시작할 때의 현재 탭을 확인할 수 없어 모든 탭을 열어 두었습니다.`,
                    CONSTANTS.UI.TOAST_DURATION * 1.5);
                  return;
                }
                try {
                  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
                  const protectedTabIds = new Set([originalTabId]);
                  if (Number.isInteger(activeTab?.id)) protectedTabIds.add(activeTab.id);
                  const verifiedCandidates = [];
                  let changedCount = 0;
                  let failedCount = 0;
                  let protectedSplitViewCount = 0;
                  let protectedSharedGroupCount = 0;

                  for (const candidate of snapshot.closingCandidates) {
                    if (protectedTabIds.has(candidate.id)) {
                      if (candidate.id !== originalTabId) changedCount++;
                      continue;
                    }
                    if (getSessionTabSplitViewId(candidate) >= 0) {
                      protectedSplitViewCount++;
                      continue;
                    }
                    if (getSessionTabGroupShared(candidate)) {
                      protectedSharedGroupCount++;
                      continue;
                    }
                    try {
                      const liveTab = await chrome.tabs.get(candidate.id);
                      // A raw pendingUrl means navigation is still in flight even when
                      // its scheme is unsupported and normalization returns null. Keep
                      // such tabs instead of closing content that was not stably saved.
                      if (await isStableSessionClosingCandidateWithGroup(liveTab, candidate)) {
                        verifiedCandidates.push(candidate);
                      } else {
                        changedCount++;
                      }
                    } catch (readError) {
                      // A transient API/permission error is not proof that the
                      // saved tab has already been closed. Keep it open and
                      // report a partial result just as during final removal.
                      if (!/no tab with id|invalid tab id|tab id not found/i.test(String(readError?.message || readError))) {
                        failedCount++;
                        console.warn('LunaTools: 저장한 탭 확인 실패', candidate.id, readError);
                      }
                    }
                  }

                  // Protect a tab selected while verification was running, including
                  // a tab that was selected and then left before the live state read.
                  const [latestActiveTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
                  if (Number.isInteger(latestActiveTab?.id)) protectedTabIds.add(latestActiveTab.id);
                  const candidatesToClose = verifiedCandidates
                    .filter(candidate => {
                      if (!protectedTabIds.has(candidate.id) && !tabInteractionTracker.hasInteracted(candidate.id)) return true;
                      changedCount++;
                      return false;
                    })
                    .sort((a, b) => {
                      if (a.windowId !== b.windowId) return a.windowId - b.windowId;

                      // 각 창의 활성 탭을 먼저 닫으면 Chrome이 다음 탭을 자동 활성화해
                      // lastAccessed를 바꿉니다. 활성 탭을 마지막에 닫아, 확장 프로그램
                      // 자체 동작을 사용자 변경으로 오인해 탭을 남기는 일을 막습니다.
                      if (Boolean(a.active) !== Boolean(b.active)) return a.active ? 1 : -1;
                      return a.index - b.index;
                    });

                  let closedCount = 0;
                  const closedSnapshotIndicesByWindow = new Map();
                  for (const candidate of candidatesToClose) {
                    try {
                      if (tabInteractionTracker.hasInteracted(candidate.id)) {
                        changedCount++;
                        continue;
                      }
                      // Verification and removal can span several seconds for a large
                      // session. Refresh the protected foreground tab immediately
                      // before the final state read for every destructive removal.
                      const [activeTabBeforeRemoval] = await chrome.tabs.query({
                        active: true,
                        lastFocusedWindow: true
                      });
                      if (activeTabBeforeRemoval?.id === candidate.id) {
                        protectedTabIds.add(candidate.id);
                        changedCount++;
                        continue;
                      }

                      // Keep the state read as the final asynchronous operation before
                      // removal. Navigation, structural changes, and any tab accessed
                      // since the snapshot all make the candidate ineligible. Account
                      // only for index shifts caused by removals completed in this loop.
                      const closedSnapshotIndices = closedSnapshotIndicesByWindow.get(candidate.windowId) || [];
                      const closedBefore = countClosedBefore(closedSnapshotIndices, candidate.index);
                      const expectedIndex = candidate.index - closedBefore;
                      const liveTab = await chrome.tabs.get(candidate.id);
                      if (!(await isStableSessionClosingCandidateWithGroup(liveTab, candidate, { expectedIndex }))) {
                        changedCount++;
                        continue;
                      }
                      if (tabInteractionTracker.hasInteracted(candidate.id)) {
                        changedCount++;
                        continue;
                      }

                      if (!(await removeTabWithTimeout(candidate.id))) {
                        // Chrome can still be waiting for a page's leave confirmation.
                        // Stop this batch without counting an unconfirmed close or holding the storage lock.
                        showToast(CONSTANTS.MESSAGES.SESSION_SAVED_TABS_CLOSE_TIMEOUT(name, closedCount) +
                          CONSTANTS.MESSAGES.createSnapshotNotice(snapshot), CONSTANTS.UI.TOAST_DURATION * 2);
                        return;
                      }
                      if (closedBefore === closedSnapshotIndices.length) closedSnapshotIndices.push(candidate.index);
                      else closedSnapshotIndices.splice(closedBefore, 0, candidate.index);
                      closedSnapshotIndicesByWindow.set(candidate.windowId, closedSnapshotIndices);
                      closedCount++;
                    } catch (closeError) {
                      const closeErrorMessage = String(closeError?.message || '').toLowerCase();
                      const tabAlreadyGone = closeErrorMessage.includes('no tab with id') ||
                        closeErrorMessage.includes('invalid tab id') ||
                        closeErrorMessage.includes('tab id not found');
                      if (!tabAlreadyGone) {
                        failedCount++;
                        console.warn(`Failed to close saved tab ${candidate.id}.`, closeError);
                      }
                    }
                  }
                  const notClosedCount = protectedSplitViewCount + protectedSharedGroupCount +
                    changedCount + failedCount;

                  const snapshotNotice = CONSTANTS.MESSAGES.createSnapshotNotice(snapshot);
                  if (notClosedCount > 0) {
                    showToast(
                      CONSTANTS.MESSAGES.SESSION_SAVED_TABS_PARTIALLY_CLOSED(name, closedCount, notClosedCount) + snapshotNotice,
                      CONSTANTS.UI.TOAST_DURATION * 1.5
                    );
                  } else {
                    showToast(CONSTANTS.MESSAGES.SESSION_SAVED_AND_TABS_CLOSED(name, closedCount) + snapshotNotice,
                      snapshotNotice ? CONSTANTS.UI.TOAST_DURATION * 1.5 : CONSTANTS.UI.TOAST_DURATION);
                  }
                } catch (closeError) {
                  console.error('Error closing tabs:', closeError);
                  showToast(CONSTANTS.MESSAGES.SESSION_SAVED_TABS_CLOSE_FAILED(name), CONSTANTS.UI.TOAST_DURATION * 1.5);
                }
              }
            });
          } catch (saveError) {
            showToast(`❌ ${CONSTANTS.MESSAGES.SESSION_SAVE_FAILED}: ${escapeHtml(saveError.message)}`);
            return;
          }
        } finally {
          tabInteractionTracker.stop();
        }
      };
      
      const handleRestoreSession = async (session) => {
        if (!session) {
          showToast(CONSTANTS.MESSAGES.SESSION_NOT_FOUND);
          return;
        }
        const normalizedTabs = session.tabs.map(tab => normalizeSessionTab(tab));
        const validTabs = normalizedTabs.includes(null) ? normalizedTabs.filter(Boolean) : normalizedTabs;
        const validTabCount = validTabs.length;
        if (validTabCount === 0) {
          showToast(CONSTANTS.MESSAGES.NO_VALID_TABS_TO_SAVE);
          return;
        }
        if (validTabCount > CONSTANTS.LIMITS.MAX_RESTORE_TABS) {
          showToast(`❌ ${CONSTANTS.MESSAGES.RESTORE_TOO_MANY_TABS(CONSTANTS.LIMITS.MAX_RESTORE_TABS)}`);
          return;
        }
        const restoreWindowCount = getSessionRestoreWindowCount(validTabs);
        if (restoreWindowCount > CONSTANTS.LIMITS.MAX_RESTORE_WINDOWS) {
          showToast(`❌ ${CONSTANTS.MESSAGES.RESTORE_TOO_MANY_WINDOWS(CONSTANTS.LIMITS.MAX_RESTORE_WINDOWS)}`);
          return;
        }
        if (validTabCount >= CONSTANTS.LIMITS.RESTORE_CONFIRM_TAB_THRESHOLD &&
            !confirm(CONSTANTS.MESSAGES.createConfirmLargeRestoreMessage(session.name, validTabCount))) {
          return;
        }
        showToast(CONSTANTS.MESSAGES.createSessionRestoreStartedMessage(session.name));
        try {
          await restoreSessionTabs(normalizedTabs);
        } catch (restoreError) {
          console.error("Failed to restore session layout:", restoreError);
          showToast(`❌ 세션 복원 실패: ${escapeHtml(restoreError.message)}`, CONSTANTS.UI.TOAST_DURATION * 1.5);
        }
      };
      
      const handleUpdateSession = async (sessionId) => {
        const session = findSessionById(sessionId);
        if (!session) return;
        const expectedSessionSignature = JSON.stringify(session);
        if (!confirm(CONSTANTS.MESSAGES.createConfirmUpdateMessage(session.name))) {
          return;
        }
        await handleSaveSession(CONSTANTS.SAVE_SCOPES.ALL_WINDOWS, sessionId, expectedSessionSignature);
      };

      const handleDeleteSession = async (sessionId) => {
        const selectedSession = findSessionById(sessionId);
        if (!selectedSession) {
          showToast(CONSTANTS.MESSAGES.SESSION_NOT_FOUND);
          return;
        }
        const expectedSessionSignature = JSON.stringify(selectedSession);
        let deletionResult;
        try {
          deletionResult = await mutateAndPersistSessions((sessions) => {
            const sessionIndex = sessions.findIndex(s => String(s.id) === String(sessionId));
            if (sessionIndex === -1) return { skipSave: true, missing: true };
            // The storage lock may be waiting behind a backup restore or another
            // update. A matching ID alone does not prove this is the record the
            // user selected; never delete a replacement with changed contents.
            if (JSON.stringify(sessions[sessionIndex]) !== expectedSessionSignature) {
              return { skipSave: true, changed: true };
            }
            const [session] = sessions.splice(sessionIndex, 1);
            return { session, sessionIndex };
          });
        } catch (e) {
          showToast(`❌ ${CONSTANTS.MESSAGES.DELETE_FAILED}: ${escapeHtml(e.message)}`);
          return;
        }

        if (deletionResult?.changed) {
          showToast(CONSTANTS.MESSAGES.SESSION_DELETE_CHANGED, CONSTANTS.UI.TOAST_DURATION * 1.5);
          return;
        }
        if (deletionResult?.missing || !deletionResult?.session) {
          showToast(CONSTANTS.MESSAGES.SESSION_NOT_FOUND);
          return;
        }

        const { session: sessionToDelete, sessionIndex } = deletionResult;
        const undoCallback = async () => {
          try {
            await mutateAndPersistSessions((sessions) => {
              const restoredSession = JSON.parse(JSON.stringify(sessionToDelete));
              if (sessions.some(session => String(session.id) === String(restoredSession.id))) {
                restoredSession.id = generateUniqueSessionId(sessions);
              }
              restoredSession.name = generateUniqueSessionName(restoredSession.name, sessions);
              sessions.splice(Math.min(sessionIndex, sessions.length), 0, restoredSession);
              return { restoredName: restoredSession.name };
            });
            showToast(CONSTANTS.MESSAGES.SESSION_RESTORED);
          } catch (e) {
            showToast(`❌ 복원 실패: ${escapeHtml(e.message)}`);
          }
        };

        showToast(
          CONSTANTS.MESSAGES.createSessionDeletedMessage(sessionToDelete.name),
          CONSTANTS.UI.TOAST_DURATION,
          undoCallback
        );
      };
      
      const handleRenameSession = async (sessionId) => {
        const inputAtStart = sessionInput.value;
        const sessionData = findSessionDataOrShowError(sessionId);
        if (!sessionData) return;
        const { session } = sessionData;
        const originalName = session.name;
        const expectedSessionSignature = JSON.stringify(session);
        const newName = prompt('새 세션 이름을 입력하세요:', originalName);
        if (newName === null) return;
        const trimmedNewName = newName.trim();
        if (!trimmedNewName) {
          showToast(CONSTANTS.MESSAGES.NAME_CANNOT_BE_EMPTY);
          return;
        }
        if (trimmedNewName.length > CONSTANTS.UI.SESSION_NAME_MAX_LENGTH) {
          showToast(CONSTANTS.MESSAGES.createNameTooLongMessage(CONSTANTS.UI.SESSION_NAME_MAX_LENGTH));
          return;
        }
        if (trimmedNewName === originalName) return;
        if (isDuplicateSessionName(trimmedNewName, session.id)) {
          showToast(CONSTANTS.MESSAGES.createNameAlreadyExistsMessage(trimmedNewName));
          return;
        }

        await updateAndSaveSessions(
          (sessions) => {
            const sessionIndex = sessions.findIndex(s => String(s.id) === String(sessionId));
            if (sessionIndex === -1) {
              showToast(CONSTANTS.MESSAGES.SESSION_NOT_FOUND);
              return null;
            }
            if (JSON.stringify(sessions[sessionIndex]) !== expectedSessionSignature) {
              showToast('⚠️ 확인하는 동안 세션이 변경되어 이름 변경을 중단했습니다. 다시 시도해주세요.');
              return null;
            }
            if (isDuplicateSessionName(trimmedNewName, sessionId, sessions)) {
              showToast(CONSTANTS.MESSAGES.createNameAlreadyExistsMessage(trimmedNewName));
              return null;
            }
            sessions[sessionIndex] = { ...sessions[sessionIndex], name: trimmedNewName };
            return CONSTANTS.MESSAGES.createNameChangedMessage(trimmedNewName);
          },
          {
            errorMessagePrefix: CONSTANTS.MESSAGES.RENAME_FAILED,
            clearMatchingInput: inputAtStart.trim() ? inputAtStart : null
          }
        );
      };

      const handlePinSession = async (sessionId) => {
        const selectedSession = findSessionById(sessionId);
        if (!selectedSession) {
          showToast(CONSTANTS.MESSAGES.SESSION_NOT_FOUND);
          return;
        }
        const expectedSessionSignature = JSON.stringify(selectedSession);
        await updateAndSaveSessions(
          (sessions) => {
            const sessionIndex = sessions.findIndex(s => String(s.id) === String(sessionId));
            if (sessionIndex === -1) {
              showToast(CONSTANTS.MESSAGES.SESSION_NOT_FOUND);
              return null;
            }
            if (JSON.stringify(sessions[sessionIndex]) !== expectedSessionSignature) {
              showToast('⚠️ 확인하는 동안 세션이 변경되어 고정 상태 변경을 중단했습니다. 다시 시도해주세요.');
              return null;
            }
            const isPinned = !sessions[sessionIndex].isPinned;
            sessions[sessionIndex] = { ...sessions[sessionIndex], isPinned };
            return isPinned ? CONSTANTS.MESSAGES.SESSION_PINNED : CONSTANTS.MESSAGES.SESSION_UNPINNED;
          },
          { errorMessagePrefix: CONSTANTS.MESSAGES.PIN_FAILED }
        );
      };
      
      const handleCopySessionUrls = async (session) => {
        const urlsToCopy = session.tabs.map(tab => tab.url).join('\n');
        if (!urlsToCopy) {
            showToast(CONSTANTS.MESSAGES.NO_URLS_TO_COPY);
            return;
        }
        try {
            const copied = await writeTextToClipboard(urlsToCopy);
            showToast(copied ? CONSTANTS.MESSAGES.URLS_COPIED : CONSTANTS.MESSAGES.COPY_FAILED);
        } catch (err) {
            showToast(CONSTANTS.MESSAGES.COPY_FAILED);
        }
      };

      const handleExport = async () => {
        let sessionsToExport;
        try {
          // The options restore holds this lock through the local write, sync
          // commit and any rollback. Never read its provisional session data.
          const inspected = await runWithLocalDataStorageLock(async () => {
            await assertSessionRestoreSettled();
            const storedSessions = await storage.get(CONSTANTS.STORAGE_KEYS.SESSIONS, []);
            return inspectStoredSessions(storedSessions);
          }, { requireLock: true });
          if (inspected.hasInvalidData) {
            showToast(CONSTANTS.MESSAGES.EXPORT_BLOCKED_CORRUPTED, CONSTANTS.UI.TOAST_DURATION * 2);
            return;
          }
          sessionsToExport = inspected.sessions;
        } catch (error) {
          const detail = error?.message ? ` (${error.message})` : '';
          showToast(`${CONSTANTS.MESSAGES.EXPORT_FAILED}${detail}`);
          return;
        }

        if (sessionsToExport.length === 0) { showToast(CONSTANTS.MESSAGES.NO_SESSIONS_TO_EXPORT); return; }
        const dataStr = JSON.stringify(sessionsToExport);
        const blob = new Blob([dataStr], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const now = new Date();
        const year = now.getFullYear().toString().slice(-2);
        const month = (now.getMonth() + 1).toString().padStart(2, '0');
        const day = now.getDate().toString().padStart(2, '0');
        const filename = `${year}${month}${day}_LunaTools_Session_Manager_Backup.json`;
        
        try {
          await downloadAndWaitForCompletion({ url, filename });
          showToast(CONSTANTS.MESSAGES.EXPORT_SUCCESS);
        } catch (error) {
          const detail = error?.message ? ` (${error.message})` : '';
          showToast(`${CONSTANTS.MESSAGES.EXPORT_FAILED}${detail}`);
        } finally {
          URL.revokeObjectURL(url);
        }
      };

      const normalizeImportedSessions = (imported) => {
        if (!Array.isArray(imported)) throw new Error('Invalid format');
        if (imported.length > CONSTANTS.LIMITS.MAX_IMPORT_SESSIONS) {
          throw new Error(CONSTANTS.MESSAGES.IMPORT_TOO_MANY_SESSIONS(CONSTANTS.LIMITS.MAX_IMPORT_SESSIONS));
        }

        const valid = [];
        const urlCache = createSessionUrlCache();
        let totalTabCount = 0;
        for (const session of imported) {
          if (!isRecord(session)) throw new Error('Invalid format');
          const sessionName = typeof session.name === 'string' ? session.name.trim() : '';
          if (!isValidSessionId(session.id) ||
              !sessionName ||
              sessionName.length > CONSTANTS.UI.SESSION_NAME_MAX_LENGTH ||
              (hasOwn(session, 'isPinned') && typeof session.isPinned !== 'boolean') ||
              !Array.isArray(session.tabs) ||
              session.tabs.length === 0) {
            throw new Error('Invalid format');
          }
          if (session.tabs.length > CONSTANTS.LIMITS.MAX_TABS_PER_IMPORTED_SESSION) {
            throw new Error(CONSTANTS.MESSAGES.IMPORT_TOO_MANY_TABS_IN_SESSION(CONSTANTS.LIMITS.MAX_TABS_PER_IMPORTED_SESSION));
          }

          const tabs = new Array(session.tabs.length);
          // Stop at the first invalid record rather than normalizing and
          // allocating every later tab only to reject the entire import.
          for (let index = 0; index < session.tabs.length; index++) {
            const tab = normalizeSessionTab(session.tabs[index], urlCache);
            if (!tab) throw new Error('Invalid format');
            tabs[index] = tab;
          }
          const windowCount = inspectSessionWindows(tabs);
          if (windowCount < 0) throw new Error('Invalid format');
          if (windowCount > CONSTANTS.LIMITS.MAX_RESTORE_WINDOWS) {
            throw new Error(CONSTANTS.MESSAGES.IMPORT_TOO_MANY_WINDOWS_IN_SESSION(CONSTANTS.LIMITS.MAX_RESTORE_WINDOWS));
          }
          totalTabCount += tabs.length;
          if (totalTabCount > CONSTANTS.LIMITS.MAX_IMPORT_TOTAL_TABS) {
            throw new Error(CONSTANTS.MESSAGES.IMPORT_TOO_MANY_TOTAL_TABS(CONSTANTS.LIMITS.MAX_IMPORT_TOTAL_TABS));
          }

          valid.push({
            id: session.id,
            name: sessionName,
            tabs,
            isPinned: hasOwn(session, 'isPinned') ? session.isPinned : false
          });
        }

        return valid;
      };

      const handleImport = () => {
        const file = importFileInput.files[0];
        if (!file) return;
        if (file.size > CONSTANTS.LIMITS.MAX_IMPORT_FILE_SIZE_BYTES) {
          showToast(CONSTANTS.MESSAGES.IMPORT_FILE_TOO_LARGE);
          importFileInput.value = '';
          return;
        }

        const reader = new FileReader();
        reader.onerror = () => {
          showToast(CONSTANTS.MESSAGES.IMPORT_FILE_READ_ERROR);
          importFileInput.value = '';
        };
        reader.onload = async (e) => {
          try {
            const imported = JSON.parse(e.target.result);
            const valid = normalizeImportedSessions(imported);

            if (valid.length === 0) throw new Error(CONSTANTS.MESSAGES.IMPORT_NO_VALID_SESSIONS);

            const result = await mutateAndPersistSessions((sessions) => {
              // Build indexes once for this additive batch. Repeatedly scanning
              // all sessions for every numeric suffix grows cubically when a
              // file contains many sessions with the same name.
              const usedIds = new Set();
              const usedNames = new Set();
              for (const session of sessions) {
                usedIds.add(String(session.id));
                usedNames.add(session.name);
              }
              const nextSuffixByBase = new Map();
              for (const importedSession of valid) {
                // Normalization already built private tab and group objects.
                // Only the top-level ID and name can change during this merge.
                const sessionToImport = { ...importedSession };
                if (usedIds.has(String(sessionToImport.id))) {
                  sessionToImport.id = generateUniqueSessionId(sessions, usedIds);
                }
                sessionToImport.name = generateUniqueSessionName(sessionToImport.name, sessions, {
                  usedNames,
                  nextSuffixByBase
                });
                usedIds.add(String(sessionToImport.id));
                usedNames.add(sessionToImport.name);
                sessions.push(sessionToImport);
              }
              return { importedCount: valid.length };
            });

            showToast(CONSTANTS.MESSAGES.createImportSuccessMessage(result.importedCount));
          } catch (error) {
            const message = String(error?.message || '');
            showToast(
              message.startsWith('저장 공간') || message.startsWith('저장 제한 초과') || message.startsWith('가져오기 제한 초과') || message === SESSION_RESTORE_UNRESOLVED_MESSAGE || message === CONSTANTS.MESSAGES.IMPORT_NO_VALID_SESSIONS
                ? `❌ ${message}`
                : CONSTANTS.MESSAGES.IMPORT_INVALID_FORMAT
            );
          } finally {
            importFileInput.value = '';
          }
        };
        reader.readAsText(file);
      };

      const handleSessionAction = async (e) => {
        const btn = e.target.closest('.beos-icon-button');
        if (!btn || btn.disabled) return;
        const sessionItem = btn.closest('.session-item');
        if (!sessionItem) return;
        const sessionId = String(sessionItem.dataset.sessionId);
        if (activeSessionActions.has(sessionId)) return;
        const allActionButtons = sessionItem.querySelectorAll('.beos-icon-button');
        // Claim the ID before any await; a replacement DOM row cannot start
        // another action on the same session while the first is in flight.
        activeSessionActions.add(sessionId);
        try {
          await withLoadingState(allActionButtons, async () => {
            switch (btn.dataset.action) {
              case CONSTANTS.ACTIONS.RESTORE:
              case CONSTANTS.ACTIONS.COPY: {
                // Capture the selected record before waiting for a full restore.
                // A matching ID is not enough if the backup replaced its contents.
                const selectedSession = findSessionById(sessionId);
                try {
                  const committedSession = await runWithLocalDataStorageLock(async () => {
                    await assertSessionRestoreSettled();
                    const stored = await storage.get(CONSTANTS.STORAGE_KEYS.SESSIONS, []);
                    const current = findStoredSession(stored, sessionId);
                    if (!selectedSession || !current || JSON.stringify(current) !== JSON.stringify(selectedSession)) {
                      throw new Error('세션이 변경되었습니다. 현재 목록을 확인한 뒤 다시 시도해주세요.');
                    }
                    return current;
                  }, { requireLock: true });
                  if (btn.dataset.action === CONSTANTS.ACTIONS.RESTORE) await handleRestoreSession(committedSession);
                  else await handleCopySessionUrls(committedSession);
                } catch (error) {
                  showToast(`❌ ${error.message}`);
                }
                break;
              }
              case CONSTANTS.ACTIONS.UPDATE: await handleUpdateSession(sessionId); break;
              case CONSTANTS.ACTIONS.RENAME: await handleRenameSession(sessionId); break;
              case CONSTANTS.ACTIONS.PIN: await handlePinSession(sessionId); break;
              case CONSTANTS.ACTIONS.DELETE: await handleDeleteSession(sessionId); break;
            }
          });
        } finally {
          activeSessionActions.delete(sessionId);
          // The original row may have been replaced or filtered out. Restore
          // the current row only, without a full render or losing its details.
          for (const item of sessionListEl.querySelectorAll('.session-item')) {
            if (item.dataset.sessionId !== sessionId) continue;
            item.querySelectorAll('.beos-icon-button').forEach(button => { button.disabled = false; });
          }
        }
      };

      const cleanup = () => {
        if (toastTimeout) clearTimeout(toastTimeout);
        if (toastCleanupTimer) clearTimeout(toastCleanupTimer);
        toastEl.classList.remove('show');
        toastEl.replaceChildren();
        if (inputDebounce) clearTimeout(inputDebounce);
      };

      const initialize = async () => {
        sessionInput.maxLength = CONSTANTS.UI.SESSION_NAME_MAX_LENGTH;

        await refreshCommittedSessions();
        
        saveCurrentWindowBtn.addEventListener('click', () => {
          withLoadingState(saveCurrentWindowBtn, () => handleSaveSession(CONSTANTS.SAVE_SCOPES.CURRENT_WINDOW));
        });

        const saveAllWindowsAction = () => {
            withLoadingState(saveAllWindowsBtn, () => handleSaveSession(CONSTANTS.SAVE_SCOPES.ALL_WINDOWS));
        };
        saveAllWindowsBtn.addEventListener('click', saveAllWindowsAction);

        sessionInput.addEventListener('keydown', (e) => {
          if (
            e.key === 'Enter' &&
            !e.isComposing &&
            e.keyCode !== 229 &&
            !e.repeat &&
            !e.ctrlKey &&
            !e.altKey &&
            !e.metaKey &&
            !e.shiftKey
          ) {
            e.preventDefault();
            saveAllWindowsBtn.click();
          }
        });
        
        sessionInput.addEventListener('input', () => {
          clearTimeout(inputDebounce);
          inputDebounce = setTimeout(renderSessions, CONSTANTS.UI.SEARCH_DEBOUNCE_TIME);
        });
        
        exportBtn.addEventListener('click', (e) => { e.preventDefault(); handleExport(); });
        importBtn.addEventListener('click', (e) => { e.preventDefault(); importFileInput.click(); });
        importFileInput.addEventListener('change', handleImport);
        saveAndCloseBtn.addEventListener('click', (e) => {
            e.preventDefault();
            const menuItems = pane.querySelectorAll('.dropdown-content a');
            withLoadingState(menuItems, handleSaveAndCloseAll);
        });
        
        sessionListEl.addEventListener('click', handleSessionAction);
        
        window.addEventListener('pagehide', cleanup);
      };

      initialize().catch((error) => {
        console.error('LunaTools Session Manager initialization failed:', error);
        showToast('❌ 세션 관리자 초기화에 실패했습니다. 패널을 다시 열어주세요.', CONSTANTS.UI.TOAST_DURATION * 2);
      });
    });

    // Initialize both apps within their respective panes
    initializeApp(lunaToolsApp, 'multi-url-opener-pane');
    initializeApp(tabHaikuApp, 'session-manager-pane');
});
