const NEW_TAB_URL = "chrome://newtab/";
const PERFORM_GESTURE_ACTION = 'perform-gesture';
const FETCH_EXCHANGE_RATE_ACTION = "fetchLunaToolsExchangeRate";
const REFRESH_EXCHANGE_RATE_TABLE_ACTION = "refreshLunaToolsExchangeRateTable";
const API_TIMEOUT_MS_EXCHANGE_RATE = 7000;
const EXCHANGE_RATE_STORAGE_KEY = "lunaToolsExchangeRateTableV1";
const EXCHANGE_RATE_FAILURE_KEY = "lunaToolsExchangeRateRefreshFailure";
const EXCHANGE_RATE_SCHEMA_VERSION = 1;
const EXCHANGE_RATE_BASE_CURRENCY = "EUR";
const EXCHANGE_RATE_SOURCE = 'Frankfurter v2 (ECB)';
const EXCHANGE_RATE_CACHE_DURATION_MS = 24 * 60 * 60 * 1000;
const EXCHANGE_RATE_STALE_RETRY_INTERVAL_MS = 15 * 60 * 1000;
const EXCHANGE_RATE_PUBLICATION_TIME_ZONE = 'Europe/Berlin';
// ECB/Frankfurter v2는 유럽 현지 시각 약 16:00에 갱신됩니다. 전파 지연을 고려해 30분의 유예를 둡니다.
const EXCHANGE_RATE_PUBLICATION_CUTOFF_MINUTES = (16 * 60) + 30;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const EXCHANGE_RATE_API_URL = `https://api.frankfurter.dev/v2/rates?base=${EXCHANGE_RATE_BASE_CURRENCY}&providers=ECB`;
const FIXED_EURO_CONVERSION_RATES = Object.freeze({
  // 불가리아는 2026-01-01부터 EUR을 도입했으며 공식 고정 환산율은 EUR 1 = BGN 1.95583입니다.
  BGN: 1.95583
});
const REQUIRED_EXCHANGE_RATE_CODES = Object.freeze([
  'USD', 'EUR', 'JPY', 'GBP', 'AUD', 'CAD', 'CHF', 'CNY', 'HKD', 'NZD',
  'SEK', 'KRW', 'SGD', 'NOK', 'MXN', 'INR', 'ZAR', 'TRY', 'BRL', 'DKK',
  'PLN', 'THB', 'IDR', 'HUF', 'CZK', 'ILS', 'PHP', 'MYR', 'RON', 'BGN',
  'ISK'
]);
const CONTEXT_MENU_ID_MERGE_TABS = "lunaToolsMergeTabsContextMenu";
const BADGE_ALERT_THRESHOLD = 100;
const CURRENCY_CODE_REGEX = /^[A-Z]{3}$/;
const MAX_OPEN_TABS_PER_MESSAGE = 100;
const MAX_OPEN_TABS_REQUEST_URLS = 1000;
const MAX_OPEN_TAB_URL_LENGTH = 2048;
// A full selection of 100 individually valid URLs must fit in one message.
const MAX_OPEN_TABS_REQUEST_PAYLOAD_CHARS = MAX_OPEN_TABS_PER_MESSAGE * MAX_OPEN_TAB_URL_LENGTH;
const SAFE_WEB_PROTOCOLS = new Set(['http:', 'https:']);
const URL_CONTROL_CHARACTER_REGEX = /[\u0000-\u001F\u007F]/u;
const HOSTNAME_REGEX = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const IPV4_HOSTNAME_REGEX = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6_HOSTNAME_REGEX = /^\[[0-9a-f:.]+\]$/i;
const RECONCILE_TAB_REFERENCES_ACTION = 'reconcileTabReferences';
const DUPLICATE_TAB_REMOVED_ACTION = 'duplicateTabRemoved';
const MAX_RECONCILE_TAB_REFERENCES = 300;
const TAB_CLOSE_RESPONSE_TIMEOUT_MS = 10000;

let exchangeRateRefreshPromise = null;
let lastExchangeRateRefreshFailure;
let unsavedExchangeRateTable = null;
let tabCountBadgeUpdatePromise = null;
let tabCountBadgeUpdateRequested = false;
let lastBadgeCount = null;
const BADGE_SNAPSHOT_MAX_AGE_MS = 30000;
let badgeTabIds = null;
let badgeSnapshotAt = 0;
let badgeChangesDuringQuery = null;
let tabMuteCommandQueue = Promise.resolve();
let tabLayoutCommandQueue = Promise.resolve();

function normalizeCurrencyCode(value) {
  return String(value || '').trim().toUpperCase();
}

function isValidOpenTabHostname(hostname) {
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
}

function normalizeOpenTabUrl(rawUrl, requestState = null) {
  if (typeof rawUrl !== 'string') return null;

  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_OPEN_TAB_URL_LENGTH || URL_CONTROL_CHARACTER_REGEX.test(trimmed)) return null;
  // Relative paths and protocol-relative URLs must not be reinterpreted as external domains.
  if (/^[\\/]/.test(trimmed)) return null;

  const hasHttpScheme = /^https?:\/\//i.test(trimmed);
  const protocolMatch = !hasHttpScheme && trimmed.match(/^([a-z][a-z0-9+.-]*):/i);

  // Bare host:port values such as example.com:8443 are valid user input.
  // Other explicit non-web schemes (javascript:, data:, chrome:, file:, ...) must never be opened here.
  if (protocolMatch) {
    const candidateScheme = protocolMatch[1].toLowerCase();
    const valueAfterColon = trimmed.slice(protocolMatch[0].length);
    const looksLikeBareHostWithPort =
      (candidateScheme.includes('.') || candidateScheme === 'localhost') && /^\d+(?:[/?#]|$)/.test(valueAfterColon);
    if (!looksLikeBareHostWithPort) return null;
  }

  const candidate = hasHttpScheme ? trimmed : `https://${trimmed}`;

  try {
    const parsed = new URL(candidate);
    if (!SAFE_WEB_PROTOCOLS.has(parsed.protocol)) return null;
    const hostname = parsed.hostname;
    if (hostname !== requestState?.validHost) {
      if (!isValidOpenTabHostname(hostname)) return null;
      if (requestState) requestState.validHost = hostname;
    }
    const href = parsed.href;
    if (href.length > MAX_OPEN_TAB_URL_LENGTH) return null;
    // Avoid misleading URLs such as https://trusted.example@evil.example/.
    if (parsed.username || parsed.password) return null;
    return href;
  } catch (_) {
    return null;
  }
}

function normalizeOpenTabsRequestUrls(rawUrls) {
  const urls = [];
  const seenUrls = new Set();
  const stats = { invalid: 0, duplicate: 0, overLimit: 0 };

  if (!Array.isArray(rawUrls)) {
    return {
      urls,
      invalid: 1,
      duplicate: 0,
      overLimit: 0,
      skipped: 1,
      requested: 0,
      requestLimit: MAX_OPEN_TABS_REQUEST_URLS,
      payloadCharLimit: MAX_OPEN_TABS_REQUEST_PAYLOAD_CHARS
    };
  }

  const requested = rawUrls.length;
  const inputCount = Math.min(requested, MAX_OPEN_TABS_REQUEST_URLS);
  stats.overLimit += Math.max(0, requested - inputCount);

  let payloadChars = 0;
  // The normal drag/URL opener already deduplicates its input. Enable a
  // bounded per-request cache only if a small sample actually repeats.
  const requestState = { validHost: null };
  let normalizeRequestUrl = normalizeOpenTabUrl;
  if (inputCount >= 8) {
    const sample = rawUrls.slice(0, Math.min(inputCount, 32));
    if (new Set(sample).size < sample.length) {
      let cache = new Map();
      let misses = 0;
      normalizeRequestUrl = (raw, state) => {
        if (!cache || typeof raw !== 'string') return normalizeOpenTabUrl(raw, state);
        const cached = cache.get(raw);
        if (cached !== undefined) {
          misses = 0;
          return cached;
        }
        const normalized = normalizeOpenTabUrl(raw, state);
        if (++misses >= 32) cache = null;
        else if (cache.size < 128) cache.set(raw, normalized);
        return normalized;
      };
    }
  }
  for (let index = 0; index < inputCount; index += 1) {
    const rawUrl = rawUrls[index];
    const rawLength = typeof rawUrl === 'string' ? rawUrl.length : 0;
    if (payloadChars + rawLength > MAX_OPEN_TABS_REQUEST_PAYLOAD_CHARS) {
      stats.overLimit += 1;
      continue;
    }
    payloadChars += rawLength;

    const normalizedUrl = normalizeRequestUrl(rawUrl, requestState);
    if (!normalizedUrl) {
      stats.invalid += 1;
      continue;
    }

    if (seenUrls.has(normalizedUrl)) {
      stats.duplicate += 1;
      continue;
    }

    if (urls.length >= MAX_OPEN_TABS_PER_MESSAGE) {
      stats.overLimit += 1;
      continue;
    }

    seenUrls.add(normalizedUrl);
    urls.push(normalizedUrl);
  }

  return {
    urls,
    invalid: stats.invalid,
    duplicate: stats.duplicate,
    overLimit: stats.overLimit,
    skipped: stats.invalid + stats.duplicate + stats.overLimit,
    requested,
    requestLimit: MAX_OPEN_TABS_REQUEST_URLS,
    payloadCharLimit: MAX_OPEN_TABS_REQUEST_PAYLOAD_CHARS
  };
}

// Accept decimal API and legacy storage values without coercing booleans
// or singleton arrays into seemingly valid exchange rates.
function parseRateNumber(value) {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string' ||
      !/^[+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return NaN;
  return Number(value);
}

function isPositiveFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isValidExchangeRateDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  // Reject impossible calendar dates and implausibly future provider/cache
  // dates. Allow one UTC day of clock/date-boundary skew so an invalid future
  // cache cannot prevent all subsequent valid refreshes indefinitely.
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date &&
    date <= new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function normalizeFrankfurterV2RatesResponse(candidate) {
  if (!Array.isArray(candidate) || candidate.length === 0 || candidate.length > 500) {
    return null;
  }

  const rates = {};
  const rateDates = {};

  for (const row of candidate) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;

    const base = normalizeCurrencyCode(row.base);
    const quote = normalizeCurrencyCode(row.quote);
    const date = typeof row.date === 'string' ? row.date.trim() : '';
    const rate = parseRateNumber(row.rate);

    if (
      base !== EXCHANGE_RATE_BASE_CURRENCY ||
      !CURRENCY_CODE_REGEX.test(quote) ||
      !isValidExchangeRateDate(date) ||
      !isPositiveFiniteNumber(rate) ||
      (quote === EXCHANGE_RATE_BASE_CURRENCY && rate !== 1) ||
      Object.prototype.hasOwnProperty.call(rates, quote)
    ) {
      return null;
    }

    rates[quote] = rate;
    rateDates[quote] = date;
  }

  // 고정 환산율로 보완하는 통화와 기준 통화를 제외한 필수 통화가 모두
  // ECB 응답에 있어야 합니다. 서로 다른 기준일이 섞였다면 가장 오래된
  // 기준일을 표 전체의 날짜로 사용해 오래된 값을 최신으로 표시하지 않습니다.
  const requiredApiCodes = REQUIRED_EXCHANGE_RATE_CODES.filter(code =>
    code !== EXCHANGE_RATE_BASE_CURRENCY &&
    !Object.prototype.hasOwnProperty.call(FIXED_EURO_CONVERSION_RATES, code)
  );
  if (!requiredApiCodes.every(code => isPositiveFiniteNumber(rates[code]) && rateDates[code])) {
    return null;
  }

  const date = requiredApiCodes.reduce((oldestDate, code) =>
    !oldestDate || rateDates[code] < oldestDate ? rateDates[code] : oldestDate
  , '');

  return {
    base: EXCHANGE_RATE_BASE_CURRENCY,
    date,
    rates
  };
}

function formatUtcDate(date) {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

let exchangeRatePublicationFormatter = null;
function getZonedDateTimeParts(now = Date.now(), timeZone = EXCHANGE_RATE_PUBLICATION_TIME_ZONE) {
  const formatter = (timeZone === EXCHANGE_RATE_PUBLICATION_TIME_ZONE && exchangeRatePublicationFormatter) || new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  });
  if (timeZone === EXCHANGE_RATE_PUBLICATION_TIME_ZONE) exchangeRatePublicationFormatter = formatter;
  const parts = {};
  for (const part of formatter.formatToParts(new Date(now))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }

  if (![parts.year, parts.month, parts.day, parts.hour, parts.minute].every(Number.isFinite)) {
    throw new Error('Could not determine exchange-rate publication time.');
  }
  return parts;
}

// Meeus/Jones/Butcher 알고리즘: TARGET 휴무일인 성금요일·부활절 월요일 계산에 사용합니다.
function getGregorianEasterSundayUtc(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
}

function isTargetBusinessDayUtc(date) {
  const dayOfWeek = date.getUTCDay();
  if (dayOfWeek === 0 || dayOfWeek === 6) return false;

  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const isFixedTargetClosingDay =
    (month === 1 && day === 1) ||
    (month === 5 && day === 1) ||
    (month === 12 && (day === 25 || day === 26));
  if (isFixedTargetClosingDay) return false;

  // Gregorian Easter is March 22–April 25, so Good Friday and Easter
  // Monday can only fall in March or April. Skip calendar work otherwise.
  if (month !== 3 && month !== 4) return true;
  const easterSunday = getGregorianEasterSundayUtc(date.getUTCFullYear());
  const daysFromEaster = Math.round((date.getTime() - easterSunday.getTime()) / ONE_DAY_MS);
  return daysFromEaster !== -2 && daysFromEaster !== 1;
}

let latestExchangeRateDateMemo;
function getExpectedLatestExchangeRateDate(now = Date.now()) {
  // Modern Europe/Berlin offsets and publication cutoffs are minute-aligned.
  // Reuse only the exact UTC minute (including across clock changes); keep the
  // original exact-timestamp path for historical or unusual inputs.
  const utcMinute = typeof now === 'number' && Number.isFinite(now) && now >= 0 &&
    now <= 8640000000000000 ? Math.floor(now / 60000) : null;
  const memo = latestExchangeRateDateMemo;
  if (memo && Number.isFinite(now) && (memo.at === now ||
      (utcMinute !== null && memo.utcMinute === utcMinute))) return memo.result;
  const parts = getZonedDateTimeParts(now);
  const minutesSinceMidnight = (parts.hour * 60) + parts.minute;
  const beforeCutoff = minutesSinceMidnight < EXCHANGE_RATE_PUBLICATION_CUTOFF_MINUTES;
  if (memo && memo.year === parts.year && memo.month === parts.month &&
      memo.day === parts.day && memo.beforeCutoff === beforeCutoff) {
    memo.at = now;
    memo.utcMinute = utcMinute;
    return memo.result;
  }
  const candidate = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));

  // 당일 게시 시각 전에는 직전 TARGET 영업일의 고시 환율이 최신입니다.
  if (beforeCutoff) {
    candidate.setUTCDate(candidate.getUTCDate() - 1);
  }
  while (!isTargetBusinessDayUtc(candidate)) {
    candidate.setUTCDate(candidate.getUTCDate() - 1);
  }
  const result = formatUtcDate(candidate);
  latestExchangeRateDateMemo = { at: now, utcMinute, year: parts.year, month: parts.month, day: parts.day, beforeCutoff, result };
  return result;
}

function isExchangeRateDataCurrent(table, now = Date.now()) {
  if (!table || typeof table.date !== 'string') return false;
  return table.date >= getExpectedLatestExchangeRateDate(now);
}

function wasExchangeRateTableCheckedRecently(table, now = Date.now()) {
  if (!table || !Number.isFinite(table.timestamp)) return false;
  // 시스템 시계를 뒤로 돌리거나 다른 장치에서 미래의 타임스탬프가 저장되면
  // 해당 데이터를 방금 확인한 것으로 오인해서 환율 갱신을 장기간 억제할 수 있습니다.
  const age = now - table.timestamp;
  return age >= 0 && age < EXCHANGE_RATE_STALE_RETRY_INTERVAL_MS;
}

async function didExchangeRateRefreshFailRecently() {
  if (lastExchangeRateRefreshFailure === undefined) {
    let storedFailure = null;
    try {
      const stored = await chrome.storage.session.get(EXCHANGE_RATE_FAILURE_KEY);
      storedFailure = Number.isFinite(stored[EXCHANGE_RATE_FAILURE_KEY]) ? stored[EXCHANGE_RATE_FAILURE_KEY] : null;
    } catch (_) {
      // Keep retry protection in this worker if session storage is unavailable.
    }
    if (lastExchangeRateRefreshFailure === undefined) lastExchangeRateRefreshFailure = storedFailure;
  }
  if (lastExchangeRateRefreshFailure === null) return false;
  const age = Date.now() - lastExchangeRateRefreshFailure;
  return age >= 0 && age < EXCHANGE_RATE_STALE_RETRY_INTERVAL_MS;
}

async function rememberExchangeRateRefreshOutcome(failure) {
  if (lastExchangeRateRefreshFailure === failure) return;
  lastExchangeRateRefreshFailure = failure;
  try {
    // Session storage survives waking a new MV3 worker and expires on browser restart.
    if (failure === null) {
      await chrome.storage.session.remove(EXCHANGE_RATE_FAILURE_KEY);
    } else {
      await chrome.storage.session.set({ [EXCHANGE_RATE_FAILURE_KEY]: failure });
    }
  } catch (_) {
    // The rate data and memory backoff remain usable.
  }
}

function normalizeExchangeRateTable(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;

  const base = normalizeCurrencyCode(candidate.base);
  const date = typeof candidate.date === 'string' ? candidate.date.trim() : '';
  const timestamp = parseRateNumber(candidate.timestamp);

  if (base !== EXCHANGE_RATE_BASE_CURRENCY || !isValidExchangeRateDate(date)) {
    return null;
  }
  if (
    !Number.isFinite(timestamp) ||
    timestamp <= 0 ||
    !candidate.rates ||
    typeof candidate.rates !== 'object' ||
    Array.isArray(candidate.rates)
  ) {
    return null;
  }

  const rates = { [EXCHANGE_RATE_BASE_CURRENCY]: 1 };
  for (const [rawCode, rawRate] of Object.entries(candidate.rates)) {
    const code = normalizeCurrencyCode(rawCode);
    const rate = parseRateNumber(rawRate);
    // EUR is the table base, so an imported/corrupt EUR entry cannot
    // override its identity rate and distort every EUR cross-rate.
    if (code !== EXCHANGE_RATE_BASE_CURRENCY && CURRENCY_CODE_REGEX.test(code) && Number.isFinite(rate) && rate > 0) {
      rates[code] = rate;
    }
  }

  Object.assign(rates, FIXED_EURO_CONVERSION_RATES);
  if (!REQUIRED_EXCHANGE_RATE_CODES.every(code => isPositiveFiniteNumber(rates[code]))) return null;

  return {
    schemaVersion: EXCHANGE_RATE_SCHEMA_VERSION,
    base: EXCHANGE_RATE_BASE_CURRENCY,
    date,
    rates,
    timestamp,
    source: EXCHANGE_RATE_SOURCE
  };
}

function isExchangeRateTableFresh(table, now = Date.now()) {
  if (!table || !Number.isFinite(table.timestamp)) return false;
  // 음수 경과시간은 유효한 캐시 사용기간이 아닙니다. 시계 변경 시 재검증합니다.
  const age = now - table.timestamp;
  return age >= 0 && age < EXCHANGE_RATE_CACHE_DURATION_MS && isExchangeRateDataCurrent(table, now);
}

// Both storage and fetch paths validate the complete table before returning
// it. The caller has already normalized the codes and handled equal pairs.
function calculateNormalizedExchangeRate(normalizedTable, from, to) {
  // A clock rollback can invalidate a previously accepted date while awaiting I/O.
  if (!normalizedTable || !isValidExchangeRateDate(normalizedTable.date)) {
    throw new Error('API response error: Invalid exchange-rate table.');
  }
  const fromRate = normalizedTable.rates[from];
  const toRate = normalizedTable.rates[to];
  if (!isPositiveFiniteNumber(fromRate)) {
    throw new Error(`API response error: Could not find rate for ${from}`);
  }
  if (!isPositiveFiniteNumber(toRate)) {
    throw new Error(`API response error: Could not find rate for ${to}`);
  }

  const crossRate = toRate / fromRate;
  if (!isPositiveFiniteNumber(crossRate)) {
    throw new Error(`API response error: Could not calculate ${from}/${to}`);
  }
  return crossRate;
}

async function getStoredExchangeRateTable() {
  try {
    const stored = await chrome.storage.local.get([EXCHANGE_RATE_STORAGE_KEY]);
    const table = normalizeExchangeRateTable(stored[EXCHANGE_RATE_STORAGE_KEY]);
    if (unsavedExchangeRateTable && (!table || unsavedExchangeRateTable.date > table.date ||
        (unsavedExchangeRateTable.date === table.date && unsavedExchangeRateTable.timestamp > table.timestamp))) {
      return unsavedExchangeRateTable;
    }
    return table;
  } catch (error) {
    console.warn('LunaTools: 환율 캐시를 읽지 못했습니다.', error);
    return unsavedExchangeRateTable;
  }
}

async function getLegacyExchangeRate(from, to) {
  const key = `rate_${from}_${to}`;
  try {
    const stored = await chrome.storage.local.get(key);
    const cached = stored[key];
    const rate = parseRateNumber(cached?.rate);
    const timestamp = parseRateNumber(cached?.timestamp);
    const date = typeof cached?.date === 'string' ? cached.date.trim() : '';
    if (isPositiveFiniteNumber(rate) && isPositiveFiniteNumber(timestamp) &&
        timestamp <= Date.now() && isValidExchangeRateDate(date)) {
      return { rate, date, timestamp, stale: true, refreshing: false };
    }
  } catch (error) {
    console.warn('LunaTools: 이전 버전의 환율 캐시를 읽지 못했습니다.', error);
  }
  return null;
}

function normalizeExchangeRateError(error) {
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
    return new Error('Request timed out.');
  }

  const message = error?.message || String(error || 'Unknown error');
  if (
    message.startsWith('Network error') ||
    message.startsWith('API response error') ||
    message.startsWith('API processing error') ||
    message === 'Request timed out.' ||
    message === 'Invalid currency code.'
  ) {
    return new Error(message);
  }
  return new Error(`API processing error: ${message}`);
}

async function fetchAndStoreExchangeRateTable() {
  if (exchangeRateRefreshPromise) return exchangeRateRefreshPromise;

  exchangeRateRefreshPromise = (async () => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), API_TIMEOUT_MS_EXCHANGE_RATE);

    try {
      const response = await fetch(EXCHANGE_RATE_API_URL, {
        signal: controller.signal,
        cache: 'no-store'
      });
      if (!response.ok) {
        throw new Error(`Network error (status: ${response.status})`);
      }

      let data;
      try {
        data = await response.json();
      } catch (error) {
        throw new Error(`API processing error: ${error?.message || 'Invalid JSON response.'}`);
      }

      const apiTable = normalizeFrankfurterV2RatesResponse(data);
      if (!apiTable) {
        throw new Error('API response error: Invalid or incomplete Frankfurter v2 exchange-rate table.');
      }

      const table = normalizeExchangeRateTable({
        schemaVersion: EXCHANGE_RATE_SCHEMA_VERSION,
        ...apiTable,
        timestamp: Date.now(),
        source: EXCHANGE_RATE_SOURCE
      });

      if (!table) {
        throw new Error('API response error: Invalid or incomplete exchange-rate table.');
      }
      await rememberExchangeRateRefreshOutcome(null);

      // A valid response can still be older than the table already saved
      // (e.g. provider lag or a temporary upstream rollback). Never replace
      // a newer reference date with an older one, even on a forced refresh.
      const previousTable = await getStoredExchangeRateTable();
      if (previousTable && previousTable.date > table.date) {
        return previousTable;
      }

      // The cache is optional. A full storage area must not discard a valid quote.
      try {
        await chrome.storage.local.set({ [EXCHANGE_RATE_STORAGE_KEY]: table });
        unsavedExchangeRateTable = null;
      } catch (error) {
        unsavedExchangeRateTable = table;
        console.warn('LunaTools: 새 환율표를 현재 서비스 워커 메모리에 보관합니다.', error);
      }
      return table;
    } catch (error) {
      await rememberExchangeRateRefreshOutcome(Date.now());
      throw normalizeExchangeRateError(error);
    } finally {
      clearTimeout(timeoutId);
    }
  })().finally(() => {
    exchangeRateRefreshPromise = null;
  });

  return exchangeRateRefreshPromise;
}

async function refreshExchangeRateTableIfNeeded({ force = false } = {}) {
  const storedTable = await getStoredExchangeRateTable();
  if (!force && isExchangeRateTableFresh(storedTable)) {
    return storedTable;
  }
  if (!force && storedTable && await didExchangeRateRefreshFailRecently()) return storedTable;
  // 게시 직후 공급처 반영이 늦는 경우, 같은 오래된 기준일을 매번 재요청하지 않도록 잠시 대기합니다.
  if (
    !force &&
    storedTable &&
    !isExchangeRateDataCurrent(storedTable) &&
    wasExchangeRateTableCheckedRecently(storedTable)
  ) {
    return storedTable;
  }
  return fetchAndStoreExchangeRateTable();
}

async function getExchangeRateForResponse(fromCurrency, toCurrency, { forceRefresh = false } = {}) {
  const from = normalizeCurrencyCode(fromCurrency);
  const to = normalizeCurrencyCode(toCurrency);

  if (!CURRENCY_CODE_REGEX.test(from) || !CURRENCY_CODE_REGEX.test(to)) {
    throw new Error('Invalid currency code.');
  }
  if (from === to) {
    return {
      rate: 1,
      date: new Date().toISOString().split('T')[0],
      timestamp: Date.now(),
      stale: false,
      refreshing: false
    };
  }

  let table = await getStoredExchangeRateTable();
  const dataCurrent = !!table && isExchangeRateDataCurrent(table);
  const recentlyChecked = !!table && wasExchangeRateTableCheckedRecently(table);
  let stale = !!table && !isExchangeRateTableFresh(table);
  let refreshing = false;
  const waitingToRetry = !forceRefresh && (!table || stale) && await didExchangeRateRefreshFailRecently();
  if (!table && waitingToRetry) {
    const legacyRate = await getLegacyExchangeRate(from, to);
    if (legacyRate) return legacyRate;
  }

  // 기준일이 기대 최신일보다 뒤처졌다면 단순 백그라운드 갱신이 아니라 이번 변환에서 갱신을 기다립니다.
  // 단, 방금 확인했는데 공급처가 아직 갱신되지 않은 경우에는 15분 동안 재요청을 억제합니다.
  const shouldAwaitRefresh = forceRefresh || !table || (!dataCurrent && !recentlyChecked && !waitingToRetry);

  if (shouldAwaitRefresh) {
    try {
      table = await fetchAndStoreExchangeRateTable();
      stale = !isExchangeRateTableFresh(table);
    } catch (error) {
      if (!table) {
        const legacyRate = await getLegacyExchangeRate(from, to);
        if (legacyRate) return legacyRate;
        throw error;
      }
      stale = true;
    }
  } else if (stale) {
    if (dataCurrent && !waitingToRetry) {
      // 기준일은 최신이지만 장시간 재검증하지 않은 경우에만 기존 값을 즉시 반환하고 뒤에서 확인합니다.
      refreshing = true;
      void fetchAndStoreExchangeRateTable().catch((error) => {
        console.warn('LunaTools: 백그라운드 환율표 갱신 실패', error);
      });
    }
  }

  return {
    rate: calculateNormalizedExchangeRate(table, from, to),
    date: table.date,
    timestamp: table.timestamp,
    stale,
    refreshing,
    expectedDate: getExpectedLatestExchangeRateDate()
  };
}

function recordBadgeTabChange(tabId, exists) {
  if (!Number.isInteger(tabId) || tabId < 0) {
    // An incomplete event cannot be used to maintain an exact count.
    badgeTabIds = null;
    if (badgeChangesDuringQuery) badgeChangesDuringQuery.invalid = true;
    return;
  }
  if (badgeTabIds) {
    if (exists) badgeTabIds.add(tabId);
    else badgeTabIds.delete(tabId);
  }
  // Replay events overlapping the asynchronous initial/reconciliation query.
  // ID-based adds/deletes are idempotent even if the query already saw them.
  badgeChangesDuringQuery?.changes.set(tabId, exists);
}

async function readTabCountForBadge() {
  const now = Date.now();
  const age = now - badgeSnapshotAt;
  if (badgeTabIds && age >= 0 && age < BADGE_SNAPSHOT_MAX_AGE_MS) return badgeTabIds.size;

  const pending = { changes: new Map(), invalid: false };
  badgeChangesDuringQuery = pending;
  try {
    const tabs = await chrome.tabs.query({});
    if (pending.invalid) {
      badgeTabIds = null;
      return tabs.length;
    }
    const ids = new Set();
    for (const tab of tabs) {
      if (!Number.isInteger(tab.id) || tab.id < 0 || ids.has(tab.id)) {
        // Keep the original query count if an unusual Tab snapshot cannot
        // be represented exactly by an ID set. Re-read on the next update.
        badgeTabIds = null;
        return tabs.length;
      }
      ids.add(tab.id);
    }
    for (const [id, exists] of pending.changes) {
      if (exists) ids.add(id);
      else ids.delete(id);
    }
    badgeTabIds = ids;
    badgeSnapshotAt = Date.now();
    return ids.size;
  } finally {
    badgeChangesDuringQuery = null;
  }
}

async function performTabCountBadgeUpdate() {
  try {
    const tabCount = await readTabCountForBadge();
    if (tabCount === lastBadgeCount) return;
    const isAlertState = tabCount >= BADGE_ALERT_THRESHOLD;

    await chrome.action.setBadgeText({ text: String(tabCount) });
    // The badge palette changes only when crossing the alert threshold.
    if (lastBadgeCount === null || (lastBadgeCount >= BADGE_ALERT_THRESHOLD) !== isAlertState) {
      await chrome.action.setBadgeBackgroundColor({ color: isAlertState ? '#EB4D3D' : '#FFCB00' });
      if (typeof chrome.action.setBadgeTextColor === 'function') {
        await chrome.action.setBadgeTextColor({ color: isAlertState ? '#FFFFFF' : '#000000' });
      }
    }
    lastBadgeCount = tabCount;
  } catch (error) {
    lastBadgeCount = null;
    badgeTabIds = null;
    console.error("LunaTools: 탭 개수 배지 업데이트 중 오류 발생.", error);
    try {
      await chrome.action.setBadgeText({ text: '' });
    } catch (_) {
      // 배지 초기화 자체가 실패해도 확장 프로그램의 다른 기능은 계속 동작해야 합니다.
    }
  }
}

function updateTabCountBadge() {
  tabCountBadgeUpdateRequested = true;

  if (!tabCountBadgeUpdatePromise) {
    tabCountBadgeUpdatePromise = (async () => {
      do {
        // Coalesce every tab event received while the current query/write is
        // pending into one trailing refresh. This also guarantees that an
        // older asynchronous result can never overwrite the newest count.
        await new Promise(resolve => setTimeout(resolve, 100));
        tabCountBadgeUpdateRequested = false;
        await performTabCountBadgeUpdate();
      } while (tabCountBadgeUpdateRequested);
    })().finally(() => {
      tabCountBadgeUpdatePromise = null;
      if (tabCountBadgeUpdateRequested) {
        void updateTabCountBadge();
      }
    });
  }

  return tabCountBadgeUpdatePromise;
}

function ensureMergeTabsContextMenu() {
  try {
    chrome.contextMenus.remove(CONTEXT_MENU_ID_MERGE_TABS, () => {
      // remove()는 기존 메뉴가 없으면 lastError를 설정합니다. 정상적인 초기화 흐름이므로 무시합니다.
      void chrome.runtime.lastError;
      chrome.contextMenus.create({
        id: CONTEXT_MENU_ID_MERGE_TABS,
        title: "모든 탭을 하나의 창으로 합치기",
        contexts: ["action"]
      }, () => {
        if (chrome.runtime.lastError) {
          console.warn("LunaTools: 컨텍스트 메뉴 생성 실패", chrome.runtime.lastError.message);
        }
      });
    });
  } catch (error) {
    console.warn("LunaTools: 컨텍스트 메뉴 초기화 실패", error);
  }
}

function configureSidePanelBehavior() {
  try {
    if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
      void chrome.sidePanel
        .setPanelBehavior({ openPanelOnActionClick: true })
        .catch((error) => console.warn('LunaTools: 사이드 패널 동작 설정 실패', error));
    }
  } catch (error) {
    console.warn('LunaTools: 사이드 패널 동작 설정 실패', error);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  ensureMergeTabsContextMenu();
  configureSidePanelBehavior();
  badgeTabIds = null;
  void updateTabCountBadge();
});

if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    ensureMergeTabsContextMenu();
    configureSidePanelBehavior();
    badgeTabIds = null;
    void updateTabCountBadge();
  });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_ID_MERGE_TABS) return;

  void queueTabLayoutCommand(() => tabManager.mergeAllWindows(tab?.windowId))
    .catch(error => console.error('LunaTools: 컨텍스트 메뉴 명령 처리 실패', error));
});


function isTabAccessError(error) {
  const message = error?.message?.toLowerCase() || "";
  return message.includes("no tab with id") ||
         message.includes("invalid tab id") ||
         message.includes("cannot go back") ||
         message.includes("cannot go forward") ||
         message.includes("tab id not found");
}

function isWindowAccessError(error) {
  const message = error?.message?.toLowerCase() || "";
  return message.includes("no window with id") ||
         message.includes("invalid window id") ||
         message.includes("window not found");
}

async function createTabsForOpenRequest(urls, sender) {
  const preferredWindowId = Number.isInteger(sender?.tab?.windowId) ? sender.tab.windowId : null;
  let opened = 0;
  let failed = 0;

  for (const [index, url] of urls.entries()) {
    const createProperties = { url, active: false };
    if (preferredWindowId !== null) {
      createProperties.windowId = preferredWindowId;
    }

    try {
      await chrome.tabs.create(createProperties);
      opened += 1;
    } catch (error) {
      if (preferredWindowId !== null && isWindowAccessError(error)) {
        // Never move a source-window request into the last active window.
        // It may belong to another task or have a different incognito mode.
        failed += urls.length - index;
        console.warn('LunaTools: 원래 창이 없어 URL 일괄 열기를 중단했습니다.', error);
        break;
      } else {
        failed += 1;
        console.warn('LunaTools: URL 새 탭 열기 실패', error);
      }
    }
  }

  return { opened, failed };
}

async function handleGestureAction(gesture, tabId) {
  try {
    switch (gesture) {
      case 'U':
        await chrome.tabs.reload(tabId, { bypassCache: true });
        break;
      case 'D':
        await chrome.tabs.remove(tabId);
        break;
      case 'R':
        await chrome.tabs.goForward(tabId);
        break;
      case 'L':
        await chrome.tabs.goBack(tabId);
        break;
    }
  } catch (error) {
  }
}

function isSplitViewTab(tab) {
  return Number.isInteger(tab.splitViewId) && tab.splitViewId >= 0;
}

async function getMovableTab(id, sourceWindowId, expectedPinned) {
  const tab = await chrome.tabs.get(id);
  return tab.windowId === sourceWindowId && Boolean(tab.pinned) === expectedPinned &&
    !(tab.groupId >= 0) && !isSplitViewTab(tab) ? tab : null;
}

class TabManager {
  constructor() {
    this.urlCache = new Map();
    this.windowTabIds = new Map();
    this.reverseUrlLookup = new Map();
    this.duplicateOperationQueues = new Map();
    // A timed-out remove() is still a live Chrome request. Do not issue a
    // second close or choose its doomed tab as the next surviving tab.
    this.pendingDuplicateRemovals = new Map();
    this.tabCreationOrder = new Map();
    this.pendingDuplicateNavigation = new Map();
    this.pendingCacheReads = null;
    this.nextTabCreationOrder = 1;

    this.handleTabRemoved = this.handleTabRemoved.bind(this);
    this.handleTabUpdate = this.handleTabUpdate.bind(this);
  }

  _recordTabCreated(tabId) {
    if (typeof tabId !== 'number' || this.tabCreationOrder.has(tabId)) return;
    this.tabCreationOrder.set(tabId, this.nextTabCreationOrder++);
  }

  _forgetTabCreationOrder(tabId) {
    if (typeof tabId === 'number') {
      this.tabCreationOrder.delete(tabId);
      this.pendingDuplicateNavigation.delete(tabId);
    }
  }

  _transferTabCreationOrder(removedTabId, addedTabId) {
    if (typeof addedTabId !== 'number') return;

    const creationOrder = this.tabCreationOrder.get(removedTabId);
    this.tabCreationOrder.delete(removedTabId);
    const pendingNavigation = this.pendingDuplicateNavigation.get(removedTabId);
    this.pendingDuplicateNavigation.delete(removedTabId);
    if (pendingNavigation) this.pendingDuplicateNavigation.set(addedTabId, pendingNavigation);
    if (creationOrder !== undefined) {
      this.tabCreationOrder.set(addedTabId, creationOrder);
    }
  }

  _compareTabAge(tabA, tabB) {
    const orderA = this.tabCreationOrder.get(tabA.id) ?? 0;
    const orderB = this.tabCreationOrder.get(tabB.id) ?? 0;

    // 서비스 워커 시작 전에 이미 존재하던 탭(순서 0)은 새로 생성된 탭보다 오래된 것으로 취급합니다.
    if (orderA !== orderB) {
      if (orderA === 0) return -1;
      if (orderB === 0) return 1;
      return orderA - orderB;
    }

    const indexA = Number.isInteger(tabA.index) ? tabA.index : Number.MAX_SAFE_INTEGER;
    const indexB = Number.isInteger(tabB.index) ? tabB.index : Number.MAX_SAFE_INTEGER;
    if (indexA !== indexB) return indexA - indexB;

    return (tabA.id ?? Number.MAX_SAFE_INTEGER) - (tabB.id ?? Number.MAX_SAFE_INTEGER);
  }

  _isTabNotFoundError(error) {
    const message = String(error?.message || '').toLowerCase();
    return message.includes('no tab with id') ||
      message.includes('invalid tab id') || message.includes('tab id not found');
  }

  _isValidTabForProcessing(tab) {
    return tab?.id !== undefined && tab.windowId !== undefined;
  }

  _getTabUrlString(tab) {
    const url = tab?.url;
    const pendingUrl = tab?.pendingUrl;

    // pendingUrl은 아직 커밋되지 않은 실제 이동 대상이고, url은 마지막으로 커밋된 주소입니다.
    // 로딩 중 탭을 이동할 때 이전 주소를 중복으로 오인해 닫지 않도록 pendingUrl을 우선합니다.
    return pendingUrl || url || null;
  }

  _hasPendingTabNavigation(tab) {
    // pendingUrl은 요청한 주소일 뿐 최종 도착 주소가 아닙니다. 서버의
    // 리디렉션이나 로딩 실패가 끝나기 전에 이를 중복 삭제의 근거로 쓰면
    // 서로 다른 페이지가 될 탭이나 이미 열려 있던 페이지를 닫을 수 있습니다.
    return typeof tab?.pendingUrl === 'string' && tab.pendingUrl.length > 0;
  }

  _tryParseUrl(urlString) {
    if (!urlString || urlString === NEW_TAB_URL || !(urlString.startsWith('http:') || urlString.startsWith('https:'))) {
      return null;
    }
    try {
      return new URL(urlString);
    } catch (e) {
      return null;
    }
  }

  _addUrlToCache(tabId, parsedUrl, windowId) {
    if (!(parsedUrl instanceof URL) || typeof tabId !== 'number' || typeof windowId !== 'number') return;

    const previousCacheEntry = this.urlCache.get(tabId);
    if (previousCacheEntry?.url?.href && previousCacheEntry.url.href !== parsedUrl.href) {
      this._removeTabIdFromReverseLookup(tabId, previousCacheEntry.url.href);
    }

    // Keep a window index alongside the URL index; window-close events must
    // not scan every other open tab again for every removed tab.
    let entry = previousCacheEntry;
    if (entry && entry.windowId === windowId) {
      // A navigation in the same window changes only the URL index. The
      // old reverse key was removed above, before updating the shared record.
      entry.url = parsedUrl;
    } else {
      if (entry) this._removeTabIdFromWindowLookup(tabId, entry.windowId);
      let windowIds = this.windowTabIds.get(windowId);
      if (!windowIds) {
        windowIds = new Set();
        this.windowTabIds.set(windowId, windowIds);
      }
      windowIds.add(tabId);
      entry = { tabId, url: parsedUrl, windowId };
      this.urlCache.set(tabId, entry);
    }
    // Only URLs with multiple tabs need a separate ordered Map.
    const urlKey = parsedUrl.href;
    const bucket = this.reverseUrlLookup.get(urlKey);
    if (bucket instanceof Map) {
      bucket.set(tabId, entry);
    } else if (!bucket || bucket.tabId === tabId) {
      this.reverseUrlLookup.set(urlKey, entry);
    } else {
      const entries = new Map();
      entries.set(bucket.tabId, bucket);
      entries.set(tabId, entry);
      this.reverseUrlLookup.set(urlKey, entries);
    }
  }

  _urlEntries(bucket) {
    return bucket instanceof Map ? bucket.values() : (bucket ? [bucket] : []);
  }

  _removeUrlFromCache(tabId, urlInstanceOrString) {
    if (typeof tabId !== 'number') return;

    const cachedInfo = this.urlCache.get(tabId);
    this.urlCache.delete(tabId);
    if (cachedInfo) this._removeTabIdFromWindowLookup(tabId, cachedInfo.windowId);

    // At most two keys are possible. A window close normally supplies
    // exactly the URL already in the cache.
    const suppliedKey = urlInstanceOrString instanceof URL
      ? urlInstanceOrString.href : (urlInstanceOrString ? String(urlInstanceOrString) : null);
    const cachedKey = cachedInfo?.url?.href;
    // Both indexes are populated and cleared together, without an await.
    // onRemoved can finish before tabs.remove() resolves. A second removal
    // without either key has nothing left to delete, even in a large window.
    if (suppliedKey !== null) this._removeTabIdFromReverseLookup(tabId, suppliedKey);
    if (cachedKey && cachedKey !== suppliedKey) this._removeTabIdFromReverseLookup(tabId, cachedKey);
  }

  _removeTabIdFromReverseLookup(tabId, urlKey) {
    const entries = this.reverseUrlLookup.get(urlKey);
    if (!entries) return;

    if (!(entries instanceof Map)) {
      if (entries.tabId === tabId) this.reverseUrlLookup.delete(urlKey);
      return;
    }
    if (entries.delete(tabId) && entries.size === 1) {
      this.reverseUrlLookup.set(urlKey, entries.values().next().value);
    }
  }

  _removeTabIdFromWindowLookup(tabId, windowId) {
    const ids = this.windowTabIds.get(windowId);
    if (ids && ids.delete(tabId) && ids.size === 0) this.windowTabIds.delete(windowId);
  }

  _removeWindowTabsFromCache(windowId) {
    if (typeof windowId !== 'number') return;
    const ids = this.windowTabIds.get(windowId);
    if (!ids) return;
    // Drop the whole bucket once. There is no need to look up and shrink
    // the same Set for every tab in a closing window.
    this.windowTabIds.delete(windowId);
    for (const tabId of ids) {
      const entry = this.urlCache.get(tabId);
      if (entry?.windowId !== windowId) continue;
      this.urlCache.delete(tabId);
      this._removeTabIdFromReverseLookup(tabId, entry.url.href);
    }
  }

  _excludeClosedTabFromReads(tabId) {
    // A query started before onRemoved/onReplaced can still report the old
    // tab. Keep IDs only until the affected reads settle, never for the session.
    if (!this.pendingCacheReads) return;
    for (const read of this.pendingCacheReads) (read.closed ??= new Set()).add(tabId);
  }

  async initializeCache() {
    const read = { closed: null };
    (this.pendingCacheReads ??= new Set()).add(read);
    try {
      // Only IDs already known when the query starts can be pruned.
      // An older snapshot need not contain tabs created during the await.
      let staleIds;
      if (this.tabCreationOrder.size || this.pendingDuplicateNavigation.size) {
        staleIds = new Set(this.tabCreationOrder.keys());
        for (const id of this.pendingDuplicateNavigation.keys()) staleIds.add(id);
      }
      const allTabs = await chrome.tabs.query({ windowType: 'normal' });
      if (staleIds) {
        for (const tab of allTabs) {
          if (typeof tab.id === 'number') staleIds.delete(tab.id);
          if (!staleIds.size) break;
        }
        for (const id of staleIds) {
          this.tabCreationOrder.delete(id);
          this.pendingDuplicateNavigation.delete(id);
        }
      }

      const previousUrls = this.urlCache.size ? this.urlCache : null;
      if (previousUrls) this.urlCache = new Map();
      this.windowTabIds.clear();
      this.reverseUrlLookup.clear();
      allTabs.forEach(tab => {
        if (!this._isValidTabForProcessing(tab) || read.closed?.has(tab.id)) return;
        const urlString = this._getTabUrlString(tab);
        const previous = previousUrls?.get(tab.id)?.url;
        const parsedUrl = previous && previous.href === urlString ? previous : this._tryParseUrl(urlString);
        if (parsedUrl) {
          this._addUrlToCache(tab.id, parsedUrl, tab.windowId);
          if (this._hasPendingTabNavigation(tab)) {
            this.pendingDuplicateNavigation.set(tab.id, { url: parsedUrl.href, windowId: tab.windowId });
          }
        }
      });
      return true;
    } catch (error) {
      console.warn('LunaTools: 탭 캐시 초기화 실패', error);
      return false;
    } finally {
      this.pendingCacheReads.delete(read);
      if (!this.pendingCacheReads.size) this.pendingCacheReads = null;
    }
  }

  async sortTabsInCurrentWindow(preferredWindowId = null) {
    try {
      const targetWindowId = await this._resolveTargetWindowId(preferredWindowId);
      if (targetWindowId == null) return;

      await this._sortAndMoveTabsInWindow(targetWindowId);
    } catch (error) {
    }
  }

  async _sortAndMoveTabsInWindow(windowId) {
    try {
      const allTabsInWindow = await chrome.tabs.query({ windowId });
      // Chrome Split View의 두 탭은 하나의 레이아웃입니다. 개별 tabs.move()
      // 정렬은 쌍을 분리하여 Split View를 해제할 수 있으므로 원형을 보존합니다.
      // Split View API가 없는 이전 Chrome에서는 splitViewId가 undefined입니다.
      if (allTabsInWindow.some(isSplitViewTab)) {
        console.warn('LunaTools: 분할 보기(Split View)를 유지하기 위해 이 창의 탭 정렬을 건너뜁니다.');
        return;
      }
      const unpinnedTabs = allTabsInWindow.filter(tab => !tab.pinned);

      if (unpinnedTabs.length <= 1) {
        return; // 정렬할 일반 탭이 없거나 하나뿐이면 종료
      }

      // 탭 그룹의 구성원을 따로 이동하면 그룹이 분리되거나 해제될 수 있습니다.
      // 그룹은 내부 순서를 유지하는 하나의 정렬 단위로 취급하고, 일반 탭만
      // 단일 탭 단위로 취급합니다.
      const sortUnits = [];
      const groupedUnitsById = new Map();

      for (const tab of unpinnedTabs) {
        // 탭 조회 결과의 현재 URL을 우선합니다. 탭 갱신 이벤트 처리보다
        // 사용자가 정렬을 먼저 요청할 수 있으므로, 기존 캐시가 있더라도
        // 이전 주소를 정렬 키로 사용해서는 안 됩니다.
        const cachedInfo = this.urlCache.get(tab.id);
        const liveUrl = this._getTabUrlString(tab);
        const parsedUrl = cachedInfo?.url.href === liveUrl ? cachedInfo.url : this._tryParseUrl(liveUrl);
        if (!parsedUrl) {
          if (cachedInfo) this._removeUrlFromCache(tab.id, cachedInfo.url);
        } else if (!cachedInfo || cachedInfo.url.href !== parsedUrl.href || cachedInfo.windowId !== tab.windowId) {
          if (cachedInfo) this._removeUrlFromCache(tab.id, cachedInfo.url);
          if (this._isValidTabForProcessing(tab)) {
            this._addUrlToCache(tab.id, parsedUrl, tab.windowId);
          }
        }

        const isGrouped = Number.isInteger(tab.groupId) && tab.groupId >= 0;
        if (isGrouped) {
          let unit = groupedUnitsById.get(tab.groupId);
          if (!unit) {
            unit = {
              type: 'group',
              id: tab.groupId,
              memberIds: [],
              parsedUrl: null,
              originalOrder: sortUnits.length
            };
            groupedUnitsById.set(tab.groupId, unit);
            sortUnits.push(unit);
          }
          unit.memberIds.push(tab.id);
          if (!unit.parsedUrl && parsedUrl) unit.parsedUrl = parsedUrl;
          continue;
        }

        sortUnits.push({
          type: 'tab',
          id: tab.id,
          memberIds: null,
          parsedUrl,
          originalOrder: sortUnits.length
        });
      }

      const sortableUnits = sortUnits.filter(unit => unit.parsedUrl);
      if (sortableUnits.length <= 1) return;

      if (groupedUnitsById.size > 0 && typeof chrome.tabGroups?.move !== 'function') {
        // 그룹 단위 이동을 지원하지 않는 환경에서는 그룹을 깨뜨릴 수 있는
        // 개별 탭 이동으로 대체하지 않습니다.
        return;
      }

      // Read URL components once per unit. Avoid constructing path keys for
      // hosts which never tie, and keep locale and stable ordering unchanged.
      for (const unit of sortableUnits) unit.sortHost = unit.parsedUrl.hostname;
      const compareText = new Intl.Collator().compare;
      sortableUnits.sort((a, b) => {
        if (a.sortHost !== b.sortHost) {
          const hostCompare = compareText(a.sortHost, b.sortHost);
          if (hostCompare !== 0) return hostCompare;
        }
        a.sortPath ??= a.parsedUrl.pathname + a.parsedUrl.search + a.parsedUrl.hash;
        b.sortPath ??= b.parsedUrl.pathname + b.parsedUrl.search + b.parsedUrl.hash;
        return compareText(a.sortPath, b.sortPath) || a.originalOrder - b.originalOrder;
      });

      // URL을 확인할 수 없는 chrome:// 등의 탭/그룹은 현재 슬롯에 고정하고,
      // 정렬 가능한 단위끼리만 자리를 바꿉니다.
      let nextSortableUnitIndex = 0;
      let changed = false;
      for (let index = 0; index < sortUnits.length; index++) {
        const unit = sortUnits[index];
        if (!unit.parsedUrl) continue;
        const sorted = sortableUnits[nextSortableUnitIndex++];
        if (sorted === unit) continue;
        changed = true;
        sortUnits[index] = sorted;
      }
      if (!changed) return;

      let targetIndex = allTabsInWindow.length - unpinnedTabs.length;
      for (const unit of sortUnits) {
        // Omitting the destination keeps this a same-window reorder even if a
        // user moves the tab or group after the last read but before dispatch.
        let moved;
        if (unit.type === 'group') {
          const members = await chrome.tabs.query({ windowId, groupId: unit.id });
          const expectedMembers = new Set(unit.memberIds);
          // Membership changes invalidate the plan for this group and the later slots.
          if (members.length !== expectedMembers.size ||
              members.some(tab => isSplitViewTab(tab) || !expectedMembers.has(tab.id))) return;
          // A prior move may already have placed this entire group. Only
          // skip a move when the live query confirms every slot in order.
          if (!members.every((tab, offset) => tab.windowId === windowId && tab.groupId === unit.id &&
              tab.id === unit.memberIds[offset] && tab.index === targetIndex + offset)) {
            moved = await chrome.tabGroups.move(unit.id, { index: targetIndex });
          }
        } else if (typeof unit.id === 'number') {
          const liveTab = await getMovableTab(unit.id, windowId, false);
          if (!liveTab) return;
          // Earlier moves shift later indices. Skip only a verified no-op,
          // never a move inferred from the original sort snapshot.
          if (liveTab.index !== targetIndex) {
            moved = await chrome.tabs.move(unit.id, { index: targetIndex });
          }
        }
        const result = Array.isArray(moved) ? moved[0] : moved;
        if (result && result.windowId !== windowId) return;
        targetIndex += unit.memberIds?.length ?? 1;
      }

    } catch (error) {
      // 오류 처리는 기존과 동일하게 유지
    }
  }

  checkForDuplicateAndFocusExisting(tab, { currentBecameDuplicate = false, parsedLiveUrl = null } = {}) {
    if (!this._isValidTabForProcessing(tab)) return;

    const tabUrlString = this._getTabUrlString(tab);
    const parsedUrl = parsedLiveUrl || this._tryParseUrl(tabUrlString);
    if (!parsedUrl) return;

    const cachedInfo = this.urlCache.get(tab.id);
    if (!cachedInfo || cachedInfo.url.href !== parsedUrl.href || cachedInfo.windowId !== tab.windowId) {
      if (cachedInfo?.url) {
        this._removeUrlFromCache(tab.id, cachedInfo.url);
      }
      this._addUrlToCache(tab.id, parsedUrl, tab.windowId);
    }

    // The unique-tab path is purely synchronous. Only a real duplicate
    // operation creates a promise/serial queue.
    return this._findAndHandleDuplicates(tab, parsedUrl, currentBecameDuplicate);
  }

  async _runDuplicateOperationSerially(lockKey, operation) {
    const previousOperation = this.duplicateOperationQueues.get(lockKey) || Promise.resolve();
    const currentOperation = previousOperation
      .catch(() => {})
      .then(operation);

    this.duplicateOperationQueues.set(lockKey, currentOperation);

    try {
      return await currentOperation;
    } finally {
      if (this.duplicateOperationQueues.get(lockKey) === currentOperation) {
        this.duplicateOperationQueues.delete(lockKey);
      }
    }
  }

  _refreshTabCacheFromLiveTab(liveTab) {
    if (!this._isValidTabForProcessing(liveTab)) return null;

    const cachedInfo = this.urlCache.get(liveTab.id);
    const urlString = this._getTabUrlString(liveTab);
    // Always use the latest tabs.get() result for deletion decisions. Only
    // reuse the derived URL and indexes if both live values still match.
    if (cachedInfo && cachedInfo.windowId === liveTab.windowId && cachedInfo.url.href === urlString) {
      return cachedInfo.url;
    }
    if (cachedInfo?.url) {
      this._removeUrlFromCache(liveTab.id, cachedInfo.url);
    }

    const liveUrl = cachedInfo?.url.href === urlString ? cachedInfo.url : this._tryParseUrl(urlString);
    if (liveUrl) {
      this._addUrlToCache(liveTab.id, liveUrl, liveTab.windowId);
    }
    return liveUrl;
  }

  _selectDuplicateTabToKeep(liveTabs, currentTabId, currentBecameDuplicate) {
    // Stable single pass: pinned wins, then an existing tab (when the
    // current tab initiated duplication), then age and index/ID as before.
    let best = liveTabs[0];
    let bestPinned = !!best.pinned;
    let bestIsCurrent = currentBecameDuplicate && best.id === currentTabId;
    for (let index = 1; index < liveTabs.length; index++) {
      const tab = liveTabs[index];
      const pinned = !!tab.pinned;
      const isCurrent = currentBecameDuplicate && tab.id === currentTabId;
      const preferred = pinned !== bestPinned ? pinned :
        isCurrent !== bestIsCurrent ? !isCurrent : this._compareTabAge(tab, best) < 0;
      if (preferred) {
        best = tab;
        bestPinned = pinned;
        bestIsCurrent = isCurrent;
      }
    }
    return best;
  }

  _findAndHandleDuplicates(currentTab, parsedUrl, currentBecameDuplicate = false) {
    const href = parsedUrl.href;
    const bucket = this.reverseUrlLookup.get(href);
    // A normal unique page has no active duplicate queue at all. Avoid
    // constructing the composite key for every completed navigation.
    const isUnique = !bucket || bucket.tabId === currentTab.id;
    if (isUnique && this.duplicateOperationQueues.size === 0) return;
    const lockKey = `${currentTab.windowId}\u0000${href}`;
    // Pending operations still use the original path, and candidates
    // are revalidated inside the queue.
    if (!this.duplicateOperationQueues.has(lockKey)) {
      // The usual bucket contains only the current tab. Do not skip a
      // singleton belonging to another tab or an already queued operation.
      if (isUnique) return;
      let hasCandidate = false;
      for (const entry of this._urlEntries(bucket)) {
        if (entry.windowId === currentTab.windowId && entry.tabId !== currentTab.id) {
          hasCandidate = true;
          break;
        }
      }
      if (!hasCandidate) return;
    }

    return this._runDuplicateOperationSerially(lockKey, async () => {
      // Only real duplicate groups need read scopes. A close, detach or
      // replacement invalidates every outstanding snapshot for that ID.
      const scopes = new Map([[currentTab.id, null]]);
      for (const entry of this._urlEntries(this.reverseUrlLookup.get(href))) {
        if (entry.windowId === currentTab.windowId) scopes.set(entry.tabId, null);
      }
      if (scopes.size <= 1) return;
      for (const id of scopes.keys()) scopes.set(id, beginLifecycleRead(id));
      const isCurrent = id => lifecycleReads.get(id) === scopes.get(id);
      try {
        const liveDuplicateTabs = [];
        for (const tabId of scopes.keys()) {
          if (!isCurrent(tabId)) continue;
          try {
            const liveTab = await chrome.tabs.get(tabId);
            if (!isCurrent(tabId)) continue;
            const liveUrl = this._refreshTabCacheFromLiveTab(liveTab);
            // A pending close cannot provide a survivor or be issued again.
            // The remaining live tabs can still be deduplicated independently.
            if (liveTab.windowId === currentTab.windowId && liveUrl?.href === parsedUrl.href &&
                !this._hasPendingTabNavigation(liveTab) && !this.pendingDuplicateRemovals.has(tabId)) {
              liveDuplicateTabs.push(liveTab);
            }
          } catch (error) {
            if (isCurrent(tabId) && this._isTabNotFoundError(error)) {
              this._removeUrlFromCache(tabId);
              this._forgetTabCreationOrder(tabId);
            }
          }
        }
        if (liveDuplicateTabs.length <= 1) return;

        const tabToKeep = this._selectDuplicateTabToKeep(
          liveDuplicateTabs, currentTab.id, currentBecameDuplicate
        );
        // One URL per window, including grouped, split-view and restored tabs.
        // Pinning affects which tab survives; it never exempts another duplicate.
        const tabsToRemove = liveDuplicateTabs
          .filter(tab => tab.id !== tabToKeep.id)
          .sort((a, b) => this._compareTabAge(b, a));

        for (const duplicateTab of tabsToRemove) {
          try {
            if (!isCurrent(tabToKeep.id)) return;
            if (!isCurrent(duplicateTab.id)) continue;
            let [liveKeeper, liveDuplicate] = await Promise.all([
              chrome.tabs.get(tabToKeep.id), chrome.tabs.get(duplicateTab.id)
            ]);
            if (!isCurrent(tabToKeep.id)) return;
            if (!isCurrent(duplicateTab.id)) continue;
            const keeperUrl = this._refreshTabCacheFromLiveTab(liveKeeper);
            const duplicateUrl = this._refreshTabCacheFromLiveTab(liveDuplicate);
            if (liveKeeper.windowId !== currentTab.windowId || keeperUrl?.href !== parsedUrl.href ||
                this._hasPendingTabNavigation(liveKeeper) ||
                this.pendingDuplicateRemovals.has(liveKeeper.id)) return;
            if (liveDuplicate.windowId !== currentTab.windowId || duplicateUrl?.href !== parsedUrl.href ||
                this._hasPendingTabNavigation(liveDuplicate) ||
                this.pendingDuplicateRemovals.has(liveDuplicate.id)) continue;

            const wasAccessed = (tab) => Number.isFinite(duplicateTab.lastAccessed) &&
              Number.isFinite(tab.lastAccessed) && tab.lastAccessed > duplicateTab.lastAccessed;
            const hasSameLayout = (tab) => (tab.groupId ?? -1) === (duplicateTab.groupId ?? -1) &&
              (tab.splitViewId ?? -1) === (duplicateTab.splitViewId ?? -1);
            // A changed URL/window is never a duplicate of the stale snapshot.
            // Reconsider a changed selection or pin state on the next event.
            if (wasAccessed(liveDuplicate) ||
                !hasSameLayout(liveDuplicate) ||
                Boolean(liveDuplicate.highlighted) !== Boolean(duplicateTab.highlighted) ||
                Boolean(liveKeeper.pinned) !== Boolean(tabToKeep.pinned) ||
                Boolean(liveDuplicate.pinned) !== Boolean(duplicateTab.pinned)) continue;

            if (liveDuplicate.active) {
              await chrome.tabs.update(liveKeeper.id, { active: true });
              if (!isCurrent(tabToKeep.id)) return;
              if (!isCurrent(duplicateTab.id)) continue;
              [liveKeeper, liveDuplicate] = await Promise.all([
                chrome.tabs.get(tabToKeep.id), chrome.tabs.get(duplicateTab.id)
              ]);
              if (!isCurrent(tabToKeep.id)) return;
              if (!isCurrent(duplicateTab.id)) continue;
              if (!liveKeeper.active || liveDuplicate.active) continue;
            }

            // Groups and Split View do not preserve duplicates, but changes made
            // while a deletion is being prepared still invalidate that snapshot.
            const expectedHighlighted = Boolean(liveDuplicate.highlighted);
            [liveKeeper, liveDuplicate] = await Promise.all([
              chrome.tabs.get(tabToKeep.id), chrome.tabs.get(duplicateTab.id)
            ]);
            if (!isCurrent(tabToKeep.id)) return;
            if (!isCurrent(duplicateTab.id)) continue;
            const finalKeeperUrl = this._refreshTabCacheFromLiveTab(liveKeeper);
            const finalDuplicateUrl = this._refreshTabCacheFromLiveTab(liveDuplicate);
            const removalStateIsSafe =
              liveKeeper.windowId === currentTab.windowId &&
              liveDuplicate.windowId === currentTab.windowId &&
              finalKeeperUrl?.href === parsedUrl.href &&
              finalDuplicateUrl?.href === parsedUrl.href &&
              !this._hasPendingTabNavigation(liveKeeper) &&
              !this._hasPendingTabNavigation(liveDuplicate) &&
              Boolean(liveKeeper.pinned) === Boolean(tabToKeep.pinned) &&
              Boolean(liveDuplicate.pinned) === Boolean(duplicateTab.pinned) &&
              liveDuplicate.active === false &&
              Boolean(liveDuplicate.highlighted) === expectedHighlighted &&
              hasSameLayout(liveDuplicate) &&
              !wasAccessed(liveDuplicate);
            if (!removalStateIsSafe) continue;

            // Recheck pending ownership after all awaited live-state reads. A
            // timed-out operation may have started in another URL queue.
            if (this.pendingDuplicateRemovals.has(liveKeeper.id)) return;
            if (this.pendingDuplicateRemovals.has(liveDuplicate.id)) continue;
            let closeTimeout;
            const removedId = liveDuplicate.id;
            const keptId = liveKeeper.id;
            const removal = Promise.resolve()
              .then(async () => {
                if (!isCurrent(keptId) || !isCurrent(removedId)) return false;
                await chrome.tabs.remove(removedId);
                this._removeUrlFromCache(removedId);
                this._forgetTabCreationOrder(removedId);
                // Only a successful Chrome response confirms a duplicate close,
                // including a response delivered after the wait budget expired.
                try {
                  await chrome.runtime.sendMessage({
                    action: DUPLICATE_TAB_REMOVED_ACTION,
                    tabId: removedId, keptTabId: keptId,
                    windowId: currentTab.windowId, url: parsedUrl.href
                  });
                } catch (_) {
                  // No extension page is required to be open during browsing.
                }
                return true;
              }).finally(() => {
                if (this.pendingDuplicateRemovals.get(removedId) === removal) {
                  this.pendingDuplicateRemovals.delete(removedId);
                }
              });
            this.pendingDuplicateRemovals.set(removedId, removal);
            try {
              const removed = await Promise.race([
                removal,
                new Promise(resolve => {
                  closeTimeout = setTimeout(() => resolve(false), TAB_CLOSE_RESPONSE_TIMEOUT_MS);
                })
              ]);
              // Keep the in-flight close tracked and continue with other duplicates.
              if (!removed) {
                void removal.catch(error => {
                  if (!this._isTabNotFoundError(error)) console.warn('LunaTools: 지연된 중복 탭 닫기 실패', error);
                });
                continue;
              }
            } finally {
              clearTimeout(closeTimeout);
            }
          } catch (error) {
            // A failed get/update/remove never proves that either tab was closed.
            // Reconcile both independently; a missing keeper must not evict the
            // still-live duplicate from the cache or cause its deletion.
            let keeperStillExists = false;
            for (const tabId of [tabToKeep.id, duplicateTab.id]) {
              if (!isCurrent(tabId)) continue;
              try {
                const tab = await chrome.tabs.get(tabId);
                if (!isCurrent(tabId)) continue;
                this._refreshTabCacheFromLiveTab(tab);
                if (tabId === tabToKeep.id) keeperStillExists = true;
              } catch (readError) {
                if (isCurrent(tabId) && this._isTabNotFoundError(readError)) {
                  this._removeUrlFromCache(tabId);
                  this._forgetTabCreationOrder(tabId);
                }
              }
            }
            if (!this._isTabNotFoundError(error)) {
              console.warn('LunaTools: 중복 탭 정리 실패', error);
            }
            if (!keeperStillExists) return;
          }
        }
      } finally {
        for (const [id, scope] of scopes) endLifecycleRead(id, scope);
      }
    });
  }

  _windowDuplicateOperations(windowId) {
    const operations = [];
    if (!this.duplicateOperationQueues.size) return operations;
    const prefix = `${windowId}\u0000`;
    for (const [key, operation] of this.duplicateOperationQueues) {
      if (key.startsWith(prefix)) operations.push(operation);
    }
    return operations;
  }

  async reconcileTabReferences(rawReferences) {
    if (!Array.isArray(rawReferences) || rawReferences.length === 0 ||
        rawReferences.length > MAX_RECONCILE_TAB_REFERENCES) {
      throw new Error('탭 확인 요청이 올바르지 않습니다.');
    }
    const references = rawReferences.map(reference => {
      const url = typeof reference?.url === 'string' && reference.url.length <= MAX_OPEN_TAB_URL_LENGTH
        ? this._tryParseUrl(reference.url) : null;
      const confirmedDuplicateUrl = reference?.confirmedDuplicateUrl ?? null;
      if (!Number.isInteger(reference?.tabId) || reference.tabId < 0 ||
          !Number.isInteger(reference.windowId) || reference.windowId < 0 || !url ||
          (confirmedDuplicateUrl !== null && (typeof confirmedDuplicateUrl !== 'string' ||
            this._tryParseUrl(confirmedDuplicateUrl)?.href !== confirmedDuplicateUrl))) {
        throw new Error('탭 확인 요청의 창·탭·URL이 올바르지 않습니다.');
      }
      return { ...reference, url: url.href, confirmedDuplicateUrl };
    });
    if (!(await ensureTabCacheInitialized())) throw new Error('탭 목록을 확인하지 못했습니다.');

    const referencesByWindow = new Map();
    for (const { windowId, tabId, confirmedDuplicateUrl } of references) {
      if (!referencesByWindow.has(windowId)) referencesByWindow.set(windowId, new Map());
      const referencedTabs = referencesByWindow.get(windowId);
      const previousUrl = referencedTabs.get(tabId);
      if (previousUrl && confirmedDuplicateUrl && previousUrl !== confirmedDuplicateUrl) {
        throw new Error('중복 탭 정리 후 복원된 탭의 주소가 변경되어 확인하지 못했습니다.');
      }
      referencedTabs.set(tabId, previousUrl || confirmedDuplicateUrl);
    }
    // Each tabs.query() gives one immutable snapshot for verification. Index it
    // once, and replace both indexes together whenever a live read disagrees.
    // The live tabs.get() checks below are still mandatory for every reference.
    const snapshots = new Map();
    const refreshSnapshot = async windowId => {
      const tabs = await chrome.tabs.query({ windowId });
      const byId = new Map();
      const committedByUrl = new Map();
      for (const tab of tabs) {
        const rawUrl = this._getTabUrlString(tab);
        const cached = this.urlCache.get(tab.id)?.url;
        const url = cached && cached.href === rawUrl ? cached : this._tryParseUrl(rawUrl);
        const pending = this._hasPendingTabNavigation(tab);
        byId.set(tab.id, { tab, url, pending });
        if (!url || pending) continue;
        // A unique URL needs only the existing Tab reference. Allocate a
        // candidate list only when we actually encounter another tab.
        const bucket = committedByUrl.get(url.href);
        if (!bucket) committedByUrl.set(url.href, tab);
        else if (Array.isArray(bucket)) bucket.push(tab);
        else committedByUrl.set(url.href, [bucket, tab]);
      }
      const snapshot = { byId, committedByUrl };
      snapshots.set(windowId, snapshot);
      return snapshot;
    };
    for (const [windowId, referencedTabs] of referencesByWindow) {
      // Await the common cleaner, including a navigation event already in
      // flight. No restoration exemption or protection state is involved.
      await Promise.all(this._windowDuplicateOperations(windowId));
      const tabs = await chrome.tabs.query({ windowId });
      const tabsByUrl = new Map();
      for (const tab of tabs) {
        const url = this._refreshTabCacheFromLiveTab(tab);
        // The user can add tabs to the new window before verification ends.
        // Check only committed addresses of the referenced restoration tabs.
        const confirmedUrl = referencedTabs.get(tab.id);
        if (referencedTabs.has(tab.id) && url && (!confirmedUrl || confirmedUrl === url.href) &&
            !this._hasPendingTabNavigation(tab) && !tabsByUrl.has(url.href)) {
          tabsByUrl.set(url.href, { tab, url });
        }
      }
      for (const { tab, url } of tabsByUrl.values()) {
        await this.checkForDuplicateAndFocusExisting(tab, { parsedLiveUrl: url });
      }
      await refreshSnapshot(windowId);
    }

    const resolved = [];
    for (const reference of references) {
      // Callers may follow a confirmed duplicateTabRemoved/onReplaced result.
      // A coincidentally matching URL never proves that a missing ID was
      // removed normally: the referenced survivor itself must still exist.
      let liveTab;
      let liveUrl;
      let pendingNavigation;
      for (let attempt = 0; ; attempt += 1) {
        try { liveTab = await chrome.tabs.get(reference.tabId); }
        catch (error) {
          if (!this._isTabNotFoundError(error)) throw error;
          throw new Error('복원된 탭이 누락되어 확인하지 못했습니다.');
        }
        let snapshot = snapshots.get(reference.windowId);
        const entry = snapshot.byId.get(liveTab.id);
        // Still read each live tab. Reuse only the parsed representation
        // when the newly observed URL exactly matches the snapshot.
        const rawUrl = this._getTabUrlString(liveTab);
        liveUrl = entry?.url && entry.url.href === rawUrl ? entry.url : this._tryParseUrl(rawUrl);
        if (!entry || entry.url?.href !== liveUrl?.href ||
            entry.pending !== this._hasPendingTabNavigation(liveTab)) {
          // Navigation may continue while verification reads other tabs.
          snapshot = await refreshSnapshot(reference.windowId);
          const refreshed = snapshot.byId.get(reference.tabId);
          liveTab = refreshed?.tab;
          liveUrl = refreshed?.url;
        }
        pendingNavigation = this._hasPendingTabNavigation(liveTab);
        // Duplicate closure only proves that the survivor carried that
        // committed URL. A later navigation can invalidate the result.
        if (liveTab?.windowId !== reference.windowId || !liveUrl ||
            (reference.confirmedDuplicateUrl &&
              (pendingNavigation || liveUrl.href !== reference.confirmedDuplicateUrl)) ||
            (reference.navigationFailed === true && liveUrl.href !== reference.url)) {
          throw new Error('복원된 탭의 창 또는 주소를 확인하지 못했습니다.');
        }

        // A pending navigation may still redirect to a different URL.
        if (pendingNavigation) break;
        const duplicates = snapshot.committedByUrl.get(liveUrl.href);
        if (duplicates && !Array.isArray(duplicates)) break;
        if (attempt > 0 || !duplicates) {
          throw new Error('같은 창의 중복 탭 정리가 완료되지 않았습니다.');
        }

        // A navigation can commit after the initial cleanup, while its
        // onUpdated event is still being handled. Refresh the candidates and
        // rerun the same cleaner once before treating the restore as failed.
        for (const tab of duplicates) this._refreshTabCacheFromLiveTab(tab);
        await this.checkForDuplicateAndFocusExisting(liveTab, { parsedLiveUrl: liveUrl });
        await refreshSnapshot(reference.windowId);
      }
      resolved.push({ requestedTabId: reference.tabId, tabId: liveTab.id,
        windowId: liveTab.windowId, url: liveUrl.href, pendingNavigation });
    }
    return resolved;
  }

  async _resolveTargetWindowId(preferredWindowId = null) {
    if (typeof preferredWindowId === 'number') {
      try {
        const preferredWindow = await chrome.windows.get(preferredWindowId, { populate: false });
        if (preferredWindow?.id != null && preferredWindow.type === 'normal') {
          return preferredWindow.id;
        }
      } catch (error) {
        if (!isWindowAccessError(error)) {
          console.warn("LunaTools: 대상 창 확인 중 오류 발생", error);
        }
      }
      return null;
    }

    try {
      const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (typeof activeTab?.windowId === 'number') {
        // lastFocusedWindow can point to a popup. Sorting or merging into that
        // window can fail midway or move normal browsing tabs to the wrong
        // window, so apply the same normal-window validation used above.
        try {
          const activeWindow = await chrome.windows.get(activeTab.windowId, { populate: false });
          if (activeWindow?.id != null && activeWindow.type === 'normal') {
            return activeWindow.id;
          }
        } catch (error) {
          if (!isWindowAccessError(error)) {
            console.warn("LunaTools: 마지막 포커스 창 확인 중 오류 발생", error);
          }
        }
      }
    } catch (error) {
    }

    try {
      const [firstWindow] = await chrome.windows.getAll({ populate: false, windowTypes: ['normal'] });
      return typeof firstWindow?.id === 'number' ? firstWindow.id : null;
    } catch (error) {
      return null;
    }
  }

  async mergeAllWindows(preferredTargetWindowId = null) {
    try {
      const allWindows = await chrome.windows.getAll({ populate: false, windowTypes: ['normal'] });
      if (!allWindows.length) return;
      const targetWindowId = await this._resolveTargetWindowId(preferredTargetWindowId);
      const targetWindow = allWindows.find(win => win.id === targetWindowId);
      if (!targetWindow) return;
      if (allWindows.length === 1) {
        await this._sortAndMoveTabsInWindow(targetWindowId);
        return;
      }
      // A normal and an incognito window cannot exchange tabs or tab groups.
      const sourceWindowIds = new Set(allWindows
        .filter(win => win.id !== targetWindowId && win.incognito === targetWindow.incognito)
        .map(win => win.id));

      // 다른 창으로 분할 보기의 탭을 개별 이동하면 원래의 분할 화면이
      // 해제될 수 있습니다. 단 하나라도 있으면 일부만 합치는 대신 중단합니다.
      // getAll() 이후 변경된 분할 상태도 이동 전에 다시 조회합니다.
      const sourceTabsBeforeMove = (await chrome.tabs.query({ windowType: 'normal' }))
        .filter(tab => sourceWindowIds.has(tab.windowId));
      if (sourceTabsBeforeMove.some(isSplitViewTab)) {
        console.warn('LunaTools: 다른 창의 분할 보기(Split View)를 유지하기 위해 창 합치기를 중단합니다.');
        return;
      }

      const tabsToMoveDetails = sourceTabsBeforeMove.filter(tab => Number.isInteger(tab.id));
      
      if (tabsToMoveDetails.length > 0) {
          const sortBySourceWindowAndIndex = (a, b) => {
              if (a.windowId !== b.windowId) return a.windowId - b.windowId;
              return a.index - b.index;
          };

          const pinnedTabsToMove = tabsToMoveDetails.filter(tab => tab.pinned).sort(sortBySourceWindowAndIndex);
          const unpinnedTabsToMove = tabsToMoveDetails.filter(tab => !tab.pinned).sort(sortBySourceWindowAndIndex);
          const unpinnedMoveUnits = [];
          const groupedMoveUnitsByKey = new Map();

          for (const tabDetail of unpinnedTabsToMove) {
              if (tabDetail.groupId >= 0) {
                  const groupKey = `${tabDetail.windowId}:${tabDetail.groupId}`;
                  let groupUnit = groupedMoveUnitsByKey.get(groupKey);
                  if (!groupUnit) {
                      groupUnit = {
                          type: 'group',
                          id: tabDetail.groupId,
                          windowId: tabDetail.windowId,
                          index: tabDetail.index,
                          tabs: []
                      };
                      groupedMoveUnitsByKey.set(groupKey, groupUnit);
                      unpinnedMoveUnits.push(groupUnit);
                  }
                  groupUnit.tabs.push(tabDetail);
              } else {
                  unpinnedMoveUnits.push({
                      type: 'tab',
                      id: tabDetail.id,
                      windowId: tabDetail.windowId,
                      index: tabDetail.index,
                      tabs: [tabDetail]
                  });
              }
          }

          if (groupedMoveUnitsByKey.size > 0 && typeof chrome.tabGroups?.move !== 'function') {
              console.warn('LunaTools: 탭 그룹을 보존할 수 없어 창 합치기를 중단했습니다.');
              return;
          }

          const targetTabsBeforeMove = await chrome.tabs.query({ windowId: targetWindowId });
          let nextPinnedInsertIndex = targetTabsBeforeMove.filter(tab => tab.pinned).length;
          // Another move can take long enough for the user to regroup or split
          // the next tab. Recheck before moving it out of its source window.
          for (const tabDetail of pinnedTabsToMove) {
              try {
                  if (!(await getMovableTab(tabDetail.id, tabDetail.windowId, true))) continue;
                  let movedTab = await chrome.tabs.move(tabDetail.id, { windowId: targetWindowId, index: nextPinnedInsertIndex });
                  if (movedTab?.pinned === false && typeof movedTab.id === 'number') {
                      const repinnedTab = await chrome.tabs.update(movedTab.id, { pinned: true });
                      if (repinnedTab) movedTab = repinnedTab;
                  }
                  nextPinnedInsertIndex += 1;
              } catch (err) {
                  console.warn(`LunaTools: 고정 탭 ${tabDetail.id} 이동 실패`, err);
              }
          }

          for (const moveUnit of unpinnedMoveUnits) {
              try {
                  if (moveUnit.type === 'group') {
                      const members = await chrome.tabs.query({ windowId: moveUnit.windowId, groupId: moveUnit.id });
                      // A user may regroup tabs while other units are moving.
                      // Never pull newly added tabs into a different window or
                      // move a partially changed group based on a stale snapshot.
                      const expectedMembers = new Set(moveUnit.tabs.map(tab => tab.id));
                      if (members.length !== expectedMembers.size ||
                          members.some(tab => isSplitViewTab(tab) || !expectedMembers.has(tab.id))) continue;
                      await chrome.tabGroups.move(moveUnit.id, { windowId: targetWindowId, index: -1 });
                  } else {
                      if (!(await getMovableTab(moveUnit.id, moveUnit.windowId, false))) continue;
                      await chrome.tabs.move(moveUnit.id, { windowId: targetWindowId, index: -1 });
                  }
              } catch (err) {
                  const unitLabel = moveUnit.type === 'group'
                      ? `탭 그룹 ${moveUnit.id}`
                      : `탭 ${moveUnit.id}`;
                  console.warn(`LunaTools: ${unitLabel} 이동 실패`, err);
              }
          }

          // 그룹 이동은 여러 탭의 windowId/groupId를 한 번에 바꿉니다.
          // 실제 브라우저 상태를 다시 읽어 캐시를 완전히 동기화합니다.
          await this.initializeCache();
      }

      const remainingWindows = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
      const windowsToClose = remainingWindows.filter(win =>
        sourceWindowIds.has(win.id) && win.tabs?.length === 0
      );

      if (windowsToClose.length > 0) {
          const closePromises = windowsToClose.map(win =>
            chrome.windows.remove(win.id).catch(err => {
              if (!isWindowAccessError(err)) {
                console.warn("LunaTools: 빈 창 닫기 실패", err);
              }
            })
          );
          await Promise.all(closePromises);
      }

      await this._focusWindow(targetWindowId);
      await this._sortAndMoveTabsInWindow(targetWindowId);

    } catch (error) {
        console.error("LunaTools: 창 병합 중 치명적 오류 발생", error);
    }
  }

  async _focusWindow(windowId) {
    try {
      await chrome.windows.update(windowId, { focused: true });
    } catch (error) {
    }
  }

  // Indexing is synchronous. Only duplicate work has a promise to await.
  handleTabUpdate(tab, { currentBecameDuplicate = false, parsedLiveUrl } = {}) {
    if (!this._isValidTabForProcessing(tab)) return;

    const newUrlString = this._getTabUrlString(tab);
    const oldCachedInfo = this.urlCache.get(tab.id);
    
    if (!newUrlString || !(newUrlString.startsWith('http:') || newUrlString.startsWith('https:'))) {
      this.pendingDuplicateNavigation.delete(tab.id);
      if (oldCachedInfo) {
        this._removeUrlFromCache(tab.id, oldCachedInfo.url);
      }
      return;
    }

    // undefined means no prior parse. null means the current live URL was
    // already parsed and rejected; do not run the same parser again.
    const newParsedUrl = parsedLiveUrl !== undefined ? parsedLiveUrl : (oldCachedInfo?.url.href === newUrlString
      ? oldCachedInfo.url : this._tryParseUrl(newUrlString));
    if (!newParsedUrl) {
        this.pendingDuplicateNavigation.delete(tab.id);
        if (oldCachedInfo) this._removeUrlFromCache(tab.id, oldCachedInfo.url);
        return;
    }

    const urlChanged = !oldCachedInfo || oldCachedInfo.url.href !== newParsedUrl.href;
    const windowChanged = oldCachedInfo && oldCachedInfo.windowId !== tab.windowId;

    if (urlChanged || windowChanged) {
      if (windowChanged) this._removeUrlFromCache(tab.id, oldCachedInfo.url);
      this._addUrlToCache(tab.id, newParsedUrl, tab.windowId);
    }

    // A pending destination is not committed. Keep its navigation preference
    // until a later event exposes the committed URL, even if the original
    // onCreated/onUpdated handler has already completed.
    if (this._hasPendingTabNavigation(tab)) {
      this.pendingDuplicateNavigation.set(tab.id, { url: newParsedUrl.href, windowId: tab.windowId });
      return;
    }
    const pendingNavigation = this.pendingDuplicateNavigation.get(tab.id);
    if (pendingNavigation) this.pendingDuplicateNavigation.delete(tab.id);
    const committedPendingNavigation = pendingNavigation?.url === newParsedUrl.href &&
      pendingNavigation.windowId === tab.windowId;

    // Preserve both the explicit navigation event and the earlier
    // pending-navigation evidence when selecting the original surviving tab.
    // The indexes and URL were validated above, in the same synchronous
    // segment. Avoid repeating cache validation before duplicate selection.
    if (currentBecameDuplicate || urlChanged || windowChanged || committedPendingNavigation) {
      return this._findAndHandleDuplicates(tab, newParsedUrl, true);
    } else if (tab.status === 'complete' && oldCachedInfo && oldCachedInfo.url.href === newParsedUrl.href) {
      return this._findAndHandleDuplicates(tab, newParsedUrl, false);
    }
  }

  handleTabRemoved(tabId, removeInfo) {
    if (removeInfo?.isWindowClosing) {
      this._removeWindowTabsFromCache(removeInfo.windowId);
    }
    // A recently moved tab can still be indexed in its previous window.
    if (this.urlCache.size) {
      const cachedInfo = this.urlCache.get(tabId);
      if (cachedInfo) this._removeUrlFromCache(tabId, cachedInfo.url);
    }
    this._forgetTabCreationOrder(tabId);
  }
}

const tabManager = new TabManager();
let tabCacheInitialized = false;
let tabCacheInitializationPromise = null;
const pendingTabUpdateTokens = new Map();
// A tab can disappear or change windows while its create/attach/replace
// handler awaits initialization or tabs.get(). Share a lifetime only across
// overlapping reads of the same ID. Never keep a history of closed IDs.
const lifecycleReads = new Map();
function beginLifecycleRead(id) {
  let scope = lifecycleReads.get(id);
  if (!scope) {
    scope = { count: 0 };
    lifecycleReads.set(id, scope);
  }
  scope.count++;
  return scope;
}

function endLifecycleRead(id, scope) {
  if (--scope.count === 0 && lifecycleReads.get(id) === scope) lifecycleReads.delete(id);
}

function invalidateTabReads(id) {
  if (lifecycleReads.size) lifecycleReads.delete(id);
  if (pendingTabUpdateTokens.size) pendingTabUpdateTokens.delete(id);
  tabManager._excludeClosedTabFromReads(id);
}

async function ensureTabCacheInitialized() {
  if (tabCacheInitialized) return true;

  if (!tabCacheInitializationPromise) {
    tabCacheInitializationPromise = tabManager.initializeCache()
      .then((initialized) => {
        tabCacheInitialized = initialized;
        return initialized;
      })
      .finally(() => {
        tabCacheInitializationPromise = null;
      });
  }

  return tabCacheInitializationPromise;
}

function queueTabLayoutCommand(operation) {
  // Sorting and merging both move tabs and groups using saved indices and
  // window IDs. Take the next snapshot only after the previous move finishes.
  const queued = tabLayoutCommandQueue.then(async () => {
    await ensureTabCacheInitialized();
    return operation();
  });
  tabLayoutCommandQueue = queued.catch(() => {});
  return queued;
}

function queueMuteCommand(command, commandTab) {
  // Capture the target before waiting for earlier commands. The focused tab may
  // change while an all-tabs command is still updating tabs.
  const targetLookup = command === "toggle-mute-current"
    ? (Number.isInteger(commandTab?.id) && commandTab.id >= 0
      ? Promise.resolve({ tabId: commandTab.id })
      : chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(
        ([activeTab]) => ({ tabId: activeTab?.id }),
        error => ({ error })
      ))
    : null;

  const operation = tabMuteCommandQueue.then(async () => {
    if (command === "toggle-mute-current") {
      const target = await targetLookup;
      if (target.error) throw target.error;
      if (!Number.isInteger(target.tabId) || target.tabId < 0) return;
      // Re-read the state after preceding commands; event data can be stale.
      // If this tab has closed, do not retarget a different active tab.
      const currentTab = await chrome.tabs.get(target.tabId);
      await chrome.tabs.update(target.tabId, { muted: !currentTab.mutedInfo?.muted });
    } else {
      const allTabs = await chrome.tabs.query({});
      const anyUnmuted = allTabs.some(t => !t.mutedInfo?.muted);
      const targetMuteState = anyUnmuted;
      for (const t of allTabs) {
        if (typeof t.id !== 'number') continue;
        try {
          await chrome.tabs.update(t.id, { muted: targetMuteState });
        } catch (error) {
          if (!isTabAccessError(error)) {
            console.warn("LunaTools: 탭 음소거 상태 변경 실패", error);
          }
        }
      }
    }
  });

  // Keep both mute commands in one queue, and let later commands run even if
  // a target disappears or a Chrome API call rejects.
  tabMuteCommandQueue = operation.catch(() => {});
  return operation;
}

async function handleCommand(command, tab) {
  try {
    if (command === "sort-tabs") {
      await queueTabLayoutCommand(() => tabManager.sortTabsInCurrentWindow(tab?.windowId));
    } else if (command === "toggle-mute-current" || command === "toggle-mute-all") {
      await queueMuteCommand(command, tab);
    }
  } catch (error) {
    console.warn(`LunaTools: 단축키 명령 처리 실패 (${command})`, error);
  }
}

chrome.commands.onCommand.addListener((command, tab) => {
  void handleCommand(command, tab);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.action === 'waitForDuplicateTabOperations' && !sender?.tab &&
      sender?.id === chrome.runtime.id && Number.isInteger(message.windowId) && message.windowId >= 0) {
    // A tab may disappear before its confirmed removal notification arrives.
    // Its close may still be tracked even after the window's queue has finished.
    const pendingClose = tabManager.pendingDuplicateRemovals.get(message.tabId);
    const operations = pendingClose ? [pendingClose] : tabManager._windowDuplicateOperations(message.windowId);
    let timeoutId;
    Promise.race([
      Promise.allSettled(operations),
      new Promise(resolve => { timeoutId = setTimeout(resolve, TAB_CLOSE_RESPONSE_TIMEOUT_MS); })
    ]).then(() => sendResponse({ ok: true })).finally(() => clearTimeout(timeoutId));
    return true;
  }

  if (message?.action === RECONCILE_TAB_REFERENCES_ACTION) {
    tabManager.reconcileTabReferences(message.tabs)
      .then((tabs) => sendResponse({ ok: true, tabs }))
      .catch((error) => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }

  if (message?.action === 'openTabsInNewTab' && Array.isArray(message.urls)) {
    let request;
    try {
      request = normalizeOpenTabsRequestUrls(message.urls);
    } catch (error) {
      sendResponse({
        ok: false,
        opened: 0,
        failed: 0,
        skipped: 0,
        invalid: 0,
        duplicate: 0,
        overLimit: 0,
        requested: Array.isArray(message.urls) ? message.urls.length : 0,
        limit: MAX_OPEN_TABS_PER_MESSAGE,
        error: error?.message || 'Failed to normalize URL request.'
      });
      return false;
    }
    const { urls, skipped, invalid, duplicate, overLimit, requested } = request;

    if (urls.length === 0) {
      sendResponse({
        ok: false,
        opened: 0,
        failed: 0,
        skipped,
        invalid,
        duplicate,
        overLimit,
        requested,
        limit: MAX_OPEN_TABS_PER_MESSAGE,
        error: 'No valid http/https URLs were provided.'
      });
      return false;
    }

    createTabsForOpenRequest(urls, sender)
      .then(({ opened, failed }) => {
        sendResponse({
          ok: failed === 0 && invalid === 0 && overLimit === 0,
          opened,
          failed,
          skipped,
          invalid,
          duplicate,
          overLimit,
          requested,
          limit: MAX_OPEN_TABS_PER_MESSAGE
        });
      })
      .catch(error => {
        sendResponse({
          ok: false,
          opened: 0,
          failed: urls.length,
          skipped,
          invalid,
          duplicate,
          overLimit,
          requested,
          limit: MAX_OPEN_TABS_PER_MESSAGE,
          error: error?.message || String(error)
        });
      });
    return true;
  }
    
  if (message?.action === PERFORM_GESTURE_ACTION && message.gesture && sender?.tab?.id != null) {
    handleGestureAction(message.gesture, sender.tab.id);
    return false;
  }

  if (message?.action === REFRESH_EXCHANGE_RATE_TABLE_ACTION) {
    fetchAndStoreExchangeRateTable()
      .then((table) => sendResponse({ data: { table } }))
      .catch((error) => sendResponse({ error: normalizeExchangeRateError(error).message }));
    return true;
  }

  if (message?.action === FETCH_EXCHANGE_RATE_ACTION && message.from && message.to) {
    const fromCurrency = normalizeCurrencyCode(message.from);
    const toCurrency = normalizeCurrencyCode(message.to);

    if (!CURRENCY_CODE_REGEX.test(fromCurrency) || !CURRENCY_CODE_REGEX.test(toCurrency)) {
      sendResponse({ error: 'Invalid currency code.' });
      return false;
    }

    getExchangeRateForResponse(fromCurrency, toCurrency, {
      forceRefresh: message.forceRefresh === true
    })
      .then((data) => sendResponse({ data }))
      .catch((error) => sendResponse({ error: normalizeExchangeRateError(error).message }));
    return true;
  }

  
  return false;
});

chrome.tabs.onCreated.addListener(async (tab) => {
  recordBadgeTabChange(tab?.id, true);
  void updateTabCountBadge();
  if (!tabManager._isValidTabForProcessing(tab)) return;
  tabManager._recordTabCreated(tab.id);
  
  const urlString = tabManager._getTabUrlString(tab);
  const parsedUrl = tabManager._tryParseUrl(urlString);
  if (parsedUrl) {
    tabManager._addUrlToCache(tab.id, parsedUrl, tab.windowId);
    const scope = beginLifecycleRead(tab.id);
    try {
      if (!tabCacheInitialized) {
        await ensureTabCacheInitialized();
        if (lifecycleReads.get(tab.id) !== scope) return;
      }
      const liveTab = await chrome.tabs.get(tab.id);
      if (lifecycleReads.get(tab.id) !== scope) return;
      const operation = tabManager.handleTabUpdate(liveTab, { currentBecameDuplicate: true });
      if (operation) await operation;
    } catch (error) {
      if (!tabManager._isTabNotFoundError(error)) {
        console.warn('LunaTools: 새 탭 중복 정리 실패', error);
      }
    } finally {
      endLifecycleRead(tab.id, scope);
    }
  }
});

// A completed tab can repeat its committed URL after it has already been
// indexed. The event may prove a no-op, never authorize a close. Keep live
// reads on changes, pending navigation, and uncertain state.
function isKnownUniqueCompletion(tabId, changeInfo, tab) {
  if (!tabCacheInitialized || (changeInfo.status !== 'complete' &&
      (changeInfo.status !== undefined || !changeInfo.url)) ||
      !tab || tab.id !== tabId || tab.status !== 'complete' ||
      (changeInfo.url && (changeInfo.url !== tab.url || lifecycleReads.has(tabId) ||
       tabCacheInitializationPromise || tabManager.pendingCacheReads)) ||
      pendingTabUpdateTokens.has(tabId) || tabManager.pendingDuplicateNavigation.has(tabId) ||
      tabManager.pendingDuplicateRemovals.has(tabId) ||
      tabManager._hasPendingTabNavigation(tab)) return false;
  const cached = tabManager.urlCache.get(tabId);
  if (!cached) return false;
  if (cached.windowId !== tab.windowId || cached.url.href !== tab.url) return false;
  const bucket = tabManager.reverseUrlLookup.get(cached.url.href);
  if (!bucket || (bucket instanceof Map ? bucket.get(tabId) : bucket) !== cached) return false;
  // Cleanup is keyed by window and URL, not globally. Unrelated queues and
  // the same page in another window cannot authorize closing this tab.
  if (tabManager.duplicateOperationQueues.size &&
      tabManager.duplicateOperationQueues.has(`${tab.windowId}\u0000${cached.url.href}`)) return false;
  if (!(bucket instanceof Map)) return true;
  for (const entry of bucket.values()) {
    if (entry.tabId !== tabId && entry.windowId === tab.windowId) return false;
  }
  return true;
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // Title, favicon, sound and other unrelated updates need no Promise.
  if (!changeInfo.url && changeInfo.status !== 'complete' &&
      (changeInfo.status !== 'loading' || !lifecycleReads.size ||
       !lifecycleReads.has(tabId) || tab?.id !== tabId || !tabManager._hasPendingTabNavigation(tab))) return;
  // A settled non-HTTP(S) page cannot contribute a web URL. Defer the
  // cold index scan to the first relevant event. Never skip a transition
  // that must clear an old URL or supersede a pending read.
  if ((tab?.url === NEW_TAB_URL || tab?.url === 'about:blank' ||
       (tab?.status === 'complete' && typeof tab.url === 'string' &&
        !tab.url.startsWith('http:') && !tab.url.startsWith('https:'))) &&
      tab.id === tabId && (!changeInfo.url || changeInfo.url === tab.url) &&
      (changeInfo.status !== 'complete' || tab.status === 'complete') &&
      !tabManager._hasPendingTabNavigation(tab) && !tabManager.urlCache.has(tabId) &&
      !tabCacheInitializationPromise && !tabManager.pendingCacheReads &&
      !pendingTabUpdateTokens.has(tabId) && !lifecycleReads.has(tabId) &&
      !tabManager.pendingDuplicateNavigation.has(tabId) &&
      !tabManager.pendingDuplicateRemovals.has(tabId)) return;
  if (isKnownUniqueCompletion(tabId, changeInfo, tab)) return;
  // Supersede stale reads before a queued close can act on the old
  // destination. A repeated notification of the same committed URL must
  // leave the existing queue's choice of survivor intact.
  if (lifecycleReads.size && lifecycleReads.has(tabId) &&
      (tabManager._hasPendingTabNavigation(tab) ||
       (changeInfo.url && changeInfo.url !== tabManager.urlCache.get(tabId)?.url.href))) {
    lifecycleReads.delete(tabId);
  }
  return processTabUpdate(tabId, changeInfo);
});

async function processTabUpdate(tabId, changeInfo) {
  // A complete event can supersede the URL event while cache initialization
  // is pending; carry the navigation signal forward if it is still current.
  const token = {
    eventUrl: changeInfo.url || pendingTabUpdateTokens.get(tabId)?.eventUrl
  };
  pendingTabUpdateTokens.set(tabId, token);
  try {
    await ensureTabCacheInitialized();
    if (pendingTabUpdateTokens.get(tabId) !== token) return;

    // The event snapshot predates the asynchronous cache initialization.
    // Re-read the live tab instead of restoring its old URL/window or even
    // resurrecting a cache entry for a closed tab.
    const liveTab = await chrome.tabs.get(tabId);
    if (pendingTabUpdateTokens.get(tabId) !== token ||
        !tabManager._isValidTabForProcessing(liveTab)) return;
    const liveUrlString = tabManager._getTabUrlString(liveTab);
    const cachedUrl = tabManager.urlCache.get(tabId)?.url;
    const liveUrl = cachedUrl?.href === liveUrlString ? cachedUrl : tabManager._tryParseUrl(liveUrlString);
    const eventUrl = token.eventUrl === liveUrlString ? liveUrl : tabManager._tryParseUrl(token.eventUrl);
    const operation = tabManager.handleTabUpdate(liveTab, {
      currentBecameDuplicate: Boolean(eventUrl && liveUrl && eventUrl.href === liveUrl.href),
      parsedLiveUrl: liveUrl
    });
    if (operation) await operation;
  } catch (error) {
    if (pendingTabUpdateTokens.get(tabId) !== token) return;
    if (tabManager._isTabNotFoundError(error)) {
      tabManager._removeUrlFromCache(tabId);
      tabManager._forgetTabCreationOrder(tabId);
    } else {
      console.warn('LunaTools: 갱신된 탭 확인 실패', error);
    }
  } finally {
    if (pendingTabUpdateTokens.get(tabId) === token) pendingTabUpdateTokens.delete(tabId);
  }
}

if (chrome.tabs.onReplaced) {
  chrome.tabs.onReplaced.addListener(async (addedTabId, removedTabId) => {
    recordBadgeTabChange(removedTabId, false);
    recordBadgeTabChange(addedTabId, true);
    void updateTabCountBadge();
    invalidateTabReads(removedTabId);
    tabManager._transferTabCreationOrder(removedTabId, addedTabId);
    const scope = beginLifecycleRead(addedTabId);
    try {
      await ensureTabCacheInitialized();
      const cachedInfo = tabManager.urlCache.get(removedTabId);
      if (cachedInfo) tabManager._removeUrlFromCache(removedTabId, cachedInfo.url);
      if (lifecycleReads.get(addedTabId) !== scope) return;
      const addedTab = await chrome.tabs.get(addedTabId);
      if (lifecycleReads.get(addedTabId) !== scope) return;
      await tabManager.handleTabUpdate(addedTab);
    } catch (error) {
      if (!tabManager._isTabNotFoundError(error)) {
        console.warn("LunaTools: 교체된 탭 캐시 갱신 실패", error);
      }
    } finally {
      endLifecycleRead(addedTabId, scope);
    }
  });
}

chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
  recordBadgeTabChange(tabId, false);
  invalidateTabReads(tabId);
  void updateTabCountBadge();
  tabManager.handleTabRemoved(tabId, removeInfo);
});

chrome.tabs.onAttached.addListener(async (tabId, attachInfo) => {
  const scope = beginLifecycleRead(tabId);
  try {
    await ensureTabCacheInitialized();
    if (lifecycleReads.get(tabId) !== scope) return;
    const tab = await chrome.tabs.get(tabId);
    if (tab && lifecycleReads.get(tabId) === scope) {
        // onAttached 자체가 이 탭이 방금 대상 창에 들어왔다는 확정 신호입니다.
        // MV3 서비스 워커가 이 이벤트로 깨어난 경우 initializeCache()는 이미
        // 이동이 끝난 상태를 읽으므로 캐시만으로는 기존 탭과 이동 탭을 구분할 수 없습니다.
        await tabManager.handleTabUpdate(tab, { currentBecameDuplicate: true });
    }
  } catch (error) {
    if (lifecycleReads.get(tabId) === scope && tabManager._isTabNotFoundError(error)) {
      const cachedInfo = tabManager.urlCache.get(tabId);
      if (cachedInfo) tabManager._removeUrlFromCache(tabId, cachedInfo.url);
    }
  } finally {
    endLifecycleRead(tabId, scope);
  }
});

chrome.tabs.onDetached.addListener((tabId, detachInfo) => {
  invalidateTabReads(tabId);
  tabManager.pendingDuplicateNavigation.delete(tabId);
  const cachedInfo = tabManager.urlCache.get(tabId);

  if (!cachedInfo) return;

  // A tab can be detached before it is attached to a new window. Removing the
  // stale reverse-URL entry prevents duplicate-tab cleanup and window sorting
  // from acting on the tab as if it still belonged to the old window.
  if (!detachInfo || cachedInfo.windowId === detachInfo.oldWindowId) {
    tabManager._removeUrlFromCache(tabId, cachedInfo.url);
  }
});
