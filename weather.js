(function WeatherApp() {
    'use strict';

    // --- CONFIGURATION ---
    const CONFIG = {
        API_BASE_URL: "https://api.open-meteo.com/v1/forecast",
        ARCHIVE_API_BASE_URL: "https://archive-api.open-meteo.com/v1/archive",
        AIR_QUALITY_API_BASE_URL: "https://air-quality-api.open-meteo.com/v1/air-quality",
        PARTICLE_DENSITY_SNOW_DIVISOR: 25000,
        PARTICLE_DENSITY_RAIN_DIVISOR: 18000,
        MAX_PARTICLES: 250,
        MODAL_ACTIVE_CLASS: 'active',
        REFRESH_INTERVAL_MINUTES: 60,
        REQUEST_TIMEOUT_MS: 15 * 1000,
        WEATHER_DETAIL_CACHE_KEY: 'weather_detail_cache_v8_trend_precip_priority_notice_fit',
        AIR_QUALITY_CACHE_KEY: 'air_quality_cache_v4',
        WMO_MAP: {0:{description:"맑음",icon:"☀️",effect:null},1:{description:"대체로 맑음",icon:"🌤️",effect:null},2:{description:"부분적 흐림",icon:"🌥️",effect:null},3:{description:"흐림",icon:"☁️",effect:null},45:{description:"안개",icon:"🌫️",effect:null},48:{description:"서리 안개",icon:"🌫️❄️",effect:null},51:{description:"가벼운 가랑비",icon:"💧",effect:"rain"},53:{description:"보통 가랑비",icon:"💧",effect:"rain"},55:{description:"강한 가랑비",icon:"💧",effect:"rain"},56:{description:"가벼운 어는 가랑비",icon:"🥶💧",effect:"rain_snow"},57:{description:"강한 어는 가랑비",icon:"🥶💧",effect:"rain_snow"},61:{description:"가벼운 비",icon:"🌧️",effect:"rain"},63:{description:"보통 비",icon:"🌧️",effect:"rain"},65:{description:"강한 비",icon:"🌧️",effect:"rain"},66:{description:"가벼운 어는 비",icon:"🥶🌧️",effect:"rain_snow"},67:{description:"강한 어는 비",icon:"🥶🌧️",effect:"rain_snow"},71:{description:"가벼운 눈",icon:"❄️",effect:"snow"},73:{description:"보통 눈",icon:"❄️",effect:"snow"},75:{description:"강한 눈",icon:"❄️",effect:"snow"},77:{description:"싸락눈",icon:"❄️",effect:"snow"},80:{description:"가벼운 소나기",icon:"🌦️",effect:"rain"},81:{description:"보통 소나기",icon:"🌦️",effect:"rain"},82:{description:"강한 소나기",icon:"⛈️",effect:"rain"},85:{description:"가벼운 소낙눈",icon:"🌨️",effect:"snow"},86:{description:"강한 소낙눈",icon:"🌨️",effect:"snow"},95:{description:"뇌우",icon:"⛈️",effect:"rain"},96:{description:"가벼운 우박 동반 뇌우",icon:"⛈️🧊",effect:"rain"},97:{description:"강한 뇌우",icon:"⛈️",effect:"rain"},99:{description:"강한 우박 동반 뇌우",icon:"⛈️🧊",effect:"rain"}},
        // [수정] WHO 기준으로 미세먼지 등급 기준을 변경합니다.
        AQI_WHO_STANDARDS: {
            pm2_5: [
                { limit: 9, level: '좋음', class: 'level-good' },
                { limit: 15, level: '보통', class: 'level-moderate' },
                { limit: 50, level: '나쁨', class: 'level-unhealthy' },
                { limit: Infinity, level: '매우 나쁨', class: 'level-very-unhealthy' }
            ],
            pm10: [
                { limit: 22, level: '좋음', class: 'level-good' },
                { limit: 45, level: '보통', class: 'level-moderate' },
                { limit: 100, level: '나쁨', class: 'level-unhealthy' },
                { limit: Infinity, level: '매우 나쁨', class: 'level-very-unhealthy' }
            ]
        }
    };
    
    const urlParams = new URLSearchParams(window.location.search);
    const parseCoordinateParam = (value, min, max) => {
        const rawValue = String(value ?? '').trim();
        // 부모 화면이 숫자를 URL로 직렬화하면 0.0000001 등은 1e-7로 표현됩니다.
        // 유한한 십진수(지수 표기 포함)만 허용하고 아래에서 좌표 범위를 검사합니다.
        if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(rawValue)) return null;
        const numberValue = Number(rawValue);
        return Number.isFinite(numberValue) && numberValue >= min && numberValue <= max ? numberValue : null;
    };
    const LAT = parseCoordinateParam(urlParams.get('lat'), -90, 90);
    const LON = parseCoordinateParam(urlParams.get('lon'), -180, 180);
    const THEME = urlParams.get('theme') === 'dark' ? 'dark' : 'light';
    const getClosestElement = (target, selector) => {
        const isTextNode = typeof Node !== 'undefined' && target?.nodeType === Node.TEXT_NODE;
        const element = isTextNode ? target.parentElement : target;
        return element && typeof element.closest === 'function' ? element.closest(selector) : null;
    };

    // ResizeObserver 알림 안에서 DOM 크기를 바꾸면 같은 렌더링 단계에서
    // 다시 관찰 알림이 생길 수 있습니다. 프레임당 한 번만 레이아웃을 갱신합니다.
    function scheduleLayoutUpdate(update) {
        let frame = null;
        return () => {
            if (frame !== null) return;
            frame = requestAnimationFrame(() => {
                frame = null;
                update();
            });
        };
    }

    const clearWeatherCaches = () => {
        try {
            localStorage.removeItem(CONFIG.WEATHER_DETAIL_CACHE_KEY);
            localStorage.removeItem(CONFIG.AIR_QUALITY_CACHE_KEY);
        } catch (removeError) {
            console.warn('날씨 캐시 삭제 실패:', removeError);
        }
    };

    const removeWeatherCacheEntry = (key) => {
        try {
            localStorage.removeItem(key);
        } catch (removeError) {
            console.warn('날씨 캐시 정리 실패:', removeError);
        }
    };

    const hasValidTimeSeries = (section, requiredFields) => {
        if (!section || typeof section !== 'object' || !Array.isArray(section.time) || section.time.length === 0) {
            return false;
        }
        const itemCount = section.time.length;
        const hasValidTimes = section.time.every(time => (
            typeof time === 'string'
            && time.trim() !== ''
            && !Number.isNaN(new Date(time).getTime())
        ));
        return hasValidTimes && requiredFields.every(field => (
            Array.isArray(section[field]) && section[field].length >= itemCount
        ));
    };

    const isWeatherCachePayloadValid = data => {
        if (!data || typeof data !== 'object') return false;
        const current = data.current || data.current_weather;
        const temperature = current?.temperature_2m ?? current?.temperature;
        const weatherCode = current?.weather_code ?? current?.weathercode;
        const isDay = toFiniteNumber(current?.is_day);
        return Boolean(
            current
            && typeof current === 'object'
            && typeof current.time === 'string'
            && current.time.trim() !== ''
            && !Number.isNaN(new Date(current.time).getTime())
            && toFiniteNumber(temperature) !== null
            && toFiniteNumber(weatherCode) !== null
            && (isDay === 0 || isDay === 1)
            && hasValidTimeSeries(data.hourly, [
                'temperature_2m',
                'precipitation_probability',
                'weather_code',
                'is_day'
            ])
            && hasValidTimeSeries(data.daily, [
                'weather_code',
                'temperature_2m_max',
                'temperature_2m_min'
            ])
        );
    };

    const isAirQualityCachePayloadValid = data => Boolean(
        data
        && typeof data === 'object'
        && data.current
        && typeof data.current === 'object'
        && hasValidTimeSeries(data.hourly, ['pm10', 'pm2_5', 'us_aqi'])
    );

    // 위치의 현지 날짜는 PC의 시간대와 다를 수 있습니다.
    function getWeatherLocalDate(timestamp, timezone) {
        if (!Number.isFinite(timestamp) || typeof timezone !== 'string' || !timezone) return null;
        try {
            const parts = new Intl.DateTimeFormat('en-CA', {
                timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit'
            }).formatToParts(timestamp);
            const part = type => parts.find(item => item.type === type)?.value;
            return `${part('year')}-${part('month')}-${part('day')}`;
        } catch { return null; }
    }

    function isWeatherCacheForLocalToday(data, now) {
        const today = getWeatherLocalDate(now, data?.timezone);
        const currentTime = (data?.current_weather || data?.current)?.time;
        // 자정을 지난 응답은 일별 예보와 현재 모델 자료의 날짜가 모두 맞아야 합니다.
        return today !== null
            && Number.isFinite(parseWeatherWallTime(currentTime))
            && currentTime.slice(0, 10) === today
            && (!data.daily || data.daily.time?.[0] === today);
    }

    const readFreshWeatherCache = (key, now, payloadValidator) => {
        const cachedString = localStorage.getItem(key);
        if (!cachedString) return null;

        try {
            const parsed = JSON.parse(cachedString);
            const timestamp = toFiniteNumber(parsed?.timestamp);
            const cachedLat = toFiniteNumber(parsed?.lat);
            const cachedLon = toFiniteNumber(parsed?.lon);
            const age = now - timestamp;
            const isValid = cachedLat !== null
                && cachedLon !== null
                && cachedLat === LAT
                && cachedLon === LON
                && timestamp !== null
                && age >= 0
                && age < CONFIG.REFRESH_INTERVAL_MINUTES * 60 * 1000
                && payloadValidator(parsed?.data)
                && isWeatherCacheForLocalToday(parsed.data, now);

            if (isValid) {
                // 검증에는 숫자로 정규화한 값을 사용하면서 원본 문자열을 그대로 반환하면
                // Date 생성 시 Invalid Date가 되거나 좌표/시각의 타입이 호출 경로마다 달라집니다.
                return { ...parsed, timestamp, lat: cachedLat, lon: cachedLon };
            }
        } catch (error) {
            console.warn(`날씨 캐시(${key})를 읽지 못해 새로 갱신합니다.`, error);
        }

        // 시계가 뒤로 바뀌어 미래 타임스탬프가 되었거나 페이로드가 손상된 캐시는
        // 유효한 1시간 캐시로 간주하지 않고 제거한 뒤 네트워크에서 다시 가져옵니다.
        removeWeatherCacheEntry(key);
        return null;
    };

    // 날씨와 대기질은 서로 다른 시각의 캐시/응답이 한 화면에 함께 쓰일 수 있습니다.
    // 화면의 "마지막 업데이트"는 가장 오래된 실제 원본보다 새롭게 표시되어서는 안 됩니다.
    const getOldestWeatherSourceTimestamp = (...timestamps) => {
        const validTimestamps = timestamps
            .map(toFiniteNumber)
            .filter(timestamp => timestamp !== null && timestamp > 0);
        return validTimestamps.length > 0 ? Math.min(...validTimestamps) : Date.now();
    };


    const ICON_ANIMATION_MAP = {
        '☀️': ['sun'],
        '☁️': ['anim-cloud-drift', 'gentleBob-active'],
        '🌥️': ['anim-cloud-drift', 'gentleBob-active'],
        '🌤️': ['anim-cloud-drift', 'gentleBob-active'],
        '🌧️': ['anim-rain-drop', 'gentleBob-active'],
        '💧': ['anim-rain-drop', 'gentleBob-active'],
        '🌦️': ['anim-rain-drop', 'gentleBob-active'],
        '⛈️': ['anim-rain-drop', 'gentleBob-active'],
        '❄️': ['anim-snow-flake', 'gentleBob-active'],
        '🌨️': ['anim-snow-flake', 'gentleBob-active'],
        'default': ['gentleBob-active']
    };

    // --- DOM ELEMENT CACHING ---
    const DOM = {
        appContainer: document.getElementById('appContainer'),
        loadingSkeleton: document.getElementById('loadingSkeleton'),
        forecastContainer: document.getElementById('forecastContainer'),
        forecastTrendNotice: document.getElementById('forecastTrendNotice'),
        twoWeekTrendSection: document.getElementById('twoWeekTrendSection'),
        twoWeekTrendList: document.getElementById('twoWeekTrendList'),
        errorMessage: document.getElementById('error'),
        weatherEffectsCanvas: document.getElementById('weather-effects-canvas'),
        hourlyModal: document.getElementById('hourlyModal'),
        closeModalButton: document.getElementById('closeModalButton'),
        hourlyForecastList: document.getElementById('hourlyForecastList'),
        modalTitle: document.getElementById('modalTitle'),
        aqiSection: document.getElementById('aqiSection'),
        themeToggleButton: document.getElementById('themeToggle'),
        lastUpdated: document.getElementById('lastUpdated'),
        mainTitle: document.getElementById('mainTitle'),
        subTitle: document.getElementById('subTitle'),
        currentWeatherIcon: document.getElementById('currentWeatherIcon'),
        currentTemp: document.getElementById('currentTemp'),
        currentWeatherDesc: document.getElementById('currentWeatherDesc'),
        currentApparentTemp: document.getElementById('currentApparentTemp'),
        currentHumidity: document.getElementById('currentHumidity'),
        currentWindSpeed: document.getElementById('currentWindSpeed'),
        currentWindDir: document.getElementById('currentWindDir'),
        currentPrecipitation: document.getElementById('currentPrecipitation'),
        currentTime: document.getElementById('currentTime'),
        detailedObservationGrid: document.getElementById('detailedObservationGrid'),
        weatherBriefingList: document.getElementById('weatherBriefingList'),
        weatherBriefingMoreSection: document.getElementById('weatherBriefingMoreSection'),
        weatherBriefingMoreList: document.getElementById('weatherBriefingMoreList'),
        next24HoursList: document.getElementById('next24HoursList'),
        weeklyTempChartCanvas: document.getElementById('weeklyTempChart'),
        hourlyTempChartCanvas: document.getElementById('hourlyTempChart'),
        currentPm10Value: document.getElementById('currentPm10Value'),
        currentPm10Level: document.getElementById('currentPm10Level'),
        currentPm25Value: document.getElementById('currentPm25Value'),
        currentPm25Level: document.getElementById('currentPm25Level'),
        currentUsAqiValue: document.getElementById('currentUsAqiValue'),
        currentUsAqiLevel: document.getElementById('currentUsAqiLevel'),
        currentUvValue: document.getElementById('currentUvValue'),
        currentUvLabel: document.getElementById('currentUvLabel'),
        currentUvLevel: document.getElementById('currentUvLevel'),
        currentNo2Value: document.getElementById('currentNo2Value'),
        currentNo2Note: document.getElementById('currentNo2Note'),
        currentOzoneValue: document.getElementById('currentOzoneValue'),
        currentOzoneNote: document.getElementById('currentOzoneNote'),
        outfitWeatherSection: document.getElementById('outfitWeatherSection'),
        outfitClosetGrid: document.getElementById('outfitClosetGrid'),
        outfitPieceCount: document.getElementById('outfitPieceCount'),
        outfitBasisPill: document.getElementById('outfitBasisPill'),
        outfitEmoji: document.getElementById('outfitEmoji'),
        outfitTitle: document.getElementById('outfitTitle'),
        outfitSummary: document.getElementById('outfitSummary'),
        outfitAdviceList: document.getElementById('outfitAdviceList'),
        outfitTipsList: document.getElementById('outfitTipsList'),
        outfitTagChips: document.getElementById('outfitTagChips'),
        outfitColdBar: document.getElementById('outfitColdBar'),
        outfitHeatBar: document.getElementById('outfitHeatBar'),
        outfitWeatherBar: document.getElementById('outfitWeatherBar'),
        outfitColdScore: document.getElementById('outfitColdScore'),
        outfitHeatScore: document.getElementById('outfitHeatScore'),
        outfitWeatherScore: document.getElementById('outfitWeatherScore'),
    };
    const weatherEffectsCtx = DOM.weatherEffectsCanvas.getContext('2d');

    // --- APP STATE ---
    const _appState = {
        hourlyFullData: null,
        airQualityFullData: null,
        weeklyTempChartInstance: null,
        hourlyTempChartInstance: null,
        weatherEffect: {
            animationFrameId: null,
            particles: [],
            currentEffectType: null
        }
    };


    const OUTFIT_GARMENTS = Object.freeze({
        heattech: { label: '히트텍/내의', note: '속부터 보온 🔥', art: 'heattech', emoji: '🔥' },
        tshirt: { label: '반팔 티셔츠', note: '가볍게 통풍 👕', art: 'tshirt', emoji: '👕' },
        longSleeve: { label: '긴팔 티셔츠', note: '기본 레이어 👚', art: 'longsleeve', emoji: '👚' },
        shirt: { label: '얇은 셔츠', note: '일교차 대응 🧺', art: 'shirt', emoji: '👔' },
        sweater: { label: '니트/맨투맨', note: '포근한 중간층 🧶', art: 'sweater', emoji: '🧶' },
        cardigan: { label: '가디건', note: '입고 벗기 쉬움 🌿', art: 'cardigan', emoji: '🧥' },
        jacket: { label: '자켓/바람막이', note: '바람 차단 🌬️', art: 'jacket', emoji: '🧥' },
        coat: { label: '코트', note: '쌀쌀한 날씨용 🧥', art: 'coat', emoji: '🧥' },
        padding: { label: '패딩/롱패딩', note: '강력 방한 🧊', art: 'padding', emoji: '🧥' },
        raincoat: { label: '방수 겉옷', note: '비바람 대비 ☔', art: 'raincoat', emoji: '🧥' },
        pants: { label: '긴바지', note: '무난한 하의 👖', art: 'pants', emoji: '👖' },
        linen: { label: '얇은 긴바지', note: '린넨/면 추천 🌬️', art: 'linen', emoji: '👖' },
        shorts: { label: '반바지', note: '더운 날 시원하게 🩳', art: 'shorts', emoji: '🩳' },
        scarf: { label: '목도리', note: '목 보온 🧣', art: 'scarf', emoji: '🧣' },
        gloves: { label: '장갑', note: '손끝 방한 🧤', art: 'gloves', emoji: '🧤' },
        cap: { label: '모자', note: '햇빛/보온 🧢', art: 'cap', emoji: '🧢' },
        umbrella: { label: '우산', note: '비·눈 대비 ☂️', art: 'umbrella', emoji: '☂️' },
        shoes: { label: '운동화', note: '걷기 편하게 👟', art: 'shoes', emoji: '👟' },
        boots: { label: '방수 신발/부츠', note: '눈·비·추위 대응 🥾', art: 'boots', emoji: '🥾' },
        sunglasses: { label: '선글라스', note: '햇빛 강할 때 😎', art: 'sunglasses', emoji: '😎' },
        socks: { label: '도톰한 양말', note: '발 보온 🧦', art: 'socks', emoji: '🧦' }
    });

    const OUTFIT_BANDS = Object.freeze([
        {
            max: -5,
            emoji: '🧊',
            title: '강력 방한 모드',
            summary: '체감 온도가 매우 낮습니다. 롱패딩급 겉옷과 보온 소품을 모두 챙기시는 편이 좋습니다.',
            pieces: ['heattech', 'sweater', 'padding', 'pants', 'socks', 'scarf', 'gloves', 'boots', 'cap'],
            advice: ['롱패딩 또는 두꺼운 패딩을 가장 바깥에 입어 주세요.', '상의는 내의 + 니트/맨투맨처럼 2겹 이상이 좋습니다.', '목도리·장갑·도톰한 양말로 노출 부위를 줄이면 체감 추위가 크게 줄어듭니다.'],
            tips: ['실외 대기 시간이 길다면 핫팩 🔥도 유용합니다.', '빙판 가능성이 있으면 미끄럼 적은 신발을 고르세요.'],
            cold: 96,
            heat: 4
        },
        {
            max: 0,
            emoji: '🥶',
            title: '두꺼운 겨울 외투 추천',
            summary: '매우 춥게 느껴질 수 있어 패딩이나 두꺼운 코트가 어울립니다.',
            pieces: ['heattech', 'sweater', 'padding', 'pants', 'socks', 'scarf', 'gloves', 'boots'],
            advice: ['패딩, 두꺼운 코트, 누빔 점퍼 중 하나는 꼭 입어 주세요.', '속에는 긴팔 이너와 니트류를 겹쳐 입으면 안정적입니다.', '바람이 있으면 목 주변 보온이 특히 중요합니다.'],
            tips: ['실내가 더울 수 있으니 안쪽은 벗기 쉬운 레이어로 구성하세요.', '손이 자주 시리면 장갑 🧤을 챙기시는 편이 좋습니다.'],
            cold: 88,
            heat: 8
        },
        {
            max: 5,
            emoji: '🧥',
            title: '코트·패딩이 편한 쌀쌀함',
            summary: '체감상 겨울 느낌이 남아 있습니다. 두꺼운 겉옷을 중심으로 입으시면 무난합니다.',
            pieces: ['longSleeve', 'sweater', 'coat', 'pants', 'socks', 'scarf', 'shoes'],
            advice: ['울코트, 두꺼운 자켓, 가벼운 패딩이 잘 맞습니다.', '니트나 맨투맨을 안에 입어 체온을 유지하세요.', '오래 걷는 일정이면 발목이 드러나지 않는 양말을 추천합니다.'],
            tips: ['아침·밤 외출이라면 목도리 🧣를 추가하세요.', '추위를 많이 타시면 히트텍을 한 겹 더하세요.'],
            cold: 78,
            heat: 14
        },
        {
            max: 10,
            emoji: '🍂',
            title: '가벼운 겨울/초봄 레이어',
            summary: '꽤 쌀쌀합니다. 자켓이나 트렌치, 도톰한 니트를 조합해 주세요.',
            pieces: ['longSleeve', 'sweater', 'jacket', 'pants', 'socks', 'shoes'],
            advice: ['자켓·트렌치·가벼운 코트 같은 겉옷이 필요합니다.', '상의는 긴팔 + 니트/맨투맨 조합이 안정적입니다.', '바람이 강하면 얇은 바람막이를 추가하면 좋습니다.'],
            tips: ['실내 활동이 많다면 겉옷을 벗기 쉬운 조합으로 입으세요.', '손발이 찬 편이면 양말을 조금 두껍게 신으세요.'],
            cold: 64,
            heat: 24
        },
        {
            max: 15,
            emoji: '🌼',
            title: '가디건·자켓이 딱 좋은 날',
            summary: '선선한 편입니다. 얇은 겉옷을 챙기면 하루 종일 편합니다.',
            pieces: ['longSleeve', 'shirt', 'cardigan', 'pants', 'shoes'],
            advice: ['긴팔 티셔츠나 셔츠 위에 가디건·자켓을 걸치세요.', '하의는 긴바지나 슬랙스가 무난합니다.', '해가 지면 서늘해질 수 있어 겉옷을 챙기는 편이 좋습니다.'],
            tips: ['카페·지하철처럼 실내외 온도차가 있으면 레이어가 유리합니다.', '가방에 넣기 쉬운 얇은 겉옷을 추천합니다.'],
            cold: 48,
            heat: 36
        },
        {
            max: 20,
            emoji: '🌤️',
            title: '얇은 겉옷 또는 긴팔 단독',
            summary: '대체로 쾌적합니다. 긴팔 단독도 가능하지만 바람이 있으면 얇은 겉옷이 좋습니다.',
            pieces: ['longSleeve', 'shirt', 'cardigan', 'linen', 'shoes'],
            advice: ['긴팔 티셔츠, 셔츠, 얇은 니트가 잘 맞습니다.', '얇은 가디건이나 셔츠형 아우터를 챙기면 온도 변화에 대응하기 쉽습니다.', '두꺼운 외투는 실내에서 덥게 느껴질 수 있습니다.'],
            tips: ['걷는 시간이 길면 땀이 차지 않는 면·린넨 소재가 좋습니다.', '밤늦게 귀가하면 얇은 겉옷을 챙기세요.'],
            cold: 30,
            heat: 50
        },
        {
            max: 24,
            emoji: '😊',
            title: '가벼운 옷차림 추천',
            summary: '따뜻하고 활동하기 좋은 날씨입니다. 반팔 위에 얇은 셔츠를 걸쳐도 좋습니다.',
            pieces: ['tshirt', 'shirt', 'linen', 'shoes'],
            advice: ['반팔 또는 얇은 긴팔이 적당합니다.', '실내 냉방이 걱정되면 얇은 셔츠나 가디건을 하나 챙기세요.', '하의는 얇은 면바지나 린넨 바지가 편합니다.'],
            tips: ['햇빛이 강하면 모자 🧢가 유용합니다.', '많이 걷는다면 통풍 좋은 신발을 추천합니다.'],
            cold: 18,
            heat: 62
        },
        {
            max: 28,
            emoji: '☀️',
            title: '초여름처럼 가볍게',
            summary: '따뜻하거나 약간 덥게 느껴질 수 있습니다. 통풍 좋은 상의와 얇은 하의를 추천합니다.',
            pieces: ['tshirt', 'linen', 'cap', 'shoes'],
            advice: ['반팔, 얇은 셔츠, 린넨 소재가 잘 맞습니다.', '두꺼운 데님이나 니트는 답답할 수 있습니다.', '햇빛이 강하면 모자나 선글라스를 챙기세요.'],
            tips: ['습도가 높으면 몸에 붙지 않는 여유 있는 핏이 좋습니다.', '물병 💧을 챙기면 장시간 외출에 도움이 됩니다.'],
            cold: 8,
            heat: 76
        },
        {
            max: 32,
            emoji: '🌴',
            title: '더운 날씨 · 통풍 우선',
            summary: '덥습니다. 반팔, 반바지, 린넨처럼 가볍고 잘 마르는 소재를 추천합니다.',
            pieces: ['tshirt', 'shorts', 'cap', 'sunglasses', 'shoes'],
            advice: ['반팔과 반바지 또는 얇은 린넨 하의를 추천합니다.', '몸에 달라붙는 두꺼운 소재는 피하는 편이 좋습니다.', '모자·선글라스 등 햇빛 차단 아이템을 챙기세요.'],
            tips: ['땀이 많다면 여벌 티셔츠 👕도 좋습니다.', '뜨거운 시간대에는 그늘 위주로 이동하세요.'],
            cold: 3,
            heat: 90
        },
        {
            max: Infinity,
            emoji: '🔥',
            title: '폭염 대비 가벼운 차림',
            summary: '매우 덥게 느껴질 수 있습니다. 최대한 가볍고 통풍·흡습이 좋은 옷차림이 좋습니다.',
            pieces: ['tshirt', 'shorts', 'cap', 'sunglasses', 'shoes'],
            advice: ['통풍 좋은 반팔과 반바지를 추천합니다.', '검고 두꺼운 옷보다는 밝고 얇은 소재가 편합니다.', '모자, 선글라스, 물을 꼭 챙기세요.'],
            tips: ['장시간 야외 활동은 무리하지 마시고 휴식 시간을 자주 두세요.', '냉방 실내를 오래 이용한다면 아주 얇은 셔츠를 추가해도 좋습니다.'],
            cold: 0,
            heat: 100
        }
    ]);

    const THUNDERSTORM_CODES = new Set([95, 96, 97, 99]);
    const WET_WEATHER_CODES = new Set([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82, ...THUNDERSTORM_CODES]);
    const SNOW_WEATHER_CODES = new Set([71, 73, 75, 77, 85, 86]);
    const OUTFIT_SUNNY_CODES = new Set([0, 1]);
    const VERY_LOW_VISIBILITY_METERS = 1000;
    const LOW_VISIBILITY_METERS = 5000;

    // --- UTILITY FUNCTIONS ---
    // 두 날짜 선택 영역은 동일한 탭 접근성/키보드 동작을 사용합니다.
    function bindWeatherPeriodTabs(tabList, panel, onSelect) {
        if (!tabList || !panel) return;
        const tabs = [...tabList.querySelectorAll('[role="tab"]')];
        const select = tab => {
            if (!tab || tab.getAttribute('aria-selected') === 'true') return;
            for (const other of tabs) {
                other.setAttribute('aria-selected', String(other === tab));
                other.tabIndex = other === tab ? 0 : -1;
            }
            panel.setAttribute('aria-labelledby', tab.id);
            onSelect(tab.dataset.period);
        };
        tabs.forEach((tab, index) => {
            tab.addEventListener('click', () => select(tab));
            tab.addEventListener('keydown', event => {
                let next;
                if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
                else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
                else if (event.key === 'Home') next = 0;
                else if (event.key === 'End') next = tabs.length - 1;
                else return;
                event.preventDefault();
                tabs[next].focus();
                select(tabs[next]);
            });
        });
    }

    function getWeatherDetails(wmoCode, isDay = true) {
        const normalizedCode = toFiniteNumber(wmoCode);
        if (normalizedCode === null) {
            return { description: '정보 없음', icon: '❓', effect: null };
        }
        const details = CONFIG.WMO_MAP[normalizedCode];
        if (details) {
            let icon = details.icon;
            if (!isDay) {
                if (normalizedCode === 0) icon = "🌙";
                else if (normalizedCode === 1) icon = "☁️🌙";
            }
            return { ...details, icon };
        }
        return { description: `코드 ${normalizedCode}`, icon: "❓", effect: null };
    }

    // API의 오프셋 없는 ISO 시각은 조회 위치의 벽시계 시각입니다.
    // UTC를 계산용 좌표계로만 사용해 PC의 DST/시간대 보정을 적용하지 않습니다.
    function parseWeatherWallTime(value) {
        if (typeof value !== 'string' || !value.trim()) return NaN;
        const text = value.trim();
        const local = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(text);
        return Date.parse(local ? `${text}Z` : text);
    }

    function formatTime(dateString, includeSeconds = false) {
        const timestamp = parseWeatherWallTime(dateString);
        if (!Number.isFinite(timestamp)) return "N/A";
        const date = new Date(timestamp);
        const time = date.toISOString().slice(11, includeSeconds ? 19 : 16);
        return time;
    }

    function degreesToCardinal(deg) {
        if (typeof deg !== 'number' || isNaN(deg)) return "N/A";
        const cardinals = ["북", "북북동", "북동", "동북동", "동", "동남동", "남동", "남남동", "남", "남남서", "남서", "서남서", "서", "서북서", "북서", "북북서"];
        return cardinals[Math.round(deg / 22.5) % 16];
    }
    
    function getAqiLevel(pollutant, value) {
        if (value == null || isNaN(value)) {
            return { level: '정보 없음', class: 'level-default' };
        }
        const standards = CONFIG.AQI_WHO_STANDARDS[pollutant];
        if (!standards) {
            return { level: '기준 없음', class: 'level-default' };
        }
        for (const standard of standards) {
            if (value <= standard.limit) {
                return { level: standard.level, class: standard.class };
            }
        }
        return { level: '정보 없음', class: 'level-default' };
    }

    function escapeHTML(value) {
        if (window.MothNoteSanitizer?.escapeHtml) {
            return window.MothNoteSanitizer.escapeHtml(value);
        }
        return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#039;'
        }[ch]));
    }

    function setSafeHTML(target, html) {
        if (!target) return;
        const value = String(html ?? '');
        if (!value) {
            target.textContent = '';
            return;
        }
        if (window.MothNoteSanitizer?.setSanitizedRichHtml) {
            window.MothNoteSanitizer.setSanitizedRichHtml(target, value);
            return;
        }
        if (!setSafeHTML.warnedAboutMissingSanitizer) {
            console.warn('MothNote sanitizer is unavailable; rendering HTML content as plain text.');
            setSafeHTML.warnedAboutMissingSanitizer = true;
        }
        target.textContent = value;
    }

    function toFiniteNumber(value) {
        if (typeof value !== 'number' && typeof value !== 'string') return null;
        if (typeof value === 'string' && value.trim() === '') return null;
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    }

    function formatNumber(value, digits = 0, fallback = '—') {
        const number = toFiniteNumber(value);
        return number === null ? fallback : number.toFixed(digits);
    }

    function formatWithUnit(value, digits = 0, unit = '', fallback = '—') {
        const number = formatNumber(value, digits, fallback);
        return number === fallback ? fallback : `${number}${unit}`;
    }

    function calculateDewPoint(tempC, humidityPercent) {
        const temp = toFiniteNumber(tempC);
        const humidity = toFiniteNumber(humidityPercent);
        if (temp === null || humidity === null || humidity <= 0) return null;
        const a = 17.625;
        const b = 243.04;
        const gamma = Math.log(humidity / 100) + (a * temp) / (b + temp);
        return (b * gamma) / (a - gamma);
    }

    function calculateWindChill(tempC, windKmh) {
        const temp = toFiniteNumber(tempC);
        const wind = toFiniteNumber(windKmh);
        if (temp === null || wind === null || temp > 10 || wind < 4.8) return null;
        return 13.12 + (0.6215 * temp) - (11.37 * (wind ** 0.16)) + (0.3965 * temp * (wind ** 0.16));
    }

    function getUvLevel(value) {
        const uv = toFiniteNumber(value);
        if (uv === null) return { level: '정보 없음', class: 'level-default', tone: '자외선 자료 없음' };
        if (uv < 3) return { level: '낮음', class: 'level-uv-low', tone: '야외활동 부담이 낮습니다' };
        if (uv < 6) return { level: '보통', class: 'level-uv-moderate', tone: '장시간 외출 시 차단이 좋습니다' };
        if (uv < 8) return { level: '높음', class: 'level-uv-high', tone: '자외선 차단을 권장합니다' };
        if (uv < 11) return { level: '매우 높음', class: 'level-uv-very-high', tone: '강한 차단이 필요합니다' };
        return { level: '위험', class: 'level-uv-extreme', tone: '야외활동 최소화를 권합니다' };
    }

    function getUsAqiLevel(value) {
        const aqi = toFiniteNumber(value);
        if (aqi === null) return { level: '정보 없음', class: 'level-default', tone: 'US AQI 자료 없음' };
        if (aqi <= 50) return { level: '좋음', class: 'level-good', tone: '대체로 쾌적합니다' };
        if (aqi <= 100) return { level: '보통', class: 'level-moderate', tone: '민감군은 컨디션을 살펴 주세요' };
        if (aqi <= 150) return { level: '민감군 나쁨', class: 'level-unhealthy', tone: '호흡기 민감군은 주의가 필요합니다' };
        if (aqi <= 200) return { level: '나쁨', class: 'level-very-unhealthy', tone: '장시간 야외활동을 줄여 주세요' };
        if (aqi <= 300) return { level: '매우 나쁨', class: 'level-very-unhealthy', tone: '외출 강도를 낮추는 편이 좋습니다' };
        return { level: '위험', class: 'level-very-unhealthy', tone: '실내 활동을 권합니다' };
    }


    function getOutfitAdvice(feelsLike) {
        const value = toFiniteNumber(feelsLike);
        if (value === null) return { tag: '확인 필요', tone: 'info', text: '체감온도 자료가 부족합니다. 실제 바람과 햇볕을 함께 확인하세요.' };
        if (value <= -5) return { tag: '혹한 대비', tone: 'danger', text: '두꺼운 외투, 장갑, 목도리처럼 노출 부위를 줄이는 옷차림이 좋습니다. 🧣' };
        if (value <= 5) return { tag: '매우 추움', tone: 'warn', text: '두꺼운 겉옷과 보온성 있는 이너를 추천드립니다. 🧥' };
        if (value <= 12) return { tag: '쌀쌀함', tone: 'info', text: '자켓이나 니트처럼 보온이 되는 겉옷이 편안합니다. 🧶' };
        if (value <= 20) return { tag: '선선함', tone: 'good', text: '가벼운 겉옷을 챙기면 아침·저녁 변화에 대응하기 좋습니다. 🧢' };
        if (value <= 27) return { tag: '쾌적', tone: 'good', text: '대체로 가벼운 옷차림이 좋고, 활동량이 많다면 통풍을 고려하세요. 👕' };
        if (value <= 32) return { tag: '더움', tone: 'warn', text: '통풍이 좋은 옷, 물, 모자 준비를 권합니다. 야외 장시간 활동은 쉬어가세요. 🧃' };
        return { tag: '폭염 체감', tone: 'danger', text: '그늘, 수분, 휴식이 중요합니다. 낮 시간대 무리한 야외활동은 피하는 편이 안전합니다. 🥵' };
    }


    function clampOutfitScore(value, min = 0, max = 100) {
        const number = toFiniteNumber(value);
        if (number === null) return min;
        return Math.max(min, Math.min(max, number));
    }

    function roundOutfitNumber(value, digits = 1) {
        const number = toFiniteNumber(value);
        if (number === null) return null;
        const scale = 10 ** digits;
        return Math.round(number * scale) / scale;
    }

    function getOutfitBaseBand(temp, feels) {
        const safeTemp = toFiniteNumber(temp) ?? toFiniteNumber(feels) ?? 18;
        const safeFeels = toFiniteNumber(feels) ?? safeTemp;
        const comfortTemp = roundOutfitNumber((safeFeels * 0.72) + (safeTemp * 0.28), 1);
        const band = OUTFIT_BANDS.find((item) => comfortTemp <= item.max) || OUTFIT_BANDS[OUTFIT_BANDS.length - 1];
        return { band, comfortTemp };
    }

    function dedupeOutfitPieces(pieces) {
        return [...new Set(pieces)].filter((key) => OUTFIT_GARMENTS[key]);
    }

    function scoreOutfitWeatherProtection({ code, precipitation, precipitationProbability, wind, gust, snowfall }) {
        let score = 10;
        if (WET_WEATHER_CODES.has(Number(code)) || (toFiniteNumber(precipitation) ?? 0) > 0 || (toFiniteNumber(precipitationProbability) ?? 0) >= 60) score += 45;
        if (SNOW_WEATHER_CODES.has(Number(code)) || (toFiniteNumber(snowfall) ?? 0) > 0) score += 22;
        if (THUNDERSTORM_CODES.has(Number(code))) score += 25;
        if ((toFiniteNumber(wind) ?? 0) >= 18) score += 18;
        if ((toFiniteNumber(gust) ?? 0) >= 30) score += 18;
        return clampOutfitScore(score);
    }

    function buildOutfitWeatherSnapshot(current, hourly, dailyData, aqiData) {
        const intervalIndex = getPrecipitationStartIndex(hourly, current?.time);
        if (!current) return null;
        const closestIndex = getClosestHourlyIndex(current.time, hourly);
        const air = getAirQualityMetrics(aqiData, dailyData, current.time);
        const temperature = current.temperature_2m ?? current.temperature ?? getHourlyValue(hourly, 'temperature_2m', closestIndex);
        const apparent = current.apparent_temperature ?? getHourlyValue(hourly, 'apparent_temperature', closestIndex) ?? temperature;
        const precipitation = current.precipitation ?? getHourlyValue(hourly, 'precipitation', closestIndex) ?? 0;
        const precipitationProbability = maxNextHourly(hourly, 'precipitation_probability', intervalIndex, 6) ?? 0;
        return {
            temperature_2m: temperature,
            apparent_temperature: apparent,
            relative_humidity_2m: current.relative_humidity_2m ?? getHourlyValue(hourly, 'relative_humidity_2m', closestIndex),
            precipitation,
            precipitation_probability: precipitationProbability,
            precipitation_probability_24h: maxNextHourly(hourly, 'precipitation_probability', intervalIndex, 24),
            snowfall: Math.max(toFiniteNumber(current.snowfall) ?? 0, sumNextHourly(hourly, 'snowfall', intervalIndex, 24) ?? 0),
            weather_code: current.weather_code ?? current.weathercode ?? getHourlyValue(hourly, 'weather_code', closestIndex),
            cloud_cover: current.cloud_cover ?? getHourlyValue(hourly, 'cloud_cover', closestIndex),
            wind_speed_10m: current.wind_speed_10m ?? current.windspeed ?? getHourlyValue(hourly, 'wind_speed_10m', closestIndex),
            wind_gusts_10m: current.wind_gusts_10m ?? getHourlyValue(hourly, 'wind_gusts_10m', closestIndex) ?? maxNextHourly(hourly, 'wind_gusts_10m', intervalIndex, 6),
            max_wind_gust_24h: Math.max(
                toFiniteNumber(maxNextHourly(hourly, 'wind_gusts_10m', intervalIndex, 24)) ?? 0,
                toFiniteNumber(current.wind_gusts_10m) ?? 0
            ),
            is_day: current.is_day ?? getHourlyValue(hourly, 'is_day', closestIndex) ?? 1,
            uv_index: air.uvValue ?? getHourlyValue(hourly, 'uv_index', closestIndex) ?? dailyData?.uv_index_max?.[0] ?? null,
            daily_high: dailyData?.temperature_2m_max?.[0] ?? null,
            daily_low: dailyData?.temperature_2m_min?.[0] ?? null,
            time: current.time
        };
    }

    // 날짜별 추천은 현재 스냅샷과 분리합니다. Open-Meteo의 ISO 시각은
    // 설정 위치의 현지 날짜이므로 PC 시간대나 자정 경계에 좌우되지 않습니다.
    function buildDailyOutfitSnapshot(date, periodLabel, hourly, dailyData) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) return null;
        const dayIndex = dailyData?.time?.indexOf(date) ?? -1;
        const start = Date.parse(date + 'T00:00:00Z');
        if (!Number.isFinite(start)) return null;
        const end = start + 86400000;
        const points = [], intervals = [], outdoors = [];
        for (const [index, time] of (hourly?.time ?? []).entries()) {
            const stamp = parseWeatherWallTime(time);
            if (stamp >= start && stamp < end) {
                points.push(index);
                const hour = new Date(stamp).getUTCHours();
                if (hour >= 6 && hour < 23) outdoors.push(index);
            }
            // 누적값·최댓값은 해당 시각으로 끝나는 직전 1시간에 해당합니다.
            if (stamp > start && stamp <= end) intervals.push(index);
        }
        const val = field => toFiniteNumber(dailyData?.[field]?.[dayIndex]);
        const values = (field, indices = points) => indices
            .map(index => toFiniteNumber(hourly?.[field]?.[index]))
            .filter(value => value !== null);
        const mean = data => data.length ? data.reduce((a,b) => a+b,0) / data.length : null;
        const min = data => data.length ? Math.min(...data) : null;
        const max = data => data.length ? Math.max(...data) : null;
        const sum = data => data.length ? data.reduce((a,b) => a+b,0) : null;
        const extreme = (dailyField, hourlyField, reducer, indices = points) =>
            reducer([val(dailyField), ...values(hourlyField, indices)].filter(value => value !== null));
        const midpoint = (low, high) => low !== null && high !== null && high >= low ? (low + high) / 2 : null;
        // 06~22시의 평균에 하위 25% 시각의 기온을 40% 섞어 다소 서늘한 시간에도 대응.
        const representative = data => {
            if (data.length < 8) return null;
            const ordered = [...data].sort((a,b) => a-b);
            const q25 = ordered[Math.floor((ordered.length - 1) * .25)];
            return mean(data) * .6 + q25 * .4;
        };
        const high = extreme('temperature_2m_max', 'temperature_2m', max);
        const low = extreme('temperature_2m_min', 'temperature_2m', min);
        const feelHigh = extreme('apparent_temperature_max', 'apparent_temperature', max);
        const feelLow = extreme('apparent_temperature_min', 'apparent_temperature', min);
        const outdoorTemps = values('temperature_2m', outdoors);
        const outdoorFeels = values('apparent_temperature', outdoors);
        const repTemp = representative(outdoorTemps);
        const repFeels = representative(outdoorFeels);
        const fallbackTemperature = (low, high, dailyMinField, dailyMaxField, field) => {
            const hasDailyRange = val(dailyMinField) !== null && val(dailyMaxField) !== null;
            return hasDailyRange || values(field).length >= 8 ? midpoint(low, high) : null;
        };
        const temp = repTemp ?? fallbackTemperature(low, high, 'temperature_2m_min', 'temperature_2m_max', 'temperature_2m');
        const feels = repFeels ?? fallbackTemperature(feelLow, feelHigh, 'apparent_temperature_min', 'apparent_temperature_max', 'apparent_temperature');
        if (temp === null && feels === null) return null;
        const code = val('weather_code');
        const codes = [...new Set([code, ...values('weather_code')].filter(value => value !== null))];
        const dayCodes = values('weather_code', points.filter(index => getHourlyValue(hourly, 'is_day', index) === 1));
        return {
            periodLabel, date,
            temperature_2m: temp,
            apparent_temperature: feels,
            relative_humidity_2m: mean(values('relative_humidity_2m', outdoors)),
            precipitation: val('precipitation_sum') ?? sum(values('precipitation', intervals)),
            precipitation_probability: extreme('precipitation_probability_max', 'precipitation_probability', max, intervals),
            snowfall: val('snowfall_sum') ?? sum(values('snowfall', intervals)),
            weather_code: code,
            codes, sunny: dayCodes.some(value => OUTFIT_SUNNY_CODES.has(value)),
            cloud_cover: mean(values('cloud_cover', outdoors)),
            wind_speed_10m: extreme('wind_speed_10m_max', 'wind_speed_10m', max),
            wind_gusts_10m: extreme('wind_gusts_10m_max', 'wind_gusts_10m', max, intervals),
            is_day: 1,
            uv_index: extreme('uv_index_max', 'uv_index', max),
            daily_high: high, daily_low: low, feelHigh, feelLow,
            sampleNote: repTemp !== null && repFeels !== null
                ? '06~22시 평균과 서늘한 시간대(하위 25%)를 반영'
                : '일부 시간별 자료 부족 · 일 최고·최저값 또는 실제 기온 보조',
            partial: outdoorTemps.length < 17 || outdoorFeels.length < 17
                || (val('precipitation_sum') === null && values('precipitation', intervals).length < 24)
                || (val('precipitation_probability_max') === null && values('precipitation_probability', intervals).length < 24)
                || (val('wind_gusts_10m_max') === null && values('wind_gusts_10m', intervals).length < 24)
                || (val('wind_speed_10m_max') === null && values('wind_speed_10m').length < 24)
                || (val('uv_index_max') === null && values('uv_index').length < 24)
        };
    }

    function makeOutfitRecommendation(weather) {
        const temp = toFiniteNumber(weather.temperature_2m);
        const feels = toFiniteNumber(weather.apparent_temperature) ?? temp;
        const humidity = toFiniteNumber(weather.relative_humidity_2m) ?? 0;
        const precipitation = toFiniteNumber(weather.precipitation) ?? 0;
        const precipitationProbability = toFiniteNumber(weather.precipitation_probability_24h ?? weather.precipitation_probability) ?? 0;
        const snowfall = toFiniteNumber(weather.snowfall) ?? 0;
        const wind = toFiniteNumber(weather.wind_speed_10m) ?? 0;
        const gust = toFiniteNumber(weather.max_wind_gust_24h ?? weather.wind_gusts_10m) ?? wind;
        const code = toFiniteNumber(weather.weather_code);
        const period = weather.periodLabel;
        const codes = Array.isArray(weather.codes) ? weather.codes : [code];
        const wetCode = codes.find(value => WET_WEATHER_CODES.has(value));
        const snowCode = codes.find(value => SNOW_WEATHER_CODES.has(value));
        const thunderCode = codes.find(value => THUNDERSTORM_CODES.has(value));
        const cloud = toFiniteNumber(weather.cloud_cover) ?? 0;
        const uv = toFiniteNumber(weather.uv_index);
        const isDay = Number(weather.is_day ?? 1);
        const { band, comfortTemp } = getOutfitBaseBand(temp, feels);
        const dailyHigh = toFiniteNumber(weather.daily_high);
        const dailyLow = toFiniteNumber(weather.daily_low);
        const dailyRange = dailyHigh !== null && dailyLow !== null ? dailyHigh - dailyLow : null;

        const pieces = [...band.pieces];
        const advice = [...band.advice];
        const tips = [...band.tips];
        const thermalTag = period
            ? (toFiniteNumber(weather.apparent_temperature) !== null ? '활동 시간대 체감 기준' : '실제 기온 보조')
            : '체감';
        const tags = [`🌡️ ${thermalTag} ${formatNumber(feels, 1, '--')}°C`, `🧮 추천 기준 ${formatNumber(comfortTemp, 1, '--')}°C`];

        if (period) {
            const useFeelRange = toFiniteNumber(weather.feelLow) !== null && toFiniteNumber(weather.feelHigh) !== null;
            const outdoorCold = useFeelRange ? weather.feelLow : dailyLow;
            const outdoorWarm = useFeelRange ? weather.feelHigh : dailyHigh;
            const coldBand = outdoorCold === null ? band : getOutfitBaseBand(dailyLow ?? outdoorCold, outdoorCold).band;
            // 기온 편차가 크면 기본 코디를 유지하면서 추운 시간용 보온품을 추가.
            if (outdoorCold !== null && outdoorCold <= comfortTemp - 4 && coldBand.max < band.max) {
                const warmerOuter = ['padding', 'coat', 'jacket', 'cardigan'].find(key => coldBand.pieces.includes(key));
                if (warmerOuter) {
                    // 겉옷은 여러 벌을 모두 착용하는 대신 더 보온성 높은 선택지로 교체.
                    for (const outer of ['padding', 'coat', 'jacket', 'cardigan']) {
                        const index = pieces.indexOf(outer);
                        if (index >= 0) pieces.splice(index, 1);
                    }
                    pieces.push(warmerOuter);
                }
                for (const key of ['heattech', 'sweater', 'pants', 'scarf', 'gloves', 'socks', 'boots']) {
                    if (coldBand.pieces.includes(key)) pieces.push(key);
                }
                advice.push(`아침·밤에는 ${formatWithUnit(outdoorCold, 1, '°C')}까지 서늘해질 수 있습니다. ${warmerOuter ? OUTFIT_GARMENTS[warmerOuter].label + ' 등' : '보온'}을 준비하고 따뜻할 때 벗기 쉽게 입으세요.`);
                tags.push('🧥 추운 시간 대비');
            }
            if (outdoorWarm !== null && outdoorWarm >= comfortTemp + 5) {
                const warmBand = getOutfitBaseBand(dailyHigh ?? outdoorWarm, outdoorWarm).band;
                if (warmBand.pieces.includes('tshirt') && comfortTemp > 10) pieces.push('tshirt');
                tips.push(`따뜻한 시간에는 ${formatWithUnit(outdoorWarm, 1, '°C')}까지 오를 수 있어 겉옷을 벗고 체온을 조절하세요.`);
            }
            if (outdoorCold !== null && outdoorWarm !== null) {
                tags.push(`↕️ ${useFeelRange ? '체감' : '기온'} ${formatNumber(outdoorCold,1)}~${formatNumber(outdoorWarm,1)}°C`);
            }
            if (weather.partial) tips.push('일부 시간별 예보가 부족합니다. 외출 전 최신 예보를 다시 확인해 주세요.');
        }

        const hasWetSignal = wetCode !== undefined || precipitation > 0 || precipitationProbability >= 55;
        if (hasWetSignal) {
            pieces.push('umbrella', feels <= 20 ? 'raincoat' : 'cap');
            const probabilityText = precipitationProbability > 0 ? `${period ? period + ' 최대' : '앞으로 24시간 최대'} 강수확률이 ${formatWithUnit(precipitationProbability, 0, '%')} 수준입니다.` : '강수 신호가 잡혀 있습니다.';
            advice.push(`${probabilityText} 우산 또는 방수 겉옷을 챙기시는 편이 좋습니다.`);
            tips.push('젖으면 체감 온도가 더 낮아질 수 있으니 신발과 양말도 신경 써 주세요.');
            tags.push('☔ 강수 대비');
        }

        if (snowCode !== undefined || snowfall > 0) {
            pieces.push('boots', 'gloves', 'scarf');
            advice.push('눈 신호가 있어 미끄럼 적고 물이 덜 스며드는 신발을 추천합니다.');
            tips.push('눈이 녹은 길에서는 발이 젖기 쉬우니 방수 신발이나 여분 양말을 고려하세요.');
            tags.push('❄️ 눈 대비');
        }

        if (thunderCode !== undefined) {
            advice.push('뇌우가 잡힌 상태라면 우산만 믿기보다 가능한 실내 이동 동선을 우선해 주세요.');
            tips.push('강풍과 낙뢰 가능성이 있으면 넓게 열린 공간은 피하는 편이 안전합니다.');
            tags.push('⛈️ 뇌우 주의');
        }

        if ((wind >= 18 || gust >= 30) && feels <= 22) {
            pieces.push('jacket');
            advice.push('바람이 체감 추위를 키울 수 있어 바람막이 성격의 겉옷이 유리합니다.');
            tags.push('🌬️ 바람 조정');
        }

        if (period && (wind >= 18 || gust >= 30) && feels > 22) {
            tips.push('바람이 강한 시간에는 너무 헐렁한 옷이나 모자에 주의하고, 이동 전 돌풍 예보를 확인해 주세요.');
            tags.push('🌬️ 강풍 대비');
        }
        if (period && gust >= 50) {
            tips.push('강한 돌풍이 예상됩니다. 우산이 뒤집힐 수 있으므로 방수 겉옷을 우선하고 실외 이동을 줄여 주세요.');
            tags.push('💨 강한 돌풍');
        }
        if (humidity >= 80 && feels >= 23) {
            advice.push('습도가 높아 끈적하게 느껴질 수 있으니 몸에 붙지 않는 통풍 좋은 옷을 고르세요.');
            tips.push('땀이 잘 마르는 소재와 여유 있는 핏이 쾌적합니다.');
            tags.push('💧 습도 높음');
        }

        if (isDay && (period
            ? (uv !== null && uv >= 6) || (weather.sunny && feels >= 20 && cloud <= 55)
            : (OUTFIT_SUNNY_CODES.has(code) || (uv !== null && uv >= 6)) && (cloud <= 55 || uv >= 6) && feels >= 20)) {
            pieces.push('cap', 'sunglasses');
            advice.push('햇빛이나 자외선이 강하게 느껴질 수 있어 모자나 선글라스를 챙기면 좋습니다.');
            tips.push('낮 시간대 야외 이동이 길면 그늘 휴식과 물을 함께 챙기세요.');
            tags.push('😎 햇빛 대비');
        }

        if (temp !== null && feels !== null && feels - temp <= -3 && feels <= 18) {
            advice.push('실제 기온보다 체감이 낮습니다. 얇은 겉옷 한 겹을 추가하면 안정적입니다.');
            tags.push('🧊 체감 낮음');
        }

        if (dailyRange !== null && dailyRange >= 10) {
            pieces.push(feels >= 20 ? 'shirt' : 'cardigan');
            tips.push(`${period ?? '오늘'} 일교차가 약 ${formatWithUnit(dailyRange, 1, '°C')}입니다. 낮과 밤에 벗고 입기 쉬운 레이어가 유리합니다.`);
            tags.push('🌗 일교차 큼');
        }

        const protection = scoreOutfitWeatherProtection({
            code: thunderCode ?? wetCode ?? snowCode ?? code,
            precipitation, precipitationProbability, wind, gust,
            snowfall: snowCode !== undefined ? Math.max(snowfall, .01) : snowfall
        });
        // 날짜별로 비·눈·일교차가 겹쳐도 중요한 추가 준비물을 누락하지 않습니다.
        const cleanPieces = period ? dedupeOutfitPieces(pieces) : dedupeOutfitPieces(pieces).slice(0, 9);
        const coldScore = clampOutfitScore(Math.round(band.cold + Math.max(0, 12 - (feels ?? 12)) * 1.4 + (wind >= 18 ? 8 : 0)));
        const heatScore = clampOutfitScore(Math.round(band.heat + Math.max(0, (feels ?? 18) - 24) * 2 + (humidity >= 80 && (feels ?? 0) >= 23 ? 8 : 0)));

        return {
            title: band.title,
            emoji: band.emoji,
            summary: period ? `${period} 하루의 활동 시간대를 기준으로 추천합니다. ${band.summary}` : band.summary,
            pieces: cleanPieces,
            advice: period ? advice : advice.slice(0, 6),
            tips: period ? tips : tips.slice(0, 5),
            tags: period ? [...new Set(tags)] : [...new Set(tags)].slice(0, 7),
            comfortTemp,
            coldScore,
            heatScore,
            weatherScore: protection
        };
    }

    function renderOutfitList(list, target) {
        if (!target) return;
        const emojis = ['✅', '🧥', '🌡️', '🌬️', '☔', '✨'];
        setSafeHTML(target, list.map((text, index) => `<li><span class="bullet">${emojis[index % emojis.length]}</span><span>${escapeHTML(text)}</span></li>`).join(''));
    }

    function renderOutfitTags(tags) {
        if (!DOM.outfitTagChips) return;
        setSafeHTML(DOM.outfitTagChips, tags.map((tag) => `<span class="outfit-chip">${escapeHTML(tag)}</span>`).join(''));
    }

    function renderOutfitCloset(pieceKeys) {
        if (!DOM.outfitClosetGrid) return;
        if (!pieceKeys.length) {
            setSafeHTML(DOM.outfitClosetGrid, '<div class="empty-closet">추천 의류가 없습니다. 🧦</div>');
            if (DOM.outfitPieceCount) DOM.outfitPieceCount.textContent = '👚 0개';
            return;
        }

        setSafeHTML(DOM.outfitClosetGrid, pieceKeys.map((key) => {
            const item = OUTFIT_GARMENTS[key];
            return `
                <article class="clothing-card" aria-label="${escapeHTML(item.label)}">
                    <div class="garment ${escapeHTML(item.art)}" aria-hidden="true">
                        <span class="s1"></span><span class="s2"></span><span class="s3"></span><span class="s4"></span>
                    </div>
                    <div><strong>${item.emoji} ${escapeHTML(item.label)}</strong><span class="note">${escapeHTML(item.note)}</span></div>
                </article>
            `;
        }).join(''));
        if (DOM.outfitPieceCount) DOM.outfitPieceCount.textContent = `👚 ${pieceKeys.length}개`;
    }

    function renderOutfitScores(rec) {
        if (DOM.outfitColdBar) DOM.outfitColdBar.style.setProperty('--value', `${rec.coldScore}%`);
        if (DOM.outfitHeatBar) DOM.outfitHeatBar.style.setProperty('--value', `${rec.heatScore}%`);
        if (DOM.outfitWeatherBar) DOM.outfitWeatherBar.style.setProperty('--value', `${rec.weatherScore}%`);
        if (DOM.outfitColdScore) DOM.outfitColdScore.textContent = String(rec.coldScore);
        if (DOM.outfitHeatScore) DOM.outfitHeatScore.textContent = String(rec.heatScore);
        if (DOM.outfitWeatherScore) DOM.outfitWeatherScore.textContent = String(rec.weatherScore);
    }

    let outfitPeriod = 'current';
    let outfitWeatherData = null;
    function renderOutfitFeature(current, hourly, dailyData, aqiData, timezone) {
        outfitWeatherData = { current, hourly, dailyData, aqiData, timezone };
        renderSelectedOutfit();
    }

    function renderSelectedOutfit() {
        if (!DOM.outfitWeatherSection || !outfitWeatherData) return;
        const { current, hourly, dailyData, aqiData, timezone } = outfitWeatherData;
        const period = outfitPeriod === 'today' ? '오늘' : outfitPeriod === 'tomorrow' ? '내일' : '현재';
        const currentDate = getWeatherLocalDate(Date.now(), timezone) ?? current?.time?.slice(0,10);
        const nextDate = currentDate && Number.isFinite(Date.parse(currentDate + 'T00:00:00Z'))
            ? new Date(Date.parse(currentDate + 'T00:00:00Z') + 86400000).toISOString().slice(0,10) : null;
        const date = outfitPeriod === 'tomorrow' ? nextDate : currentDate;
        const snapshot = outfitPeriod === 'current'
            ? buildOutfitWeatherSnapshot(current, hourly, dailyData, aqiData)
            : buildDailyOutfitSnapshot(date, period, hourly, dailyData);
        const caption = document.getElementById('outfitPeriodCaption');
        const basis = document.getElementById('outfitRecommendBasis');
        const title = document.getElementById('outfitRecommendTitle');
        title.textContent = outfitPeriod === 'current' ? '🎯 추천 옷차림' : `🎯 ${period} 추천 옷차림`;
        if (outfitPeriod === 'current') {
            caption.textContent = snapshot?.time
                ? `${snapshot.time.replace('T', ' ')} 현지 시각 · ${snapshot.time.slice(0,10) === currentDate ? '현재 모델 추정값' : '저장된 이전 날짜 자료'} 기준`
                : '현재 기온과 체감온도를 기준으로 추천합니다.';
            basis.textContent = '기준은 체감 온도 중심, 실제 기온 보조입니다.';
        } else {
            caption.textContent = `${date ?? ''} ${period} · ${snapshot?.sampleNote ?? '해당 날짜 자료 확인 중'}${snapshot ? ' · 겉옷과 신발은 시간대·날씨에 따라 선택해 주세요.' : ''}`;
            basis.textContent = '하루의 체감·실제 기온과 일교차, 강수, 바람, 자외선까지 반영합니다.';
        }
        if (!snapshot || (toFiniteNumber(snapshot.temperature_2m) === null && toFiniteNumber(snapshot.apparent_temperature) === null)) {
            if (DOM.outfitTitle) DOM.outfitTitle.textContent = '추천을 만들 수 없습니다';
            if (DOM.outfitSummary) DOM.outfitSummary.textContent = `${period} 날씨 데이터가 부족해 옷차림 추천을 표시하지 못했습니다.`;
            if (DOM.outfitBasisPill) DOM.outfitBasisPill.textContent = '🌡️ 자료 없음';
            if (DOM.outfitEmoji) DOM.outfitEmoji.textContent = '🧭';
            renderOutfitList(['해당 날짜의 날씨를 불러온 뒤 다시 확인해 주세요.'], DOM.outfitAdviceList);
            renderOutfitList(['기온·바람·강수 정보를 확인할 수 없습니다.'], DOM.outfitTipsList);
            renderOutfitTags([]);
            renderOutfitCloset([]);
            for (const bar of [DOM.outfitColdBar, DOM.outfitHeatBar, DOM.outfitWeatherBar]) bar?.style.setProperty('--value', '0%');
            for (const score of [DOM.outfitColdScore, DOM.outfitHeatScore, DOM.outfitWeatherScore]) if (score) score.textContent = '--';
            return;
        }

        const rec = makeOutfitRecommendation(snapshot);
        if (DOM.outfitBasisPill) DOM.outfitBasisPill.textContent = `🌡️ 기준 ${formatNumber(rec.comfortTemp, 1, '--')}°C`;
        if (DOM.outfitEmoji) DOM.outfitEmoji.textContent = rec.emoji;
        if (DOM.outfitTitle) DOM.outfitTitle.textContent = rec.title;
        if (DOM.outfitSummary) DOM.outfitSummary.textContent = rec.summary;
        renderOutfitList(rec.advice, DOM.outfitAdviceList);
        renderOutfitList(rec.tips, DOM.outfitTipsList);
        renderOutfitTags(rec.tags);
        renderOutfitCloset(rec.pieces);
        renderOutfitScores(rec);
    }

    function getOutdoorWeatherWarning(gust, weatherCode, minimumVisibility = null) {
        const gustValue = toFiniteNumber(gust);
        if (THUNDERSTORM_CODES.has(Number(weatherCode))) return { tag: '뇌우 유의', tone: 'danger', text: '천둥·번개 가능성이 있으므로 개활지, 산행, 수상 활동은 피하는 것이 좋습니다. ⚡' };
        if (gustValue !== null && gustValue >= 50) return { tag: '강풍 유의', tone: 'danger', text: '돌풍이 강할 수 있습니다. 간판, 우산, 자전거, 해안가 활동에 주의하세요. 🌬️' };
        if (minimumVisibility !== null && minimumVisibility < VERY_LOW_VISIBILITY_METERS) return { tag: '시야 매우 낮음', tone: 'danger', text: `최저 시정은 ${formatWithUnit(minimumVisibility, 0, ' m')}입니다. 시간대별 시야를 확인해 주세요.` };
        if (Number(weatherCode) === 82) return { tag: '강한 소나기', tone: 'warn', text: '강한 소나기 신호가 있습니다. 이동 전 시간별 강수 예보를 확인하세요.' };
        if (minimumVisibility !== null && minimumVisibility < LOW_VISIBILITY_METERS) return { tag: '시정 저하', tone: 'warn', text: `최저 시정은 ${formatWithUnit(minimumVisibility, 0, ' m')}입니다. 시간대별 시야를 확인해 주세요.` };
        return null;
    }

    const PRECIPITATION_FIELDS = ['precipitation_probability', 'precipitation', 'snowfall', 'weather_code'];

    function readPrecipitation(read) {
        const code = read('weather_code');
        const snow = SNOW_WEATHER_CODES.has(code) || read('snowfall') > 0;
        const wet = snow || WET_WEATHER_CODES.has(code) || read('precipitation') > 0
            || read('rain') > 0 || read('showers') > 0;
        return { code, snow, wet };
    }

    // 강수 시간대와 같은 구간을 사용합니다. 정각 사이에서 시작하면 마지막
    // 한 시간도 일부 겹칩니다. 확률·양·기상 코드 중 하나만 있어도 신호를 보존합니다.
    function getForecastSignals(current, hourly, hours) {
        let { code, snow, wet } = readPrecipitation(key => toFiniteNumber(
            key === 'weather_code' ? current?.weather_code ?? current?.weathercode : current?.[key]
        ));
        let severeCode = THUNDERSTORM_CODES.has(code) || code === 82 ? code : null;
        let probability = null;
        let peakUv = null;
        const now = parseWeatherWallTime(current?.time);
        const end = now + hours * 3600000;
        if (Number.isFinite(now) && Array.isArray(hourly?.time)) {
            hourly.time.forEach((time, index) => {
                const t = parseWeatherWallTime(time);
                if (!(t > now && t - 3600000 < end)) return;
                const value = key => toFiniteNumber(getHourlyValue(hourly, key, index));
                const signal = readPrecipitation(value);
                if (THUNDERSTORM_CODES.has(signal.code) || (signal.code === 82 && severeCode === null)) severeCode = signal.code;
                snow ||= signal.snow;
                wet ||= signal.wet;
                const chance = value('precipitation_probability');
                const uv = value('uv_index');
                if (chance !== null && (probability === null || chance > probability)) probability = chance;
                if (uv !== null && (peakUv === null || uv > peakUv)) peakUv = uv;
            });
        }
        return { snow, wet, severeCode, probability, peakUv };
    }

    function getOutdoorPrecipitationWarning(peakProbability, hasPrecipitation) {
        if (hasPrecipitation) {
            return { tag: '강수 주의', tone: 'warn', text: '비나 눈 예보가 있는 시간대입니다. 외출 전 시간별 강수 예보를 확인해 주세요.' };
        }
        if (peakProbability >= 65) {
            return { tag: '강수 주의', tone: 'warn', text: `시간별 최대 강수확률이 ${formatWithUnit(peakProbability, 0, '%')}입니다. 외출 전 시간별 예보를 확인해 주세요.` };
        }
        return null;
    }

    function getOutdoorUvWarning(uv) {
        if (uv >= 8) return { tag: '자외선 강함', tone: 'warn', text: '현재 또는 예보 시간대에 자외선이 매우 강합니다. 모자, 선글라스, 자외선 차단제를 준비하세요. 🧴' };
        if (uv >= 6) return { tag: '차단 권장', tone: 'warn', text: '낮 시간대 햇볕이 강할 수 있습니다. 긴 야외활동은 그늘 휴식을 섞어주세요. 🕶️' };
        return null;
    }

    function getOutdoorActivityAdvice(uv, gust, weatherCode, air, minimumVisibility) {
        const uvValue = toFiniteNumber(uv);
        const gustValue = toFiniteNumber(gust);
        const visibility = toFiniteNumber(minimumVisibility);
        const warning = getOutdoorWeatherWarning(gustValue, weatherCode, visibility)
            ?? getOutdoorUvWarning(uvValue);
        if (warning) return warning;
        if (air?.hasAirQualityWarning) return { tag: '대기질 주의', tone: 'warn', text: '대기질 주의 신호가 있습니다. 기온이나 바람이 무난해도 야외활동에 적합하다고 판단할 수 없으므로 외출 전 대기질을 확인해 주세요.' };
        if (!air?.hasAirQualityAssessment || uvValue === null || gustValue === null || visibility === null || toFiniteNumber(weatherCode) === null) return { tag: '자료 확인', tone: 'info', text: '대기질 또는 기상 자료가 부족해 야외활동 적합 여부를 판단할 수 없습니다. 외출 전 최신 정보를 확인해 주세요.' };
        return { tag: '활동 무난', tone: 'good', text: '위험 신호가 크지 않습니다. 다만 시간별 강수와 바람 변화는 한 번 더 확인하세요. 🚶' };
    }

    function getDiurnalRangeBriefing(dailyData) {
        const todayHigh = toFiniteNumber(dailyData?.temperature_2m_max?.[0]);
        const todayLow = toFiniteNumber(dailyData?.temperature_2m_min?.[0]);
        if (todayHigh === null || todayLow === null) {
            return { tag: '확인 필요', tone: 'info', text: '오늘 최고·최저기온 자료가 부족합니다. 시간별 기온 변화를 함께 확인해 주세요.' };
        }
        const range = todayHigh - todayLow;
        const base = `오늘 최고기온은 ${formatWithUnit(todayHigh, 1, '°C')}, 최저기온은 ${formatWithUnit(todayLow, 1, '°C')}로 일교차가 ${formatWithUnit(range, 1, '°C')}입니다.`;
        if (range >= 10) {
            return { tag: '일교차 큼', tone: 'warn', text: `${base} 아침·저녁 옷차림 조절을 권장합니다.` };
        }
        return { tag: '일교차 무난', tone: 'good', text: `${base} 온도 변화가 큰 편은 아닙니다.` };
    }


    function average(values) {
        const numeric = (Array.isArray(values) ? values : []).map(toFiniteNumber).filter((value) => value !== null);
        if (!numeric.length) return null;
        return numeric.reduce((sum, value) => sum + value, 0) / numeric.length;
    }

    function sumNextHourly(hourly, variable, startIndex, hours) {
        const values = getNextHourlyNumbers(hourly, variable, startIndex, hours);
        return values.length ? values.reduce((sum, value) => sum + value, 0) : null;
    }

    function getHourlyEntry(hourly, variable, index) {
        const value = getHourlyValue(hourly, variable, index);
        const numeric = toFiniteNumber(value);
        if (numeric === null || !hourly?.time?.[index]) return null;
        return { value: numeric, index, time: hourly.time[index] };
    }

    function maxNextHourlyEntry(hourly, variable, startIndex, hours) {
        if (!hourly?.time?.length || !Array.isArray(hourly[variable]) || startIndex < 0) return null;
        const first = parseWeatherWallTime(hourly.time[startIndex]);
        if (!Number.isFinite(first)) return null;
        let best = null;
        const endIndex = Math.min(startIndex + hours, hourly.time.length, hourly[variable].length);
        for (let index = startIndex; index < endIndex; index += 1) {
            const time = parseWeatherWallTime(hourly.time[index]);
            if (!Number.isFinite(time) || time < first || time >= first + hours * 3600000) continue;
            const entry = getHourlyEntry(hourly, variable, index);
            if (!entry) continue;
            if (!best || entry.value > best.value) best = entry;
        }
        return best;
    }

    function minNextHourlyEntry(hourly, variable, startIndex, hours) {
        if (!hourly?.time?.length || !Array.isArray(hourly[variable]) || startIndex < 0) return null;
        const first = parseWeatherWallTime(hourly.time[startIndex]);
        if (!Number.isFinite(first)) return null;
        let best = null;
        const endIndex = Math.min(startIndex + hours, hourly.time.length, hourly[variable].length);
        for (let index = startIndex; index < endIndex; index += 1) {
            const time = parseWeatherWallTime(hourly.time[index]);
            if (!Number.isFinite(time) || time < first || time >= first + hours * 3600000) continue;
            const entry = getHourlyEntry(hourly, variable, index);
            if (!entry) continue;
            if (!best || entry.value < best.value) best = entry;
        }
        return best;
    }

    function isPrecipitationWeatherCode(code) {
        return WET_WEATHER_CODES.has(Number(code)) || SNOW_WEATHER_CODES.has(Number(code));
    }

    function addHoursToIsoLikeString(iso, hours = 1) {
        if (!iso || !String(iso).includes('T')) return iso || '';
        const [datePart, timePart = '00:00'] = String(iso).split('T');
        const [year, month, day] = datePart.split('-').map(Number);
        const [hour = 0, minute = 0] = timePart.split(':').map(Number);
        const date = new Date(Date.UTC(year, (month || 1) - 1, day || 1, hour || 0, minute || 0));
        date.setUTCHours(date.getUTCHours() + hours);
        return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 16) : '';
    }

    function formatHourRange(hourly, startIndex, endIndex) {
        if (!hourly?.time?.[startIndex]) return '시간대 정보 없음';
        const nextEnd = hourly.time[endIndex + 1] || addHoursToIsoLikeString(hourly.time[endIndex], 1);
        return `${formatTime(hourly.time[startIndex])}~${formatTime(nextEnd)}`;
    }


    function findPrecipitationWindow(hourly, currentTime, hours = 24) {
        const now = parseWeatherWallTime(currentTime);
        if (!Array.isArray(hourly?.time) || !Number.isFinite(now)) return null;
        const horizon = now + hours * 3600000;
        const ranges = [];
        const indices = [];
        let peak = null;
        hourly.time.forEach((time, index) => {
            const t = parseWeatherWallTime(time);
            if (!Number.isFinite(t)) return;
            const start = Math.max(now, t - 3600000);
            const end = Math.min(horizon, t);
            if (end <= start) return;
            const probability = toFiniteNumber(getHourlyValue(hourly, 'precipitation_probability', index));
            if (probability !== null && (!peak || probability > peak.value)) peak = { value: probability, time };
            const signal = readPrecipitation(key => toFiniteNumber(getHourlyValue(hourly, key, index)));
            if (probability >= 40 || signal.wet) {
                ranges.push([start, end]);
                indices.push(index);
            }
        });
        if (!ranges.length) return null;
        ranges.sort((a, b) => a[0] - b[0]);
        const merged = [];
        for (const range of ranges) {
            const last = merged[merged.length - 1];
            if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
            else merged.push(range);
        }
        const fmt = time => new Date(time).toISOString().slice(11, 16);
        return { indices: [...new Set(indices)], label: merged.slice(0, 2).map(([a, b]) => `${fmt(a)}~${fmt(b)}`).join(', '), peak };
    }

    function calculateRollingHourlyAverage(hourly, variable, currentTime, hours = 24) {
        if (!hourly?.time?.length || !Array.isArray(hourly[variable]) || !Number.isInteger(hours) || hours < 1) return null;
        // API 시각은 대상 지역의 시간대 오프셋이 없는 ISO 문자열입니다.
        // 컴퓨터 시간대/DST 보정에 영향받지 않도록 표기된 시각끼리 비교합니다.
        const referenceTime = parseWeatherWallTime(currentTime);
        if (!Number.isFinite(referenceTime)) return null;
        let currentIndex = -1;
        let latestTime = -Infinity;
        for (let index = 0; index < hourly.time.length; index += 1) {
            const timestamp = parseWeatherWallTime(hourly.time[index]);
            if (Number.isFinite(timestamp) && timestamp <= referenceTime && timestamp > latestTime) {
                currentIndex = index;
                latestTime = timestamp;
            }
        }
        const start = currentIndex - hours + 1;
        // 한두 개의 값이나 오래된 자료를 '24시간 평균'으로 표시하지 않습니다.
        if (start < 0 || referenceTime - latestTime >= 3600000) return null;
        let sum = 0;
        let previousTime = null;
        for (let index = start; index <= currentIndex; index += 1) {
            const timestamp = parseWeatherWallTime(hourly.time[index]);
            const value = toFiniteNumber(hourly[variable][index]);
            if (!Number.isFinite(timestamp) || value === null || value < 0
                || (previousTime !== null && timestamp - previousTime !== 3600000)) return null;
            sum += value;
            previousTime = timestamp;
        }
        return sum / hours;
    }

    function getAirQualityMetrics(aqiData, dailyData, currentTime) {
        const current = aqiData?.current || null;
        const hourly = aqiData?.hourly || null;
        const pm10Current = current?.pm10 ?? null;
        const pm25Current = current?.pm2_5 ?? null;
        const pm10Avg24 = calculateRollingHourlyAverage(hourly, 'pm10', current?.time || currentTime, 24);
        const pm25Avg24 = calculateRollingHourlyAverage(hourly, 'pm2_5', current?.time || currentTime, 24);
        const usAqi = current?.us_aqi ?? null;
        const uvCurrent = toFiniteNumber(current?.uv_index);
        const uvDailyMax = toFiniteNumber(dailyData?.uv_index_max?.[0]);
        const uvValue = uvCurrent ?? uvDailyMax;
        const uvSource = uvCurrent != null ? '현재 자외선 지수' : '오늘 최대 자외선';
        const pm10Info = getAqiLevel('pm10', pm10Avg24);
        const pm25Info = getAqiLevel('pm2_5', pm25Avg24);
        // 결측치를 양호한 값으로 간주하지 않습니다. 종합 AQI 또는 두 미세먼지
        // 지표가 있어야 긍정 판정을 하되, 확인된 나쁜 지표의 경고는 항상 유지합니다.
        const hasAirQualityAssessment = toFiniteNumber(usAqi) !== null
            || (toFiniteNumber(pm10Avg24) !== null && toFiniteNumber(pm25Avg24) !== null);
        // 평균이 없더라도 현재 농도가 높은 경우 주의 신호는 유지합니다.
        // 현재 값은 24시간 평균으로 표기하거나 좋은 대기질의 근거로 쓰지 않습니다.
        const hasCurrentParticulateWarning = (pm10Avg24 === null && ['나쁨', '매우 나쁨'].includes(getAqiLevel('pm10', pm10Current).level))
            || (pm25Avg24 === null && ['나쁨', '매우 나쁨'].includes(getAqiLevel('pm2_5', pm25Current).level));
        const hasAirQualityWarning = (toFiniteNumber(usAqi) ?? 0) > 100
            || ['나쁨', '매우 나쁨'].includes(pm10Info.level)
            || ['나쁨', '매우 나쁨'].includes(pm25Info.level)
            || hasCurrentParticulateWarning;
        return {
            pm10Current,
            pm25Current,
            pm10Avg24,
            pm25Avg24,
            pm10Info,
            pm25Info,
            hasAirQualityAssessment,
            hasAirQualityWarning,
            hasCurrentParticulateWarning,
            usAqi,
            usAqiInfo: getUsAqiLevel(usAqi),
            uvValue,
            uvCurrent,
            uvSource,
            uvInfo: getUvLevel(uvValue),
            no2: current?.nitrogen_dioxide ?? null,
            ozone: current?.ozone ?? null
        };
    }

    function getToneFromSeverity(severity) {
        if (severity >= 3) return 'danger';
        if (severity >= 2) return 'warn';
        if (severity >= 1) return 'info';
        return 'good';
    }

    function getUvForForecast(air, signals) {
        if (signals.peakUv === null) return toFiniteNumber(air.uvValue);
        const current = toFiniteNumber(air.uvCurrent);
        if (current === null) return signals.peakUv;
        return Math.max(current, signals.peakUv);
    }

    function buildRiskSignals(current, hourly, dailyData, aqiData, startIndex, signals = getForecastSignals(current, hourly, 24)) {
        const intervalIndex = getPrecipitationStartIndex(hourly, current?.time);
        const risks = [];
        const maxRainProb = signals.probability;
        const rainSum24 = sumNextHourly(hourly, 'precipitation', intervalIndex, 24);
        const maxGust = Math.max(
            toFiniteNumber(maxNextHourly(hourly, 'wind_gusts_10m', intervalIndex, 24)) ?? 0,
            toFiniteNumber(current?.wind_gusts_10m) ?? 0
        );
        const air = getAirQualityMetrics(aqiData, dailyData, current?.time);
        const uvValue = getUvForForecast(air, signals);
        const todayHigh = toFiniteNumber(dailyData?.temperature_2m_max?.[0]);
        const todayLow = toFiniteNumber(dailyData?.temperature_2m_min?.[0]);
        const diurnalRange = todayHigh !== null && todayLow !== null ? todayHigh - todayLow : null;
        const humidity = toFiniteNumber(current?.relative_humidity_2m ?? getHourlyValue(hourly, 'relative_humidity_2m', startIndex));
        const minVisibility = minNextHourly(hourly, 'visibility', startIndex, 12);

        const severeWeatherCode = signals.severeCode;
        if (THUNDERSTORM_CODES.has(severeWeatherCode)) risks.push({ label: '뇌우', severity: 3 });
        else if (severeWeatherCode === 82) risks.push({ label: '강한 소나기', severity: 3 });
        if (maxRainProb >= 65) {
            risks.push({ label: `강수확률 ${formatWithUnit(maxRainProb, 0, '%')}`, severity: 3 });
        } else if (rainSum24 >= 5) {
            risks.push({ label: `예상 강수량 ${formatWithUnit(rainSum24, 1, ' mm')}`, severity: 3 });
        } else if (maxRainProb >= 40) {
            risks.push({ label: `강수확률 ${formatWithUnit(maxRainProb, 0, '%')}`, severity: 2 });
        } else if (signals.wet && severeWeatherCode === null) {
            risks.push({ label: signals.snow ? '눈 가능' : '강수 가능', severity: 2 });
        }
        if (maxGust >= 50) risks.push({ label: `돌풍 ${formatWithUnit(maxGust, 0, ' km/h')}`, severity: 3 });
        else if (maxGust >= 35) risks.push({ label: `바람 ${formatWithUnit(maxGust, 0, ' km/h')}`, severity: 2 });
        if ((toFiniteNumber(uvValue) ?? 0) >= 8) risks.push({ label: `자외선 ${formatNumber(uvValue, 1)}`, severity: 3 });
        else if ((toFiniteNumber(uvValue) ?? 0) >= 6) risks.push({ label: `자외선 ${formatNumber(uvValue, 1)}`, severity: 2 });
        if (air.hasAirQualityWarning) risks.push({ label: '대기질 주의', severity: 2 });
        else if (!air.hasAirQualityAssessment) risks.push({ label: '대기질 자료 확인', severity: 1 });
        if (uvValue === null || !hasCompleteForecastWindow(hourly, current?.time, ['uv_index'], 24)) risks.push({ label: '자외선 자료 확인', severity: 1 });
        if (diurnalRange !== null && diurnalRange >= 10) risks.push({ label: `일교차 ${formatWithUnit(diurnalRange, 1, '°C')}`, severity: 2 });
        if (humidity !== null && humidity >= 85) risks.push({ label: `높은 습도 ${formatWithUnit(humidity, 0, '%')}`, severity: 1 });
        if (minVisibility !== null && minVisibility < LOW_VISIBILITY_METERS) risks.push({ label: `시정 저하`, severity: minVisibility < VERY_LOW_VISIBILITY_METERS ? 3 : 2 });
        if (!hasCompleteForecastWindow(hourly, current?.time, [...PRECIPITATION_FIELDS, 'wind_gusts_10m'], 24)
            || !hasCompleteHourlyWindow(hourly, ['visibility'], startIndex, 12)) {
            risks.push({ label: '기상 자료 확인', severity: 1 });
        }
        if (!risks.length) risks.push({ label: '큰 위험 신호 없음', severity: 0 });
        return risks.sort((a, b) => b.severity - a.severity).slice(0, 3);
    }

    function findBestOutdoorWindow(hourly, currentTime, aqiData, dailyData, hours = 24, windowSize = 3) {
        const startIndex = getHourlyStartIndex(hourly, currentTime);
        if (startIndex < 0) return null;
        const referenceTime = parseWeatherWallTime(currentTime);
        const forecastEnd = referenceTime + hours * 3600000;
        const windowDuration = windowSize * 3600000;
        const air = getAirQualityMetrics(aqiData, dailyData, currentTime);
        // 대기질 응답에는 과거 시간도 포함되므로 기상 예보와 시각으로 연결합니다.
        const aqiByTime = new Map();
        const airHourly = aqiData?.hourly;
        if (Array.isArray(airHourly?.time) && Array.isArray(airHourly.us_aqi)) {
            airHourly.time.forEach((time, index) => {
                const raw = airHourly.us_aqi[index];
                const value = typeof raw === 'number' || typeof raw === 'string' ? toFiniteNumber(raw) : null;
                if (value !== null && value >= 0) {
                    aqiByTime.set(time, Math.max(value, aqiByTime.get(time) ?? 0));
                }
            });
        }
        let best = null;
        const lastStart = Math.min(startIndex + hours - windowSize, hourly.time.length - windowSize);
        for (let start = startIndex; start <= lastStart; start += 1) {
            const windowStart = parseWeatherWallTime(hourly.time[start]);
            // 시간별 배열에 공백이 있으면 인덱스 차이와 실제 경과 시간이 다릅니다.
            if (!Number.isFinite(windowStart) || windowStart < referenceTime
                || windowStart + windowDuration > forecastEnd) continue;
            const end = start + windowSize;
            // 핵심 시간별 값이 빠진 구간은 0점 감점으로 100점 추천이 되지 않게 제외합니다.
            const hasRequiredWeather = hasCompleteForecastWindow(hourly, hourly.time[start], [
                'precipitation_probability', 'wind_speed_10m', 'apparent_temperature',
                'wind_gusts_10m', 'uv_index', 'visibility', 'weather_code'
            ], windowSize);
            if (!hasRequiredWeather) continue;
            const intervalStart = getPrecipitationStartIndex(hourly, hourly.time[start]);
            const rain = average(getNextHourlyNumbers(hourly, 'precipitation_probability', intervalStart, windowSize));
            const peakRain = maxNextHourly(hourly, 'precipitation_probability', intervalStart, windowSize);
            const hasPrecipitation = ['precipitation', 'snowfall', 'rain', 'showers'].some(key => maxNextHourly(hourly, key, intervalStart, windowSize) > 0);
            const hasPrecipitationData = hasCompleteHourlyWindow(hourly, ['precipitation', 'snowfall'], intervalStart, windowSize);
            const wind = average(hourly.wind_speed_10m?.slice(start, end));
            const gust = maxNextHourly(hourly, 'wind_gusts_10m', intervalStart, windowSize);
            const apparent = average(hourly.apparent_temperature?.slice(start, end));
            // 자외선은 종료 시각에 붙는 직전 1시간 평균입니다. 구간 내 가장
            // 높은 시간대를 반영해 짧게 높아지는 지수가 다른 시간에 묻히지 않게 합니다.
            const peakUv = maxNextHourly(hourly, 'uv_index', intervalStart, windowSize);
            // 짧은 구간에 시야가 크게 나빠져도 시간 평균으로 희석되지 않게 합니다.
            const visibility = minNextHourly(hourly, 'visibility', start, windowSize);
            let score = 100;
            score -= Math.max(0, (rain ?? 0) - 15) * 0.8;
            score -= Math.max(0, (wind ?? 0) - 18) * 0.8;
            score -= Math.max(0, gust - 30) * 0.6;
            if (apparent !== null) {
                if (apparent < 5) score -= (5 - apparent) * 2.1;
                if (apparent > 28) score -= (apparent - 28) * 2.1;
            }
            if (peakUv >= 6) score -= (peakUv - 5) * 4;
            if (visibility !== null && visibility < LOW_VISIBILITY_METERS) {
                score -= visibility < VERY_LOW_VISIBILITY_METERS ? 24 : 12;
            }
            const aqiValues = hourly.time.slice(start, end).map(time => aqiByTime.get(time));
            const peakAqi = Math.max(-Infinity, ...aqiValues.filter(value => value !== undefined));
            const aqiComplete = aqiValues.every(value => value !== undefined);
            score -= peakAqi > 100 ? 18 : peakAqi > 50 ? 8 : 0;
            const codes = getNextHourlyNumbers(hourly, 'weather_code', intervalStart, windowSize);
            const warningCode = codes.find(code => THUNDERSTORM_CODES.has(code)) ?? codes.find(code => code === 82);
            const weatherWarning = getOutdoorWeatherWarning(gust, warningCode, visibility)
                ?? getOutdoorPrecipitationWarning(peakRain, hasPrecipitation || codes.some(isPrecipitationWeatherCode))
                ?? getOutdoorUvWarning(peakUv);
            const canRecommend = !weatherWarning && hasPrecipitationData && aqiComplete && peakAqi <= 100 && score >= 58;
            if (!best || (canRecommend && !best.canRecommend) || (canRecommend === best.canRecommend && score > best.score)) {
                best = { score, start, end: end - 1, rain, wind, apparent, peakAqi, aqiComplete, canRecommend, weatherWarning, hasPrecipitationData };
            }
        }
        if (!best) return null;
        const label = formatHourRange(hourly, best.start, best.end);
        const weatherText = `평균 강수확률 ${formatWithUnit(best.rain, 0, '%')}, 바람 ${formatWithUnit(best.wind, 1, ' km/h')}, 체감 ${formatWithUnit(best.apparent, 1, '°C')} 수준입니다.`;
        if (best.weatherWarning) {
            return { label, ...best.weatherWarning, text: `${label} 구간에 해당하는 예보입니다. ${best.weatherWarning.text} ${weatherText}` };
        }
        // 상대적으로 높은 기상 점수가 이미 확인된 대기질 경고를 상쇄해서는 안 됩니다.
        if (air.hasAirQualityWarning) {
            return { label, tag: '대기질 주의', tone: 'warn', text: `${label} 구간의 기상 조건을 비교했지만 현재 대기질 주의 신호가 있어 외출 추천으로 판단할 수 없습니다. 외출 전 해당 시간대의 대기질을 다시 확인해 주세요. ${weatherText}` };
        }
        if (best.peakAqi > 100) {
            return { label, tag: '대기질 주의', tone: 'warn', text: `${label} 구간의 예보 US AQI 최댓값은 ${formatNumber(best.peakAqi)}입니다. ${weatherText}` };
        }
        if (!best.hasPrecipitationData) {
            return { label, tag: '자료 확인', tone: 'info', text: `${label} 구간의 강수량 자료가 일부 빠져 있습니다. 외출 전 최신 예보를 확인해 주세요. ${weatherText}` };
        }
        if (!air.hasAirQualityAssessment || !best.aqiComplete) {
            return { label, tag: '자료 확인', tone: best.score >= 58 ? 'info' : 'warn', text: `${label} 구간은 기상 조건만 비교한 결과입니다. 대기질 자료가 부족해 외출 적합 여부를 판단할 수 없습니다. ${weatherText}` };
        }
        return {
            label,
            tag: best.score >= 78 ? '추천' : best.score >= 58 ? '무난' : '조건 제한',
            tone: best.score >= 78 ? 'good' : best.score >= 58 ? 'info' : 'warn',
            text: `${label} 구간이 상대적으로 낫습니다. ${weatherText}`
        };
    }

    function buildDailySummary(current, hourly, dailyData, aqiData, startIndex,
        signals = getForecastSignals(current, hourly, 24),
        risks = buildRiskSignals(current, hourly, dailyData, aqiData, startIndex, signals)) {
        const weatherDetails = getWeatherDetails(current?.weathercode ?? current?.weather_code, current?.is_day === 1);
        const temp = current?.temperature ?? current?.temperature_2m;
        const apparent = current?.apparent_temperature ?? getHourlyValue(hourly, 'apparent_temperature', getClosestHourlyIndex(current?.time, hourly));
        const topRisk = risks[0];
        const maxRainProb = signals.probability;
        const air = getAirQualityMetrics(aqiData, dailyData, current?.time);
        const uv = getUvForForecast(air, signals);
        const base = `현재는 ${weatherDetails.icon} ${weatherDetails.description}, 기온 ${formatWithUnit(temp, 0, '°C')}·체감 ${formatWithUnit(apparent, 0, '°C')}입니다.`;
        let action = '오늘은 큰 위험 신호가 적은 편이라 기본적인 외출은 무난합니다.';
        if (topRisk?.severity >= 3) action = `오늘은 ${topRisk.label} 신호가 가장 큽니다. 이동 전 시간별 변화를 한 번 더 확인해 주세요.`;
        else if ((toFiniteNumber(maxRainProb) ?? 0) >= 40) action = '강수 가능성이 있어 우산 여부와 강수 시간대를 확인하는 것이 좋습니다.';
        else if (air.hasAirQualityWarning) action = '대기질 주의 신호가 있어 외출 전 대기질을 확인하고 야외활동 강도를 조절하는 것이 좋습니다.';
        else if (uv >= 6) action = `자외선 지수가 ${formatNumber(uv, 1)}까지 높아지는 시간대에 유의해 주세요.`;
        else if (topRisk?.severity >= 2) action = `오늘은 ${topRisk.label}에 유의해 주세요. 외출 전 시간별 예보를 확인해 주세요.`;
        else if (!air.hasAirQualityAssessment || uv === null || !hasCompleteForecastWindow(hourly, current?.time, ['uv_index'], 24)) action = '대기질 또는 자외선 자료가 부족해 외출 적합 여부를 판단할 수 없습니다. 외출 전 최신 정보를 확인해 주세요.';
        else if (!hasCompleteForecastWindow(hourly, current?.time, [...PRECIPITATION_FIELDS, 'wind_gusts_10m'], 24)
            || !hasCompleteHourlyWindow(hourly, ['visibility'], startIndex, 12)) {
            action = '일부 시간대의 기상 자료가 부족해 외출 적합 여부를 판단할 수 없습니다. 외출 전 최신 예보를 확인해 주세요.';
        }
        return { tag: topRisk?.severity ? topRisk.label : '무난', tone: getToneFromSeverity(topRisk?.severity ?? 0), text: `${base} ${action}` };
    }

    function getRainAdvice(current, hourly, dailyData, startIndex, signals = getForecastSignals(current, hourly, 24)) {
        const intervalIndex = getPrecipitationStartIndex(hourly, current?.time);
        const maxRainProb = signals.probability;
        const rainSum24 = sumNextHourly(hourly, 'precipitation', intervalIndex, 24);
        const currentPrecip = toFiniteNumber(current?.precipitation);
        const complete = hasCompleteForecastWindow(hourly, current?.time, PRECIPITATION_FIELDS, 24);
        const missing = complete ? '' : ' 일부 자료 누락으로 전체 예상량은 확정할 수 없습니다.';
        if (signals.snow) return { icon: '❄️', title: '강수·우산 판단', tag: '눈 가능', tone: 'warn', text: `눈 예보가 있습니다. 예상 적설 또는 강수 신호와 미끄럼, 시야 저하를 함께 확인해 주세요.${missing}` };
        if ((maxRainProb ?? 0) >= 65 || (rainSum24 ?? 0) >= 10 || (currentPrecip ?? 0) > 0) return { icon: '☔', title: '강수·우산 판단', tag: '우산 권장', tone: 'warn', text: `앞으로 24시간 최대 강수확률은 ${formatWithUnit(maxRainProb, 0, '%')}, 시간별 예상 강수량 합계는 ${formatWithUnit(rainSum24, 1, ' mm')}입니다. 이동 시간이 길다면 우산을 챙기시는 편이 안전합니다.${missing}` };
        if (signals.wet) return { icon: '🌂', title: '강수·우산 판단', tag: '강수 주의', tone: 'warn', text: `현재 또는 앞으로 24시간에 강수 신호가 있습니다. 이동 전 시간별 예보를 확인해 주세요.${missing}` };
        if ((maxRainProb ?? 0) >= 40) return { icon: '🌂', title: '강수·우산 판단', tag: '확률 확인', tone: 'info', text: `강수 가능성이 조금 있습니다. 앞으로 24시간 최대 강수확률은 ${formatWithUnit(maxRainProb, 0, '%')}입니다.${missing}` };
        if (!complete) return { icon: '❔', title: '강수·우산 판단', tag: '자료 확인', tone: 'info', text: '앞으로 24시간의 강수 자료가 일부 부족해 비 가능성이 낮다고 판단할 수 없습니다. 최신 예보를 확인해 주세요.' };
        return { icon: '🌤️', title: '강수·우산 판단', tag: '강수 낮음', tone: 'good', text: `앞으로 24시간 최대 강수확률은 ${formatWithUnit(maxRainProb, 0, '%')}로 낮은 편입니다.` };
    }

    function getWindBriefing(current, hourly, dailyData, startIndex) {
        const intervalIndex = getPrecipitationStartIndex(hourly, current?.time);
        const maxWind = maxNextHourly(hourly, 'wind_speed_10m', startIndex, 24) ?? current?.windspeed ?? current?.wind_speed_10m;
        const gustValues = [
            maxNextHourly(hourly, 'wind_gusts_10m', intervalIndex, 24),
            current?.wind_gusts_10m
        ].map(toFiniteNumber).filter(value => value !== null);
        const maxGust = gustValues.length ? Math.max(...gustValues) : null;
        if (maxGust >= 50) return { tag: '강풍 유의', tone: 'danger', text: `최대 돌풍이 ${formatWithUnit(maxGust, 1, ' km/h')}까지 강해질 수 있습니다. 우산, 자전거, 해안가 이동에 유의하세요.` };
        if (maxGust >= 35 || (toFiniteNumber(maxWind) ?? 0) >= 30) return { tag: '바람 주의', tone: 'warn', text: `최대 풍속 ${formatWithUnit(maxWind, 1, ' km/h')}, 돌풍 ${formatWithUnit(maxGust, 1, ' km/h')} 수준입니다. 가벼운 물건은 고정하는 편이 좋습니다.` };
        if (!hasCompleteForecastWindow(hourly, current?.time, ['wind_speed_10m', 'wind_gusts_10m'], 24)) return { tag: '자료 확인', tone: 'info', text: '앞으로 24시간의 풍속 또는 돌풍 자료가 일부 부족해 바람이 무난하다고 판단할 수 없습니다. 최신 예보를 확인해 주세요.' };
        return { tag: '무난', tone: 'good', text: `바람은 대체로 무난합니다. 최대 풍속 ${formatWithUnit(maxWind, 1, ' km/h')}, 돌풍 ${formatWithUnit(maxGust, 1, ' km/h')} 수준입니다.` };
    }

    function getVentilationAdvice(aqiData, dailyData, current, hourly, startIndex) {
        const air = getAirQualityMetrics(aqiData, dailyData, current?.time);
        const signals = getForecastSignals(current, hourly, 6);
        const wind = current?.windspeed ?? current?.wind_speed_10m ?? getHourlyValue(hourly, 'wind_speed_10m', startIndex);
        if (air.hasAirQualityWarning) {
            const currentWarning = air.hasCurrentParticulateWarning
                ? ` 현재 농도 PM10 ${formatNumber(air.pm10Current, 1, '--')}, PM2.5 ${formatNumber(air.pm25Current, 1, '--')} µg/m³에도 주의가 필요합니다.`
                : '';
            return { tag: '짧게 환기', tone: 'warn', text: `PM10 ${air.pm10Info.level}, PM2.5 ${air.pm25Info.level}, US AQI ${formatNumber(air.usAqi, 0, '--')}입니다.${currentWarning} 환기는 짧게 하고 민감하시면 창문을 오래 열어두지 않는 편이 좋습니다.` };
        }
        if (!air.hasAirQualityAssessment) return { tag: '자료 확인', tone: 'info', text: '대기질 자료가 부족합니다. 환기 전 실시간 대기질과 비·바람을 함께 확인해 주세요.' };
        if (signals.wet || signals.probability >= 60) return { tag: '강수 확인', tone: 'info', text: '현재 또는 가까운 6시간에 강수 신호가 있습니다. 창문을 열기 전 비·눈 여부를 확인하세요.' };
        if ((toFiniteNumber(wind) ?? 0) >= 35) return { tag: '바람 확인', tone: 'info', text: `대기질은 무난하지만 바람이 다소 강할 수 있습니다. 짧은 환기가 적합합니다.` };
        if (!hasCompleteForecastWindow(hourly, current?.time, PRECIPITATION_FIELDS, 6)
            || toFiniteNumber(wind) === null) return { tag: '자료 확인', tone: 'info', text: '비 또는 바람 자료가 부족해 환기 조건을 판단할 수 없습니다. 창문을 열기 전 최신 예보를 확인해 주세요.' };
        return { tag: '환기 무난', tone: 'good', text: `대기질이 대체로 무난하고 강한 비·바람 신호가 크지 않아 짧은 환기에 큰 부담은 적습니다.` };
    }

    function getSensitiveGroupAdvice(aqiData, dailyData, current) {
        const air = getAirQualityMetrics(aqiData, dailyData, current?.time);
        const uv = toFiniteNumber(air.uvValue);
        const issues = [];
        if (air.hasAirQualityWarning) issues.push(`호흡기 민감군은 장시간 야외활동을 줄이는 편이 좋습니다`);
        if (uv !== null && uv >= 6) issues.push(`피부가 민감하시면 낮 시간대 자외선 차단을 강화하세요`);
        const missing = [];
        if (!air.hasAirQualityAssessment) missing.push('대기질');
        if (uv === null) missing.push('자외선');
        const missingText = missing.length ? `${missing.join('·')} 자료가 부족해 해당 위험을 판단할 수 없습니다. 최신 정보를 확인해 주세요.` : '';
        if (issues.length) return { tag: '민감군 주의', tone: 'warn', text: `${issues.join('. ')}.${missingText ? ` ${missingText}` : ''}` };
        if (missingText) return { tag: '자료 확인', tone: 'info', text: missingText };
        return { tag: '부담 낮음', tone: 'good', text: '현재 자료상 대기질·자외선 모두 일반적인 활동에는 큰 부담이 낮은 편입니다. 개인 컨디션에 맞춰 조절하세요.' };
    }

    function getTravelAdvice(current, hourly, startIndex, signals = getForecastSignals(current, hourly, 12)) {
        const intervalIndex = getPrecipitationStartIndex(hourly, current?.time);
        const maxRainProb = signals.probability;
        const minVisibility = minNextHourly(hourly, 'visibility', startIndex, 12);
        const maxGust = maxNextHourly(hourly, 'wind_gusts_10m', intervalIndex, 12);
        const code = signals.severeCode;
        if (THUNDERSTORM_CODES.has(code)) return { tag: '뇌우 주의', tone: 'danger', text: '현재 또는 가까운 12시간에 뇌우 신호가 있습니다. 이동 전 실시간 기상 알림과 도로 상황을 확인하세요.' };
        if (minVisibility !== null && minVisibility < VERY_LOW_VISIBILITY_METERS) return { tag: '시야 매우 낮음', tone: 'danger', text: `가까운 12시간 최저 시정이 ${formatWithUnit(minVisibility, 0, ' m')} 수준입니다. 운전 시 감속과 차간거리 확보가 필요합니다.` };
        if (code === 82) return { tag: '강한 소나기', tone: 'warn', text: '강한 소나기 신호가 있습니다. 이동 전 시간별 강수와 도로 상황을 확인하세요.' };
        if ((toFiniteNumber(maxRainProb) ?? 0) >= 60 || (toFiniteNumber(maxGust) ?? 0) >= 45 || (minVisibility !== null && minVisibility < LOW_VISIBILITY_METERS)) return { tag: '이동 주의', tone: 'warn', text: `강수확률 ${formatWithUnit(maxRainProb, 0, '%')}, 돌풍 ${formatWithUnit(maxGust, 1, ' km/h')}, 최저 시정 ${formatWithUnit(minVisibility, 0, ' m')}를 확인하세요.` };
        if (signals.wet) return { tag: '이동 주의', tone: 'warn', text: '현재 또는 가까운 12시간에 비나 눈 신호가 있습니다. 이동 전 시간별 예보와 도로 상황을 확인하세요.' };
        if (!hasCompleteForecastWindow(hourly, current?.time, [...PRECIPITATION_FIELDS, 'wind_gusts_10m', 'visibility'], 12)) return { tag: '자료 확인', tone: 'info', text: '가까운 12시간의 날씨·강수·돌풍·시정 자료가 일부 부족해 이동 조건을 판단할 수 없습니다. 최신 예보를 확인해 주세요.' };
        return { tag: '이동 무난', tone: 'good', text: '강수, 강풍, 시정 저하 신호가 크지 않아 일반적인 이동은 대체로 무난합니다.' };
    }

    function getLaundryDryingAdvice(current, hourly, startIndex, signals = getForecastSignals(current, hourly, 12)) {
        const maxRainProb = signals.probability;
        const humidityAvg = average(getNextHourlyNumbers(hourly, 'relative_humidity_2m', startIndex, 12));
        const cloudAvg = average(getNextHourlyNumbers(hourly, 'cloud_cover', startIndex, 12));
        const windAvg = average(getNextHourlyNumbers(hourly, 'wind_speed_10m', startIndex, 12));
        if (signals.wet || maxRainProb >= 50) return { tag: '실내 권장', tone: 'warn', text: `강수 가능성이 있어 빨래·건조는 실내가 더 안전합니다. 12시간 최대 강수확률은 ${formatWithUnit(maxRainProb, 0, '%')}입니다.` };
        if ((toFiniteNumber(humidityAvg) ?? 0) >= 75 || (toFiniteNumber(cloudAvg) ?? 0) >= 80) return { tag: '건조 느림', tone: 'info', text: `평균 습도 ${formatWithUnit(humidityAvg, 0, '%')}, 구름량 ${formatWithUnit(cloudAvg, 0, '%')}로 건조 속도가 느릴 수 있습니다.` };
        if (!hasCompleteForecastWindow(hourly, current?.time, [...PRECIPITATION_FIELDS, 'relative_humidity_2m', 'cloud_cover', 'wind_speed_10m'], 12)) return { tag: '자료 확인', tone: 'info', text: '가까운 12시간의 기상 자료가 일부 부족해 실외 건조 조건을 판단할 수 없습니다. 최신 예보를 확인해 주세요.' };
        if ((toFiniteNumber(windAvg) ?? 0) >= 8 && (toFiniteNumber(cloudAvg) ?? 100) < 60) return { tag: '건조 양호', tone: 'good', text: `비 가능성이 낮고 바람도 약간 있어 빨래 건조 조건은 비교적 괜찮습니다.` };
        return { tag: '보통', tone: 'good', text: '강수 신호는 크지 않지만 습도와 구름량을 함께 보며 건조 시간을 넉넉히 잡는 편이 좋습니다.' };
    }

    function normalizeForecastData(data) {
        if (!data || typeof data !== 'object') return data;
        if (data.current && !data.current_weather) {
            data.current_weather = {
                time: data.current.time,
                interval: data.current.interval,
                temperature: data.current.temperature_2m,
                temperature_2m: data.current.temperature_2m,
                relative_humidity_2m: data.current.relative_humidity_2m,
                apparent_temperature: data.current.apparent_temperature,
                is_day: data.current.is_day,
                precipitation: data.current.precipitation,
                rain: data.current.rain,
                showers: data.current.showers,
                snowfall: data.current.snowfall,
                weathercode: data.current.weather_code,
                weather_code: data.current.weather_code,
                cloud_cover: data.current.cloud_cover,
                pressure_msl: data.current.pressure_msl,
                surface_pressure: data.current.surface_pressure,
                windspeed: data.current.wind_speed_10m,
                wind_speed_10m: data.current.wind_speed_10m,
                winddirection: data.current.wind_direction_10m,
                wind_direction_10m: data.current.wind_direction_10m,
                wind_gusts_10m: data.current.wind_gusts_10m
            };
        } else if (data.current_weather && !data.current) {
            data.current = {
                time: data.current_weather.time,
                temperature_2m: data.current_weather.temperature,
                is_day: data.current_weather.is_day,
                weather_code: data.current_weather.weathercode ?? data.current_weather.weather_code,
                wind_speed_10m: data.current_weather.windspeed,
                wind_direction_10m: data.current_weather.winddirection
            };
        }
        return data;
    }

    function getClosestHourlyIndex(currentTime, hourly) {
        if (!Array.isArray(hourly?.time) || !hourly.time.length) return -1;
        const currentDate = parseWeatherWallTime(currentTime);
        if (!Number.isFinite(currentDate)) return -1;
        let closestIndex = -1;
        let closestDiff = Infinity;
        hourly.time.forEach((timeStr, index) => {
            const diff = Math.abs(parseWeatherWallTime(timeStr) - currentDate);
            if (diff < closestDiff) {
                closestDiff = diff;
                closestIndex = index;
            }
        });
        return closestDiff < 3600000 ? closestIndex : -1;
    }

    function getHourlyStartIndex(hourly, currentTime) {
        if (!Array.isArray(hourly?.time) || !hourly.time.length) return -1;
        const currentDate = parseWeatherWallTime(currentTime);
        if (!Number.isFinite(currentDate)) return -1;
        const index = hourly.time.findIndex(time => parseWeatherWallTime(time) >= currentDate);
        return index >= 0 && parseWeatherWallTime(hourly.time[index]) - currentDate < 3600000 ? index : -1;
    }

    // 강수량, 강수확률, 강설량, 돌풍은 해당 시각으로 끝나는 직전 1시간 값입니다.
    function getPrecipitationStartIndex(hourly, currentTime) {
        if (!Array.isArray(hourly?.time) || !hourly.time.length) return -1;
        const currentDate = parseWeatherWallTime(currentTime);
        if (!Number.isFinite(currentDate)) return -1;
        const index = hourly.time.findIndex(time => parseWeatherWallTime(time) > currentDate);
        return index >= 0 && parseWeatherWallTime(hourly.time[index]) - currentDate <= 3600000 ? index : -1;
    }

    function getNextHourlyNumbers(hourly, variable, startIndex, hours) {
        if (!Array.isArray(hourly?.time) || !Array.isArray(hourly[variable]) || startIndex < 0) return [];
        const first = parseWeatherWallTime(hourly.time[startIndex]);
        if (!Number.isFinite(first)) return [];
        const end = Math.min(startIndex + hours, hourly[variable].length, hourly.time.length);
        const values = [];
        const seen = new Set();
        for (let index = startIndex; index < end; index += 1) {
            const time = parseWeatherWallTime(hourly.time[index]);
            if (!Number.isFinite(time) || time < first || time >= first + hours * 3600000 || seen.has(time)) continue;
            seen.add(time);
            const value = toFiniteNumber(hourly[variable][index]);
            if (value !== null) values.push(value);
        }
        return values;
    }

    // 일부 값으로 위험을 경고할 수는 있지만, 긍정 안내에는 표시 기간 전체가 필요합니다.

    function hasCompleteHourlyWindow(hourly, fields, startIndex, hours) {
        if (!Array.isArray(hourly?.time) || !Number.isInteger(startIndex)
            || !Number.isInteger(hours) || hours < 1 || startIndex < 0
            || hourly.time.length < startIndex + hours) return false;
        const first = parseWeatherWallTime(hourly.time[startIndex]);
        if (!Number.isFinite(first)) return false;
        for (let n = 0; n < hours; n += 1) {
            if (parseWeatherWallTime(hourly.time[startIndex + n]) !== first + n * 3600000) return false;
        }
        return fields.every(field => Array.isArray(hourly[field])
            && Array.from({ length: hours }, (_, n) => hourly[field][startIndex + n])
                .every(value => {
                    const number = toFiniteNumber(value);
                    return number !== null && (field !== 'weather_code' || Object.hasOwn(CONFIG.WMO_MAP, number));
                }));
    }

    function hasCompleteForecastWindow(hourly, currentTime, fields, hours) {
        // 강수 WMO 코드와 시간별 평균 자외선도 구간 종료 시각에 맞춥니다.
        const intervalFields = fields.filter(field => ['precipitation_probability', 'precipitation', 'snowfall', 'wind_gusts_10m', 'weather_code', 'uv_index'].includes(field));
        const instantaneousFields = fields.filter(field => !intervalFields.includes(field));
        if (instantaneousFields.length && !hasCompleteHourlyWindow(hourly, instantaneousFields, getHourlyStartIndex(hourly, currentTime), hours)) return false;
        if (!intervalFields.length) return true;
        const first = getPrecipitationStartIndex(hourly, currentTime);
        if (first < 0) return false;
        const partial = parseWeatherWallTime(hourly.time[first]) - parseWeatherWallTime(currentTime) < 3600000;
        return hasCompleteHourlyWindow(hourly, intervalFields, first, hours + (partial ? 1 : 0));
    }

    function maxNextHourly(hourly, variable, startIndex, hours) {
        const values = getNextHourlyNumbers(hourly, variable, startIndex, hours);
        return values.length ? Math.max(...values) : null;
    }

    function minNextHourly(hourly, variable, startIndex, hours) {
        const values = getNextHourlyNumbers(hourly, variable, startIndex, hours);
        return values.length ? Math.min(...values) : null;
    }

    function getHourlyValue(hourly, variable, index) {
        if (!hourly || index < 0 || !Array.isArray(hourly[variable])) return null;
        return hourly[variable][index] ?? null;
    }

    function pressureHint(value) {
        const pressure = toFiniteNumber(value);
        if (pressure === null) return '기압 자료 없음';
        if (pressure < 1000) return '기압이 낮은 편입니다';
        if (pressure > 1020) return '기압이 높은 편입니다';
        return '평균적인 기압대입니다';
    }

    function cloudHint(value) {
        const cloud = toFiniteNumber(value);
        if (cloud === null) return '구름량 자료 없음';
        if (cloud >= 80) return '하늘이 많이 덮였습니다';
        if (cloud >= 45) return '구름이 어느 정도 있습니다';
        return '하늘이 비교적 열려 있습니다';
    }

    function applySpecificIconAnimation(element, iconChar) {
        if (!element) return;
        const classesToRemove = Array.from(element.classList).filter(cls =>
            cls.startsWith('anim-') || cls === 'gentleBob-active' || cls === 'sun'
        );
        if (classesToRemove.length > 0) {
            element.classList.remove(...classesToRemove);
        }
        let classesToAdd = ICON_ANIMATION_MAP['default'];
        for (const key in ICON_ANIMATION_MAP) {
            if (iconChar.includes(key) && key !== 'default') {
                classesToAdd = ICON_ANIMATION_MAP[key];
                break;
            }
        }
        if (classesToAdd && classesToAdd.length > 0) {
            element.classList.add(...classesToAdd);
        }
    }
    
    // --- THEME MANAGEMENT ---
    function updateChartInstanceColors(chartInstance, newColors, chartType) {
        if (!chartInstance?.options) return;
        chartInstance.options.plugins.legend.labels.color = newColors.primaryTextColor;
        const tooltip = chartInstance.options.plugins.tooltip;
        tooltip.backgroundColor = newColors.cardBgColor;
        tooltip.titleColor = newColors.primaryTextColor;
        tooltip.bodyColor = newColors.primaryTextColor;
        tooltip.borderColor = newColors.borderColor;

        Object.values(chartInstance.options.scales).forEach(axis => {
            if (axis.ticks) axis.ticks.color = newColors.primaryTextColor;
            if (axis.grid) axis.grid.color = newColors.borderColor;
            if (axis.title?.display) axis.title.color = newColors.primaryTextColor;
        });
        
        const ctx = chartInstance.ctx;
        chartInstance.data.datasets.forEach((dataset, index) => {
            let newOpts;
            if (chartType === 'weekly') {
                newOpts = createChartDatasetOptions(index === 0 ? 'weeklyMax' : 'weeklyMin', newColors, ctx, dataset.label, dataset.data);
            } else if (chartType === 'hourly') {
                newOpts = createChartDatasetOptions(index === 0 ? 'hourlyTemp' : 'hourlyPrecip', newColors, ctx, dataset.label, dataset.data);
            }
            if (newOpts) Object.assign(dataset, newOpts);
        });
        chartInstance.update();
    }

    let detailedForecast = null;
    let comparisonRefresh = null;
    let globalRefreshPending = false;

    function applyTheme(theme) {
        document.documentElement.setAttribute('data-theme', theme);
        detailedForecast?.setTheme(theme);
        if (DOM.appContainer.style.display === 'block' || DOM.appContainer.style.display === '') {
            const newChartColors = getChartColors();
            if (_appState.weeklyTempChartInstance) {
                updateChartInstanceColors(_appState.weeklyTempChartInstance, newChartColors, 'weekly');
            }
            if (_appState.hourlyTempChartInstance) {
                updateChartInstanceColors(_appState.hourlyTempChartInstance, newChartColors, 'hourly');
            }
            if (_appState.weatherEffect.particles.length > 0) {
                updateAllParticleColors();
            }
        }
    }
    
    // --- CHART UTILITIES ---
    function getChartColors() {
        const style = getComputedStyle(document.documentElement);
        return {
            primaryTextColor: style.getPropertyValue('--primary-text-color').trim(),
            borderColor: style.getPropertyValue('--border-color').trim(),
            cardBgColor: style.getPropertyValue('--card-bg-color').trim(),
            accentColorWarm: style.getPropertyValue('--accent-color-warm').trim(),
            accentColorCold: style.getPropertyValue('--accent-color-cold').trim(),
            accentColor: style.getPropertyValue('--accent-color').trim(),
            fontFamily: style.getPropertyValue('--font-family').trim()
        };
    }
    
    function getBaseChartOptions() {
        const colors = getChartColors();
        return {
            responsive: true, maintainAspectRatio: false,
            plugins: {
                legend: { labels: { color: colors.primaryTextColor, font: { size: 13, family: colors.fontFamily }}},
                tooltip: {
                    backgroundColor: colors.cardBgColor, titleColor: colors.primaryTextColor,
                    bodyColor: colors.primaryTextColor, borderColor: colors.borderColor, borderWidth: 1,
                    padding: 10, cornerRadius: 6,
                    titleFont: { weight: 'bold', size: 14, family: colors.fontFamily },
                    bodyFont: { size: 13, family: colors.fontFamily },
                }
            },
            interaction: { mode: 'index', intersect: false },
            scales: {
                x: { ticks: { color: colors.primaryTextColor, font: {size: 11, family: colors.fontFamily}}, grid: { display: false, borderColor: colors.borderColor }},
                y: { ticks: { color: colors.primaryTextColor, font: {size: 11, family: colors.fontFamily}}, grid: { color: colors.borderColor }}
            }
        };
    }

    function createChartGradient(ctx, colorVarName, opacity = 0.2) {
        const gradient = ctx.createLinearGradient(0, 0, 0, ctx.canvas.height);
        const parsedColor = getComputedStyle(document.documentElement).getPropertyValue(colorVarName).trim();
        let r = 0, g = 0, b = 0;

        if (parsedColor.startsWith('#')) {
            r = parseInt(parsedColor.slice(1, 3), 16);
            g = parseInt(parsedColor.slice(3, 5), 16);
            b = parseInt(parsedColor.slice(5, 7), 16);
        } else if (parsedColor.startsWith('rgb')) {
            const match = parsedColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*[\d.]+)?\)/);
            if (match) {
                r = parseInt(match[1], 10);
                g = parseInt(match[2], 10);
                b = parseInt(match[3], 10);
            }
        }
        gradient.addColorStop(0, `rgba(${r},${g},${b},${opacity})`);
        gradient.addColorStop(1, `rgba(${r},${g},${b},0)`);
        return gradient;
    }

    function createChartDatasetOptions(type, colors, ctx, label, data) {
        const baseDataset = { label, data, tension: 0.3, fill: 'start', pointBorderColor: colors.cardBgColor };
        switch (type) {
            case 'weeklyMax': return { ...baseDataset, borderColor: colors.accentColorWarm, backgroundColor: createChartGradient(ctx, '--accent-color-warm', 0.3), borderWidth: 2.5, pointRadius: 4, pointHoverRadius: 6, pointBackgroundColor: colors.accentColorWarm, pointHoverBorderColor: colors.accentColorWarm, pointBorderWidth: 2 };
            case 'weeklyMin': return { ...baseDataset, borderColor: colors.accentColorCold, backgroundColor: createChartGradient(ctx, '--accent-color-cold', 0.3), borderWidth: 2.5, pointRadius: 4, pointHoverRadius: 6, pointBackgroundColor: colors.accentColorCold, pointHoverBorderColor: colors.accentColorCold, pointBorderWidth: 2 };
            case 'hourlyTemp': return { ...baseDataset, yAxisID: 'yTemp', borderColor: colors.accentColorWarm, backgroundColor: createChartGradient(ctx, '--accent-color-warm', 0.25), borderWidth: 2, pointRadius: 3, pointHoverRadius: 5, pointBackgroundColor: colors.accentColorWarm, pointHoverBorderColor: colors.accentColorWarm, pointBorderWidth: 1.5 };
            case 'hourlyPrecip': return { ...baseDataset, yAxisID: 'yPrecip', stepped: false, borderColor: colors.accentColor, backgroundColor: createChartGradient(ctx, '--accent-color', 0.15), borderWidth: 2, pointRadius: 3, pointHoverRadius: 5, pointBackgroundColor: colors.accentColor, pointHoverBorderColor: colors.accentColor, pointBorderWidth: 1.5 };
            default: return baseDataset;
        }
    }

    // --- UI RENDERING ---
    function renderSkeleton(show = true) {
        DOM.loadingSkeleton.style.display = show ? 'block' : 'none';
        DOM.appContainer.style.display = show ? 'none' : 'block';
    }

    function renderError(message, url = null) {
        DOM.errorMessage.style.display = 'block';
        DOM.errorMessage.textContent = '';

        const icon = document.createElement('span');
        icon.textContent = '⚠️';
        DOM.errorMessage.append(icon, document.createTextNode(String(message ?? '날씨 정보 로드 실패')));

        if (url) {
            try {
                const parsedUrl = new URL(String(url));
                if (parsedUrl.protocol === 'https:') {
                    const displayUrl = parsedUrl.href.length > 200 ? `${parsedUrl.href.substring(0, 200)}...` : parsedUrl.href;
                    const link = document.createElement('a');
                    link.href = parsedUrl.href;
                    link.target = '_blank';
                    link.rel = 'noopener noreferrer';
                    link.style.color = 'var(--accent-color)';
                    link.style.wordBreak = 'break-all';
                    link.textContent = `API 요청 URL (${displayUrl})`;
                    DOM.errorMessage.append(document.createElement('br'), link);
                }
            } catch (error) {
                console.warn('Invalid weather error URL was ignored.', error);
            }
        }
    }

    function clearError() {
        DOM.errorMessage.style.display = 'none';
        DOM.errorMessage.textContent = '';
    }
    
    function renderCurrentWeather(current, hourly, timezone) {
        if (!current) {
            console.warn("Current weather data is missing.");
            DOM.currentWeatherIcon.textContent = 'N/A';
            DOM.currentTemp.textContent = 'N/A°C';
            DOM.currentWeatherDesc.textContent = 'N/A';
            if (DOM.detailedObservationGrid) setSafeHTML(DOM.detailedObservationGrid, '<div class="observation-item"><span class="label">자료 없음</span><span class="value">—</span><span class="hint">현재 날씨 데이터를 불러오지 못했습니다.</span></div>');
            return;
        }

        const weatherDetails = getWeatherDetails(current.weathercode, current.is_day === 1);
        DOM.currentWeatherIcon.textContent = weatherDetails.icon;
        DOM.currentTemp.textContent = formatWithUnit(current.temperature, 0, '°C', 'N/A');
        DOM.currentWeatherDesc.textContent = weatherDetails.description;
        if (DOM.currentWindSpeed) DOM.currentWindSpeed.textContent = formatWithUnit(current.windspeed, 1, ' km/h', 'N/A');
        if (DOM.currentWindDir) DOM.currentWindDir.textContent = degreesToCardinal(toFiniteNumber(current.winddirection));
        if (DOM.currentTime) DOM.currentTime.textContent = `${formatTime(current.time)} (${timezone || '현지 시각'})`;
        applySpecificIconAnimation(DOM.currentWeatherIcon, weatherDetails.icon);

        const closestTimeIndex = getClosestHourlyIndex(current.time, hourly);
        if (DOM.currentApparentTemp) DOM.currentApparentTemp.textContent = formatWithUnit(getCurrentObservation(current, hourly, 'apparent_temperature', closestTimeIndex), 0, '°C', 'N/A');
        if (DOM.currentHumidity) DOM.currentHumidity.textContent = formatWithUnit(getCurrentObservation(current, hourly, 'relative_humidity_2m', closestTimeIndex), 0, '%', 'N/A');
        if (DOM.currentPrecipitation) DOM.currentPrecipitation.textContent = formatWithUnit(current.precipitation, 1, ' mm', 'N/A');
    }

    function observationItem(icon, label, value, hint) {
        return `<div class="observation-item">
            <span class="label">${escapeHTML(icon)} ${escapeHTML(label)}</span>
            <span class="value">${escapeHTML(value)}</span>
            <span class="hint">${escapeHTML(hint)}</span>
        </div>`;
    }

    // 현재 관측값과 정시 예보가 동시에 있으면 현재 관측값이 우선입니다.
    // 숫자 0은 유효한 값이며, 양쪽 모두 결측이면 null을 유지합니다.
    function getCurrentObservation(current, hourly, field, index, legacyField = field) {
        return toFiniteNumber(current?.[field])
            ?? toFiniteNumber(current?.[legacyField])
            ?? toFiniteNumber(getHourlyValue(hourly, field, index));
    }

    function renderDetailedObservations(current, hourly) {
        if (!DOM.detailedObservationGrid) return;
        if (!current) {
            setSafeHTML(DOM.detailedObservationGrid, observationItem('⚠️', '자료 없음', '—', '현재 관측값을 불러오지 못했습니다.'));
            return;
        }

        const index = getClosestHourlyIndex(current.time, hourly);
        const observation = (field, legacyField) => getCurrentObservation(current, hourly, field, index, legacyField);
        const temp = observation('temperature_2m', 'temperature');
        const apparent = observation('apparent_temperature');
        const humidity = observation('relative_humidity_2m');
        // 현재 자료와 시간별 예보의 강수량·돌풍 집계 구간은 길이가 다릅니다.
        // 현재값이 비어 있으면 시간별 값을 대신 표시하지 않습니다.
        const precipitation = toFiniteNumber(current.precipitation);
        const intervalIndex = getPrecipitationStartIndex(hourly, current.time);
        const precipitationProbability = getHourlyValue(hourly, 'precipitation_probability', intervalIndex);
        const precipitationIntervalEnd = formatTime(hourly?.time?.[intervalIndex]);
        const cloudCover = observation('cloud_cover');
        const pressure = observation('pressure_msl') ?? observation('surface_pressure');
        const windSpeed = observation('wind_speed_10m', 'windspeed');
        const windDirection = observation('wind_direction_10m', 'winddirection');
        const windGust = toFiniteNumber(current.wind_gusts_10m);
        const dewPoint = calculateDewPoint(temp, humidity);
        const windChill = calculateWindChill(temp, windSpeed);

        setSafeHTML(DOM.detailedObservationGrid, [
            observationItem('🌡️', '체감온도', formatWithUnit(apparent, 0, '°C'), windChill === null ? '체감온도 API 기준입니다' : `바람냉각 추정 ${formatWithUnit(windChill, 0, '°C')}`),
            observationItem('💧', '상대습도', formatWithUnit(humidity, 0, '%'), `이슬점 약 ${formatWithUnit(dewPoint, 1, '°C')}`),
            observationItem('🍃', '바람', formatWithUnit(windSpeed, 1, ' km/h'), `${degreesToCardinal(windDirection)} · 돌풍 ${formatWithUnit(windGust, 1, ' km/h')}`),
            observationItem('☔', '강수', formatWithUnit(precipitation, 1, ' mm'),
                intervalIndex < 0 ? '시간별 강수확률 —' : `~${precipitationIntervalEnd} 강수확률 ${formatWithUnit(precipitationProbability, 0, '%')}`),
            observationItem('☁️', '구름량', formatWithUnit(cloudCover, 0, '%'), cloudHint(cloudCover)),
            observationItem('🧭', '기압', formatWithUnit(pressure, 0, ' hPa'), pressureHint(pressure))
        ].join(''));
    }

    function renderAirQuality(aqiData, dailyData) {
        const current = aqiData?.current || null;
        const currentWeatherTime = _appState?.latestWeatherCurrentTime || current?.time;
        const air = getAirQualityMetrics(aqiData, dailyData, currentWeatherTime);

        DOM.currentPm10Value.textContent = `${formatNumber(air.pm10Current, 1, '--')} µg/m³`;
        DOM.currentPm10Level.textContent = air.pm10Info.level;
        DOM.currentPm10Level.className = `aqi-level ${air.pm10Info.class}`;
        DOM.currentPm10Level.title = `최근 24시간 평균 기준: ${formatNumber(air.pm10Avg24, 1, '--')} µg/m³`;

        DOM.currentPm25Value.textContent = `${formatNumber(air.pm25Current, 1, '--')} µg/m³`;
        DOM.currentPm25Level.textContent = air.pm25Info.level;
        DOM.currentPm25Level.className = `aqi-level ${air.pm25Info.class}`;
        DOM.currentPm25Level.title = `최근 24시간 평균 기준: ${formatNumber(air.pm25Avg24, 1, '--')} µg/m³`;

        if (DOM.currentUsAqiValue) DOM.currentUsAqiValue.textContent = formatNumber(air.usAqi, 0, '--');
        if (DOM.currentUsAqiLevel) {
            DOM.currentUsAqiLevel.textContent = air.usAqiInfo.level;
            DOM.currentUsAqiLevel.className = `aqi-level ${air.usAqiInfo.class}`;
            DOM.currentUsAqiLevel.title = air.usAqiInfo.tone;
        }

        if (DOM.currentUvLabel) DOM.currentUvLabel.textContent = air.uvSource;
        if (DOM.currentUvValue) DOM.currentUvValue.textContent = formatNumber(air.uvValue, 1, '--');
        if (DOM.currentUvLevel) {
            DOM.currentUvLevel.textContent = air.uvInfo.level;
            DOM.currentUvLevel.className = `aqi-level ${air.uvInfo.class}`;
            DOM.currentUvLevel.title = `${air.uvSource} · ${air.uvInfo.tone}`;
        }

        if (DOM.currentNo2Value) DOM.currentNo2Value.textContent = `${formatNumber(air.no2, 1, '--')} µg/m³`;
        if (DOM.currentNo2Note) DOM.currentNo2Note.textContent = air.no2 == null ? '자료 없음' : '교통·연소 영향 참고 지표';
        if (DOM.currentOzoneValue) DOM.currentOzoneValue.textContent = `${formatNumber(air.ozone, 1, '--')} µg/m³`;
        if (DOM.currentOzoneNote) DOM.currentOzoneNote.textContent = air.ozone == null ? '자료 없음' : '햇빛이 강할 때 높아질 수 있습니다';

        DOM.aqiSection.style.display = 'block';
        if (!current) {
            console.warn("Current AQI data is missing; showing UV fallback and AQI placeholders.");
        }
    }

    function briefingItem(icon, title, body, tag = '', tone = 'info') {
        const allowedTones = new Set(['good', 'warn', 'danger', 'info']);
        const safeTone = allowedTones.has(String(tone)) ? String(tone) : 'info';
        const tagMarkup = tag ? `<em class="briefing-tag ${safeTone}">${escapeHTML(tag)}</em>` : '';
        return `<div class="briefing-item"><span class="briefing-icon" aria-hidden="true">${escapeHTML(icon)}</span><span><span class="briefing-title-row"><strong>${escapeHTML(title)}</strong>${tagMarkup}</span><span>${escapeHTML(body)}</span></span></div>`;
    }

    function setBriefingRemainderVisible(isVisible) {
        if (DOM.weatherBriefingMoreSection) {
            DOM.weatherBriefingMoreSection.style.display = isVisible ? 'block' : 'none';
        }
    }

    function renderWeatherBriefing(current, hourly, dailyData, aqiData) {
        if (!DOM.weatherBriefingList) return;
        const TOP_BRIEFING_ITEM_COUNT = 5;
        if (!current) {
            setSafeHTML(DOM.weatherBriefingList, briefingItem('⚠️', '브리핑을 만들 수 없습니다', '현재 날씨 데이터가 부족합니다.'));
            if (DOM.weatherBriefingMoreList) DOM.weatherBriefingMoreList.textContent = '';
            setBriefingRemainderVisible(false);
            return;
        }

        const startIndex = getHourlyStartIndex(hourly, current.time);
        const intervalIndex = getPrecipitationStartIndex(hourly, current.time);
        const closestIndex = getClosestHourlyIndex(current.time, hourly);
        const apparentNow = current.apparent_temperature ?? getHourlyValue(hourly, 'apparent_temperature', closestIndex) ?? current.temperature;
        const air = getAirQualityMetrics(aqiData, dailyData, current.time);
        const signals = getForecastSignals(current, hourly, 24);
        const risks = buildRiskSignals(current, hourly, dailyData, aqiData, startIndex, signals);
        const summary = buildDailySummary(current, hourly, dailyData, aqiData, startIndex, signals, risks);
        const rain = getRainAdvice(current, hourly, dailyData, startIndex, signals);
        const rainWindow = findPrecipitationWindow(hourly, current.time, 24);
        const outfit = getOutfitAdvice(apparentNow);
        const diurnal = getDiurnalRangeBriefing(dailyData);
        const wind = getWindBriefing(current, hourly, dailyData, startIndex);
        const maxApparent = maxNextHourlyEntry(hourly, 'apparent_temperature', startIndex, 24);
        const minApparent = minNextHourlyEntry(hourly, 'apparent_temperature', startIndex, 24);
        const outdoorGusts = [maxNextHourly(hourly, 'wind_gusts_10m', intervalIndex, 24), current.wind_gusts_10m]
            .map(toFiniteNumber).filter((value) => value !== null);
        const outdoorCode = signals.severeCode ?? current.weathercode ?? current.weather_code;
        const outdoorVisibility = minNextHourly(hourly, 'visibility', startIndex, 24);
        const outdoorUv = getUvForForecast(air, signals);
        let outdoor = getOutdoorActivityAdvice(outdoorUv, outdoorGusts.length ? Math.max(...outdoorGusts) : null, outdoorCode, air, outdoorVisibility);
        if (outdoor.tone === 'good') {
            const rainWarning = getOutdoorPrecipitationWarning(signals.probability, signals.wet);
            if (rainWarning) outdoor = rainWarning;
            else if (!hasCompleteForecastWindow(hourly, current?.time, [...PRECIPITATION_FIELDS, 'wind_gusts_10m', 'uv_index', 'visibility'], 24)) {
                outdoor = { tag: '자료 확인', tone: 'info', text: '일부 시간대의 날씨·강수·돌풍·시정 자료가 부족해 야외활동 적합 여부를 판단할 수 없습니다. 외출 전 최신 예보를 확인해 주세요.' };
            }
        }
        const ventilation = getVentilationAdvice(aqiData, dailyData, current, hourly, startIndex);
        const sensitive = getSensitiveGroupAdvice(aqiData, dailyData, current);
        const next12Hours = getForecastSignals(current, hourly, 12);
        const travel = getTravelAdvice(current, hourly, startIndex, next12Hours);
        const laundry = getLaundryDryingAdvice(current, hourly, startIndex, next12Hours);
        const bestOutdoor = findBestOutdoorWindow(hourly, current.time, aqiData, dailyData);

        const riskSummary = risks.map((risk, index) => `${index + 1}. ${risk.label}`).join(' · ');
        const riskTone = getToneFromSeverity(risks[0]?.severity ?? 0);
        const hasRainWindowData = hasCompleteForecastWindow(hourly, current?.time, PRECIPITATION_FIELDS, 24);
        const rainWindowText = rainWindow
            ? `강수 신호가 잡히는 시간대는 ${rainWindow.label}입니다. 가장 높은 강수확률은 ${rainWindow.peak ? `~${formatTime(rainWindow.peak.time)} 구간 ${formatWithUnit(rainWindow.peak.value, 0, '%')}` : '시간별 자료 확인 필요'}입니다.`
            : hasRainWindowData
                ? '앞으로 24시간 안에 뚜렷한 강수 시간대는 크지 않습니다.'
                : '앞으로 24시간의 강수 자료가 일부 부족해 비가 오는 시간대를 판단할 수 없습니다.';
        const apparentPeakText = maxApparent || minApparent
            ? `체감온도는 ${maxApparent ? `${formatTime(maxApparent.time)} 전후 ${formatWithUnit(maxApparent.value, 1, '°C')}로 가장 높고` : '최고값 확인이 어렵고'}, ${minApparent ? `${formatTime(minApparent.time)} 전후 ${formatWithUnit(minApparent.value, 1, '°C')}로 가장 낮습니다` : '최저값 확인이 어렵습니다'}.`
            : '체감온도 피크를 계산할 시간별 자료가 부족합니다.';
        const uvComplete = hasCompleteForecastWindow(hourly, current.time, ['uv_index'], 24);
        const uvPeakText = signals.peakUv === null ? ' 시간별 예보 자료가 없습니다.'
            : ` 앞으로 24시간 중 ${uvComplete ? '' : '자료가 있는 구간의 '}최고 예보 지수는 ${formatNumber(signals.peakUv, 1)}입니다.`;
        const uvTag = !uvComplete && !(outdoorUv >= 6) ? '자료 확인' : getUvLevel(outdoorUv).level;
        const uvTone = outdoorUv >= 8 ? 'danger' : outdoorUv >= 6 ? 'warn' : uvTag === '낮음' ? 'good' : 'info';
        const airQualityWarn = air.hasAirQualityWarning;
        const bestOutdoorItem = bestOutdoor || { tag: '확인 필요', tone: 'info', text: '외출 추천 시간대를 계산할 시간별 자료가 부족합니다.' };

        const items = [
            briefingItem('🧭', '오늘 한 줄 총평', summary.text, summary.tag, summary.tone),
            briefingItem('🚦', '오늘의 위험 신호 순위', riskSummary, risks[0]?.severity ? '주의 신호' : '무난', riskTone),
            briefingItem(rain.icon, rain.title, rain.text, rain.tag, rain.tone),
            briefingItem('⏰', '비가 온다면 언제 오는지', rainWindowText, rainWindow ? '시간대 확인' : hasRainWindowData ? '뚜렷한 비 없음' : '자료 확인', rainWindow || !hasRainWindowData ? 'info' : 'good'),
            briefingItem('🧥', '옷차림·체감온도 판단', outfit.text, outfit.tag, outfit.tone),
            briefingItem('🌡️', '체감온도 피크', apparentPeakText, maxApparent && maxApparent.value >= 28 ? '더위 피크' : minApparent && minApparent.value <= 5 ? '추위 피크' : '체감 확인', maxApparent && maxApparent.value >= 32 ? 'danger' : maxApparent && maxApparent.value >= 28 ? 'warn' : 'info'),
            briefingItem('🌡️', '일교차 판단', diurnal.text, diurnal.tag, diurnal.tone),
            briefingItem('💨', '바람·돌풍 판단', wind.text, wind.tag, wind.tone),
            briefingItem('☀️', '자외선·햇빛 판단', `${air.uvSource}는 ${formatNumber(air.uvValue, 1, '--')} · ${air.uvInfo.level} 단계입니다.${uvPeakText}`, uvTag, uvTone),
            briefingItem('🪟', '대기질·환기 판단', ventilation.text, ventilation.tag, ventilation.tone),
            briefingItem('😷', '민감군 주의', sensitive.text, sensitive.tag, sensitive.tone),
            briefingItem('🌳', '외부활동 판단', outdoor.text, outdoor.tag, outdoor.tone),
            briefingItem('🚗', '운전·이동 주의', travel.text, travel.tag, travel.tone),
            briefingItem('👕', '빨래·건조 판단', laundry.text, laundry.tag, laundry.tone),
            briefingItem('🕒', '외출 추천 시간대', bestOutdoorItem.text, bestOutdoorItem.tag, bestOutdoorItem.tone)
        ];

        if (airQualityWarn) {
            items.splice(10, 0, briefingItem('🌬️', '대기질 요약', `PM10은 ${air.pm10Info.level}(24시간 평균 ${formatNumber(air.pm10Avg24, 1, '--')} µg/m³), PM2.5는 ${air.pm25Info.level}(24시간 평균 ${formatNumber(air.pm25Avg24, 1, '--')} µg/m³), US AQI는 ${formatNumber(air.usAqi, 0, '--')}입니다.`, '대기질 주의', 'warn'));
        } else if (!air.hasAirQualityAssessment) {
            items.splice(10, 0, briefingItem('🌬️', '대기질 요약', '대기질 API 응답이 부족해 PM10·PM2.5·US AQI를 확정적으로 평가하지 못했습니다.', '자료 확인', 'info'));
        } else {
            items.splice(10, 0, briefingItem('🌬️', '대기질 요약', `PM10 ${air.pm10Info.level}, PM2.5 ${air.pm25Info.level}, US AQI ${formatNumber(air.usAqi, 0, '--')}로 대체로 무난합니다.`, '무난', 'good'));
        }

        const primaryItems = items.slice(0, TOP_BRIEFING_ITEM_COUNT);
        const remainderItems = items.slice(TOP_BRIEFING_ITEM_COUNT);

        setSafeHTML(DOM.weatherBriefingList, primaryItems.join(''));
        if (DOM.weatherBriefingMoreList) {
            setSafeHTML(DOM.weatherBriefingMoreList, remainderItems.join(''));
        }
        setBriefingRemainderVisible(remainderItems.length > 0);
    }

    function renderNext24Hours(current, hourly) {
        if (!DOM.next24HoursList) return;
        const currentTimestamp = parseWeatherWallTime(current?.time);
        const startIndex = getHourlyStartIndex(hourly, current?.time);
        // 잘린 시계열에 현재 이후 예보가 없으면 마지막 과거 관측값을 다음 24시간
        // 예보로 표시하지 않습니다. 예보 범위를 확인할 수 없을 때도 결측으로 처리합니다.
        if (startIndex < 0 || !Number.isFinite(currentTimestamp)
            || !(parseWeatherWallTime(hourly?.time?.[startIndex]) >= currentTimestamp)) {
            setSafeHTML(DOM.next24HoursList, '<div class="next-24h-card"><span class="time">자료 없음</span><span class="icon">⚠️</span><span class="temp">—</span><small>시간별 예보를 불러오지 못했습니다.</small></div>');
            return;
        }
        const endIndex = Math.min(startIndex + 24, hourly.time.length);
        const cards = [];
        const seenTimes = new Set();

        for (let index = startIndex; index < endIndex; index += 1) {
            const slotTime = parseWeatherWallTime(hourly.time[index]);
            if (!Number.isFinite(slotTime) || slotTime < currentTimestamp || slotTime >= currentTimestamp + 24 * 3600000 || seenTimes.has(slotTime)) continue;
            seenTimes.add(slotTime);
            const weatherDetails = getWeatherDetails(hourly.weather_code?.[index], hourly.is_day?.[index] === 1);
            const timeLabel = parseWeatherWallTime(hourly.time[index]) === currentTimestamp
                ? `지금 · ${formatTime(hourly.time[index])}` : formatTime(hourly.time[index]);
            const temp = getHourlyValue(hourly, 'temperature_2m', index);
            const apparent = getHourlyValue(hourly, 'apparent_temperature', index);
            const precipProb = getHourlyValue(hourly, 'precipitation_probability', index);
            // 미래 시간대의 결측 풍속을 현재 풍속으로 채우면 실제 예보처럼 표시됩니다.
            const windSpeed = getHourlyValue(hourly, 'wind_speed_10m', index);
            const cloudCover = getHourlyValue(hourly, 'cloud_cover', index);
            cards.push(`<article class="next-24h-card">
                <span class="time">${escapeHTML(timeLabel)}</span>
                <span class="icon" aria-hidden="true">${escapeHTML(weatherDetails.icon)}</span>
                <span class="temp">${formatWithUnit(temp, 0, '°C')}</span>
                <small>${escapeHTML(weatherDetails.description)}<br>체감 ${formatWithUnit(apparent, 0, '°C')} · ☔ ${formatWithUnit(precipProb, 0, '%')}<br>💨 ${formatWithUnit(windSpeed, 1, ' km/h')} · ☁️ ${formatWithUnit(cloudCover, 0, '%')}</small>
            </article>`);
        }
        setSafeHTML(DOM.next24HoursList, cards.join(''));
    }

    function renderWeeklyTempChart(dailyData) {
        if (!dailyData?.time?.length) return;
        const limit = Math.min(7, dailyData.time.length);
        const labels = dailyData.time.slice(0, limit).map(dateStr => new Date(`${dateStr}T00:00:00Z`).toLocaleDateString('ko-KR', { timeZone: 'UTC', month: 'short', day: 'numeric' }));
        const maxTemps = Array.isArray(dailyData.temperature_2m_max) ? dailyData.temperature_2m_max.slice(0, limit) : [];
        const minTemps = Array.isArray(dailyData.temperature_2m_min) ? dailyData.temperature_2m_min.slice(0, limit) : [];
        const chartColors = getChartColors();
        const baseOptions = getBaseChartOptions();
        const ctx = DOM.weeklyTempChartCanvas.getContext('2d');

        if (_appState.weeklyTempChartInstance) _appState.weeklyTempChartInstance.destroy();
        
        Chart.defaults.color = chartColors.primaryTextColor;
        Chart.defaults.borderColor = chartColors.borderColor;

        _appState.weeklyTempChartInstance = new Chart(ctx, {
            type: 'line',
            data: {
                labels,
                datasets: [
                    createChartDatasetOptions('weeklyMax', chartColors, ctx, '최고 기온', maxTemps),
                    createChartDatasetOptions('weeklyMin', chartColors, ctx, '최저 기온', minTemps)
                ]
            },
            options: { ...baseOptions, scales: { y: { ...baseOptions.scales.y, beginAtZero: false, ticks: { ...baseOptions.scales.y.ticks, callback: value => `${value}°C` }}, x: { ...baseOptions.scales.x, ticks: { ...baseOptions.scales.x.ticks, font: { size: 14 }}} }, plugins: { ...baseOptions.plugins, tooltip: { ...baseOptions.plugins.tooltip, padding: 12, cornerRadius: 8, titleFont: { ...baseOptions.plugins.tooltip.titleFont, size: 15 }, callbacks: { label: context => `${context.dataset.label}: ${context.parsed.y}°C`}}} }
        });
    }

    function createForecastCardHTML(dayData, index, hourlyAqiData, options = {}) {
        const isTrendCard = Boolean(options.isTrendCard);
        const dateString = dayData.time[index];
        const dateObj = new Date(`${dateString}T00:00:00Z`);
        
        const dayNameOriginal = dateObj.toLocaleDateString('ko-KR', { timeZone: 'UTC', weekday: 'long' });
        const dayNameFormattedForCard = `(${dayNameOriginal})`;

        const monthDay = dateObj.toLocaleDateString('ko-KR', { timeZone: 'UTC', month: 'short', day: 'numeric' });
        const weatherDetails = getWeatherDetails(dayData.weather_code?.[index], true);

        const tempMin = formatNumber(dayData.temperature_2m_min?.[index]);
        const tempMax = formatNumber(dayData.temperature_2m_max?.[index]);
        const apparentMin = formatNumber(dayData.apparent_temperature_min?.[index]);
        const apparentMax = formatNumber(dayData.apparent_temperature_max?.[index]);
        const precipSum = formatNumber(dayData.precipitation_sum?.[index], 1);
        const precipProbMax = formatNumber(dayData.precipitation_probability_max?.[index]);
        const windMax = formatNumber(dayData.wind_speed_10m_max?.[index], 1);
        const windDir = degreesToCardinal(toFiniteNumber(dayData.wind_direction_10m_dominant?.[index]));
        const uvMax = formatNumber(dayData.uv_index_max?.[index], 1);
        const sunriseTime = formatTime(dayData.sunrise?.[index]);
        const sunsetTime = formatTime(dayData.sunset?.[index]);
        const precipHours = formatNumber(dayData.precipitation_hours?.[index]);

        const rain = toFiniteNumber(dayData.rain_sum?.[index]);
        const showers = toFiniteNumber(dayData.showers_sum?.[index]);
        const snow = toFiniteNumber(dayData.snowfall_sum?.[index]);
        const total = toFiniteNumber(dayData.precipitation_sum?.[index]);
        const types = [];
        if (rain > 0) types.push('비');
        if (showers > 0) types.push('소나기');
        if (snow > 0) types.push('눈');
        const knownDry = total === 0 || (total === null && rain === 0 && showers === 0 && snow === 0);
        const precipType = types.length ? types.join(' ') : (knownDry ? '없음' : '유형 미상');
        
        let dailyAqiHTML = `<div class="detail-item air-quality"><span class="label">대기질</span><span class="value">정보 없음</span></div>`;
        if (hourlyAqiData?.time?.length > 0) {
            const dateStr = dateString;
            const todaysAqiPm10 = [];
            const todaysAqiPm25 = [];
            const times = new Set();
            const observedTimes = new Set();
            let duplicated = false;
            const midnight = parseWeatherWallTime(`${dateStr}T00:00`);
            hourlyAqiData.time.forEach((time, i) => {
                if (typeof time !== 'string' || !time.startsWith(dateStr + 'T')) return;
                const timestamp = parseWeatherWallTime(time);
                if (!Number.isFinite(timestamp) || timestamp < midnight || timestamp >= midnight + 24 * 3600000
                    || (timestamp - midnight) % 3600000 !== 0) return;
                if (observedTimes.has(timestamp)) { duplicated = true; return; }
                observedTimes.add(timestamp);
                const pm10 = toFiniteNumber(hourlyAqiData.pm10?.[i]);
                const pm25 = toFiniteNumber(hourlyAqiData.pm2_5?.[i]);
                if (pm10 !== null && pm10 >= 0 && pm25 !== null && pm25 >= 0) {
                    times.add(timestamp);
                    todaysAqiPm10.push(pm10);
                    todaysAqiPm25.push(pm25);
                }
            });

            if (!duplicated && times.size === 24) {
                const avgPm10 = todaysAqiPm10.reduce((a, b) => a + b, 0) / todaysAqiPm10.length;
                const avgPm25 = todaysAqiPm25.reduce((a, b) => a + b, 0) / todaysAqiPm25.length;
                const pm10Info = getAqiLevel('pm10', avgPm10);
                const pm25Info = getAqiLevel('pm2_5', avgPm25);
                dailyAqiHTML = `<div class="detail-item air-quality">
                    <span class="label">대기질 (PM10 / PM2.5)</span>
                    <span class="value">${pm10Info.level} (${Math.round(avgPm10)}) / ${pm25Info.level} (${Math.round(avgPm25)})</span>
                </div>`;
            } else if (times.size > 0) {
                dailyAqiHTML = `<div class="detail-item air-quality"><span class="label">대기질</span><span class="value">일부 자료 (${times.size}/24시간)</span></div>`;
            }
        }

        const trendAssessment = isTrendCard ? getTwoWeekTrendAssessment(dayData, index) : null;
        const trendDetailHTML = trendAssessment
            ? `<div class="detail-item trend-indicator"><span class="label">경향 관련 표시</span><span class="value"><span class="trend-inline-badge ${escapeHTML(trendAssessment.tone)}">${escapeHTML(trendAssessment.tag)}</span></span></div>`
            : '';

        const card = document.createElement('div');
        card.className = `weather-card${isTrendCard ? ' trend-forecast-card' : ''}`;
        card.dataset.dateStr = dateString;
        card.dataset.dayName = dayNameOriginal; 
        card.dataset.monthDay = monthDay;
        if (isTrendCard) card.dataset.forecastType = 'trend';
        
        setSafeHTML(card, `
            <div class="card-header">
                <div class="date-wrapper">
                    <span class="month-day">${monthDay}</span>
                    <span class="day-name">${dayNameFormattedForCard}</span>
                </div>
            </div>
            <div class="card-main-weather">
                <span class="icon">${weatherDetails.icon}</span>
                <div class="temps">
                    <div class="temp-range">
                        <span class="temp-min">${tempMin}&deg;</span> / <span class="temp-max">${tempMax}&deg;</span>
                    </div>
                    <div class="weather-description">${weatherDetails.description}</div>
                </div>
            </div>
            <div class="card-details-grid">
                <div class="detail-item feels-like"><span class="label">체감</span><span class="value">${apparentMin}&deg; / ${apparentMax}&deg;</span></div>
                ${dailyAqiHTML}
                ${trendDetailHTML}
                <div class="detail-item precipitation"><span class="label">강수 (${precipType})</span><span class="value">${precipSum}<span class="unit">mm</span> (${precipProbMax}%)</span></div>
                <div class="detail-item precipitation-hours"><span class="label">강수 시간</span><span class="value">${precipHours}<span class="unit">시간</span></span></div>
                <div class="detail-item wind"><span class="label">바람</span><span class="value">${windMax}<span class="unit">km/h</span> (${windDir})</span></div>
                <div class="detail-item sunrise-sunset"><span class="label">일출/일몰</span><span class="value">${sunriseTime} / ${sunsetTime}</span></div>
                <div class="detail-item uv-index"><span class="label">자외선</span><span class="value">${uvMax}</span></div>
            </div>`);
        
        const iconEl = card.querySelector('.card-main-weather .icon');
        if (iconEl) applySpecificIconAnimation(iconEl, weatherDetails.icon);
        return card;
    }

    function renderDailyForecasts(dailyData, hourlyAqiData) {
        DOM.forecastContainer.textContent = '';
        if (!dailyData?.time?.length) {
            console.warn("Daily forecast data is missing.");
            if (DOM.forecastTrendNotice) DOM.forecastTrendNotice.style.display = 'none';
            return;
        }

        const limit = Math.min(16, dailyData.time.length);
        if (DOM.forecastTrendNotice) DOM.forecastTrendNotice.style.display = limit > 7 ? '' : 'none';

        const fragment = document.createDocumentFragment();
        for (let i = 0; i < limit; i += 1) {
            try {
                fragment.appendChild(createForecastCardHTML(dailyData, i, hourlyAqiData, { isTrendCard: i >= 7 }));
            } catch (error) {
                console.error("Error creating forecast card for index:", i, error);
            }
        }
        DOM.forecastContainer.appendChild(fragment);
    }


    function getTwoWeekTrendAssessment(dailyData, index) {
        const code = toFiniteNumber(dailyData?.weather_code?.[index]);
        const maxTemp = toFiniteNumber(dailyData?.temperature_2m_max?.[index]);
        const minTemp = toFiniteNumber(dailyData?.temperature_2m_min?.[index]);
        const rainProbability = toFiniteNumber(dailyData?.precipitation_probability_max?.[index]);
        const precipitation = toFiniteNumber(dailyData?.precipitation_sum?.[index]);
        const rainSum = toFiniteNumber(dailyData?.rain_sum?.[index]);
        const showersSum = toFiniteNumber(dailyData?.showers_sum?.[index]);
        const precipHours = toFiniteNumber(dailyData?.precipitation_hours?.[index]);
        const snowfallSum = toFiniteNumber(dailyData?.snowfall_sum?.[index]);
        const gust = toFiniteNumber(dailyData?.wind_gusts_10m_max?.[index]);
        const uv = toFiniteNumber(dailyData?.uv_index_max?.[index]);

        const drizzleCodes = [51, 53, 55, 56, 57];
        const rainCodes = [61, 63, 65, 66, 67];
        const showerCodes = [80, 81, 82];
        const snowCodes = [71, 73, 75, 77, 85, 86];
        const freezingRainCodes = [56, 57, 66, 67];

        const drizzleLike = drizzleCodes.includes(code);
        const rainLike = rainCodes.includes(code) || showerCodes.includes(code) || drizzleLike;
        const snowy = snowCodes.includes(code) || (snowfallSum ?? 0) > 0;
        const stormy = THUNDERSTORM_CODES.has(code) || code === 82;
        const freezing = freezingRainCodes.includes(code);
        const hasPrecipAmount = (precipitation ?? 0) > 0 || (rainSum ?? 0) > 0 || (showersSum ?? 0) > 0 || (precipHours ?? 0) > 0;
        const hasPrecipSignal = rainLike || hasPrecipAmount;
        const hasPrecipProbabilitySignal = (rainProbability ?? 0) >= 40;
        const hasStrongPrecipSignal = (rainProbability ?? 0) >= 70 || (precipitation ?? 0) >= 10 || [63, 65, 66, 67, 80, 81, 82].includes(code);
        const hasUvSignal = (uv ?? 0) >= 6;

        if (stormy) return { tag: '대류 주의', tone: 'danger', note: '소나기·뇌우 계열 신호가 있어 변동성이 큽니다.' };
        if (freezing) return { tag: '어는비 주의', tone: 'danger', note: '어는비 계열 신호가 있어 도로·보행 안전을 최신 예보로 확인해 주세요.' };
        if (snowy) return { tag: '눈 가능', tone: 'warn', note: '눈 계열 예보가 있어 기온 변화와 함께 보셔야 합니다.' };

        // 8~16일 장기 구간에서는 대표 날씨가 이슬비·비·소나기 계열이면
        // UV가 높더라도 단독 “햇빛 경향”으로 보내지 않고 강수 신호를 우선합니다.
        if (hasStrongPrecipSignal) {
            return { tag: '강수 경향', tone: 'warn', note: '강수 신호가 비교적 뚜렷하지만, 8일 이후는 경향으로만 참고해 주세요.' };
        }
        if (hasPrecipSignal) {
            if (hasUvSignal && drizzleLike) {
                return { tag: '가랑비·햇빛 변동', tone: 'warn', note: '약한 이슬비와 낮 시간대 햇빛·자외선 신호가 함께 있어 시간대별 변동을 참고해 주세요.' };
            }
            if (hasUvSignal) {
                return { tag: '약한 강수·햇빛 변동', tone: 'warn', note: '약한 강수 신호와 햇빛·자외선 신호가 함께 있어 최신 시간별 예보를 다시 확인해 주세요.' };
            }
            return { tag: drizzleLike ? '약한 가랑비 경향' : '약한 강수 경향', tone: 'warn', note: '약한 비나 이슬비 신호가 있어 장기 구간에서는 강수 쪽으로 보수적으로 해석합니다.' };
        }
        if (hasPrecipProbabilitySignal) return { tag: '강수 가능 경향', tone: 'warn', note: '강수확률 신호가 있어 외출 전 최신 예보를 한 번 더 확인해 주세요.' };
        if ((gust ?? 0) >= 45) return { tag: '바람 경향', tone: 'warn', note: '바람 또는 돌풍 신호가 있어 야외 일정은 최신 예보로 다시 확인해 주세요.' };
        if ((maxTemp ?? -Infinity) >= 30) return { tag: '더위 경향', tone: 'warn', note: '낮 기온이 높게 예보되어 더위 흐름을 참고하시면 좋습니다.' };
        if ((minTemp ?? Infinity) <= 0) return { tag: '추위 경향', tone: 'warn', note: '아침 최저기온이 낮아질 수 있어 보온 흐름을 참고해 주세요.' };
        if (hasUvSignal) return { tag: '햇빛 경향', tone: 'info', note: '낮 시간대 햇빛·자외선 흐름이 두드러집니다.' };
        const hasPrecipAmountData = precipitation !== null || (rainSum !== null && showersSum !== null && snowfallSum !== null);
        if (!Object.hasOwn(CONFIG.WMO_MAP, code) || !hasPrecipAmountData
            || [rainProbability, gust, minTemp, maxTemp, uv].includes(null)) {
            return { tag: '자료 부족', tone: 'info', note: '일부 예보값이 없어 이 날의 전반적인 경향을 판단하기 어렵습니다.' };
        }
        return { tag: '무난 경향', tone: 'good', note: '현재 자료상 큰 위험 신호는 약하지만, 장기 예보는 변동될 수 있습니다.' };
    }

    function createTwoWeekTrendCardHTML(dailyData, index) {
        const dateObj = new Date(`${dailyData.time[index]}T00:00:00Z`);
        const weekday = dateObj.toLocaleDateString('ko-KR', { timeZone: 'UTC', weekday: 'short' });
        const monthDay = dateObj.toLocaleDateString('ko-KR', { timeZone: 'UTC', month: 'short', day: 'numeric' });
        const weatherDetails = getWeatherDetails(dailyData.weather_code?.[index], true);
        const assessment = getTwoWeekTrendAssessment(dailyData, index);
        const minTemp = formatWithUnit(dailyData.temperature_2m_min?.[index], 0, '°');
        const maxTemp = formatWithUnit(dailyData.temperature_2m_max?.[index], 0, '°');
        const rainProbability = formatWithUnit(dailyData.precipitation_probability_max?.[index], 0, '%');
        const rainAmount = formatWithUnit(dailyData.precipitation_sum?.[index], 1, 'mm');
        const gust = formatWithUnit(dailyData.wind_gusts_10m_max?.[index], 0, 'km/h');
        const uv = formatWithUnit(dailyData.uv_index_max?.[index], 1, '');
        const dayNumber = index + 1;

        return `
            <article class="two-week-card" aria-label="${escapeHTML(monthDay)} ${escapeHTML(weekday)} 2주 경향">
                <div class="two-week-card-head">
                    <div>
                        <span class="two-week-date-main">${escapeHTML(monthDay)} ${escapeHTML(weekday)}</span>
                        <span class="two-week-date-sub">${dayNumber}일차 · 경향 예보</span>
                    </div>
                    <span class="two-week-trend-tag ${assessment.tone}">${escapeHTML(assessment.tag)}</span>
                </div>
                <div class="two-week-trend-weather">
                    <span class="icon" aria-hidden="true">${weatherDetails.icon}</span>
                    <span class="desc">${escapeHTML(weatherDetails.description)}</span>
                </div>
                <div class="two-week-temp-range"><span class="min">${escapeHTML(minTemp)}</span> / <span class="max">${escapeHTML(maxTemp)}</span></div>
                <div class="two-week-meta">
                    <span>☔ ${escapeHTML(rainProbability)} · ${escapeHTML(rainAmount)}</span>
                    <span>💨 최대 돌풍 ${escapeHTML(gust)} · ☀️ UV ${escapeHTML(uv)}</span>
                </div>
                <p class="two-week-note">${escapeHTML(assessment.note)}</p>
            </article>
        `;
    }

    function renderTwoWeekTrend(dailyData) {
        if (DOM.twoWeekTrendSection) DOM.twoWeekTrendSection.style.display = 'none';
        if (DOM.twoWeekTrendList) DOM.twoWeekTrendList.textContent = '';
    }

    function createHourlyForecastItemHTML(hourlyData, index) {
        const weatherDetails = getWeatherDetails(hourlyData?.weather_code?.[index], hourlyData?.is_day?.[index] === 1);
        const time = formatTime(hourlyData?.time?.[index]);
        const temp = formatWithUnit(hourlyData?.temperature_2m?.[index], 0, '°C');
        const precipProb = formatWithUnit(hourlyData?.precipitation_probability?.[index], 0, '%');
        return `<div class="hourly-item"><span class="time">${escapeHTML(time)}</span><span class="icon">${escapeHTML(weatherDetails.icon)}</span><span class="temp">${escapeHTML(temp)}</span><span class="precip">${escapeHTML(precipProb)}</span><span class="desc">${escapeHTML(weatherDetails.description)}</span></div>`;
    }
    
    function renderHourlyDataInModal(dateStr, dayName, monthDay) { 
        const hourlyFullData = _appState.hourlyFullData;
        if (!Array.isArray(hourlyFullData?.time)) {
            console.error("Hourly data for modal is not available in app state.");
            DOM.modalTitle.textContent = "오류";
            setSafeHTML(DOM.hourlyForecastList, "<div class='hourly-item'>시간별 예보 데이터를 불러올 수 없습니다.</div>");
            if (_appState.hourlyTempChartInstance) { _appState.hourlyTempChartInstance.destroy(); _appState.hourlyTempChartInstance = null; }
            DOM.hourlyTempChartCanvas.getContext('2d').clearRect(0,0,DOM.hourlyTempChartCanvas.width, DOM.hourlyTempChartCanvas.height);
            DOM.hourlyModal.classList.add(CONFIG.MODAL_ACTIVE_CLASS);
            return;
        }

        DOM.modalTitle.textContent = `${monthDay} (${dayName}) 시간별 예보`;
        const selectedDate = dateStr.split('T')[0];
        const chartLabels = [];
        const chartTemps = [];
        const chartPrecipProbs = [];
        let hourlyItemsHTML = "";

        hourlyFullData.time.forEach((time, index) => {
            if (typeof time === 'string' && time.startsWith(selectedDate)) {
                hourlyItemsHTML += createHourlyForecastItemHTML(hourlyFullData, index);
                chartLabels.push(formatTime(time));
                chartTemps.push(toFiniteNumber(hourlyFullData.temperature_2m?.[index]));
                chartPrecipProbs.push(toFiniteNumber(hourlyFullData.precipitation_probability?.[index]));
            }
        });
        setSafeHTML(
            DOM.hourlyForecastList,
            hourlyItemsHTML || "<div class='hourly-item'>선택한 날짜의 시간별 예보가 없습니다.</div>"
        );

        const chartColors = getChartColors();
        const baseOptions = getBaseChartOptions();
        const ctx = DOM.hourlyTempChartCanvas.getContext('2d');

        if (_appState.hourlyTempChartInstance) _appState.hourlyTempChartInstance.destroy();
        Chart.defaults.color = chartColors.primaryTextColor;
        Chart.defaults.borderColor = chartColors.borderColor;

        DOM.hourlyModal.classList.add(CONFIG.MODAL_ACTIVE_CLASS);
        _appState.hourlyTempChartInstance = new Chart(ctx, { type: 'line', data: { labels: chartLabels, datasets: [ createChartDatasetOptions('hourlyTemp', chartColors, ctx, '온도 (°C)', chartTemps), createChartDatasetOptions('hourlyPrecip', chartColors, ctx, '강수 확률 (%)', chartPrecipProbs) ] }, options: { ...baseOptions, scales: { x: { ...baseOptions.scales.x, type: 'category'}, yTemp: { ...baseOptions.scales.y, type: 'linear', position: 'left', title: { display: true, text: '온도 (°C)', color: chartColors.primaryTextColor, font: {size: 14, weight: '500', family: chartColors.fontFamily}}, ticks: { ...baseOptions.scales.y.ticks, callback: value => `${value}°C`}}, yPrecip: { ...baseOptions.scales.y, type: 'linear', position: 'right', min: 0, max: 100, title: { display: true, text: '강수 확률 (%)', color: chartColors.primaryTextColor, font: {size: 14, weight: '500', family: chartColors.fontFamily}}, ticks: { ...baseOptions.scales.y.ticks, callback: value => `${value}%`}, grid: { ...baseOptions.scales.y.grid, drawOnChartArea: false }} }, interaction: { mode: 'nearest', axis: 'x', intersect: false } } });
    }

    // --- WEATHER EFFECTS ---
    function setupWeatherEffectsCanvas() {
        DOM.weatherEffectsCanvas.width = window.innerWidth;
        DOM.weatherEffectsCanvas.height = window.innerHeight;
    }

    function Particle(effectType) {
        this.type = effectType;
        this.x = Math.random() * DOM.weatherEffectsCanvas.width;
        if (effectType === 'snow') {
            this.y = Math.random() * DOM.weatherEffectsCanvas.height;
            this.radius = Math.random() * 3 + 1;
            this.speedY = Math.random() * 1 + 0.5;
            this.speedX = Math.random() * 1 - 0.5;
            this.opacity = Math.random() * 0.5 + 0.5;
        } else if (effectType === 'rain') {
            this.y = Math.random() * -DOM.weatherEffectsCanvas.height;
            this.length = Math.random() * 20 + 10;
            this.speedY = Math.random() * 10 + 10;
            this.opacity = Math.random() * 0.3 + 0.2;
        }
        this.setColor();
    }
    Particle.prototype.setColor = function() { const style = getComputedStyle(document.documentElement); if (this.type === 'snow') this.color = style.getPropertyValue('--snow-color').trim(); else if (this.type === 'rain') this.color = style.getPropertyValue('--rain-color').trim(); };
    Particle.prototype.draw = function() { weatherEffectsCtx.beginPath(); weatherEffectsCtx.globalAlpha = this.opacity; if (this.type === 'snow') { weatherEffectsCtx.fillStyle = this.color; weatherEffectsCtx.arc(this.x, this.y, this.radius, 0, Math.PI * 2); weatherEffectsCtx.fill(); } else if (this.type === 'rain') { weatherEffectsCtx.strokeStyle = this.color; weatherEffectsCtx.lineWidth = 1.5; weatherEffectsCtx.moveTo(this.x, this.y); weatherEffectsCtx.lineTo(this.x, this.y + this.length); weatherEffectsCtx.stroke(); } weatherEffectsCtx.globalAlpha = 1; };
    Particle.prototype.update = function() { this.y += this.speedY; const canvas = DOM.weatherEffectsCanvas; if (this.type === 'snow') { this.x += this.speedX; if (this.y > canvas.height + this.radius) { this.y = -this.radius; this.x = Math.random() * canvas.width; } if (this.x > canvas.width + this.radius || this.x < -this.radius) { this.x = Math.random() * canvas.width; this.y = -this.radius; } } else if (this.type === 'rain') { if (this.y > canvas.height) { this.y = Math.random() * -50; this.x = Math.random() * canvas.width; } } };
    function updateAllParticleColors() { _appState.weatherEffect.particles.forEach(p => p.setColor()); }
    function createParticles(effectType) { const effect = _appState.weatherEffect; effect.particles = []; let numParticles; const canvasArea = DOM.weatherEffectsCanvas.width * DOM.weatherEffectsCanvas.height; if (effectType === 'snow') numParticles = Math.floor(canvasArea / CONFIG.PARTICLE_DENSITY_SNOW_DIVISOR); else if (effectType === 'rain' || effectType === 'rain_snow') numParticles = Math.floor(canvasArea / CONFIG.PARTICLE_DENSITY_RAIN_DIVISOR); else return; numParticles = Math.min(numParticles, CONFIG.MAX_PARTICLES); for (let i = 0; i < numParticles; i++) { let particleType = (effectType === 'rain_snow') ? (Math.random() > 0.5 ? 'rain' : 'snow') : effectType; effect.particles.push(new Particle(particleType)); } }
    function animateParticles() { const effect = _appState.weatherEffect; weatherEffectsCtx.clearRect(0, 0, DOM.weatherEffectsCanvas.width, DOM.weatherEffectsCanvas.height); effect.particles.forEach(p => { p.update(); p.draw(); }); effect.animationFrameId = requestAnimationFrame(animateParticles); }
    function startWeatherEffect(effectType) { const effect = _appState.weatherEffect; if (effect.animationFrameId) cancelAnimationFrame(effect.animationFrameId); effect.currentEffectType = effectType; effect.particles = []; weatherEffectsCtx.clearRect(0, 0, DOM.weatherEffectsCanvas.width, DOM.weatherEffectsCanvas.height); if (effectType) { createParticles(effectType); if (effect.particles.length > 0) animateParticles(); } }
    
    // --- DATA FETCHING AND PROCESSING ---
    async function fetchJsonWithTimeout(url, { signal, ...options } = {}) {
        const controller = new AbortController();
        const cancel = () => controller.abort();
        if (signal?.aborted) cancel();
        else signal?.addEventListener('abort', cancel, { once: true });
        let requestTimedOut = false;
        const timeoutId = setTimeout(() => {
            requestTimedOut = true;
            controller.abort();
        }, CONFIG.REQUEST_TIMEOUT_MS);

        try {
            const response = await fetch(url, { ...options, signal: controller.signal });
            let data = null;
            try {
                data = await response.json();
            } catch (error) {
                if (response.ok || requestTimedOut) throw error;
            }
            return { response, data };
        } catch (error) {
            if (requestTimedOut) {
                const timeoutError = new Error('날씨 정보 요청 시간이 초과되었습니다. 잠시 후 다시 시도해주세요.');
                timeoutError.name = 'TimeoutError';
                throw timeoutError;
            }
            throw error;
        } finally {
            clearTimeout(timeoutId);
            signal?.removeEventListener('abort', cancel);
        }
    }

    async function fetchWeatherData(bypassCache = false) {
        const currentP = "temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,rain,showers,snowfall,weather_code,cloud_cover,pressure_msl,surface_pressure,wind_speed_10m,wind_direction_10m,wind_gusts_10m";
        const dailyP = "weather_code,temperature_2m_max,temperature_2m_min,apparent_temperature_max,apparent_temperature_min,sunrise,sunset,precipitation_sum,rain_sum,showers_sum,snowfall_sum,precipitation_hours,precipitation_probability_max,wind_speed_10m_max,wind_gusts_10m_max,wind_direction_10m_dominant,uv_index_max";
        const hourlyP = "temperature_2m,apparent_temperature,relative_humidity_2m,precipitation_probability,precipitation,rain,showers,snowfall,weather_code,is_day,cloud_cover,pressure_msl,surface_pressure,wind_speed_10m,wind_direction_10m,wind_gusts_10m,visibility,uv_index";
        const params = new URLSearchParams({
            latitude: String(LAT),
            longitude: String(LON),
            current: currentP,
            daily: dailyP,
            hourly: hourlyP,
            timezone: 'auto',
            forecast_days: '16',
            temperature_unit: 'celsius',
            wind_speed_unit: 'kmh',
            precipitation_unit: 'mm'
        });
        const url = `${CONFIG.API_BASE_URL}?${params.toString()}`;
        try {
            const { response, data: responseData } = await fetchJsonWithTimeout(url, bypassCache ? { cache: 'no-store' } : {});
            if (!response.ok) {
                const errorData = responseData || { message: response.statusText, reason: "Unknown error" };
                throw new Error(`HTTP ${response.status}: ${errorData.reason || errorData.message}`);
            }
            const data = normalizeForecastData(responseData);
            if (!isWeatherCachePayloadValid(data)) {
                throw new Error("API 응답 데이터 형식이 올바르지 않습니다.");
            }
            return { data, url };
        } catch (error) {
            console.error('Error fetching weather data:', error);
            throw { originalError: error, failedUrl: url };
        }
    }
    
    async function fetchAirQualityData(bypassCache = false) {
        const params = new URLSearchParams({
            latitude: String(LAT),
            longitude: String(LON),
            current: 'pm10,pm2_5,us_aqi,uv_index,nitrogen_dioxide,ozone',
            hourly: 'pm10,pm2_5,us_aqi,uv_index,nitrogen_dioxide,ozone',
            timezone: 'auto',
            forecast_days: '7',
            past_hours: '24'
        });
        const url = `${CONFIG.AIR_QUALITY_API_BASE_URL}?${params.toString()}`;
        try {
            const { response, data } = await fetchJsonWithTimeout(url, bypassCache ? { cache: 'no-store' } : {});
            if (!response.ok) {
                const errorData = data || { message: response.statusText, reason: "Unknown error" };
                throw new Error(`HTTP ${response.status}: ${errorData.reason || errorData.message}`);
            }
            if (!isAirQualityCachePayloadValid(data)) {
                throw new Error("대기질 API 응답 데이터 형식이 올바르지 않습니다.");
            }
            return { data, url };
        } catch(error) {
            console.error('Error fetching air quality data:', error);
            throw { originalError: error, failedUrl: url };
        }
    }

    function processAndDisplayAllData(weatherData, aqiData, timestamp) {
        weatherData = normalizeForecastData(weatherData);
        const current = weatherData.current_weather || weatherData.current;
        _appState.hourlyFullData = weatherData.hourly;
        _appState.airQualityFullData = aqiData ? aqiData.hourly : null;
        _appState.latestWeatherCurrentTime = current?.time || weatherData.current?.time || null;
        DOM.mainTitle.textContent = `오늘과 주간 날씨`;
        if (DOM.subTitle) {
            DOM.subTitle.textContent = '';
            DOM.subTitle.style.display = 'none';
        }
        renderCurrentWeather(current, weatherData.hourly, weatherData.timezone_abbreviation || weatherData.timezone);
        renderDetailedObservations(current, weatherData.hourly);
        renderAirQuality(aqiData, weatherData.daily);
        renderWeatherBriefing(current, weatherData.hourly, weatherData.daily, aqiData);
        renderOutfitFeature(current, weatherData.hourly, weatherData.daily, aqiData, weatherData.timezone);
        renderNext24Hours(current, weatherData.hourly);
        renderWeeklyTempChart(weatherData.daily);
        renderDailyForecasts(weatherData.daily, aqiData ? aqiData.hourly : null);
        const currentWeatherDetails = getWeatherDetails(current?.weathercode ?? current?.weather_code, current?.is_day === 1);
        startWeatherEffect(currentWeatherDetails.effect);
        const updateTime = new Date(timestamp);
        DOM.lastUpdated.textContent = `마지막 업데이트: ${updateTime.toLocaleDateString('ko-KR')} ${updateTime.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit'})}`;
        if (!globalRefreshPending) monthlyWeather?.sync(weatherData.timezone);
    }

    // 상세 날씨 화면이 다시 보일 때 visibilitychange가 연속 발생하면 여러 요청이
    // 동시에 진행될 수 있습니다. 먼저 시작한 요청이 더 늦게 끝났다는 이유로 최신
    // 화면·캐시를 과거 응답으로 덮어쓰지 못하도록 요청 세대를 추적합니다.
    let weatherLoadRequestVersion = 0;
    const weatherRefreshState = {
        timezone: null, forecastDate: null, sourceTimestamp: null, aqiMissing: false,
        lastAttempt: 0, lastAttemptDate: null, pending: null
    };

    function shouldRefreshWeather(now, state = weatherRefreshState) {
        if (state.pending) return false;
        const today = getWeatherLocalDate(now, state.timezone);
        const dateChanged = today !== null && state.forecastDate !== today;
        const attemptedToday = state.lastAttemptDate === today;
        const elapsed = now - state.lastAttempt;
        if (attemptedToday && elapsed >= 0 && elapsed < 5 * 60000) return false;
        return dateChanged || state.aqiMissing || !state.sourceTimestamp
            || now < state.sourceTimestamp || now - state.sourceTimestamp >= CONFIG.REFRESH_INTERVAL_MINUTES * 60000;
    }

    function refreshWeatherIfNeeded(force = false, bypassCache = false) {
        if (LAT === null || LON === null) return force ? loadWeatherData() : Promise.resolve();
        if (weatherRefreshState.pending) return bypassCache
            ? weatherRefreshState.pending.then(() => refreshWeatherIfNeeded(force, true))
            : weatherRefreshState.pending;
        const now = Date.now();
        if (!force && !shouldRefreshWeather(now)) return Promise.resolve();
        weatherRefreshState.lastAttempt = now;
        weatherRefreshState.lastAttemptDate = getWeatherLocalDate(now, weatherRefreshState.timezone);
        const pending = loadWeatherData(bypassCache).finally(() => { weatherRefreshState.pending = null; });
        weatherRefreshState.pending = pending;
        return pending;
    }

    function rememberWeatherDisplay(weatherData, aqiData, timestamp) {
        weatherRefreshState.timezone = weatherData.timezone;
        weatherRefreshState.forecastDate = weatherData.daily.time[0];
        weatherRefreshState.sourceTimestamp = timestamp;
        weatherRefreshState.aqiMissing = !aqiData;
        weatherRefreshState.lastAttemptDate = getWeatherLocalDate(weatherRefreshState.lastAttempt, weatherData.timezone);
    }

    function renderRefreshError(message, url) {
        const date = weatherRefreshState.forecastDate;
        renderError(date ? `${message} (현재 표시된 예보 날짜: ${date}, 최신 자료 아님)` : message, url);
    }

    async function loadWeatherData(bypassCache = false) {
        const requestVersion = ++weatherLoadRequestVersion;
        const isLatestRequest = () => requestVersion === weatherLoadRequestVersion;

        if (LAT === null || LON === null) {
            if (isLatestRequest()) {
                renderError("잘못된 위치 정보입니다. 위도는 -90 ~ 90, 경도는 -180 ~ 180 사이의 유효한 숫자여야 합니다.");
                renderSkeleton(false);
            }
            return;
        }
        let cachedWeather = null; let cachedAqi = null; const now = Date.now();
        try {
            if (!bypassCache) {
                cachedWeather = readFreshWeatherCache(CONFIG.WEATHER_DETAIL_CACHE_KEY, now, isWeatherCachePayloadValid);
                cachedAqi = readFreshWeatherCache(CONFIG.AIR_QUALITY_CACHE_KEY, now, isAirQualityCachePayloadValid);
            }
        } catch (e) {
            console.warn("캐시를 읽는 중 오류 발생:", e);
            clearWeatherCaches();
        }
        if (cachedWeather && cachedAqi) {
            try {
                if (!isLatestRequest()) return;
                processAndDisplayAllData(
                    cachedWeather.data,
                    cachedAqi.data,
                    getOldestWeatherSourceTimestamp(cachedWeather.timestamp, cachedAqi.timestamp)
                );
                rememberWeatherDisplay(cachedWeather.data, cachedAqi.data,
                    getOldestWeatherSourceTimestamp(cachedWeather.timestamp, cachedAqi.timestamp));
                clearError();
                renderSkeleton(false);
                return;
            } catch (error) {
                if (!isLatestRequest()) return;
                console.warn('캐시된 날씨 화면 구성에 실패해 데이터를 새로 갱신합니다.', error);
                cachedWeather = null;
                cachedAqi = null;
                clearWeatherCaches();
            }
        }
        if (!isLatestRequest()) return;
        if (!weatherRefreshState.sourceTimestamp) renderSkeleton(true);
        const weatherPromise = cachedWeather ? Promise.resolve({data: cachedWeather.data}) : fetchWeatherData(bypassCache);
        const aqiPromise = cachedAqi ? Promise.resolve({data: cachedAqi.data}) : fetchAirQualityData(bypassCache);
        try {
            const [weatherResult, aqiResult] = await Promise.allSettled([weatherPromise, aqiPromise]);
            if (!isLatestRequest()) return;
            const weatherData = weatherResult.status === 'fulfilled' ? weatherResult.value.data : null;
            const fetchTimestamp = Date.now();
            const aqiData = aqiResult.status === 'fulfilled' && isWeatherCacheForLocalToday(aqiResult.value.data, fetchTimestamp)
                ? aqiResult.value.data : null;
            if (!weatherData || !isWeatherCacheForLocalToday(weatherData, fetchTimestamp)) {
                const errorInfo = weatherResult.reason;
                renderRefreshError(errorInfo?.originalError?.message || '현재 날짜의 날씨 정보 로드 실패', errorInfo?.failedUrl);
                if (!globalRefreshPending) monthlyWeather?.sync();
                return;
            }
            const weatherSourceTimestamp = cachedWeather?.timestamp ?? fetchTimestamp;
            const aqiSourceTimestamp = aqiData
                ? (cachedAqi?.timestamp ?? fetchTimestamp)
                : null;
            processAndDisplayAllData(
                weatherData,
                aqiData,
                getOldestWeatherSourceTimestamp(weatherSourceTimestamp, aqiSourceTimestamp)
            );
            rememberWeatherDisplay(weatherData, aqiData, getOldestWeatherSourceTimestamp(weatherSourceTimestamp, aqiSourceTimestamp));
            clearError();
            if (weatherResult.status === 'fulfilled' && !cachedWeather) { try { localStorage.setItem(CONFIG.WEATHER_DETAIL_CACHE_KEY, JSON.stringify({ timestamp: fetchTimestamp, lat: LAT, lon: LON, data: weatherData })); } catch(e) { console.warn("날씨 캐시 저장 실패", e); } }
            if (aqiData && !cachedAqi) { try { localStorage.setItem(CONFIG.AIR_QUALITY_CACHE_KEY, JSON.stringify({ timestamp: fetchTimestamp, lat: LAT, lon: LON, data: aqiData })); } catch(e) { console.warn("대기질 캐시 저장 실패", e); } }
        } catch (error) {
            if (!isLatestRequest()) return;
            console.error('날씨 화면 구성 중 오류:', error);
            renderRefreshError('날씨 화면 구성 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.');
            if (!globalRefreshPending) monthlyWeather?.sync();
        } finally {
            if (isLatestRequest()) renderSkeleton(false);
        }
    }
    
    function formatWeatherCoordinates() {
        return `${Math.abs(LAT)}°${LAT < 0 ? 'S' : 'N'}, ${Math.abs(LON)}°${LON < 0 ? 'W' : 'E'}`;
    }

    function initializeWeatherComparison() {
        const root = document.getElementById("weatherCompare");
        if (!root || LAT === null || LON === null) return;
        const $ = id => document.getElementById("wc-" + id);
        const INTERVAL = 15 * 60 * 1000;
        const cachePrefix = "mothnote_weather_compare_v2:";
        const cacheKey = cachePrefix + LAT + "," + LON;
        root.hidden = false;
        const hourlyFields = ["temperature_2m","apparent_temperature","relative_humidity_2m","precipitation","precipitation_probability","weather_code","wind_speed_10m","wind_gusts_10m","cloud_cover","is_day","snowfall"];
        const dailyFields = ["temperature_2m_max","temperature_2m_min","apparent_temperature_max","apparent_temperature_min","weather_code","precipitation_sum","precipitation_probability_max","wind_speed_10m_max","wind_gusts_10m_max","sunrise","sunset","snowfall_sum","daylight_duration"];
        const currentFields = ["temperature_2m","apparent_temperature","weather_code","is_day","relative_humidity_2m","wind_speed_10m"];
        const primaryMetricCount = 6;
        const metrics = [
          {key:"temperature_2m", label:"기온", unit:"°C", kind:"temp", n:1},
          {key:"apparent_temperature", label:"체감온도", unit:"°C", kind:"temp", n:1},
          {key:"precipitation", label:"강수량", unit:"mm", kind:"bar", n:1},
          {key:"precipitation_probability", label:"강수확률", unit:"%", kind:"percent", n:0},
          {key:"relative_humidity_2m", label:"습도", unit:"%", kind:"percent", n:0},
          {key:"wind_speed_10m", label:"풍속", unit:"m/s", kind:"wind", n:1},
          {key:"wind_gusts_10m", label:"순간풍속", unit:"m/s", kind:"wind", n:1},
          {key:"cloud_cover", label:"구름량", unit:"%", kind:"percent", n:0},
          {key:"snowfall", label:"신적설량", unit:"cm", kind:"bar", n:1}
        ];
        const finite = Number.isFinite;
        const pad = value => String(value).padStart(2,"0");
        const rounded = (value,n=1) => Math.round((value + Math.sign(value) * Number.EPSILON) * 10 ** n) / 10 ** n || 0;
        const number = (value,n=1) => finite(value) ? rounded(value,n).toFixed(n).replace("-","−") : "—";
        function valueText(value,unit,n=1) {
          return finite(value) ? number(value,n) + (unit === "m/s" || unit === "mm" || unit === "cm" ? " " : "") + unit : "—";
        }
        const gap = (recent,past,n=1) => finite(recent) && finite(past)
          ? rounded(rounded(recent,n) - rounded(past,n),n) : null;
        const signNumber = (value,n=1) => (value > 0 ? "+" : value < 0 ? "−" : "") + number(Math.abs(value),n);
        const direction = value => !finite(value) || value === 0 ? "" : value > 0 ? "up" : "down";
        const deltaUnit = unit => unit === "%" ? "%p" : unit;
        function deltaText(value,unit,n=1) {
          if (!finite(value)) return "—";
          const u = deltaUnit(unit);
          return signNumber(value,n) + (["mm","m/s","cm"].includes(u) ? " " : "") + u;
        }
        function deltaBadge(value,unit,n=1,thermal=false) {
          const text = value === 0 ? "같음" : deltaText(value,unit,n);
          return `<span class="change ${thermal ? direction(value) : ""}">${text}</span>`;
        }

        const longDayFormat = new Intl.DateTimeFormat("ko-KR", {
          timeZone: "UTC", year: "numeric", month: "long", day: "numeric", weekday: "long"
        });
        const shortDay = date => `${Number(date.slice(5,7))}/${Number(date.slice(8,10))}`;
        const weekday = date => ["일","월","화","수","목","금","토"][new Date(date + "T00:00:00Z").getUTCDay()];
        const longDay = date => longDayFormat.format(new Date(date + "T00:00:00Z"));
        const shortWithDay = date => `${shortDay(date)} (${weekday(date)})`;
        function localMoment(ms, clock) {
          const parts = Object.fromEntries(clock.formatToParts(ms).map(part => [part.type, part.value]));
          return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), time: `${parts.hour}:${parts.minute}` };
        }

        function numberFor(field, value) {
          if (!finite(value)) return null;
          if (/^(relative_humidity|cloud_cover|precipitation_probability)/.test(field) && (value < 0 || value > 100)) return null;
          if (/^(precipitation|snowfall|wind_|daylight_duration)/.test(field) && value < 0) return null;
          if (field === "is_day" && value !== 0 && value !== 1) return null;
          return value;
        }

        function aggregate(rows, field, operation) {
          const values = rows.map(row => row[field]);
          if (!values.length || !values.every(finite)) return null;
          if (operation === "max") return Math.max(...values);
          if (operation === "min") return Math.min(...values);
          const total = values.reduce((sum, value) => sum + value, 0);
          return operation === "mean" ? total / values.length : total;
        }

        function unpack(record, source) {
          const { at, lat, lon, raw } = record;
          if (lat !== LAT || lon !== LON || !finite(at) || at <= 0 || at > Date.now()
              || !raw || raw.error || typeof raw.timezone !== "string" || !raw.timezone
              || !Array.isArray(raw.hourly?.time) || !raw.hourly.time.length) {
            throw Error("설정 위치의 시간별 자료를 확인할 수 없습니다.");
          }
          const clock = new Intl.DateTimeFormat("en-GB", {
            timeZone: raw.timezone, year: "numeric", month: "2-digit", day: "2-digit",
            hour: "2-digit", minute: "2-digit", hourCycle: "h23"
          });
          const date = localMoment(at, clock).date;
          const daySeconds = 86400;
          const midnightUTC = Date.parse(date + "T00:00:00Z") / 1000;
          const previous = new Date((midnightUTC - daySeconds) * 1000).toISOString().slice(0,10);
          const tomorrow = new Date((midnightUTC + daySeconds) * 1000).toISOString().slice(0,10);
          const byStamp = new Map();
          for (const [i, stamp] of raw.hourly.time.entries()) {
            if (Number.isSafeInteger(stamp)) {
              byStamp.set(stamp, Object.fromEntries(hourlyFields.map(field => [field, numberFor(field, raw.hourly[field]?.[i])])));
            }
          }
          if (!byStamp.size) throw Error("시간별 시각 누락");
          const missing = Object.fromEntries(hourlyFields.map(field => [field, null]));
          const samples = new Map([[previous, []], [date, []], [tomorrow, []]]);
          // Walk actual hours. Missing observations keep their place; DST can skip or repeat a local time.
          const phase = ((byStamp.keys().next().value % 3600) + 3600) % 3600;
          for (let stamp = midnightUTC - 2 * daySeconds + phase; stamp < midnightUTC + 3 * daySeconds; stamp += 3600) {
            const wall = localMoment(stamp * 1000, clock);
            const list = samples.get(wall.date);
            if (!list) continue;
            const occurrence = list.filter(sample => sample.time === wall.time).length + 1;
            const key = wall.time + "/" + occurrence;
            list.push({ ...wall, key, stamp, row: byStamp.get(stamp) ?? missing, ending: byStamp.get(stamp + 3600) ?? missing });
          }

          const daily = raw.daily ?? {};
          const dates = Array.isArray(daily.time) ? daily.time : [];
          const offset = raw.utc_offset_seconds;
          const dayKey = stamp => new Date((stamp + offset) * 1000).toISOString().slice(0,10);

          function dayFor(day, slots) {
            const list = samples.get(day);
            const rows = list.map(sample => sample.row);
            if (!rows.some(row => finite(row.temperature_2m))) return null;
            const endings = list.map(sample => sample.ending);
            const bySlot = new Map(list.map(sample => [sample.key, sample.row]));
            const hours = slots.map(slot => bySlot.get(slot.key) ?? missing);
            // The provider's daily aggregates use the offset at request time. Rebuild from
            // the actual local day when either midnight has a different offset.
            const di = finite(offset) ? dates.findIndex(stamp => Number.isSafeInteger(stamp) && dayKey(stamp) === day) : -1;
            const start = di >= 0 ? dates[di] : null;
            const localStart = start === null ? null : localMoment(start * 1000, clock);
            const localEnd = start === null ? null : localMoment((start + daySeconds) * 1000, clock);
            const useDaily = localStart?.date === day && localStart.time === "00:00"
              && localEnd?.date !== day && localEnd?.time === "00:00";
            const summary = (name, field, op, entries = rows) =>
              (useDaily ? numberFor(name, daily[name]?.[di]) : null) ?? aggregate(entries, field, op);
            const st = {
              high:summary("temperature_2m_max","temperature_2m","max"), low:summary("temperature_2m_min","temperature_2m","min"),
              mean:aggregate(rows,"temperature_2m","mean"), feel:aggregate(rows,"apparent_temperature","mean"),
              feelHigh:summary("apparent_temperature_max","apparent_temperature","max"),
              feelLow:summary("apparent_temperature_min","apparent_temperature","min"),
              rain:summary("precipitation_sum","precipitation","sum",endings),
              prob:summary("precipitation_probability_max","precipitation_probability","max",endings),
              wind:summary("wind_speed_10m_max","wind_speed_10m","max"),
              gust:summary("wind_gusts_10m_max","wind_gusts_10m","max",endings),
              humid:aggregate(rows,"relative_humidity_2m","mean"), cloud:aggregate(rows,"cloud_cover","mean"),
              snow:summary("snowfall_sum","snowfall","sum",endings)
            };
            st.range = gap(st.high, st.low);
            function sunEvent(field) {
              const values = Array.isArray(daily[field]) ? daily[field] : [];
              const stamp = values.find(value => Number.isSafeInteger(value) && value > 0 && localMoment(value * 1000, clock).date === day);
              return stamp === undefined ? null : { stamp, time: localMoment(stamp * 1000, clock).time };
            }
            const rise = sunEvent("sunrise"), set = sunEvent("sunset");
            const duration = numberFor("daylight_duration", daily.daylight_duration?.[di]);
            const length = finite(duration) && duration <= daySeconds ? Math.round(duration / 60)
              : rise && set && set.stamp >= rise.stamp ? Math.round((set.stamp - rise.stamp) / 60) : null;
            const periods = [0,6,12,18].map(startHour => {
              const group = list.filter(sample => sample.hour >= startHour && sample.hour < startHour + 6);
              const groupRows = group.map(sample => sample.row);
              return {
                feel:aggregate(groupRows,"apparent_temperature","mean"),
                wind:aggregate(groupRows,"wind_speed_10m","max"),
                rain:aggregate(group.map(sample => sample.ending),"precipitation","sum")
              };
            });
            return { date: day, hours, st, periods, samples: list, daily: { sunrise: rise?.time, sunset: set?.time, length } };
          }
          let current = null;
          if (Number.isSafeInteger(raw.current?.time) && finite(raw.current?.temperature_2m)) {
            const wall = localMoment(raw.current.time * 1000, clock);
            if (wall.date === date) current = { time: wall.time, temperature_2m: raw.current.temperature_2m,
              apparent_temperature: numberFor("apparent_temperature", raw.current.apparent_temperature) };
          }
          const meta = { date, at, source, clock, zone: raw.timezone, current };
          function makePair(first, second) {
            const slotsByTime = new Map();
            for (const day of [first, second]) {
              for (const { key, time, hour } of samples.get(day)) {
                if (!slotsByTime.has(key)) slotsByTime.set(key, { key, time, hour, occurrence: Number(key.split("/")[1]) });
              }
            }
            const slots = [...slotsByTime.values()].sort((a,b) => a.time.localeCompare(b.time) || a.occurrence - b.occurrence);
            slots.forEach((slot, index) => {
              slot.index = index;
              slot.label = slotsByTime.has(slot.time + "/2") ? `${slot.time} ${slot.occurrence === 1 ? "①" : "②"}` : slot.time;
            });
            const past = dayFor(first, slots), recent = dayFor(second, slots);
            return past && recent ? { ...meta, slots, slotsByTime, past, recent } : null;
          }
          const pairs = { yesterdayToday: makePair(previous, date), todayTomorrow: makePair(date, tomorrow) };
          if (!pairs.yesterdayToday && !pairs.todayTomorrow) throw Error("비교할 날짜의 기온 자료 없음");
          return { ...meta, pairs };
        }

        const apiQuery = new URLSearchParams({
          latitude: String(LAT), longitude: String(LON), timezone: "auto", timeformat: "unixtime",
          // Include both edges of the comparison, also across UTC offset changes.
          past_days: "2", forecast_days: "3", temperature_unit: "celsius", wind_speed_unit: "ms", precipitation_unit: "mm",
          hourly: hourlyFields.join(","), daily: dailyFields.join(","), current: currentFields.join(",")
        });
        let bundle = null, model = null, context = null, activeMetric = 0, selectedHour = 0, manualHour = false, graphMode = true;
        let activePeriod = "yesterdayToday";
        const tabViews = new Map();
        const isTomorrowComparison = () => activePeriod === "todayTomorrow";
        function rememberTabView() {
          tabViews.set(activePeriod, { activeMetric, graphMode, selectedKey: manualHour && model ? model.slots[selectedHour]?.key : null });
        }
        function restoreTabView() {
          model = bundle?.pairs[activePeriod] ?? null;
          const view = tabViews.get(activePeriod);
          activeMetric = view?.activeMetric ?? 0;
          graphMode = view?.graphMode ?? true;
          const slot = model?.slotsByTime.get(view?.selectedKey);
          manualHour = Boolean(slot);
          selectedHour = slot?.index ?? 0;
          context = null;
          geometry = null;
        }
        function updateBundle(next) {
          rememberTabView();
          if (bundle?.date !== next.date) {
            for (const view of tabViews.values()) view.selectedKey = null;
          }
          bundle = next;
          restoreTabView();
        }
        let pending = null, lastAttempt = 0, requestDate = "", fetchError = "", geometry = null, resizeFrame = 0;
        let timer = 0, active = true;
        const clockHour = index => model.slots[index].label;
        const limitHour = index => Math.max(0, Math.min(model.slots.length - 1, Math.round(index)));
        function viewContext(now = Date.now()) {
          const liveDate = model.date === localMoment(now, model.clock).date;
          const reference = (liveDate ? now : model.at) / 1000;
          const samples = (isTomorrowComparison() ? model.past : model.recent).samples;
          const sample = samples.filter(item => item.stamp <= reference).at(-1) ?? samples[0];
          const pastName = liveDate ? (isTomorrowComparison() ? "오늘" : "어제") : shortDay(model.past.date);
          const recentName = liveDate ? (isTomorrowComparison() ? "내일" : "오늘") : shortDay(model.recent.date);
          const beforeFirst = sample.stamp > reference;
          const ref = model.slotsByTime.get(sample.key).index;
          return { liveDate, pastName, recentName, ref, beforeFirst, forecastStart: beforeFirst ? 0 : ref + 1 };
        }

        function setText(id,text) {
          const node=$(id);
          if (node.textContent!==text) node.textContent=text;
        }
        function renderStatus() {
          const stamp=bundle ? localMoment(bundle.at, bundle.clock) : null;
          setText("dateLine",model ? `${longDay(model.past.date)} → ${longDay(model.recent.date)}` : "현지 시각 확인 중");
          setText("zone",bundle ? "설정 위치의 현지 시각 · " + bundle.zone : "설정 위치의 현지 시각");
          setText("sourceNote",isTomorrowComparison()
            ? "조회 당시 오늘은 모델 추정과 남은 시간 예보, 내일은 하루 전체 예보를 사용합니다."
            : "조회 당시 어제는 보관된 기상모델 값이며 오늘은 모델 추정과 예보를 사용합니다.");
          setText("stamp",stamp?`${shortDay(stamp.date)} ${stamp.time} 조회`:"");
          let text="",kind="",notice="";
          if (pending) { text="갱신 중";kind="busy"; }
          else if (fetchError) { text=model?"저장 자료":"연결 실패";kind=model?"saved":"error"; }
          else if (bundle && !model) { text="자료 부족";kind="error"; }
          else if (model?.source==="network") { text="갱신 완료";kind="ok"; }
          else { text=model?"저장 자료":"불러오는 중";kind=model?"saved":"busy"; }
          $("status").dataset.kind=kind;
          setText("status",text);
          if (model && !context.liveDate) {
            const a=model.past.date, b=model.recent.date;
            notice=`${fetchError ? "최신 자료를 받지 못했습니다." : "최신 자료를 확인하고 있습니다."} 지금 보이는 수치는 ${a}부터 ${b}까지의 저장 자료입니다.`;
          } else if (model && fetchError) {
            notice=`${fetchError} ${shortDay(stamp.date)} ${stamp.time}에 조회한 자료를 표시합니다.`;
          }
          setText("alert",notice);
          $("alert").hidden=!notice;
          if (!model) {
            const unavailable = bundle && !pending;
            setText("emptyTitle",fetchError?"날씨를 불러오지 못했습니다":unavailable?"선택한 날짜의 날씨 자료가 부족합니다":"설정 위치의 날씨를 불러오는 중입니다");
            setText("emptyText",fetchError?`${fetchError} 연결을 확인한 뒤 위의 새로고침을 눌러 주세요.`:unavailable?"다른 비교 탭을 확인하거나 새로고침해 주세요.":"두 날의 같은 시간대를 맞추고 있습니다.");
          }
        }
        function heroDay(day,name,row,today) {
          const { icon, description:sky } = getWeatherDetails(row.weather_code, row.is_day !== 0);
          const label=context.liveDate?shortWithDay(day.date):weekday(day.date)+"요일";
          const temp=finite(row.temperature_2m)?`${number(row.temperature_2m)}<small>°C</small>`:"—";
          return `<div class="day"><div class="hero-date"><span class="${today?"new":"old"}">${name}</span><time datetime="${day.date}">${label}</time></div>
            <div class="temp-row"><strong class="temp-num">${temp}</strong><span class="sky"><span aria-hidden="true">${icon}</span>${sky}</span></div>
            <div class="felt">체감 ${valueText(row.apparent_temperature,"°C")}</div></div>`;
        }
        function renderHero() {
          const {past,recent}=model, {ref,liveDate,pastName,recentName}=context;
          const a=past.hours[ref], b=recent.hours[ref];
          const dt=gap(b.temperature_2m,a.temperature_2m), df=gap(b.apparent_temperature,a.apparent_temperature);
          const previous=liveDate?pastName:"전날";
          const subject=isTomorrowComparison()&&liveDate?"내일은 ":"";
          const sameAs=previous.endsWith("제")?previous+"와":previous+"과";
          let headline="기온 비교 자료가 부족해요";
          if (dt===0) headline=subject+sameAs+" 기온이 같아요";
          else if (finite(dt)) headline=`${subject}${previous}보다 <span class="amount ${direction(dt)}">${number(Math.abs(dt))}°C</span> ${dt>0?"높아요":"낮아요"}`;
          $("headline").innerHTML=headline;
          let felt="이 시각의 체감온도 자료가 부족합니다.";
          if (df===0) felt=`체감온도는 ${sameAs} 같아요.`;
          else if (finite(df)) {
            const also=finite(dt) && dt*df>0;
            const opposite=finite(dt) && dt*df<0;
            felt=`체감온도${also?"도":"는"} ${opposite?"오히려 ":""}${number(Math.abs(df))}°C ${df>0?"높아요":"낮아요"}.`;
          }
          setText("heroBasis", context.beforeFirst ? "첫 시간대 예보 비교" : liveDate ? (isTomorrowComparison() ? "내일 같은 시각 기온 예보 비교" : "같은 시각 기온 비교") : "저장 시점의 같은 시각 비교");
          setText("refHour",clockHour(ref) + " 현지 시각");
          setText("feelSentence",felt);
          $("dayPair").innerHTML=heroDay(past,pastName,a,false)+heroDay(recent,recentName,b,true);
        }
        function renderDaily() {
          const y=model.past.st,t=model.recent.st;
          const rows=[
            ["🌡️","최고기온","high","°C",1,true],
            ["📊","평균기온","mean","°C",1,true],
            ["❄️","최저기온","low","°C",1,true],
            ["🌧️","총강수량","rain","mm",1,false],
            ["💨","최대풍속","wind","m/s",1,false]
          ];
          setText("briefNote",context.liveDate?(isTomorrowComparison()?"오늘 남은 시간·내일 전체 예보 포함":"오늘 남은 시간 예보 포함"):"저장 당시 하루 예보 포함");
          $("briefRows").innerHTML=rows.map(([icon,title,key,unit,n,thermal])=>`<tr>
            <th scope="row"><span class="emoji" aria-hidden="true">${icon}</span>${title}</th>
            <td>${valueText(y[key],unit,n)}</td><td>${valueText(t[key],unit,n)}</td>
            <td>${deltaBadge(gap(t[key],y[key],n),unit,n,thermal)}</td></tr>`).join("");
        }
        function renderPeriods() {
          setText("periodNote",`현지 시간대 평균 · ${context.pastName} → ${context.recentName}`);
          const periods=[["🌙","새벽",0],["🌅","오전",6],["☀️","오후",12],["🌆","저녁",18]];
          $("periodGrid").innerHTML=periods.map(([icon,label,start])=>{
            const a=model.past.periods[start/6], b=model.recent.periods[start/6], d=gap(b.feel,a.feel);
            const phrase=!finite(d)?"비교 자료 없음":d===0?"체감온도 같음":`${number(Math.abs(d))}°C ${d>0?"높음":"낮음"}`;
            return `<article class="card period"><div class="period-heading"><h4><span aria-hidden="true">${icon}</span>${label}</h4><span class="note">${pad(start)}–${pad(start+6)}시</span></div>
              <div class="two-temps"><span class="read-old">${valueText(a.feel,"°")}</span><span class="arrow">→</span><span class="read-new">${valueText(b.feel,"°")}</span></div>
              <p class="period-delta ${direction(d)}">${phrase}</p>
              <div class="period-small">강수 ${valueText(a.rain,"mm")} → ${valueText(b.rain,"mm")}<br>최대풍속 ${valueText(a.wind,"m/s")} → ${valueText(b.wind,"m/s")}</div></article>`;
          }).join("");
        }
        function simpleTable(rows,caption) {
          const {pastName,recentName}=context;
          return `<table class="data-table"><caption class="sr">${caption}</caption><thead><tr><th scope="col">항목</th><th scope="col">${pastName}</th><th scope="col">${recentName}</th><th scope="col">차이</th></tr></thead><tbody>${rows.map(([name,a,b,delta])=>`<tr><th scope="row">${name}</th><td>${a}</td><td>${b}</td><td>${delta}</td></tr>`).join("")}</tbody></table>`;
        }
        function renderDetails() {
          const a=model.past.st, b=model.recent.st;
          const rows=[
            ["평균기온","mean","°C",1],["평균 체감","feel","°C",1],["최고 체감","feelHigh","°C",1],["최저 체감","feelLow","°C",1],
            ["일교차","range","°C",1],["평균 습도","humid","%",0],["최대 강수확률","prob","%",0],["최대 순간풍속","gust","m/s",1],
            ["평균 구름량","cloud","%",0],["총신적설량","snow","cm",1]
          ].map(([name,key,unit,n])=>[name,valueText(a[key],unit,n),valueText(b[key],unit,n),deltaText(gap(b[key],a[key],n),unit,n)]);
          $("detailTable").innerHTML=simpleTable(rows,"하루 상세 수치 비교");
          const mins=time=>time?Number(time.slice(0,2))*60+Number(time.slice(3,5)):null;
          const y=model.past.daily, t=model.recent.daily;
          const sunDelta=(value,longer=false)=>{
            if (!finite(value)) return "—";
            if (!value) return "같음";
            const word=longer?(value>0?"길어짐":"짧아짐"):(value>0?"늦어짐":"빨라짐");
            return `${Math.abs(value)}분 ${word}`;
          };
          const sun=["sunrise","sunset"].map((key,i)=>[i?"일몰":"일출",y[key]??"—",t[key]??"—",sunDelta(gap(mins(t[key]),mins(y[key]),0))]);
          const length=day=>day.length;
          const duration=value=>finite(value)&&value>=0?`${Math.floor(value/60)}시간 ${value%60}분`:"—";
          sun.push(["낮 길이",duration(length(y)),duration(length(t)),sunDelta(gap(length(t),length(y),0),true)]);
          $("sunTable").innerHTML=simpleTable(sun,"일출, 일몰과 낮 길이");
          const c=model.current;
          setText("latestModel",c?`${shortDay(model.date)} ${c.time} 모델 추정값은 기온 ${valueText(c.temperature_2m,"°C")}, 체감 ${valueText(c.apparent_temperature,"°C")}입니다. 첫 화면은 두 날짜의 같은 현지 시각을 비교합니다.${isTomorrowComparison()?" 내일 수치는 예보입니다.":""}`:"");
        }
        function renderAll() {
          if (!model) {
            $("dashboard").hidden = true;
            $("empty").hidden = false;
            context = null;
            geometry = null;
            renderStatus();
            return;
          }
          context=viewContext();
          if (!manualHour) selectedHour=context.ref;
          $("dashboard").hidden=false;
          $("empty").hidden=true;
          root.querySelectorAll("[data-day]").forEach(node=>{node.textContent=node.dataset.day==="past"?context.pastName:context.recentName;});
          const picker = $("hourPick");
          const signature = model.slots.map(slot => slot.key).join(",");
          if (picker.dataset.slots !== signature) {
            picker.replaceChildren(...model.slots.map(slot => new Option(slot.label, String(slot.index))));
            picker.dataset.slots = signature;
            $("plot").setAttribute("aria-valuemax", String(model.slots.length - 1));
          }
          renderHero();renderDaily();renderPeriods();renderDetails();renderMetric();renderStatus();
        }


        function makeControls() {
          const primary=metrics.slice(0,primaryMetricCount).map((m,i)=>`<button class="metric" type="button" data-metric="${i}" aria-pressed="${i===activeMetric}">${m.label}</button>`);
          const extra=metrics.slice(primaryMetricCount).map((m,i)=>`<option value="${i+primaryMetricCount}">${m.label}</option>`).join("");
          $("metricPicks").innerHTML=primary.join("")+`<span class="choose-wrap" id="wc-extraWrap"><select id="wc-extraMetric" aria-label="추가 비교 항목"><option value="" disabled selected>더 보기</option>${extra}</select></span>`;
          $("metricPicks").addEventListener("click",event=>{
            const button=event.target.closest("button[data-metric]");
            if (button) chooseMetric(Number(button.dataset.metric));
          });
          $("extraMetric").addEventListener("change",event=>chooseMetric(Number(event.target.value)));
        }
        function chooseMetric(i) {
          if (metrics[i] && activeMetric!==i) { activeMetric=i;if (model) renderMetric(); }
        }
        function axisScale(metric,past,recent) {
          if (metric.kind==="percent") return {lo:0,hi:100,step:25};
          const values=[...past,...recent].filter(finite);
          if (!values.length) return {lo:0,hi:4,step:1};
          const hasBase=metric.kind!=="temp";
          let low=hasBase?0:Math.min(...values), high=Math.max(...values);
          if (high===low) {
            if (hasBase) high+=1;
            else {low-=1;high+=1;}
          }
          const range=(high-low)/4, magnitude=10**Math.floor(Math.log10(range)), factor=range/magnitude;
          const step=([1,2,2.5,5,10].find(v=>v>=factor)??10)*magnitude;
          return {lo:hasBase?0:Math.floor(low/step)*step,hi:Math.ceil(high/step)*step,step};
        }
        function runs(values) {
          const result=[];
          let part=[];
          for (let i=0;i<values.length;i++) {
            if (finite(values[i])) part.push([i,values[i]]);
            else if (part.length) {result.push(part);part=[];}
          }
          if (part.length) result.push(part);
          return result;
        }
        function drawChart() {
          if (!model || !graphMode || $("graphView").hidden) return;
          const host=$("plot"), w=host.clientWidth, h=host.clientHeight;
          if (!w || !h) return;
          const m=metrics[activeMetric], past=model.past.hours.map(row=>row[m.key]), recent=model.recent.hours.map(row=>row[m.key]);
          const {lo,hi,step}=axisScale(m,past,recent);
          const left=w<440?32:45, right=w<440?7:14, top=24, bottom=h-26, width=Math.max(1,w-left-right);
          const last=model.slots.length - 1;
          const band=width/model.slots.length, x=i=>left+(i+.5)*band, y=v=>bottom-(v-lo)*(bottom-top)/(hi-lo);
          const f=v=>Number(v.toFixed(2));
          geometry={left,band,x,y,past,recent,top,bottom,w};
          const zoneStart=left+context.forecastStart*band;
          const parts=[`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" aria-hidden="true" focusable="false"><defs>
            <linearGradient id="wc-areaTint" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stop-color="var(--today)" stop-opacity=".15"/><stop offset="100%" stop-color="var(--today)" stop-opacity=".015"/></linearGradient>
            <pattern id="wc-barHatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(40)"><rect width="5" height="5" fill="var(--old-soft)"/><path d="M0 0V5" stroke="var(--old)" stroke-width="2"/></pattern></defs>`];
          if (context.forecastStart <= last) parts.push(`<rect class="future" x="${f(zoneStart)}" y="${top}" width="${f((model.slots.length-context.forecastStart)*band)}" height="${bottom-top}"/>`);
          const ticks=Math.min(12,Math.round((hi-lo)/step));
          for (let i=0;i<=ticks;i++) {
            const value=lo+step*i, yy=f(y(value));
            parts.push(`<line class="grid-line" x1="${left}" x2="${w-right}" y1="${yy}" y2="${yy}"/><text x="${left-7}" y="${yy+4}" text-anchor="end">${String(f(value)).replace("-","−")}</text>`);
          }
          const stride = w < 500 ? 6 : 3;
          const xticks = model.slots.filter((slot, i) => i === 0 || i === last ||
            (slot.hour % stride === 0 && slot.occurrence === 1 && (i === 0 || slot.hour !== model.slots[i-1].hour))).map(slot => slot.index);
          for (const i of xticks) {
            const anchor=i===last?"end":i===0?"start":"middle";
            parts.push(`<text x="${f(x(i))}" y="${h-5}" text-anchor="${anchor}">${pad(model.slots[i].hour)}시</text>`);
          }
          const oldRuns=runs(past), newRuns=runs(recent);
          if (m.kind==="bar") {
            const bw=Math.max(1,Math.min(13,band*.39));
            [past,recent].forEach((series,which)=>{
              for (let i=0;i<series.length;i++) {
                if (!finite(series[i]) || series[i]===0) continue;
                const yy=f(y(series[i])), xx=f(x(i)+(which ? 0.4 : -bw-0.4));
                parts.push(`<rect x="${xx}" y="${yy}" width="${f(bw)}" height="${f(Math.max(0,bottom-yy))}" fill="${which?"var(--today)":"url(#wc-barHatch)"}" stroke="${which?"var(--today)":"var(--old)"}" stroke-width=".8" rx="1"/>`);
              }
            });
            if ([...past,...recent].every(v=>v===0)) {
              parts.push(`<text x="${f(left+width/2)}" y="${f((top+bottom)/2-7)}" text-anchor="middle">${m.label}은 두 날 모두 0 ${m.unit}</text>`);
            }
          } else {
            const path=part=>part.map(([i,v],k)=>`${k?"L":"M"}${f(x(i))},${f(y(v))}`).join(" ");
            for (const part of newRuns) if (part.length>1) {
              parts.push(`<path d="${path(part)} L${f(x(part.at(-1)[0]))},${bottom} L${f(x(part[0][0]))},${bottom} Z" fill="url(#wc-areaTint)"/>`);
            }
            for (const [pieces,klass,colour] of [[newRuns,"new-line","var(--today)"],[oldRuns,"old-line","var(--old)"]]) {
              for (const part of pieces) {
                if (part.length===1) parts.push(`<circle cx="${f(x(part[0][0]))}" cy="${f(y(part[0][1]))}" r="3.2" fill="${colour}"/>`);
                else parts.push(`<path class="${klass}" d="${path(part)}"/>`);
              }
            }
          }
          if (!oldRuns.length && !newRuns.length) parts.push(`<text x="${f(left+width/2)}" y="${f((top+bottom)/2-7)}" text-anchor="middle">비교할 수치가 없습니다</text>`);
          parts.push(`<line class="ref-line" x1="${f(x(context.ref))}" x2="${f(x(context.ref))}" y1="${top}" y2="${bottom}"/><g id="wc-selectionMarker"></g></svg>`);
          host.innerHTML=parts.join("");
          drawMarker();
        }
        function drawMarker() {
          const marker=$("selectionMarker");
          if (!geometry || !marker || !graphMode) return;
          const {x,y,past,recent,top,bottom,w,band}=geometry, m=metrics[activeMetric], sx=x(selectedHour);
          const tagWidth=clockHour(selectedHour).length > 5 ? 60 : 44;
          const tagX=Math.max(0,Math.min(w-tagWidth,sx-tagWidth/2));
          const parts=[`<line class="cursor-line" x1="${sx}" x2="${sx}" y1="${top-1}" y2="${bottom}"/>
            <rect class="cursor-tag" x="${tagX}" y="1" width="${tagWidth}" height="19" rx="5"/><text class="cursor-label" x="${tagX+tagWidth/2}" y="14.7" text-anchor="middle">${clockHour(selectedHour)}</text>`];
          for (const [series,isNew] of [[past,false],[recent,true]]) {
            const v=series[selectedHour];
            if (!finite(v)) continue;
            const bar=m.kind==="bar", offset=bar?(isNew?1:-1)*Math.min(13,band*.39)*.5:0;
            parts.push(`<circle cx="${sx+offset}" cy="${y(v)}" r="${isNew?3.8:5.7}" fill="${isNew?"var(--today)":"var(--card)"}" stroke="${isNew?"var(--card)":"var(--old)"}" stroke-width="${isNew?1.4:2.1}"/>`);
          }
          marker.innerHTML=parts.join("");
        }
        function renderHourlyTable() {
          const m=metrics[activeMetric];
          setText("tableCaption",`시간별 ${m.label} 비교. 단위 ${m.unit}.`);
          $("hourRows").innerHTML=model.past.hours.map((a,h)=>{
            const b=model.recent.hours[h], d=gap(b[m.key],a[m.key],m.n);
            const tag=isTomorrowComparison()
              ? (h >= context.forecastStart ? "양일 예보" : h === context.ref ? (context.liveDate ? "현재/내일 예보" : "기준/예보") : "내일 예보")
              : h >= context.forecastStart ? "예보" : h === context.ref ? (context.liveDate ? "현재" : "기준") : "";
            return `<tr data-hour="${h}" class="${h===context.ref?"ref-row":""} ${h===selectedHour?"selected-row":""}"><th scope="row">${clockHour(h)}${tag?`<span class="small-tag">${tag}</span>`:""}</th><td>${valueText(a[m.key],m.unit,m.n)}</td><td class="new-cell">${valueText(b[m.key],m.unit,m.n)}</td><td>${deltaText(d,m.unit,m.n)}</td></tr>`;
          }).join("");
        }
        function scrollTableToSelection() {
          if (graphMode) return;
          const box=$("hourScroll"), row=$("hourRows").children[selectedHour];
          if (!row) return;
          const offset=row.getBoundingClientRect().top-box.getBoundingClientRect().top+box.scrollTop;
          box.scrollTop=Math.max(0,offset-box.clientHeight/2+row.clientHeight/2);
        }
        function readValue(value,unit,n) {
          return finite(value)?`${number(value,n)}<small>${unit}</small>`:"—";
        }
        function renderSelection() {
          const m=metrics[activeMetric], a=model.past.hours[selectedHour][m.key], b=model.recent.hours[selectedHour][m.key], d=gap(b,a,m.n);
          $("readPast").innerHTML=readValue(a,m.unit,m.n);
          $("readRecent").innerHTML=readValue(b,m.unit,m.n);
          $("readDiff").innerHTML=finite(d)?`${signNumber(d,m.n)}<small>${deltaUnit(m.unit)}</small>`:"—";
          $("hourPick").value=selectedHour;
          setText("refButton",context.beforeFirst?"첫 비교 시각":context.liveDate?"현재 시각":"기준 시각");
          const selectedType=isTomorrowComparison()
            ? (selectedHour>=context.forecastStart?"양일 예보":"오늘 모델값, 내일 예보")
            : selectedHour>=context.forecastStart?"예보":"시간별 모델값";
          $("plot").setAttribute("aria-valuenow",String(selectedHour));
          $("plot").setAttribute("aria-valuetext",`${clockHour(selectedHour)}, ${context.pastName} ${valueText(a,m.unit,m.n)}, ${context.recentName} ${valueText(b,m.unit,m.n)}, 차이 ${deltaText(d,m.unit,m.n)}, ${selectedType}`);
          if (graphMode) drawMarker();
          else {
            const old=$("hourRows").querySelector(".selected-row");
            old?.classList.remove("selected-row");
            $("hourRows").children[selectedHour]?.classList.add("selected-row");
          }
        }
        function chooseHour(value,manual=true,scroll=false) {
          if (!model || !finite(value)) return;
          manualHour=manual;
          const next=limitHour(value);
          if (next!==selectedHour) { selectedHour=next;renderSelection(); }
          if (scroll) scrollTableToSelection();
        }
        function renderMetric() {
          const m=metrics[activeMetric], bar=m.kind==="bar", percent=m.kind==="percent";
          $("metricPicks").querySelectorAll("[data-metric]").forEach(button=>button.setAttribute("aria-pressed",String(Number(button.dataset.metric)===activeMetric)));
          $("extraMetric").value=activeMetric>=primaryMetricCount?String(activeMetric):"";
          $("extraWrap").classList.toggle("active",activeMetric>=primaryMetricCount);
          $("graphMode").setAttribute("aria-pressed",String(graphMode));
          $("tableMode").setAttribute("aria-pressed",String(!graphMode));
          $("graphView").hidden=!graphMode;
          $("tableView").hidden=graphMode;
          $("legend").hidden=!graphMode;
          $("legend").classList.toggle("is-bar",bar);
          $("zoneKey").hidden=context.forecastStart >= model.slots.length;
          setText("zoneText",context.liveDate?"오늘 남은 예보":"저장 시각 이후 예보");
          setText("axisTitle",`${m.label} (${m.unit})`);
          const isAccumulated=bar || m.key==="precipitation_probability" || m.key==="wind_gusts_10m";
          const basis=bar?"직전 1시간 합계":m.key==="precipitation_probability"?"직전 1시간의 강수확률":"직전 1시간 최댓값";
          const chartBasis=isAccumulated?`표시 시각 ${basis}`:`${clockHour(context.ref)} ${context.liveDate?"현지 시각 기준":"저장 자료 기준"}`;
          setText("chartContext",chartBasis+(isTomorrowComparison()?" · 두 번째 날짜는 조회 당시 전체 예보":""));
          const help=graphMode?"그래프를 누르거나, 그래프에 초점을 둔 뒤 방향키로 시각을 바꿀 수 있습니다.":"두 날짜의 같은 시각을 한 줄씩 비교합니다.";
          setText("chartHelp",help+(percent?" 차이는 퍼센트포인트(%p)입니다.":""));
          if (graphMode) drawChart(); else renderHourlyTable();
          renderSelection();
        }


        function readCache() {
          try {
            const entry = JSON.parse(localStorage.getItem(cacheKey));
            if (entry) updateBundle(unpack(entry, "cache"));
          } catch { /* Damaged or unavailable storage does not block live weather. */ }
        }
        function saveCache(record) {
          try {
            const keys = Object.keys(localStorage).filter(key => key.startsWith(cachePrefix) && key !== cacheKey);
            if (keys.length >= 8) {
              const savedAt = key => {
                try { return JSON.parse(localStorage.getItem(key))?.at || 0; } catch { return 0; }
              };
              keys.sort((a,b) => savedAt(a) - savedAt(b));
              for (const key of keys.slice(0, keys.length - 7)) localStorage.removeItem(key);
            }
            let existing;
            try { existing = JSON.parse(localStorage.getItem(cacheKey)); } catch { /* Replace damaged data. */ }
            if (existing?.lat === LAT && existing?.lon === LON && existing.at > record.at && existing.at <= Date.now()) return;
            localStorage.setItem(cacheKey, JSON.stringify(record));
          } catch { /* Current weather still renders when the cache is full. */ }
        }

        let comparisonPromise = null;
        function fetchComparison(force = false) {
          if (comparisonPromise) return comparisonPromise;
          if (!active || (document.hidden && force !== true)) return Promise.resolve();
          const task = runComparison().finally(() => { if (comparisonPromise === task) comparisonPromise = null; });
          comparisonPromise = task;
          return task;
        }
        comparisonRefresh = () => fetchComparison(true);
        async function runComparison() {
          const controller = new AbortController();
          pending = controller;
          const started = Date.now();
          lastAttempt = started;
          requestDate = bundle ? localMoment(started, bundle.clock).date : "";
          fetchError = "";
          renderAll();
          try {
            const { response, data } = await fetchJsonWithTimeout(`${CONFIG.API_BASE_URL}?${apiQuery}`, {
              signal: controller.signal, cache: "no-store", credentials: "omit"
            });
            if (controller !== pending) return;
            if (!response.ok) throw Error(response.status === 429 ? "RATE_LIMIT" : "HTTP");
            const record = { lat: LAT, lon: LON, at: started, raw: data };
            const next = unpack(record, "network");
            updateBundle(next);
            requestDate = next.date;
            saveCache(record);
          } catch (error) {
            if (controller !== pending) return;
            fetchError = error.message === "RATE_LIMIT" ? "날씨 서버의 요청 한도에 도달했습니다. 잠시 후 다시 시도해 주세요."
              : error.name === "TimeoutError" ? "날씨 서버의 응답이 늦어 갱신하지 못했습니다." : "최신 날씨를 불러오지 못했습니다.";
          } finally {
            if (controller === pending) {
              pending = null;
              renderAll();
              if (bundle && requestDate !== localMoment(Date.now(), bundle.clock).date) queueMicrotask(tick);
            }
          }
        }
        function tick() {
          clearTimeout(timer);
          if (!active || document.hidden) return;
          const now = Date.now();
          if (model) {
            const next = viewContext(now);
            if (!context || context.liveDate !== next.liveDate || context.ref !== next.ref || context.beforeFirst !== next.beforeFirst) {
              if (context && context.liveDate !== next.liveDate) manualHour = false;
              renderAll();
            }
          }
          if (!lastAttempt || now < lastAttempt || now - lastAttempt >= INTERVAL
              || (bundle && requestDate !== localMoment(now, bundle.clock).date)) {
            void fetchComparison();
          }
          const untilRefresh = lastAttempt + INTERVAL - now;
          const untilMinute = 60000 - now % 60000 + 30;
          timer = setTimeout(tick, untilRefresh > 0 ? Math.min(untilMinute, untilRefresh) : untilMinute);
        }

        function setView(showGraph) {
          if (!model || graphMode===showGraph) return;
          graphMode=showGraph;renderMetric();
          if (!graphMode) scrollTableToSelection();
        }
        function plotHour(event) {
          if (!geometry || !graphMode) return;
          const px=event.clientX-$("plot").getBoundingClientRect().left;
          chooseHour(Math.floor((px-geometry.left)/geometry.band));
        }
        $("plot").addEventListener("pointermove",event=>{
          if (event.pointerType==="mouse" || event.buttons===1) plotHour(event);
        });
        $("plot").addEventListener("pointerdown",plotHour);
        $("plot").addEventListener("keydown",event=>{
          if (!model) return;
          const steps={ArrowRight:1,ArrowLeft:-1,ArrowUp:1,ArrowDown:-1,PageUp:6,PageDown:-6};
          let target;
          if (Object.hasOwn(steps,event.key)) target=selectedHour+steps[event.key];
          else if (event.key==="Home") target=0;
          else if (event.key==="End") target=model.slots.length - 1;
          else return;
          event.preventDefault();chooseHour(target);
        });
        $("hourPick").addEventListener("change",event=>chooseHour(Number(event.target.value),true,true));
        $("refButton").addEventListener("click",()=>{if (context) chooseHour(context.ref,false,true);});
        $("graphMode").addEventListener("click",()=>setView(true));
        $("tableMode").addEventListener("click",()=>setView(false));
        function resized() {
          cancelAnimationFrame(resizeFrame);
          resizeFrame = requestAnimationFrame(drawChart);
        }
        if (typeof ResizeObserver === "function") new ResizeObserver(resized).observe($("plot"));
        else window.addEventListener("resize", resized);
        document.addEventListener("visibilitychange", tick);
        window.addEventListener("online", () => { void fetchComparison(); });
        window.addEventListener("pagehide", () => {
          active = false;
          clearTimeout(timer);
          cancelAnimationFrame(resizeFrame);
          if (pending) {
            const previous = pending;
            pending = null;
            comparisonPromise = null;
            lastAttempt = 0;
            previous.abort();
          }
        });
        window.addEventListener("pageshow", () => { active = true; tick(); });
        makeControls();
        bindWeatherPeriodTabs($("tabs"), $("panel"), period => {
          rememberTabView();
          activePeriod = period;
          restoreTabView();
          renderAll();
          if (model && !graphMode) scrollTableToSelection();
        });
        readCache();
        if (bundle) {
          lastAttempt = bundle.at;
          requestDate = bundle.date;
        }
        renderAll();
        tick();
    }

    function createMonthlyWeather() {
        if (LAT === null || LON === null) return null;
        const root = document.getElementById('monthlyWeather');
        const el = id => document.getElementById(`mw-${id}`);
        const fields = ['min', 'mean', 'max'];
        const names = { min: '최저', mean: '평균', max: '최고' };
        const fieldsByApiName = {
            temperature_2m_min: 'min', temperature_2m_mean: 'mean', temperature_2m_max: 'max',
            weather_code: 'code', precipitation_sum: 'rain'
        };
        const firstYear = 1941; // 1940년 재분석 자료부터 전년 비교가 가능합니다.
        const dayMs = 86400000;
        const forecastLifetime = 30 * 60 * 1000;
        const storePrefix = 'mothnote_weather_calendar_v1:';
        const locationPrefix = `${storePrefix}${LAT},${LON}:`;
        const coordinates = formatWeatherCoordinates();
        let zone = '', dateFormatter = null, today = '', selected = '', year = 0, month = 0;
        let metric = 'mean', current = {}, prior = {}, recent = {};
        let controller = null, lastLoad = 0, hadErrors = false;
        let forecastRecord = null;

        root.hidden = false;
        el('location').textContent = `설정 위치 ${coordinates}`;

        function iso(y, m, d) {
            return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        }

        function monthLength(y, m) {
            return new Date(Date.UTC(y, m, 0)).getUTCDate();
        }

        function shift(date, days) {
            return new Date(Date.parse(`${date}T00:00:00Z`) + days * dayMs).toISOString().slice(0, 10);
        }

        function previous(date) {
            const [y, m, d] = date.split('-').map(Number);
            return d <= monthLength(y - 1, m) ? iso(y - 1, m, d) : null;
        }

        function setZone(value) {
            if (!value || value === zone) return false;
            try {
                dateFormatter = new Intl.DateTimeFormat('en-CA', {
                    timeZone: value, year: 'numeric', month: '2-digit', day: '2-digit'
                });
            } catch {
                return false;
            }
            zone = value;
            el('location').textContent = `설정 위치 ${coordinates} · 현지 시간대 ${zone}`;
            return true;
        }

        function localDate(timestamp = Date.now(), formatter = dateFormatter) {
            const parts = Object.fromEntries(formatter.formatToParts(timestamp).map(p => [p.type, p.value]));
            return `${parts.year}-${parts.month}-${parts.day}`;
        }

        function setSelection(date) {
            selected = date;
            [year, month] = date.split('-').map(Number);
        }

        function updateToday() {
            const date = localDate();
            if (!selected || selected === today || selected.slice(0, 7) > shift(date, 15).slice(0, 7)) {
                setSelection(date);
            }
            today = date;
        }

        function readRecord(key) {
            try {
                const entry = JSON.parse(localStorage.getItem(key));
                if (entry && Number.isFinite(entry.at) && entry.at > 0 && entry.at <= Date.now()
                    && typeof entry.zone === 'string' && entry.rows && typeof entry.rows === 'object' && !Array.isArray(entry.rows)) {
                    return entry;
                }
            } catch { /* 캐시 없이도 조회할 수 있습니다. */ }
            return null;
        }

        function saveRecord(key, entry) {
            try {
                // 노트 등 같은 출처의 다른 데이터에는 손대지 않고 달력 캐시만 제한합니다.
                const keys = Object.keys(localStorage).filter(k => k.startsWith(storePrefix) && k !== key);
                if (keys.length >= 48) {
                    const oldest = keys.map(k => [k, readRecord(k)?.at || 0]).sort((a, b) => a[1] - b[1]);
                    for (const [expired] of oldest.slice(0, keys.length - 47)) localStorage.removeItem(expired);
                }
                localStorage.setItem(key, JSON.stringify(entry));
            } catch { /* 저장 공간이 부족해도 현재 자료는 화면에 표시합니다. */ }
        }

        function parseRows(daily, kind) {
            if (!Array.isArray(daily?.time) || !daily.time.length) throw new Error('일별 자료 없음');
            const rows = {};
            daily.time.forEach((date, index) => {
                if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
                const timestamp = Date.parse(`${date}T00:00:00Z`);
                if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date) return;
                const row = { kind };
                let hasValue = false;
                for (const [apiName, field] of Object.entries(fieldsByApiName)) {
                    const value = daily[apiName]?.[index];
                    row[field] = Number.isFinite(value) ? value : null;
                    if (row[field] !== null) hasValue = true;
                }
                if (hasValue) rows[date] = row;
            });
            return rows;
        }

        // 날짜 배열만 존재하거나 기온이 null인 일별 응답을 완전한 캐시로 간주하지 않습니다.
        // 불완전한 응답은 표시할 수 있는 값만 사용하되 정상 캐시를 훼손하지 않습니다.
        function hasCompleteRow(row) {
            return row && Object.values(fieldsByApiName).every(field => Number.isFinite(row[field]));
        }

        function hasCompletePeriod(rows, start, end) {
            if (!rows || !start || !end || start > end) return false;
            // 이 함수에는 최대 한 달 또는 22일의 예보만 전달됩니다.
            for (let date = start; date <= end; date = shift(date, 1)) {
                if (!hasCompleteRow(rows[date])) return false;
            }
            return true;
        }

        function getExpectedPeriod(range, forecastZone, timestamp = Date.now()) {
            if (range) return range;
            const formatter = new Intl.DateTimeFormat('en-CA', {
                timeZone: forecastZone, year: 'numeric', month: '2-digit', day: '2-digit'
            });
            const date = localDate(timestamp, formatter);
            return { start: shift(date, -6), end: shift(date, 15) };
        }

        // 최근 6일과 16일 예보를 한 번 받아 월을 옮겨도 오늘 요약과 같은 자료를 사용합니다.
        // 재분석은 월별로 보관하되, 아직 진행 중인 월은 조회 가능한 종료일을 연장합니다.
        async function requestPeriod(range, signal, bypassCache = false) {
            const isForecast = !range;
            const kind = isForecast ? 'forecast' : 'archive';
            const key = locationPrefix + (isForecast ? kind : `${kind}:${zone}:${range.start}`);
            const saved = (isForecast && forecastRecord) || readRecord(key);
            const age = Date.now() - (saved?.at || 0);
            const covered = isForecast
                ? dateFormatter && saved?.zone === zone && localDate(saved.at) === localDate()
                : saved?.zone === zone && saved?.end >= range.end;
            if (!bypassCache && saved && covered && age >= 0 && age < (isForecast ? forecastLifetime : 7 * dayMs)) {
                const expected = getExpectedPeriod(range, saved.zone);
                if (hasCompletePeriod(saved.rows, expected.start, expected.end)) {
                    return { ...saved, cached: true };
                }
            }

            const params = new URLSearchParams({
                latitude: String(LAT), longitude: String(LON), timezone: isForecast ? 'auto' : zone,
                daily: Object.keys(fieldsByApiName).join(','), temperature_unit: 'celsius', precipitation_unit: 'mm'
            });
            if (isForecast) {
                params.set('past_days', '6');
                params.set('forecast_days', '16');
            } else {
                params.set('start_date', range.start);
                params.set('end_date', range.end);
            }
            const endpoint = isForecast ? CONFIG.API_BASE_URL : CONFIG.ARCHIVE_API_BASE_URL;
            try {
                const { response, data } = await fetchJsonWithTimeout(`${endpoint}?${params}`, { signal, cache: 'no-store' });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const rows = parseRows(data.daily, kind);
                if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
                const entry = { at: Date.now(), zone: data.timezone || zone, end: range?.end, rows };
                if (!entry.zone) throw new Error('현지 시간대가 없습니다.');
                const expected = getExpectedPeriod(range, entry.zone, entry.at);
                if (!hasCompletePeriod(rows, expected.start, expected.end)) {
                    const canUseSaved = saved?.zone === entry.zone;
                    const fallbackRows = canUseSaved ? saved.rows : {};
                    // 같은 날짜의 새 응답에 결측값이 있으면 완전한 저장 행을 우선합니다.
                    // 두 응답의 수치를 같은 행에 섞지 않습니다.
                    const availableRows = { ...fallbackRows, ...rows };
                    for (const [date, row] of Object.entries(rows)) {
                        if (!hasCompleteRow(row) && hasCompleteRow(fallbackRows[date])) {
                            availableRows[date] = fallbackRows[date];
                        }
                    }
                    return {
                        ...entry, rows: availableRows, cached: Boolean(canUseSaved),
                        warning: `${isForecast ? '최근 자료와 예보' : `${range.start}~${range.end}`} 일부 자료 누락${canUseSaved ? ' (저장된 자료 포함)' : ''}`
                    };
                }
                if (isForecast) forecastRecord = entry;
                saveRecord(key, entry);
                return entry;
            } catch (error) {
                if (signal.aborted) throw error;
                const period = isForecast ? '최근 자료와 예보' : `${range.start}~${range.end}`;
                const usable = saved && (!zone || saved.zone === zone) ? saved : null;
                return {
                    rows: usable?.rows || {}, zone: usable?.zone, cached: Boolean(usable),
                    warning: `${period} ${usable ? '갱신 실패 (저장된 자료 사용)' : '불러오기 실패'}`
                };
            }
        }

        function archiveMonth(y, m, cutoff, signal, bypassCache = false) {
            const start = iso(y, m, 1);
            if (start > cutoff) return { rows: {} };
            const last = iso(y, m, monthLength(y, m));
            return requestPeriod({ start, end: last < cutoff ? last : cutoff }, signal, bypassCache);
        }

        function rowsForMonth(y, m, archive, cutoff) {
            const prefix = iso(y, m, 1).slice(0, 7);
            const lastForecast = shift(today, 15);
            const rows = {};
            for (const [date, row] of Object.entries(archive)) {
                if (date.startsWith(prefix) && date <= cutoff) rows[date] = row;
            }
            for (const [date, row] of Object.entries(recent)) {
                if (date.startsWith(prefix) && date > cutoff && date <= lastForecast) rows[date] = row;
            }
            return rows;
        }

        function showStatus(message, warning = false) {
            el('status').textContent = message;
            el('status').classList.toggle('mw-warning', warning);
        }

        async function loadMonth(bypassCache = false) {
            controller?.abort();
            const active = new AbortController();
            const { signal } = active;
            controller = active;
            current = {};
            prior = {};
            hadErrors = false;
            el('csv').disabled = true;
            showStatus('설정 위치의 날씨를 불러오는 중입니다…');
            try {
                const forecast = requestPeriod(null, signal, bypassCache);
                // 기본 예보를 가져오지 못한 경우에도 달력 응답/캐시의 현지 시간대로 시작합니다.
                if (!dateFormatter) {
                    const first = await forecast;
                    if (signal.aborted) return;
                    setZone(first.zone);
                    if (!dateFormatter) throw new Error('설정 위치의 현지 시간대를 확인할 수 없습니다.');
                }
                updateToday();
                updateSelectors();
                render();
                const cutoff = shift(today, -7);
                const [latest, thisMonth, lastYear] = await Promise.all([
                    forecast, archiveMonth(year, month, cutoff, signal, bypassCache), archiveMonth(year - 1, month, cutoff, signal, bypassCache)
                ]);
                if (signal.aborted) return;
                recent = latest.rows;
                current = rowsForMonth(year, month, thisMonth.rows, cutoff);
                prior = rowsForMonth(year - 1, month, lastYear.rows, cutoff);
                const results = [latest, thisMonth, lastYear];
                const warnings = results.map(result => result.warning).filter(Boolean);
                hadErrors = warnings.length > 0;
                const count = `${Object.keys(current).length}일 / 전년 ${Object.keys(prior).length}일 자료`;
                const source = results.some(result => result.cached) ? '저장된 자료 포함' : '불러오기 완료';
                showStatus(`${count} · ${hadErrors ? warnings.join(' · ') : source} · 예보 범위 ${shift(today, 15)}까지`, hadErrors);
            } catch (error) {
                if (signal.aborted) return;
                hadErrors = true;
                showStatus(`${error.message} ‘오늘’을 눌러 다시 시도해 주세요.`, true);
            } finally {
                if (controller === active) {
                    controller = null;
                    lastLoad = Date.now();
                    if (today) render();
                    el('csv').disabled = !Object.keys(current).length && !Object.keys(prior).length;
                }
            }
        }

        function sync(hint) {
            const zoneChanged = setZone(hint || zone || readRecord(locationPrefix + 'forecast')?.zone);
            const newDay = dateFormatter && today !== localDate();
            const now = Date.now();
            if (zoneChanged || (!controller && (!lastLoad || newDay || hadErrors || now < lastLoad || now - lastLoad >= forecastLifetime))) {
                void loadMonth();
            }
        }

        function go(y, m, d = 1) {
            if (!dateFormatter) return;
            updateToday();
            const date = iso(y, m, Math.min(d, monthLength(y, m)));
            if (y < firstYear || m < 1 || m > 12 || date.slice(0, 7) > shift(today, 15).slice(0, 7)) return;
            setSelection(date);
            void loadMonth();
        }

        function updateSelectors() {
            const [maxYear, maxMonth] = shift(today, 15).split('-').map(Number);
            const yearSelect = el('year'), monthSelect = el('month');
            if (Number(yearSelect.options[0]?.value) !== maxYear) {
                yearSelect.replaceChildren(...Array.from({ length: maxYear - firstYear + 1 },
                    (_, index) => new Option(`${maxYear - index}년`, maxYear - index)));
            }
            if (!monthSelect.length) {
                for (let m = 1; m <= 12; m++) monthSelect.add(new Option(`${m}월`, m));
            }
            for (const opt of monthSelect.options) opt.disabled = year === maxYear && Number(opt.value) > maxMonth;
            yearSelect.value = String(year);
            monthSelect.value = String(month);
            yearSelect.disabled = monthSelect.disabled = false;
            el('prev').disabled = year === firstYear && month === 1;
            el('next').disabled = year === maxYear && month === maxMonth;
            el('month-title').textContent = `${year}년 ${month}월`;
            el('compare-year').textContent = `${year}년 / ${year - 1}년 비교`;
        }

        function node(tag, className, textValue) {
            const element = document.createElement(tag);
            if (className) element.className = className;
            if (textValue !== undefined) element.textContent = textValue;
            return element;
        }

        function number(value) {
            return Number.isFinite(value) ? (Math.abs(value) < 0.05 ? '0.0' : value.toFixed(1)) : '—';
        }

        function difference(a, b) {
            return Number.isFinite(a) && Number.isFinite(b) ? a - b : null;
        }

        function signed(value) {
            return Number.isFinite(value) ? `${value >= 0.05 ? '+' : ''}${number(value)}°` : '—';
        }

        function tone(value) {
            if (!Number.isFinite(value) || Math.abs(value) < 0.05) return 'mw-neutral';
            return value > 0 ? 'mw-hot' : 'mw-cold';
        }

        function sourceLabel(date, row) {
            if (date > shift(today, 15)) return '예보 없음';
            if (!row) return controller ? '불러오는 중' : '자료 없음';
            if (date >= today) return '예보';
            return row.kind === 'archive' ? '과거 자료' : '최근 모델 자료';
        }

        function conditions(row) {
            return Number.isFinite(row?.code) ? getWeatherDetails(row.code) : { icon: '', description: '자료 없음' };
        }

        function temperatureRow(row, rowYear, isCurrent) {
            const line = node('span', `mw-temps ${isCurrent ? 'mw-current' : 'mw-prior'}`);
            line.append(node('span', 'mw-year', `${String(rowYear).slice(-2)}년`));
            for (const field of fields) {
                const color = isCurrent && field !== 'mean' ? (field === 'min' ? 'mw-cold' : 'mw-hot') : '';
                line.append(node('span', color, number(row?.[field])));
            }
            return line;
        }

        function renderGrid() {
            const grid = el('grid');
            const focusedDate = grid.contains(document.activeElement) ? document.activeElement.dataset.date : null;
            const fragment = document.createDocumentFragment();
            for (const day of ['일', '월', '화', '수', '목', '금', '토']) fragment.append(node('span', 'mw-weekday', day));
            const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
            const days = monthLength(year, month);
            const totalCells = Math.ceil((first + days) / 7) * 7;
            for (let i = 0; i < totalCells; i++) {
                const d = i - first + 1;
                if (d < 1 || d > days) {
                    const blank = node('div', 'mw-blank');
                    blank.setAttribute('aria-hidden', 'true');
                    fragment.append(blank);
                    continue;
                }
                const date = iso(year, month, d), past = previous(date);
                const a = current[date], b = prior[past];
                const delta = difference(a?.[metric], b?.[metric]);
                const weather = conditions(a);
                const day = node('button', 'mw-day');
                day.type = 'button';
                day.dataset.date = date;
                day.tabIndex = date === selected ? 0 : -1;
                day.setAttribute('aria-pressed', String(date === selected));
                if (date === today) day.setAttribute('aria-current', 'date');
                day.setAttribute('aria-label', `${date}, ${sourceLabel(date, a)}, ${weather.description}, 최저 ${number(a?.min)}, 평균 ${number(a?.mean)}, 최고 ${number(a?.max)}, 전년 ${names[metric]} 차이 ${signed(delta)}`);
                const head = node('span', 'mw-day-head');
                const weekdayClass = i % 7 === 0 ? ' mw-sunday' : i % 7 === 6 ? ' mw-saturday' : '';
                const icon = node('span', 'mw-icon', weather.icon);
                icon.title = weather.description;
                head.append(node('span', `mw-date${weekdayClass}`, d), icon);
                day.append(head, node('span', 'mw-source', sourceLabel(date, a)),
                    temperatureRow(a, year, true), temperatureRow(b, year - 1, false),
                    node('span', `mw-delta ${tone(delta)}`, past ? `${names[metric]} ${signed(delta)}` : '전년 동일 날짜 없음'));
                fragment.append(day);
            }
            grid.replaceChildren(fragment);
            if (focusedDate) grid.querySelector(`[data-date="${focusedDate}"]`)?.focus({ preventScroll: true });
        }

        function renderStats() {
            el('today-label').textContent = `오늘 · ${today.slice(5).replace('-', '/')} · 설정 위치`;
            const daily = recent[today];
            const weather = conditions(daily);
            el('today-value').textContent = daily ? `${fields.map(key => number(daily[key])).join(' / ')}°` : '—';
            el('today-note').textContent = daily
                ? `${weather.icon} ${weather.description} · 최저 / 평균 / 최고 예보` : '최저 / 평균 / 최고 · °C';
            const completed = Object.entries(current).filter(([date]) => date < today);
            const deltas = completed.map(([date, row]) => difference(row.mean, prior[previous(date)]?.mean)).filter(Number.isFinite);
            const mean = deltas.length ? deltas.reduce((sum, delta) => sum + delta, 0) / deltas.length : null;
            el('month-diff').textContent = signed(mean);
            el('month-diff').className = `mw-number ${tone(mean)}`;
            el('diff-note').textContent = `완료된 ${deltas.length}일의 평균기온 비교`;
            const ranges = completed.map(([, row]) => row).filter(row => Number.isFinite(row.min) && Number.isFinite(row.max));
            el('month-range').textContent = ranges.length
                ? `${number(Math.min(...ranges.map(row => row.min)))} / ${number(Math.max(...ranges.map(row => row.max)))}°` : '—';
            el('range-note').textContent = `완료된 ${ranges.length}일의 최저 / 최고`;
            const warm = deltas.filter(delta => delta >= 0.05).length;
            const cool = deltas.filter(delta => delta <= -0.05).length;
            el('warm-days').textContent = deltas.length ? `${warm} / ${deltas.length}일` : '—';
            el('warm-note').textContent = deltas.length
                ? `높음 ${warm} · 낮음 ${cool} · 같음 ${deltas.length - warm - cool}일` : '비교 가능한 날짜 기준';
        }

        function renderDetail() {
            const past = previous(selected), a = current[selected], b = prior[past];
            el('detail-title').textContent = `${selected} 상세 비교`;
            el('detail-hint').textContent = `${sourceLabel(selected, a)} · ${past ? `전년도 ${past}` : '전년도 동일 날짜 없음'}`;
            el('current-head').textContent = `${year}년`;
            el('prior-head').textContent = `${year - 1}년`;
            const rows = fields.map(field => {
                const row = node('tr');
                const label = node('th', '', `${names[field]}기온`);
                label.scope = 'row';
                const delta = difference(a?.[field], b?.[field]);
                row.append(label, node('td', '', formatWithUnit(a?.[field], 1, '°C')),
                    node('td', '', formatWithUnit(b?.[field], 1, '°C')), node('td', tone(delta), signed(delta)));
                return row;
            });
            el('detail-rows').replaceChildren(...rows);
            const describe = row => {
                const { icon, description } = conditions(row);
                return `${icon} ${description} · 강수량 ${formatWithUnit(row?.rain, 1, ' mm')}`.trim();
            };
            el('extra').textContent = `선택일 ${describe(a)}  |  전년 ${past ? describe(b) : '동일 날짜 없음'}`;
        }

        function svgNode(tag, attrs, label) {
            const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
            for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
            if (label !== undefined) element.textContent = label;
            return element;
        }

        function renderChart() {
            if (!year) return;
            el('chart-title').textContent = `월간 ${names[metric]}기온 추이`;
            el('chart-year').textContent = `${year}년`;
            el('chart-prior').textContent = `${year - 1}년`;
            const chart = el('chart');
            const dates = Array.from({ length: monthLength(year, month) }, (_, i) => iso(year, month, i + 1));
            const a = dates.map(date => current[date]?.[metric]);
            const b = dates.map(date => prior[previous(date)]?.[metric]);
            const values = [...a, ...b].filter(Number.isFinite);
            if (!values.length) {
                chart.replaceChildren(node('p', 'mw-hint', controller ? '기온 자료를 불러오는 중입니다.' : '표시할 기온 자료가 없습니다.'));
                return;
            }
            const width = chart.clientWidth || 540, height = chart.clientHeight || 225;
            const left = 45, right = 18, top = 12, bottom = 27;
            const lo = Math.floor((Math.min(...values) - 1) / 5) * 5;
            const hi = Math.ceil((Math.max(...values) + 1) / 5) * 5;
            const x = i => left + i * (width - left - right) / (dates.length - 1);
            const y = v => top + (hi - v) * (height - top - bottom) / (hi - lo);
            const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img',
                'aria-label': `${year}년과 ${year - 1}년의 ${names[metric]}기온 선 그래프` });
            for (let i = 0; i <= 4; i++) {
                const value = lo + (hi - lo) * i / 4;
                svg.append(svgNode('line', { x1: left, x2: width - right, y1: y(value), y2: y(value), stroke: 'var(--border-color)' }),
                    svgNode('text', { x: left - 5, y: y(value) + 4, 'text-anchor': 'end' }, `${number(value)}°`));
            }
            const ticks = [1, 5, 10, 15, 20, 25, dates.length];
            for (const d of ticks) svg.append(svgNode('text', { x: x(d - 1), y: height - 6, 'text-anchor': 'middle' }, `${d}일`));
            const index = Number(selected.slice(-2)) - 1;
            svg.append(svgNode('line', { x1: x(index), x2: x(index), y1: top, y2: height - bottom,
                stroke: 'var(--mw-muted)', 'stroke-dasharray': '3 3' }));
            for (const [series, chartYear, color, dash] of [[b, year - 1, 'var(--mw-muted)', '5 4'], [a, year, 'var(--mw-accent)', 'none']]) {
                let path = '', connected = false;
                const points = document.createDocumentFragment();
                series.forEach((value, i) => {
                    if (Number.isFinite(value)) {
                        path += `${connected ? 'L' : 'M'}${x(i).toFixed(2)},${y(value).toFixed(2)} `;
                        const point = svgNode('circle', { cx: x(i), cy: y(value), r: i === index ? 4 : 2, fill: color });
                        point.append(svgNode('title', {}, `${chartYear}년 ${month}월 ${i + 1}일 · ${number(value)}°C`));
                        points.append(point);
                        connected = true;
                    } else {
                        connected = false;
                    }
                });
                svg.append(svgNode('path', { d: path, stroke: color, 'stroke-width': 2, 'stroke-dasharray': dash,
                    fill: 'none', 'stroke-linejoin': 'round' }), points);
            }
            chart.replaceChildren(svg);
        }

        function render() {
            renderGrid();
            renderStats();
            renderDetail();
            renderChart();
        }

        function stepMonth(offset) {
            const date = new Date(Date.UTC(year, month - 1 + offset, 1));
            go(date.getUTCFullYear(), date.getUTCMonth() + 1);
        }

        function activateDay(button) {
            const old = el('grid').querySelector('[aria-pressed="true"]');
            if (old) {
                old.tabIndex = -1;
                old.setAttribute('aria-pressed', 'false');
            }
            selected = button.dataset.date;
            button.tabIndex = 0;
            button.setAttribute('aria-pressed', 'true');
            renderDetail();
            renderChart();
        }

        el('grid').addEventListener('click', event => {
            const button = getClosestElement(event.target, 'button[data-date]');
            if (button) activateDay(button);
        });
        el('grid').addEventListener('keydown', event => {
            const button = getClosestElement(event.target, 'button[data-date]');
            const offset = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key];
            if (!button || !offset) return;
            const next = el('grid').querySelector(`[data-date="${shift(button.dataset.date, offset)}"]`);
            if (next) {
                event.preventDefault();
                activateDay(next);
                next.focus();
            }
        });
        el('prev').addEventListener('click', () => stepMonth(-1));
        el('next').addEventListener('click', () => stepMonth(1));
        el('year').addEventListener('change', event => {
            const nextYear = Number(event.target.value);
            const [maxYear, maxMonth] = shift(localDate(), 15).split('-').map(Number);
            go(nextYear, Math.min(month, nextYear === maxYear ? maxMonth : 12));
        });
        el('month').addEventListener('change', event => go(year, Number(event.target.value)));
        el('today').addEventListener('click', () => {
            if (dateFormatter) setSelection(localDate());
            void loadMonth();
        });

        const metricButtons = root.querySelectorAll('button[data-metric]');
        for (const button of metricButtons) {
            button.addEventListener('click', () => {
                metric = button.dataset.metric;
                for (const other of metricButtons) other.setAttribute('aria-pressed', String(other === button));
                if (year) {
                    renderGrid();
                    renderChart();
                }
            });
        }

        el('csv').addEventListener('click', () => {
            const rows = [['날짜', '전년 날짜', '최저(°C)', '평균(°C)', '최고(°C)', '전년 최저(°C)', '전년 평균(°C)',
                '전년 최고(°C)', '최저 차이(°C)', '평균 차이(°C)', '최고 차이(°C)', '자료 유형', '강수량(mm)', '전년 강수량(mm)']];
            const csvNumber = value => Number.isFinite(value) ? number(value) : '';
            for (let d = 1; d <= monthLength(year, month); d++) {
                const date = iso(year, month, d), past = previous(date);
                const a = current[date], b = prior[past];
                rows.push([date, past || '', ...fields.map(f => csvNumber(a?.[f])), ...fields.map(f => csvNumber(b?.[f])),
                    ...fields.map(f => csvNumber(difference(a?.[f], b?.[f]))), sourceLabel(date, a), csvNumber(a?.rain), csvNumber(b?.rain)]);
            }
            const blob = new Blob(['\uFEFF', rows.map(row => row.join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = `MothNote_Weather_${LAT}_${LON}_${selected.slice(0, 7)}.csv`;
            document.body.append(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 2000);
        });

        const scheduleChartResize = scheduleLayoutUpdate(renderChart);
        if (typeof ResizeObserver === 'function') {
            new ResizeObserver(([entry]) => {
                if (entry.contentRect.width > 0) scheduleChartResize();
            }).observe(el('chart'));
        } else {
            window.addEventListener('resize', scheduleChartResize);
        }
        window.addEventListener('pagehide', () => controller?.abort());
        window.addEventListener('pageshow', event => { if (event.persisted) void loadMonth(); });

        return { sync, refresh: () => loadMonth(true) };
    }


    function initializeDetailedForecast() {
     const host=document.getElementById('detailedForecast');
     const template=document.getElementById('detailedForecastTemplate');
     if(!host||!template||LAT===null||LON===null){if(host)host.hidden=true;return null}
     const root=host.attachShadow({mode:'open'});
     root.append(template.content.cloneNode(true));
     host.dataset.theme=document.documentElement.dataset.theme==='dark'?'dark':'light';
     const $=id=>root.getElementById(id);
     const coords={latitude:LAT,longitude:LON};
     let zone='UTC';
     const HOURLY=['temperature_2m','apparent_temperature','relative_humidity_2m','precipitation','precipitation_probability','weather_code','is_day','wind_speed_10m','wind_direction_10m'];
     const DAILY=['temperature_2m_max','temperature_2m_min','weather_code','sunrise','sunset','precipitation_probability_max'];
     const CACHE_PREFIX='mothnote_detailed_forecast_v1:';
     const CACHE=CACHE_PREFIX+LAT+','+LON;
     const state={data:null,days:[],date:null,step:3,span:2,view:'mixed',inspected:null,busy:false,availableHours:[],fetchedAt:null,temperatureByTime:new Map(),hovered:null};
     const weekdays=['일','월','화','수','목','금','토'];
     const finite=v=>typeof v==='number'&&Number.isFinite(v);
     const format=(v,d=0,suffix='')=>finite(v)?(Object.is(v,-0)?0:v).toFixed(d).replace(/^-/,'−')+suffix:'—';
     const temp=v=>finite(v)?String(Math.round(v)).replace('-','−')+'°':'—';
     const fullTemp=v=>format(v,1,'°C');
     const percent=v=>format(v,0,'%');
     const probabilityClass=v=>!finite(v)?'':v===0?' quiet':v>=70?' high-risk':v>=30?' mid-risk':' low-risk';
     const probabilityMeter=v=>finite(v)?'<span class="chance-track" aria-hidden="true"><span style="width:'+Math.min(100,Math.max(0,v))+'%"></span></span>':'<span class="chance-track unknown" aria-hidden="true"></span>';
     const probabilityValue=v=>'<span class="chance-value'+(!finite(v)?' missing-value':'')+'"'+(!finite(v)?' title="예보 자료 없음"':'')+'>'+percent(v)+'</span>'+probabilityMeter(v);
     const dateOf=t=>t.slice(0,10);
     const hourOf=t=>Number(t.slice(11,13));
     // Shift the calendar date by one day
     // without relying on the computer's local timezone.
     const previousTime=t=>new Date(Date.parse(dateOf(t)+'T00:00:00Z')-86400000).toISOString().slice(0,10)+t.slice(10);
     const niceDate=d=>d.slice(5).replace('-','.');
     const dayObj=d=>new Date(d+'T12:00:00Z');
     const weekday=d=>weekdays[(dayObj(d).getUTCDay())];
     const dayText=d=>Number(d.slice(5,7))+'월 '+Number(d.slice(8,10))+'일 ('+weekday(d)+')';
     let localClock=new Intl.DateTimeFormat('sv-SE',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
     const nowLocal=()=>localClock.format(new Date()).replace(' ','T');
     const todayLocal=()=>nowLocal().slice(0,10);
     const stamp=ms=>new Intl.DateTimeFormat('ko-KR',{timeZone:zone,month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(ms));
     const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
     const weatherNames={0:'맑음',1:'대체로 맑음',2:'구름 조금',3:'흐림',45:'안개',48:'서리 안개',51:'약한 이슬비',53:'이슬비',55:'강한 이슬비',56:'어는 이슬비',57:'강한 어는 이슬비',61:'약한 비',63:'비',65:'강한 비',66:'어는 비',67:'강한 어는 비',71:'약한 눈',73:'눈',75:'강한 눈',77:'싸락눈',80:'약한 소나기',81:'소나기',82:'강한 소나기',85:'눈 소나기',86:'강한 눈 소나기',95:'뇌우',96:'우박 뇌우',97:'강한 뇌우',99:'강한 우박 뇌우'};
     const wxName=c=>weatherNames[c]??'정보 없음';
     const wxTone=c=>[95,96,97,99].includes(c)?' wx-storm':[71,73,75,77,85,86].includes(c)?' wx-snow':finite(c)&&c>=51&&c<=82?' wx-rain':[45,48].includes(c)?' wx-fog':c===0||c===1?' wx-clear':'';
     function icon(c,isDay=true){
      const sun='<g fill="none" stroke="var(--tone-icon-sun-edge)" stroke-width="2.4" stroke-linecap="round"><path d="M24 2v5M24 37v5M4 22h5M39 22h5M9 7l4 4M35 33l4 4M39 7l-4 4M13 33l-4 4"/></g><circle cx="24" cy="22" r="12" fill="var(--tone-icon-sun-fill)" stroke="var(--tone-icon-sun-edge)" stroke-width="1.3"/>';
      const moon='<path d="M29 3a18 18 0 1 0 14 30A18 18 0 0 1 29 3Z" fill="var(--tone-icon-moon-fill)" stroke="var(--tone-icon-moon-edge)" stroke-width="1.1"/><path d="M38 9v8M34 13h8" stroke="var(--tone-icon-star)" stroke-width="1.4" stroke-linecap="round"/>';
      const cloud='<path d="M12 32a8.5 8.5 0 0 1-1-17 13 13 0 0 1 24-2 9.5 9.5 0 0 1 3 19Z" fill="var(--tone-icon-cloud-fill)" stroke="var(--tone-icon-cloud-edge)" stroke-width="1.3" stroke-linejoin="round"/>';
      const darkCloud='<path d="M11 27a7.5 7.5 0 0 1 0-15 12 12 0 0 1 23-2 8.5 8.5 0 0 1 4 17Z" fill="var(--tone-icon-storm-fill)" stroke="var(--tone-icon-storm-edge)" stroke-width="1.2"/>';
      const rain='<g fill="none" stroke="var(--tone-icon-rain)" stroke-width="2.6" stroke-linecap="round"><path d="m15 31-3 7m13-7-3 7m13-7-3 7"/></g>';
      const snow='<g fill="var(--tone-icon-snow-fill)" stroke="var(--tone-icon-snow-edge)" stroke-width="1.5"><circle cx="13" cy="33" r="2.4"/><circle cx="24" cy="37" r="2.4"/><circle cx="35" cy="33" r="2.4"/></g>';
      let shape;
      if(!finite(c))shape='<circle cx="24" cy="21" r="17" fill="var(--tone-icon-missing-fill)" stroke="var(--tone-icon-missing-edge)" stroke-width="1.2"/><path d="M18 21h12" stroke="var(--tone-icon-missing-edge)" stroke-width="2" stroke-linecap="round"/>';
      else if(c===0)shape=isDay?sun:moon;
      else if(c===1||c===2)shape='<g transform="translate(-3 -4) scale(.72)">'+(isDay?sun:moon)+'</g><g transform="translate(8 10) scale(.82)">'+cloud+'</g>';
      else if(c===3)shape=cloud;
      else if(c===45||c===48)shape='<g transform="translate(3 -4) scale(.85)">'+cloud+'</g><g stroke="var(--tone-icon-fog)" stroke-width="2.5" stroke-linecap="round"><path d="M7 28h34M12 34h26M17 40h14"/></g>';
      else if([71,73,75,77,85,86].includes(c))shape=darkCloud+snow;
      else if([95,96,97,99].includes(c))shape=darkCloud+rain+'<path d="M25 25l-6 10h6l-3 8 11-13h-7l3-5Z" fill="var(--tone-icon-bolt-fill)" stroke="var(--tone-icon-bolt-edge)" stroke-width="1"/>';
      else if(c>=51&&c<=82)shape=darkCloud+rain;
      else shape=cloud;
      return '<svg class="weather-icon" viewBox="0 0 48 44" role="img" aria-label="'+esc(wxName(c))+'" xmlns="http://www.w3.org/2000/svg">'+shape+'</svg>';
     }
     function showStatus(type,msg){$('status').className='status '+type;$('statusText').textContent=msg}
     function notice(msg){$('notice').hidden=!msg;$('noticeText').textContent=msg??'';}
     function buildURL(){
      const u=new URL('https://api.open-meteo.com/v1/forecast');
      // 열흘째 오후의 마지막 강수확률은 다음 날 00시 값에 들어 있습니다.
      const params={...coords,hourly:HOURLY.join(','),daily:DAILY.join(','),timezone:'auto',forecast_days:11,past_days:1,wind_speed_unit:'ms',temperature_unit:'celsius',precipitation_unit:'mm'};
      for(const [k,v] of Object.entries(params))u.searchParams.set(k,String(v));return u;
     }
     function validate(data){
      if(!data||data.error||!data.hourly||!data.daily||!Array.isArray(data.hourly.time)||!Array.isArray(data.daily.time)||!data.hourly.time.length||!data.daily.time.length)throw Error(data?.reason||'예보 응답 형식이 올바르지 않습니다.');
      const validDate=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&finite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
      if(!data.daily.time.every(validDate))throw Error('날짜 형식이 올바르지 않습니다.');
      if(!data.hourly.time.every(t=>typeof t==='string'&&/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(t)&&validDate(dateOf(t))))throw Error('시간 형식이 올바르지 않습니다.');
      return data;
     }
     function hoursFor(date){
      const h=state.data.hourly;
      return h.time.reduce((list,t,i)=>{
       if(dateOf(t)!==date)return list;
       const item={t,index:i,hour:hourOf(t)};
       for(const k of HOURLY)item[k]=finite(h[k]?.[i])?h[k][i]:null;
       item.previous_temperature_2m=state.temperatureByTime.get(previousTime(t))??null;
       list.push(item);return list;
      },[]);
     }
     // The API hourly precipitation at t covers (t-1h,t]. For the
     // 3-hour display, total the three consecutive hourly amounts ending at t.
     // Keep raw hourly data untouched for the daily forecast and 1-hour mode.
     function shiftForecastHour(t,hours){
      const ms=Date.parse(t+'Z');
      return finite(ms)?new Date(ms+hours*3600000).toISOString().slice(0,16):null;
     }
     function withPrecipitationWindow(h,step,hourly=state.data?.hourly){
      const hours=step===3?3:1;
      let value=h.precipitation,probability=h.precipitation_probability;
      if(hours===3){
       const indices=Array.from({length:3},(_,k)=>{
        const i=h.index-k,expected=shiftForecastHour(h.t,-k);
        return expected!==null&&hourly?.time?.[i]===expected?i:-1;
       });
       const samples=(key,valid)=>indices.map(i=>{
        const v=i>=0?hourly?.[key]?.[i]:null;
        return finite(v)&&valid(v)?v:null;
       });
       const values=samples('precipitation',v=>v>=0);
       const probabilities=samples('precipitation_probability',v=>v>=0&&v<=100);
       // Each metric has its own completeness check; missing probability
       // data must not conceal otherwise complete precipitation totals.
       value=values.every(finite)?values.reduce((a,b)=>a+b,0):null;
       // This is the largest hourly probability in the same three-hour
       // window, NOT a probability of at least one wet hour.
       probability=probabilities.every(finite)?Math.max(...probabilities):null;
      }
      return {...h,precipitationWindow:{hours,value,probability,start:shiftForecastHour(h.t,-hours),end:h.t}};
     }
     function precipitationWindow(h){
      return h.precipitationWindow||{hours:1,value:h.precipitation,probability:h.precipitation_probability,start:shiftForecastHour(h.t,-1),end:h.t};
     }
     function rainRange(w){
      if(!w.start||!w.end)return '';
      const same=dateOf(w.start)===dateOf(w.end);
      return same?w.start.slice(11,16)+'~'+w.end.slice(11,16):niceDate(dateOf(w.start))+' '+w.start.slice(11,16)+' ~ '+niceDate(dateOf(w.end))+' '+w.end.slice(11,16);
     }
     function rainTooltip(w){
      return '직전 '+w.hours+'시간 누적 강수량'+(rainRange(w)?' ('+rainRange(w)+')':'')+': '+format(w.value,1,' mm')+
       (!finite(w.value)&&w.hours===3?' (일부 시간의 강수 자료 없음)':'');
     }
     function probTooltip(w){
      const isMax=w.hours===3,range=rainRange(w);
      return (isMax?'직전 3시간 내 최대 강수확률(시간별 최대값)':'직전 1시간 강수확률')+
       (range?' ('+range+')':'')+': '+percent(w.probability)+
       (isMax?(!finite(w.probability)?' (일부 시간의 확률 자료 없음)':' (3시간 내 한 번이라도 강수할 실제 확률과 다름)'):'');
     }
     function dailyVal(date,key){const i=state.data.daily.time.indexOf(date);const v=state.data.daily[key]?.[i];return v??null}
     function dayTemps(d){
       const h=hoursFor(d).map(x=>x.temperature_2m).filter(finite),a=dailyVal(d,'temperature_2m_min'),b=dailyVal(d,'temperature_2m_max');
       return {min:finite(a)?a:h.length?Math.min(...h):null,max:finite(b)?b:h.length?Math.max(...h):null}
     }
     function periodPrecipitationProbability(hourly, date, startHour) {
      const start = date + 'T' + String(startHour).padStart(2, '0') + ':00';
      const index = getPrecipitationStartIndex(hourly, start);
      const hours = 12;
      if (!hasCompleteHourlyWindow(hourly, ['precipitation_probability'], index, hours)) return null;
      const values = hourly.precipitation_probability.slice(index, index + hours);
      return values.every(value => finite(value) && value >= 0 && value <= 100) ? Math.max(...values) : null;
     }
     function representative(hours){
      const codes=new Map();for(const h of hours){if(finite(h.weather_code))codes.set(h.weather_code,(codes.get(h.weather_code)||0)+1)}
      return [...codes.entries()].sort((a,b)=>b[1]-a[1]||b[0]-a[0])[0]?.[0]??null;
     }
     function applyData(data,at){
      validate(data);
      if(typeof data.timezone!=='string'||!data.timezone)throw Error('설정 위치의 현지 시간대가 없습니다.');
      const formatter=new Intl.DateTimeFormat('sv-SE',{timeZone:data.timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
      const today=formatter.format(new Date()).slice(0,10),days=data.daily.time.filter(d=>d>=today).sort().slice(0,10);
      if(!days.length||days[0]!==today)throw Error('현재 날짜에 해당하는 예보가 없습니다.');
      const hourly = data.hourly;
      if (!hourly.time.some((t, i) => dateOf(t) === today
        && HOURLY.some(field => field !== 'is_day' && finite(hourly[field]?.[i])))) {
       throw Error('현재 날짜의 시간별 예보 자료가 없습니다.');
      }
      zone=data.timezone;localClock=formatter;
      $('locationInfo').textContent='설정 위치 기준 · 10일 예보 · 현지 시간대 '+zone;
      state.data=data;state.fetchedAt=at;state.days=days;
      state.temperatureByTime=new Map(data.hourly.time.map((t,i)=>[t,finite(data.hourly.temperature_2m?.[i])?data.hourly.temperature_2m[i]:null]));
      const reset=!state.days.includes(state.date);
      if(reset)state.date=state.days[0];if(state.date===state.days.at(-1))state.span=1;
      renderDaily();renderDetails({reset});requestAnimationFrame(updateDailyScroll);
     }
     let pending=null,lastAttempt=0;
     function load(){
      if(pending)return pending;
      lastAttempt=Date.now();
      pending=runLoad().finally(()=>{pending=null});
      return pending;
     }
     async function runLoad(){
       state.busy=true;$('retry').disabled=true;showStatus('','예보 업데이트 중…');
       const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),15000);
       try{
        const r=await fetch(buildURL(),{signal:ctrl.signal,cache:'no-store'});if(!r.ok)throw Error('HTTP '+r.status);
        const data=validate(await r.json()),at=Date.now();
        applyData(data,at);
        try{
         let old=null;
         try { old=JSON.parse(localStorage.getItem(CACHE)||'null'); }
         catch { /* 손상된 캐시는 이번에 검증한 최신 응답으로 교체합니다. */ }
         if(!(old?.at>at&&old.at<=Date.now()))localStorage.setItem(CACHE,JSON.stringify({data,at,lat:LAT,lon:LON}));
         const keys=Object.keys(localStorage).filter(k=>k.startsWith(CACHE_PREFIX)&&k!==CACHE);
         const time=k=>{try{return JSON.parse(localStorage.getItem(k))?.at||0}catch{return 0}};
         keys.sort((a,b)=>time(a)-time(b));
         for(const key of keys.slice(0,Math.max(0,keys.length-7)))localStorage.removeItem(key);
        }catch{}
        showStatus('ok','업데이트 '+stamp(at)+' (현지 시각)');notice('');
       }catch(err){
        console.warn('Open-Meteo 예보 요청 실패',err);
        if(state.data&&state.days[0]<todayLocal()){try{applyData(state.data,state.fetchedAt)}catch{state.data=null}}
        if(!state.data){try{const c=JSON.parse(localStorage.getItem(CACHE)||'null');if(c&&c.lat===LAT&&c.lon===LON&&finite(c.at)&&c.at>0&&c.at<=Date.now()&&c.data){applyData(c.data,c.at)}}catch{}}
        if(state.data&&state.days.length){showStatus('warn','저장 예보 · '+stamp(state.fetchedAt)+' (현지 시각)');notice('최신 예보를 불러오지 못했습니다. 마지막으로 받은 예보를 표시합니다. 표시된 업데이트 시각을 확인해 주세요.');}
        else{state.data=null;state.days=[];state.date=null;state.availableHours=[];hideReadingBar();$('timeNavigator').hidden=true;$('daily').innerHTML='<div class="empty"><b>날씨 데이터를 불러올 수 없습니다.</b><span>인터넷 연결을 확인한 후 새로고침해 주세요.</span></div>';$('details').innerHTML='<div class="empty"><b>표시할 시간별 예보가 없습니다.</b><span>Open-Meteo 연결이 필요합니다.</span></div>';$('inspect').classList.add('hidden');showStatus('error','예보 연결 실패');notice('Open-Meteo에 연결하지 못했습니다. 브라우저의 네트워크 연결 또는 차단 설정을 확인해 주세요.');}
       }finally{clearTimeout(timer);state.busy=false;$('retry').disabled=false;updateControls()}
     }
     function renderDaily(){
       const today=todayLocal();
       const temperaturesByDate=new Map(state.days.map(d=>[d,dayTemps(d)]));
       const periodsByDate=new Map(state.days.map(d=>{const hours=hoursFor(d);return[d,[hours.filter(h=>h.hour<12),hours.filter(h=>h.hour>=12)]]}));
       const needsLongWeather=state.days.some(d=>periodsByDate.get(d).some(hours=>wxName(representative(hours)).split(/\s+/).length>=3));
       $('daily').innerHTML='<div class="daily-grid'+(needsLongWeather?' long-weather-grid':'')+'" role="group" aria-label="날짜별 예보 선택">'+state.days.map((d,i)=>{
        const [am,pm]=periodsByDate.get(d),a=representative(am),p=representative(pm),{min,max}=temperaturesByDate.get(d);
        const pa=periodPrecipitationProbability(state.data.hourly,d,0);
        const pp=periodPrecipitationProbability(state.data.hourly,d,12);
        const active=d===state.date,delta=Math.round((dayObj(d)-dayObj(today))/86400000),rel=delta===0?'오늘':delta===1?'내일':delta===2?'모레':delta>2?delta+'일 후':weekday(d)+'요일';
        return '<button type="button" class="day '+(active?'active ':'')+(weekday(d)==='토'?'sat':weekday(d)==='일'?'sun':'')+'" style="--day-index:'+(i+1)+'" data-date="'+d+'" aria-pressed="'+active+'" aria-label="'+esc(dayText(d)+', '+rel+', 하루 최저기온 '+fullTemp(min)+', 하루 최고기온 '+fullTemp(max)+', 오전 날씨 '+wxName(a)+', 오후 날씨 '+wxName(p)+', 오전 강수확률 '+percent(pa)+', 오후 강수확률 '+percent(pp))+'"><div class="day-head"><span>'+niceDate(d)+' ('+weekday(d)+')</span><span class="day-name">'+rel+'</span></div><div class="daily-temperature" role="group" aria-label="하루 전체 최저·최고 기온"><span class="daily-temperature-label">하루 기온</span><div class="daily-graph-slot" data-min="'+(finite(min)?min:'')+'" data-max="'+(finite(max)?max:'')+'"><div class="pair temp-pair"><span class="temp-part low" title="하루 전체 최저기온"><small>최저</small><strong>'+temp(min)+'</strong></span><span class="temp-part high" title="하루 전체 최고기온"><small>최고</small><strong>'+temp(max)+'</strong></span></div></div></div><div class="pair periods"><span>오전</span><span>오후</span></div><div class="pair conditions"><div class="wx-period'+wxTone(a)+'" title="'+esc(wxName(a))+'">'+icon(a,true)+'<span class="condition-label">'+esc(wxName(a))+'</span></div><div class="wx-period'+wxTone(p)+'" title="'+esc(wxName(p))+'">'+icon(p,true)+'<span class="condition-label">'+esc(wxName(p))+'</span></div></div><div class="daily-prob"><span class="daily-prob-label">강수확률</span><div class="pair prob-pair"><span class="prob-part'+probabilityClass(pa)+'" title="오전 최대 강수확률"><small class="prob-period">오전</small>'+probabilityValue(pa)+'</span><span class="prob-part'+probabilityClass(pp)+'" title="오후 최대 강수확률"><small class="prob-period">오후</small>'+probabilityValue(pp)+'</span></div></div></button>';
       }).join('')+'</div>';
     }

     // Plot both daily series against the same scale, using actual card centers
     // rather than estimating widths. Missing values break only their own line.
     function renderDailyTemperatureGraph(grid=$('daily').querySelector('.daily-grid')){
      if(!grid||!state.days.length)return;
      const slots=[...grid.querySelectorAll('.daily-graph-slot')];
      if(slots.length!==state.days.length)return;
      const gr=grid.getBoundingClientRect(),boxes=slots.map(slot=>slot.getBoundingClientRect());
      const w=gr.width,h=boxes[0]?.height,top=boxes[0].top-gr.top;
      if(!finite(w)||w<=0||!finite(h)||h<100)return;
      const value=(slot,key)=>slot.dataset[key]===''?null:Number(slot.dataset[key]);
      const points=slots.map((slot,i)=>({
       x:boxes[i].left-gr.left+boxes[i].width/2,
       max:value(slot,'max'),min:value(slot,'min')
      }));
      const vals=points.flatMap(p=>[p.max,p.min]).filter(finite);
      const lo=vals.length?Math.min(...vals):0,hi=vals.length?Math.max(...vals):0;
      const span=Math.max(8,hi-lo),mid=(lo+hi)/2;
      const upper=mid+span/2,lower=mid-span/2;
      // Leave space above and below every marker for labels, including ties.
      const y=v=>38+(upper-v)/(upper-lower)*(h-80);
      const path=key=>{
       let d='',prev=false;
       for(const p of points){
        if(!finite(p[key])){prev=false;continue}
        d+=(prev?'L':'M')+p.x.toFixed(2)+' '+y(p[key]).toFixed(2)+' ';
        prev=true;
       }
       return d.trim();
      };
      const round=n=>n.toFixed(2);
      const label=(x,py,v)=>'<text class="daily-trend-value'+(!finite(v)?' daily-trend-missing':'')+'" x="'+round(x)+'" y="'+round(py)+'">'+temp(v)+'</text>';
      let highMarks='',lowMarks='',highLabels='',lowLabels='';
      for(const p of points){
       const hy=finite(p.max)?y(p.max):null,ly=finite(p.min)?y(p.min):null;
       const close=hy!==null&&ly!==null&&Math.abs(hy-ly)<36;
       const mark=(py,r,compact=false)=>'<circle class="daily-trend-point'+(compact?' daily-compact-point':'')+'" cx="'+round(p.x)+'" cy="'+round(py)+'" r="'+r+'"/>';
       // If the actual values coincide, retain both color-coded marker rings.
       const coincident=hy!==null&&ly!==null&&Math.abs(hy-ly)<5;
       if(hy!==null)highMarks+=mark(hy,coincident?6.5:4.5);
       if(ly!==null)lowMarks+=mark(ly,coincident?2.2:4.5,coincident);
       const highY=hy!==null?hy-20:ly!==null&&ly-20<48?ly+20:18;
       const lowY=ly!==null?(close?ly+20:ly-20):hy!==null&&hy-20>h-60?hy+20:h-18;
       highLabels+=label(p.x,highY,p.max);
       lowLabels+=label(p.x,lowY,p.min);
      }
      const markup='<svg class="daily-temp-graph" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false" viewBox="0 0 '+w+' '+h+'" style="top:'+top+'px;height:'+h+'px">'+
       '<g class="daily-high"><path class="daily-trend-line" d="'+path('max')+'"/></g>'+
       '<g class="daily-low"><path class="daily-trend-line" d="'+path('min')+'"/></g>'+
       '<g class="daily-high">'+highMarks+'</g><g class="daily-low">'+lowMarks+'</g>'+
       '<g class="daily-high">'+highLabels+'</g><g class="daily-low">'+lowLabels+'</g></svg>';
      const old=grid.querySelector('.daily-temp-graph');
      if(old)old.outerHTML=markup;else grid.insertAdjacentHTML('beforeend',markup);
      grid.classList.add('daily-graph-ready');
     }
     function selectDate(date,{scrollCard=true}={}){
      if(!state.days.includes(date))return;
      state.date=date;state.inspected=null;if(date===state.days.at(-1))state.span=1;
      $('daily').querySelectorAll('.day').forEach(b=>{const selected=b.dataset.date===date;b.classList.toggle('active',selected);b.setAttribute('aria-pressed',String(selected))});
      renderDailyTemperatureGraph();
      if(scrollCard){const c=$('daily').querySelector('[data-date="'+date+'"]');if(c){const parent=$('dailyScroll'),r=c.getBoundingClientRect(),pr=parent.getBoundingClientRect();if(r.left<pr.left||r.right>pr.right)parent.scrollLeft+=r.left-pr.left-(pr.width-r.width)/2}}
      renderDetails({reset:true});
     }
     function updateControls(){
      const i=state.days.indexOf(state.date),has=i>=0;$('prev').disabled=!has||i===0;$('next').disabled=!has||i>=state.days.length-1;$('today').disabled=!has;
      $('nowScroll').disabled=!has||!state.availableHours.some(h=>dateOf(h.t)===todayLocal());
      $('backScroll').disabled=!has;$('forwardScroll').disabled=!has;
      root.querySelectorAll('[data-span],[data-step],[data-view]').forEach(b=>{const name=b.hasAttribute('data-span')?'span':b.hasAttribute('data-step')?'step':'view';b.setAttribute('aria-pressed',String(String(state[name])===b.dataset[name]));b.disabled=!has||(name==='span'&&b.dataset.span==='2'&&i===state.days.length-1)});
      if(has){$('dateLabel').textContent=dayText(state.date);$('selectedBadge').textContent=state.date===todayLocal()?'오늘 선택':state.date===state.days[1]?'내일 선택':'선택한 날짜';}
     }
     const windName=d=>finite(d)?['북','북동','동','남동','남','남서','서','북서'][Math.round(((d%360)+360)%360/45)%8]+'풍':'—';
     const windArrow=d=>finite(d)?'<svg class="wind-arrow" viewBox="0 0 24 24" aria-hidden="true" style="transform:rotate('+(((d%360)+360)%360)+'deg)"><path d="M12 2 19 21l-7-5-7 5Z" fill="currentColor"/></svg>':'—';
     const windLevel=v=>!finite(v)?'':v<1?'고요':v<4?'약함':v<9?'보통':v<14?'강함':'매우 강함';
     function temperatureScale(hours,height){
      const all=hours.flatMap(h=>[h.temperature_2m,h.apparent_temperature,h.previous_temperature_2m]).filter(finite);
      const min=all.length?Math.min(...all):0,max=all.length?Math.max(...all):10;
      const span=Math.max(8,max-min+2),center=(min+max)/2;
      // A small set of integer degree intervals is quicker to scan than fractional
      // ticks. The number of ticks adapts to the available plot height.
      const divisions=Math.max(3,Math.min(6,Math.floor((height-111)/42)));
      const target=span/divisions,step=[1,2,5,10,20,25,50,100].find(v=>v>=target)||Math.ceil(target/100)*100;
      const lo=Math.floor((center-span/2)/step)*step,hi=Math.ceil((center+span/2)/step)*step;
      const ticks=Array.from({length:Math.round((hi-lo)/step)+1},(_,i)=>Math.round((hi-i*step)*100)/100);
      const y=v=>53+(hi-v)/(hi-lo)*(height-111);
      return {lo,hi,step,ticks,y};
     }
     function updateTemperatureAxis(hours,height){
      const axis=$('details').querySelector('.temperature-axis');
      if(!axis)return;
      const scale=temperatureScale(hours,height);
      axis.innerHTML='<span class="axis-unit">°C</span>'+scale.ticks.map(v=>'<span class="axis-tick'+(v===0?' zero-tick':'')+'" data-temperature="'+v+'" style="top:'+scale.y(v)+'px"><span>'+String(v).replace('-','−')+'</span></span>').join('');
     }
     // Numeric label widths match the browser's actual font metrics when available.
     // Keep the previous conservative estimate as a floor and as a no-Canvas fallback.
     const graphTextMetrics=new Map();
     let graphMeasureContext;
     function graphLabelMetrics(e){
      const value=temp(e.value),key=e.weight+'|'+e.size+'|'+value;
      const cached=graphTextMetrics.get(key);if(cached)return cached;
      const base={half:value.length*e.size*.33+2,ascent:e.size*.9+2,descent:e.size*.24+2};
      if(graphMeasureContext===undefined){
       try{graphMeasureContext=document.createElement('canvas').getContext('2d')}catch{graphMeasureContext=null}
      }
      if(graphMeasureContext){
       try{
        graphMeasureContext.font=e.weight+' '+e.size+'px system-ui, sans-serif';
        const m=graphMeasureContext.measureText(value);
        if(finite(m.width))base.half=Math.max(base.half,m.width/2+2.5);
        if(finite(m.actualBoundingBoxAscent))base.ascent=Math.max(base.ascent,m.actualBoundingBoxAscent+2.5);
        if(finite(m.actualBoundingBoxDescent))base.descent=Math.max(base.descent,m.actualBoundingBoxDescent+2.5);
       }catch{}
      }
      if(graphTextMetrics.size>512)graphTextMetrics.clear();
      graphTextMetrics.set(key,base);return base;
     }
     // Use a single right-edge rule for every row, including day and noon transitions.
     function columnEndClass(hours,i){
      const h=hours[i],next=hours[i+1];
      return !next||dateOf(next.t)!==dateOf(h.t)?' day-end':next.hour===12?' noon-end':'';
     }
     function timelineGeometry(hours,W,measured){
      const n=hours.length,valid=measured?.edges?.length===n+1&&measured.edges.every(finite);
      const edges=valid?measured.edges:Array.from({length:n+1},(_,i)=>W*i/Math.max(1,n));
      const rules=hours.map((h,i)=>{
       const kind=columnEndClass(hours,i),size=kind===' day-end'?3:kind===' noon-end'?2:1;
       return {width:finite(measured?.ruleWidths?.[i])?measured.ruleWidths[i]:size,
        color:kind===' day-end'?'var(--timeline-date-rule)':kind===' noon-end'?'var(--timeline-noon-rule)':'var(--timeline-rule)'};
      });
      return {edges,rules};
     }
     function chart(hours,logicalWidth,logicalHeight,measured){
      // All values share the same vertical temperature scale; missing data break lines.
      const W=Math.max(1,logicalWidth||hours.length*104),H=Math.max(160,logicalHeight||240),scale=temperatureScale(hours,H),y=scale.y;
      const {edges,rules}=timelineGeometry(hours,W,measured),x=i=>(edges[i]+edges[i+1])/2,colWidth=i=>edges[i+1]-edges[i];
      let svg='<svg viewBox="0 0 '+W+' '+H+'" data-column-edges="'+edges.join(',')+'" width="100%" height="'+H+'" preserveAspectRatio="none" role="img" aria-label="시간별 기온, 체감온도와 전날 같은 시각 기온의 비교 그래프"><defs><linearGradient id="tempFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="var(--chart-area-top)" stop-opacity=".22"/><stop offset="100%" stop-color="var(--chart-area-bottom)" stop-opacity=".01"/></linearGradient></defs>';
      // First paint all column backgrounds, then their shared right-edge dividers.
      hours.forEach((h,i)=>{const current=h.t.slice(0,13)===nowLocal().slice(0,13),selected=h.t===state.inspected;if(i%2===1||current||selected)svg+='<rect '+(selected?'class="selected-graph-column" data-selected-time="'+h.t+'" ':'')+'x="'+edges[i]+'" y="0" width="'+colWidth(i)+'" height="'+H+'" fill="'+(selected?'var(--chart-selected)':current?'var(--chart-now)':'var(--chart-alternate)')+'"/>'});
      const hovered=hours.findIndex(h=>h.t===state.hovered&&h.t!==state.inspected);
      svg+='<rect class="hover-graph-column" x="'+(hovered>=0?edges[hovered]:0)+'" y="0" width="'+colWidth(Math.max(0,hovered))+'" height="'+H+'" fill="var(--chart-hover)" fill-opacity=".22" visibility="'+(hovered>=0?'visible':'hidden')+'" pointer-events="none"/>';
      hours.forEach((h,i)=>{const {width,color}=rules[i],xx=edges[i+1]-width/2;svg+='<line class="timeline-vertical-rule" data-column="'+i+'" x1="'+xx+'" x2="'+xx+'" y1="0" y2="'+H+'" stroke="'+color+'" stroke-width="'+width+'" vector-effect="non-scaling-stroke"/>'});
      svg+='<line class="hover-graph-guide" x1="'+(hovered>=0?x(hovered):0)+'" x2="'+(hovered>=0?x(hovered):0)+'" y1="0" y2="'+H+'" stroke="var(--chart-hover-guide)" stroke-opacity=".75" stroke-width="0.85" stroke-dasharray="2 6" visibility="'+(hovered>=0?'visible':'hidden')+'" vector-effect="non-scaling-stroke" pointer-events="none"/>';
      const focused=hours.findIndex(h=>h.t===state.inspected);
      if(focused>=0)svg+='<line x1="'+x(focused)+'" x2="'+x(focused)+'" y1="0" y2="'+H+'" stroke="var(--chart-selected-guide)" stroke-width="1.3" stroke-dasharray="4 5" vector-effect="non-scaling-stroke"/>';
      for(const tick of scale.ticks){const gy=y(tick),zero=tick===0;svg+='<line class="temperature-gridline'+(zero?' freezing-line':'')+'" data-temperature="'+tick+'" x1="0" x2="'+W+'" y1="'+gy+'" y2="'+gy+'" stroke="'+(zero?'var(--chart-zero)':'var(--chart-horizontal)')+'" stroke-width="'+(zero?1.9:1)+'" stroke-dasharray="'+(zero?'7 4':'2 6')+'" vector-effect="non-scaling-stroke"/>'}
      const split=key=>{let paths=[],p=[];hours.forEach((h,i)=>{if(finite(h[key]))p.push([x(i),y(h[key])]);else if(p.length){paths.push(p);p=[]}});if(p.length)paths.push(p);return paths};
      for(const p of split('temperature_2m'))if(p.length>1)svg+='<path d="M'+p.map(a=>a.join(',')).join(' L')+' L'+p[p.length-1][0]+','+(H-1)+' L'+p[0][0]+','+(H-1)+' Z" fill="url(#tempFill)"/>';
      // Comparison is deliberately drawn first and lighter so forecast curves remain dominant.
      for(const p of split('previous_temperature_2m'))if(p.length>1)svg+='<polyline class="previous-temperature-line" points="'+p.map(a=>a.join(',')).join(' ')+'" fill="none" stroke="var(--chart-previous-line)" stroke-width="1.95" stroke-dasharray="2.5 6" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>';
      for(const [key,color,dash] of [['apparent_temperature','var(--chart-feels-line)','6 5'],['temperature_2m','var(--chart-actual-line)','']]){for(const p of split(key))if(p.length>1)svg+='<polyline points="'+p.map(a=>a.join(',')).join(' ')+'" fill="none" stroke="'+color+'" stroke-width="'+(dash?2.5:3.3)+'" '+(dash?'stroke-dasharray="'+dash+'"':'')+' stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>';}
      // Text is rendered as SVG but scales horizontally with the grid; logical columns match cells.
      hours.forEach((h,i)=>{const a=h.temperature_2m,b=h.apparent_temperature,c=h.previous_temperature_2m,cx=x(i),ay=finite(a)?y(a):null,by=finite(b)?y(b):null,cy=finite(c)?y(c):null;
      const near=(p,q,limit)=>finite(p)&&finite(q)&&Math.abs(p-q)<limit;
      const actualSelected=finite(a)&&h.t===state.inspected;
      const feelsCrowded=near(ay,by,12);
      const previousCrowded=near(cy,ay,13)||near(cy,by,13);
      const feelRadius=feelsCrowded?9.5:6.5,previousRadius=previousCrowded?12:3.5;
      const selectedRadius=actualSelected?(previousCrowded&&near(ay,cy,13)?16:feelsCrowded?13.5:11):0;
      let markerSvg='';
      // The selection ring is behind all markers; translucent fill cannot hide
      // adjacent data points, and values still use exactly the same coordinates.
      if(actualSelected)markerSvg+='<circle class="selected-temperature-ring" cx="'+cx+'" cy="'+ay+'" r="'+selectedRadius+'" fill="var(--chart-ring-fill)" fill-opacity=".22" stroke="var(--chart-ring-stroke)" stroke-width="1.5" vector-effect="non-scaling-stroke"/>';
      if(finite(c))markerSvg+='<circle class="previous-temperature-point'+(previousCrowded?' crowded-temperature-point':'')+'" cx="'+cx+'" cy="'+cy+'" r="'+previousRadius+'" fill="'+(previousCrowded?'none':'var(--chart-point-fill)')+'" stroke="var(--chart-previous-line)" stroke-width="'+(previousCrowded?1.7:1.5)+'" vector-effect="non-scaling-stroke"/>';
      if(finite(b))markerSvg+='<path class="feels-temperature-point" d="M'+cx+' '+(by-feelRadius)+' L'+(cx+feelRadius)+' '+by+' L'+cx+' '+(by+feelRadius)+' L'+(cx-feelRadius)+' '+by+' Z" fill="var(--chart-point-fill)" stroke="var(--chart-feels-line)" stroke-width="2.1" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>';
      if(finite(a))markerSvg+='<circle class="actual-temperature-point" cx="'+cx+'" cy="'+ay+'" r="5.5" fill="var(--chart-point-fill)" stroke="var(--chart-actual-line)" stroke-width="2.8" vector-effect="non-scaling-stroke"/>';
      // Collision-aware layout for every label, not only the previous-day label.
      // Labels stay in their own column so the time association is never ambiguous.
      const aAbove=!finite(b)||(finite(a)&&a>=b);
      const specs=[
       {key:'temperature_2m',value:a,point:ay,above:aAbove,color:'var(--chart-actual-label)',size:23.5,weight:850,kind:'actual'},
       {key:'apparent_temperature',value:b,point:by,above:!aAbove,color:'var(--chart-feels-label)',size:20,weight:750,kind:'feels'},
       {key:'previous_temperature_2m',value:c,point:cy,above:true,color:'var(--chart-previous-label)',size:16,weight:700,kind:'previous'}
      ].filter(entry=>finite(entry.value));
      const bounds=(e,xx,baseline)=>{
       const m=graphLabelMetrics(e);
       return {left:xx-m.half,right:xx+m.half,top:baseline-m.ascent,bottom:baseline+m.descent};
      };
      const overlaps=(a,b)=>a.left<b.right+2&&a.right>b.left-2&&a.top<b.bottom+2&&a.bottom>b.top-2;
      const pointBoxes=specs.map(e=>{const radius=e.kind==='actual'?(actualSelected?selectedRadius+1:7):e.kind==='feels'?feelRadius+1:previousRadius+1;return {left:cx-radius,right:cx+radius,top:e.point-radius,bottom:e.point+radius}});
      const segments=[];
      for(const e of specs){
       for(const j of [i-1,i+1]){
        if(j<0||j>=hours.length||!finite(hours[j][e.key]))continue;
        const q=[x(j),y(hours[j][e.key])],p=[cx,e.point];
        segments.push(q[0]<p[0]?[q,p]:[p,q]);
       }
      }
      const lineOverlap=(box,[p,q])=>{
       const l=Math.max(p[0],box.left),r=Math.min(q[0],box.right);
       if(l>r||p[0]===q[0])return false;
       const yAt=t=>p[1]+(q[1]-p[1])*(t-p[0])/(q[0]-p[0]);
       return Math.min(yAt(l),yAt(r))<box.bottom+2&&Math.max(yAt(l),yAt(r))>box.top-2;
      };
      // Plan all three labels together. Testing each drawing order avoids the
      // previous greedy bias that could unnecessarily displace the final label.
      // The labels always stay inside their own time column.
      const optionSets=specs.map(e=>{
       const up=e.kind==='previous'?-16:-22,down=e.kind==='previous'?25:e.size+15;
       const preferred=e.above?up:down,other=e.above?down:up;
       const offsets=[preferred,other,up-14,down+14,up-28,down+28,up-42,down+42,up-56,down+56,up-70,down+70,up-84,down+84,0,8,-8];
       const options=[];
       const priority=e.kind==='actual'?1.35:e.kind==='feels'?1.1:.9;
       for(const offset of offsets){
        for(const shift of [0,14,-14,23,-23,32,-32]){
         const xx=cx+shift,baseline=e.point+offset,box=bounds(e,xx,baseline);
         if(box.left<edges[i]+3||box.right>edges[i+1]-3||box.top<3||box.bottom>H-3)continue;
         const pointHits=pointBoxes.filter(p=>overlaps(box,p)).length,lineHits=segments.filter(seg=>lineOverlap(box,seg)).length;
         const shiftCost=Math.abs(shift),distance=Math.abs(offset),needsLeader=shiftCost>14||distance>(e.kind==='previous'?29:37);
         const score=(Math.abs(offset-preferred)*.45+distance*.6+shiftCost*1.1)*priority+lineHits*48+(needsLeader?8:0);
         options.push({xx,baseline,box,pointHits,lineHits,score,e});
        }
       }
       if(!options.length){
        const m=graphLabelMetrics(e);
        const baseline=Math.max(m.ascent+3,Math.min(H-m.descent-3,e.point+preferred)),box=bounds(e,cx,baseline);
        options.push({xx:cx,baseline,box,pointHits:pointBoxes.filter(p=>overlaps(box,p)).length,lineHits:segments.filter(seg=>lineOverlap(box,seg)).length,score:1000,e});
       }
       return options;
      });
      const orders=specs.length===3?[[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]]:specs.length===2?[[0,1],[1,0]]:[specs.length?[0]:[]];
      const rankLess=(a,b)=>!b||a.labelHits<b.labelHits||(a.labelHits===b.labelHits&&(a.pointHits<b.pointHits||(a.pointHits===b.pointHits&&a.score<b.score)));
      let bestLayout=null;
      for(const order of orders){
       const positions=[];let labelHits=0,pointHits=0,score=0;
       for(const k of order){
        let best=null;
        for(const option of optionSets[k]){
         let hits=0;
         for(const p of positions)if(overlaps(option.box,p.box))hits++;
         const candidate={labelHits:hits,pointHits:option.pointHits,score:option.score,option};
         if(rankLess(candidate,best))best=candidate;
        }
        positions.push(best.option);
        labelHits+=best.labelHits;pointHits+=best.pointHits;score+=best.score;
       }
       const layout={labelHits,pointHits,score,positions};
       if(rankLess(layout,bestLayout))bestLayout=layout;
      }
      // Rare crossing cases can remain after the fast greedy permutations.
      // Search only fully clear candidates, with a bounded branch-and-bound
      // repair; never sacrifice nonoverlap, marker clearance, or plot bounds.
      if(bestLayout&&bestLayout.positions.some(p=>p.lineHits>0)){
       const clear=optionSets.map(set=>set.filter(p=>p.pointHits===0&&p.lineHits===0).sort((a,b)=>a.score-b.score));
       if(clear.every(set=>set.length)){
        const searchOrder=clear.map((set,i)=>i).sort((a,b)=>clear[a].length-clear[b].length);
        let repair=null,visits=0;
        const visit=(depth,positions,score)=>{
         if(depth===searchOrder.length){if(!repair||score<repair.score)repair={labelHits:0,pointHits:0,score,positions:[...positions]};return}
         for(const option of clear[searchOrder[depth]]){
          if(++visits>30000)return;
          if(repair&&score+option.score>=repair.score)break;
          if(positions.some(p=>overlaps(p.box,option.box)))continue;
          positions.push(option);visit(depth+1,positions,score+option.score);positions.pop();
         }
        };
        visit(0,[],0);
        if(repair)bestLayout=repair;
       }
      }
      // Original series drawing order remains stable.
      const placed=(bestLayout?.positions||[]).sort((a,b)=>specs.indexOf(a.e)-specs.indexOf(b.e));
      // Guide lines are only drawn when a label was displaced substantially.
      for(const p of placed){
       const e=p.e,dist=Math.abs(p.baseline-e.point);
       if(Math.abs(p.xx-cx)>14||dist>(e.kind==='previous'?29:37)){
        const tx=(p.box.left+p.box.right)/2,ty=(p.box.top+p.box.bottom)/2,dx=tx-cx,dy=ty-e.point,len=Math.hypot(dx,dy);
        if(len>0){
         const ux=dx/len,uy=dy/len,halfW=(p.box.right-p.box.left)/2,halfH=(p.box.bottom-p.box.top)/2;
         const inset=Math.min(ux===0?Infinity:halfW/Math.abs(ux),uy===0?Infinity:halfH/Math.abs(uy));
         const markerRadius=e.kind==='actual'?(actualSelected?selectedRadius+1:7):e.kind==='feels'?feelRadius+1:previousRadius+1;
         const start=markerRadius+1,finish=len-inset-1.5;
         if(finish>start+3)svg+='<line class="temperature-label-leader '+e.kind+'-label-leader" x1="'+(cx+ux*start)+'" y1="'+(e.point+uy*start)+'" x2="'+(cx+ux*finish)+'" y2="'+(e.point+uy*finish)+'" stroke="'+(e.kind==='previous'?'var(--chart-previous-leader)':'var(--chart-leader)')+'" stroke-width="1.05" stroke-dasharray="2 3" stroke-linecap="round" vector-effect="non-scaling-stroke"/>';
        }
       }
      }
      svg+=markerSvg;
      for(const p of placed){
       const e=p.e,cls=e.kind==='previous'?'previous-temperature-value':e.kind+'-temperature-value';
       svg+='<text class="'+cls+' graph-temperature-label" data-time="'+h.t+'" data-value="'+e.value+'" x="'+p.xx+'" y="'+p.baseline+'" text-anchor="middle" font-family="system-ui, sans-serif" font-size="'+e.size+'" font-weight="'+e.weight+'" fill="'+e.color+'" stroke="var(--chart-label-outline)" stroke-width="'+(e.kind==='previous'?2.5:3.5)+'" paint-order="stroke" stroke-linejoin="round" vector-effect="non-scaling-stroke" aria-label="'+(e.kind==='actual'?'기온 ':e.kind==='feels'?'체감온도 ':'전날 기온 ')+fullTemp(e.value)+'">'+temp(e.value)+'</text>';
      }
      if(!finite(a)&&!finite(b)&&!finite(c))svg+='<text x="'+cx+'" y="'+(H/2)+'" text-anchor="middle" fill="var(--chart-missing)" font-size="22.5">—</text>';
      });return svg+'</svg>';
     }
     function cell(h,i,extra,content,title=''){
      const now=h.t.slice(0,13)===nowLocal().slice(0,13);
      return '<div class="cell '+extra+(i>0&&h.hour===0?' day-start':i>0&&h.hour===12?' noon-start':'')+columnEndClass(state.availableHours,i)+(i%2===1?' alternate-column':'')+(now?' now':'')+'" data-column-time="'+h.t+'"'+(title?' title="'+esc(title)+'"':'')+'>'+content+'</div>';
     }
     function temperatureComparison(h){
      const old=h.previous_temperature_2m,cur=h.temperature_2m;
      if(!finite(old)||!finite(cur))return '<span class="comparison-inline missing-comparison">전날 비교 자료 없음</span>';
      const delta=Math.round((cur-old)*10)/10;
      const style=delta>0?'warmer':delta<0?'cooler':'same';
      const diff=(delta>0?'+':delta<0?'−':'')+Math.abs(delta).toFixed(1)+'°C';
      const comparisonWord=delta>0?'높음':delta<0?'낮음':'동일';
      return '<span class="comparison-inline" title="전날 같은 시각의 기온 대비"><span class="previous-reading">전날 '+fullTemp(old)+'</span><b class="delta '+style+'" data-delta="'+delta+'" aria-label="전날 대비 '+esc(diff)+' '+comparisonWord+'">'+diff+'</b><span class="comparison-word">'+comparisonWord+'</span></span>';
     }
     function measure(v,decimals,unit){
      if(!finite(v))return '<span class="missing-value" title="예보 자료 없음" aria-label="예보 자료 없음">—</span>';
      return '<span class="measure-number">'+format(v,decimals)+'</span><small class="measure-unit">'+unit+'</small>';
     }
     function decimalMetric(v){
      if(!finite(v))return '<span class="missing-value" title="예보 자료 없음">—</span>';
      const parts=format(v,1).split('.');
      return '<span class="decimal-metric"><span class="decimal-whole">'+parts[0]+'</span><span class="decimal-frac">.'+parts[1]+'</span></span>';
     }
     // Determine the shared whole-number width once per visible forecast.
     // Precipitation totals may have three digits in 3-hour mode.
     function decimalColumnDigits(values){
      return Math.max(2,...values.filter(finite).map(v=>format(v,1).split('.')[0].length));
     }
     function hourTooltip(h){
      const rain=precipitationWindow(h);
      return [
       dayText(dateOf(h.t))+' '+String(h.hour).padStart(2,'0')+'시 · '+wxName(h.weather_code),
       '기온 '+fullTemp(h.temperature_2m)+' / 체감 '+fullTemp(h.apparent_temperature)+' / 전날 '+fullTemp(h.previous_temperature_2m),
       rainTooltip(rain),
       probTooltip(rain),
       '습도 '+percent(h.relative_humidity_2m)+' · 풍향 '+windName(h.wind_direction_10m)+' · 풍속 '+format(h.wind_speed_10m,1,' m/s')
      ].join(String.fromCharCode(10));
     }
     function selectedHour(h){
      if(!h)return;state.inspected=h.t;
      const rain=precipitationWindow(h);
      $('inspect').classList.remove('hidden');
      $('inspect').innerHTML='<div class="inspect-date"><span class="caption">선택 시각</span><strong><span class="inspect-time">'+String(h.hour).padStart(2,'0')+':00</span></strong><div class="inspect-date-context"><span class="inspect-day">'+niceDate(dateOf(h.t))+' ('+weekday(dateOf(h.t))+')</span><span class="inspect-weather">'+icon(h.weather_code,h.is_day===null?h.hour>=6&&h.hour<18:h.is_day===1)+'<span>'+esc(wxName(h.weather_code))+'</span></span></div></div><div class="inspect-temp"><span class="caption">기온</span><strong class="low">'+measure(h.temperature_2m,1,'°C')+'</strong>'+temperatureComparison(h)+'</div><div class="inspect-feels"><span class="caption">체감온도</span><strong>'+measure(h.apparent_temperature,1,'°C')+'</strong></div><div class="inspect-rain'+(rain.value>0?' rain-present':'')+'"><span class="caption" title="'+esc(rainTooltip(rain))+'">'+(rain.hours===3?'3시간 누적 강수량':'1시간 강수량')+'</span><strong>'+measure(rain.value,1,'mm')+'</strong><span class="inspect-prob" title="'+esc(probTooltip(rain))+'">'+(rain.hours===3?'3시간 최대 강수확률':'강수확률')+' <b>'+percent(rain.probability)+'</b></span></div><div><span class="caption">습도</span><strong>'+measure(h.relative_humidity_2m,0,'%')+'</strong></div><div class="inspect-wind'+(finite(h.wind_speed_10m)&&h.wind_speed_10m>=9?' wind-strong':'')+'"><span class="caption">풍속 · 풍향</span><strong>'+measure(h.wind_speed_10m,1,'m/s')+'</strong><span class="inspect-prob">'+windName(h.wind_direction_10m)+(finite(h.wind_speed_10m)?' · '+windLevel(h.wind_speed_10m):'')+'</span></div>';
      $('details').querySelectorAll('[data-hour]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.hour===h.t)));
      $('details').querySelectorAll('[data-column-time]').forEach(c=>c.classList.toggle('is-selected',c.dataset.columnTime===h.t));
      resizeChart();
      syncReadingSelection();
      applyHoveredColumn(state.hovered,true);
     }
     function currentSample(hours){
      const n=nowLocal(),hour=Number(n.slice(11,13));
      return hours.filter(h=>dateOf(h.t)===dateOf(n)&&h.hour<=hour).at(-1)||null;
     }
     function renderDetails({reset=false}={}){
      if(!state.data||!state.date)return;
      const i=state.days.indexOf(state.date),dates=state.days.slice(i,i+state.span),hours=dates.flatMap(d=>hoursFor(d).filter(h=>h.hour%state.step===0).map(h=>withPrecipitationWindow(h,state.step)));
      state.availableHours=hours;state.hovered=null;const sample=currentSample(hours);$('previousKey').hidden=state.view==='table';
      if(!hours.length){hideReadingBar();$('timeNavigator').hidden=true;$('details').innerHTML='<div class="empty"><b>선택한 날짜의 예보가 없습니다.</b></div>';$('inspect').classList.add('hidden');updateControls();return}
      const old=$('timeline')?.scrollLeft||0;
      let labs='<div class="days-row">날짜</div><div class="times-row">시각</div><div class="weather-row">날씨</div>',rows='',col=1;
      for(const d of dates){const count=hours.filter(h=>dateOf(h.t)===d).length;if(!count)continue;const t=dayTemps(d);rows+='<div class="daygroup '+(d===state.date?'selected':'')+'" style="grid-column:'+col+' / span '+count+'"><span class="daygroup-content"><span class="date-pill">'+niceDate(d)+' '+weekday(d)+'</span><span class="range">최저 <b class="low">'+temp(t.min)+'</b> · 최고 <b class="high">'+temp(t.max)+'</b></span></span></div>';col+=count}
      rows+=hours.map((h,i)=>{const current=h.t.slice(0,13)===nowLocal().slice(0,13),reference=!current&&sample?.t===h.t;return '<button type="button" data-hour="'+h.t+'" class="cell time-cell'+(i>0&&h.hour===0?' day-start':i>0&&h.hour===12?' noon-start':'')+columnEndClass(hours,i)+(i%2===1?' alternate-column':'')+(current?' now current-time':reference?' current-reference':'')+'" aria-pressed="false"'+(current?' aria-current="time"':'')+' title="'+esc(hourTooltip(h)+(reference?'\n현재 시각에 앞서 있는 가장 가까운 예보 기준 시각입니다.':''))+'" aria-label="'+esc(dayText(dateOf(h.t))+' '+h.hour+'시 상세 예보')+'">'+String(h.hour).padStart(2,'0')+'시</button>'}).join('');
      rows+=hours.map((h,i)=>cell(h,i,'weather-cell'+wxTone(h.weather_code),icon(h.weather_code,h.is_day===null?h.hour>=6&&h.hour<18:h.is_day===1)+'<span class="condition-label">'+esc(wxName(h.weather_code))+'</span>',wxName(h.weather_code))).join('');
      if(state.view!=='table'){labs+='<div class="graph-row chart-label"><b><span>기온</span><i class="sample" aria-hidden="true"></i></b><b class="feel-label"><span>체감온도</span><i class="sample feels" aria-hidden="true"></i></b><b class="previous-label"><span>전날 기온</span><i class="sample previous" aria-hidden="true"></i></b><div class="temperature-axis" aria-hidden="true"></div></div>';rows+='<div class="chart-area">'+chart(hours)+'</div>'}
      if(state.view==='table'){labs+='<div class="actual-row"><span>기온<small>°C</small></span></div><div class="feels-row"><span>체감온도<small>°C</small></span></div>';rows+=hours.map((h,i)=>cell(h,i,'actual-value',temp(h.temperature_2m),fullTemp(h.temperature_2m))).join('')+hours.map((h,i)=>cell(h,i,'feels-value',temp(h.apparent_temperature),fullTemp(h.apparent_temperature))).join('')}
      if(state.view!=='graph'){
      labs+='<div class="precip-row" title="직전 '+state.step+'시간 누적 강수량"><span>강수량<small>mm · '+state.step+'시간</small></span></div><div class="prob-row" title="'+(state.step===3?'직전 3시간 내 시간별 강수확률의 최대값':'직전 1시간 강수확률')+'"><span>강수확률<small>'+(state.step===3?'3시간 최대 (%)':'%')+'</small></span></div><div class="humidity-row"><span>습도<small>%</small></span></div><div class="wind-row"><span>바람<small>m/s</small></span></div>';
      rows+=hours.map((h,i)=>{const rain=precipitationWindow(h),v=rain.value;return cell(h,i,'precip-cell'+(v>0?' wet':v===0?' quiet':''),decimalMetric(v),rainTooltip(rain))}).join('');
      rows+=hours.map((h,i)=>{const rain=precipitationWindow(h),v=rain.probability;return cell(h,i,'prob-cell'+probabilityClass(v),probabilityValue(v),probTooltip(rain))}).join('');
      rows+=hours.map((h,i)=>cell(h,i,'humid-cell',finite(h.relative_humidity_2m)?percent(h.relative_humidity_2m):'<span class="missing-value" title="예보 자료 없음">—</span>')).join('');
      rows+=hours.map((h,i)=>cell(h,i,'wind-cell'+(finite(h.wind_speed_10m)&&h.wind_speed_10m>=9?' wind-strong':''),windArrow(h.wind_direction_10m)+'<span class="wind-desc">'+windName(h.wind_direction_10m)+'</span><strong>'+decimalMetric(h.wind_speed_10m)+'</strong><span class="wind-strength">'+(finite(h.wind_speed_10m)?windLevel(h.wind_speed_10m):'—')+'</span>',windName(h.wind_direction_10m)+' '+format(h.wind_speed_10m,1,' m/s'))).join('');
      }
      const longWeather=hours.some(h=>wxName(h.weather_code).split(/\s+/).length>=3);
      const precipDigits=decimalColumnDigits(hours.map(h=>precipitationWindow(h).value));
      const windDigits=decimalColumnDigits(hours.map(h=>h.wind_speed_10m));
      $('details').innerHTML='<div class="detail-wrap'+(longWeather?' long-hour-weather':'')+'"><div class="rowlabels" aria-hidden="true">'+labs+'<div style="height:16px;border:0"></div></div><div id="timeline" class="timeline" tabindex="0" aria-label="가로 스크롤 가능한 설정 위치의 시간별 예보"><div class="grid" style="--n:'+hours.length+';--precip-digits:'+precipDigits+';--wind-digits:'+windDigits+'">'+rows+'</div></div></div>';
      const actual=hours.find(h=>h.t===state.inspected),cur=hours.find(h=>h.t.slice(0,13)===nowLocal().slice(0,13)),closest=hours.filter(h=>dateOf(h.t)===todayLocal()&&h.hour<=Number(nowLocal().slice(11,13))).at(-1),def=state.date===todayLocal()?(cur||closest||hours[0]):hours[0];
      selectedHour(actual||def);
      const timeline=$('timeline');
      buildReadingHeader();
      timeline.addEventListener('scroll',()=>{updateScrollButtons();scheduleReadingBar()},{passive:true});
      if(!reset)timeline.scrollLeft=old;
      else if(state.date===todayLocal()&&def){requestAnimationFrame(()=>{if($('timeline')===timeline)scrollToHour(def.t,false)})}
      else timeline.scrollLeft=0;
      $('detailHint').textContent='↔ 가로 스크롤 · 수치 클릭으로 해당 시각 강조 · 세로 스크롤 시 날짜·시각 고정'+(state.step===3?' · 강수량: 직전 3시간 누적 · 강수확률: 3시간 내 시간별 최대값':' · 00~23시 전체 예보');
      updateControls();requestAnimationFrame(()=>{updateScrollButtons();scheduleReadingBar()})
     }
     let readingFrame=0;
     function hideReadingBar(){$('readingBar').hidden=true}
     function buildReadingHeader(){
      const hours=state.availableHours,sample=currentSample(hours);
      $('readingGrid').innerHTML=hours.map((h,i)=>{
       const selected=h.t===state.inspected,current=h.t.slice(0,13)===nowLocal().slice(0,13),reference=!current&&sample?.t===h.t;
       return '<button type="button" class="reading-hour'+(i>0&&h.hour===0?' reading-boundary':'')+columnEndClass(hours,i)+(i%2===1?' alternate-column':'')+(current?' reading-current':reference?' reading-reference':'')+'" data-reading-time="'+h.t+'" aria-pressed="'+selected+'"'+(current?' aria-current="time"':'')+' title="'+esc(hourTooltip(h)+(reference?'\n현재 시각에 앞서 있는 가장 가까운 예보 기준 시각입니다.':''))+'" aria-label="'+esc(dayText(dateOf(h.t))+' '+h.hour+'시 '+wxName(h.weather_code)+' 기온 '+fullTemp(h.temperature_2m)+' 상세 예보')+'"><span class="reading-date">'+niceDate(dateOf(h.t))+' ('+weekday(dateOf(h.t))+')</span><span class="reading-time-line"><strong>'+String(h.hour).padStart(2,'0')+'시</strong></span><span class="reading-condition">'+icon(h.weather_code,h.is_day===null?h.hour>=6&&h.hour<18:h.is_day===1)+'<span class="reading-temp">'+fullTemp(h.temperature_2m)+'</span></span></button>';
      }).join('');
      scheduleReadingBar();
     }
     function syncReadingSelection(){
      $('readingGrid').querySelectorAll('[data-reading-time]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.readingTime===state.inspected)));
     }
     function scheduleReadingBar(){
      if(readingFrame)return;
      readingFrame=requestAnimationFrame(()=>{readingFrame=0;updateReadingBar()});
     }
     function updateReadingBar(){
      const tl=$('timeline'),wrap=$('details').querySelector('.detail-wrap'),first=$('details').querySelector('.time-cell'),labels=$('details').querySelector('.rowlabels');
      if(!tl||!wrap||!first||!labels){hideReadingBar();return}
      const wr=wrap.getBoundingClientRect(),tr=tl.getBoundingClientRect(),hr=first.getBoundingClientRect(),lr=labels.getBoundingClientRect();
      // Avoid covering the real time header, footer or other content.
      if(hr.bottom>0||wr.bottom<124||wr.width<1){hideReadingBar();return}
      const bar=$('readingBar'),sc=$('readingScroll'),grid=$('readingGrid'),mainGrid=tl.querySelector('.grid');
      if(!mainGrid){hideReadingBar();return}
      bar.style.left=wr.left+'px';bar.style.width=wr.width+'px';
      bar.style.setProperty('--reading-label',lr.width+'px');
      const measured=measureTimeline(mainGrid);
      grid.style.width=mainGrid.getBoundingClientRect().width+'px';
      grid.style.gridTemplateColumns=measured?measured.edges.slice(1).map((end,i)=>(end-measured.edges[i])+'px').join(' '):'repeat('+state.availableHours.length+',minmax(0,1fr))';
      bar.hidden=false;
      if(Math.abs(sc.scrollLeft-tl.scrollLeft)>.5)sc.scrollLeft=tl.scrollLeft;
     }
     $('readingScroll').addEventListener('scroll',()=>{const tl=$('timeline'),sc=$('readingScroll');if(tl&&!$('readingBar').hidden&&Math.abs(tl.scrollLeft-sc.scrollLeft)>1)tl.scrollLeft=sc.scrollLeft},{passive:true});
     $('readingGrid').addEventListener('pointermove',e=>{if(e.pointerType==='mouse'){applyHoveredColumn(e.target.closest('[data-reading-time]')?.dataset.readingTime||null)}},{passive:true});
     $('readingGrid').addEventListener('pointerleave',()=>{applyHoveredColumn(null)},{passive:true});
     $('readingGrid').addEventListener('click',e=>{const b=e.target.closest('[data-reading-time]');if(b)selectedHour(state.availableHours.find(h=>h.t===b.dataset.readingTime))});
     $('readingGrid').addEventListener('keydown',e=>{const b=e.target.closest('[data-reading-time]');if(!b||!['ArrowLeft','ArrowRight'].includes(e.key))return;e.preventDefault();const i=state.availableHours.findIndex(h=>h.t===b.dataset.readingTime),h=state.availableHours[i+(e.key==='ArrowRight'?1:-1)];if(h){selectedHour(h);$('readingGrid').querySelector('[data-reading-time="'+h.t+'"]')?.focus()}});
     window.addEventListener('scroll',scheduleReadingBar,{passive:true});
     function applyHoveredColumn(t,force=false){
      if(!force&&state.hovered===t)return;
      state.hovered=t;
      $('readingGrid').querySelectorAll('[data-reading-time]').forEach(b=>b.classList.toggle('reading-hovered',!!t&&b.dataset.readingTime===t));
      $('details').querySelectorAll('[data-hour],[data-column-time]').forEach(c=>c.classList.toggle('is-hovered',!!t&&(c.dataset.hour||c.dataset.columnTime)===t));
      const area=$('details').querySelector('.chart-area'),rect=area?.querySelector('.hover-graph-column');
      if(rect){
       const i=state.availableHours.findIndex(h=>h.t===t&&t!==state.inspected);
       const edges=chartEdges(area.querySelector('svg')),j=Math.max(0,i);
       rect.setAttribute('x',String(edges[j]));rect.setAttribute('width',String(edges[j+1]-edges[j]));
       rect.setAttribute('visibility',i>=0?'visible':'hidden');
       const guide=area.querySelector('.hover-graph-guide');
       if(guide){const xx=(edges[j]+edges[j+1])/2;guide.setAttribute('x1',String(xx));guide.setAttribute('x2',String(xx));guide.setAttribute('visibility',i>=0?'visible':'hidden')}
      }
     }
     function chartEdges(svg){
      const n=state.availableHours.length,W=svg.viewBox.baseVal.width;
      const edges=(svg.getAttribute('data-column-edges')||'').split(',').map(Number);
      return edges.length===n+1&&edges.every(finite)?edges:Array.from({length:n+1},(_,i)=>W*i/Math.max(1,n));
     }
     function chartColumnIndex(area,clientX){
      const svg=area.querySelector('svg');if(!svg)return -1;
      const r=svg.getBoundingClientRect();if(r.width<=0)return -1;
      const edges=chartEdges(svg),xx=(clientX-r.left)*svg.viewBox.baseVal.width/r.width;
      const i=edges.findIndex((edge,j)=>j>0&&xx<edge);
      return i<0?edges.length-2:Math.max(0,i-1);
     }
     function columnAtPointer(e){
      const c=e.target.closest('[data-hour],[data-column-time]');if(c)return c.dataset.hour||c.dataset.columnTime;
      const area=e.target.closest('.chart-area');if(!area||!state.availableHours.length)return null;
      const i=chartColumnIndex(area,e.clientX);
      return state.availableHours[i]?.t||null;
     }
     $('details').addEventListener('pointermove',e=>{
      if(e.pointerType==='mouse'){applyHoveredColumn(columnAtPointer(e))}
     },{passive:true});
     $('details').addEventListener('pointerleave',()=>{applyHoveredColumn(null)},{passive:true});

     function fitDailyCards(){
      const sc=$('dailyScroll'),grid=sc.querySelector('.daily-grid');
      if(!grid||!state.days.length||!sc.clientWidth)return;
      const css=getComputedStyle(sc),gs=getComputedStyle(grid);
      const padLeft=parseFloat(css.paddingLeft)||0,padRight=parseFloat(css.paddingRight)||0;
      sc.style.scrollPaddingInlineStart=padLeft+'px';sc.style.scrollPaddingInlineEnd=padRight+'px';
      const width=sc.clientWidth-padLeft-padRight;
      const gap=parseFloat(gs.columnGap)||8;
      // Show as many complete readable cards as fit; the remaining dates
      // remain available through the existing horizontal navigation.
      const min=parseFloat(getComputedStyle(host).getPropertyValue('--reading-min-day'))||148;
      const visible=Math.min(state.days.length,Math.max(1,Math.floor((width+gap+.5)/(min+gap))));
      const cardWidth=Math.max(min,(width-(visible-1)*gap)/visible);
      const total=cardWidth*state.days.length+gap*(state.days.length-1);
      const changed=Math.abs((parseFloat(grid.style.width)||0)-total)>.2||!grid.style.gridTemplateColumns;
      if(changed){
       grid.style.width=total+'px';grid.style.minWidth=total+'px';
       grid.style.gridTemplateColumns='repeat('+state.days.length+',minmax(0,1fr))';
      }
      grid.dataset.visibleCards=visible;
      if(changed||!grid.classList.contains('daily-graph-ready'))renderDailyTemperatureGraph(grid);
     }
     function updateDailyScroll(){
      fitDailyCards();
      const el=$('dailyScroll'), more=el.scrollWidth>el.clientWidth+2;
      $('dailyArrows').hidden=!more;
      $('earlierDays').disabled=!more||el.scrollLeft<=1;
      $('laterDays').disabled=!more||el.scrollLeft+el.clientWidth>=el.scrollWidth-2;
      const hint=$('dailyHint');
      if(!more){hint.textContent='날짜를 선택하여 시간별 예보 확인';return}
      const r=el.getBoundingClientRect(),cards=[...el.querySelectorAll('[data-date]')];
      let visible=cards.filter(c=>{const q=c.getBoundingClientRect(),mid=(q.left+q.right)/2;return mid>=r.left&&mid<=r.left+el.clientWidth});
      if(!visible.length)visible=cards.filter(c=>{const q=c.getBoundingClientRect();return q.right>r.left&&q.left<r.left+el.clientWidth});
      const a=visible[0]?.dataset.date,b=visible.at(-1)?.dataset.date;
      const f=d=>niceDate(d)+' ('+weekday(d)+')';
      hint.textContent=a?'표시 날짜 '+f(a)+(b!==a?' ~ '+f(b):''):'날짜를 선택하여 시간별 예보 확인';
     }
     $('dailyScroll').addEventListener('scroll',updateDailyScroll,{passive:true});
     for(const [id,dir] of [['earlierDays',-1],['laterDays',1]])$(id).addEventListener('click',()=>{const el=$('dailyScroll');el.scrollBy({left:dir*el.clientWidth*.7,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'})});
     function updateScrollButtons(){
      const tl=$('timeline'),nav=$('timeNavigator');nav.hidden=!tl;
      if(!tl)return;
      $('backScroll').disabled=tl.scrollLeft<=1;
      $('forwardScroll').disabled=tl.scrollLeft+tl.clientWidth>=tl.scrollWidth-1;
      // Display only hours whose cell centers are visible; tolerate extremely narrow viewports.
      const rect=tl.getBoundingClientRect(),buttons=[...tl.querySelectorAll('[data-hour]')];
      let visible=buttons.filter(b=>{const r=b.getBoundingClientRect(),mid=(r.left+r.right)/2;return mid>=rect.left&&mid<=rect.left+tl.clientWidth});
      if(!visible.length)visible=buttons.filter(b=>{const r=b.getBoundingClientRect();return r.right>rect.left&&r.left<rect.left+tl.clientWidth});
      const first=visible[0]?.dataset.hour,last=visible.at(-1)?.dataset.hour;
      const hm=t=>t.slice(11,13)+'시',dt=t=>niceDate(dateOf(t))+' ('+weekday(dateOf(t))+')';
      const range=first?(first===last?dt(first)+' '+hm(first):dateOf(first)===dateOf(last)?dt(first)+' '+hm(first)+' ~ '+hm(last):dt(first)+' '+hm(first)+' ~ '+dt(last)+' '+hm(last)):'—';
      if($('visibleRange').textContent!==range)$('visibleRange').textContent=range;
     }
     function scrollToHour(t,smooth=true){const tl=$('timeline'),b=[...$('details').querySelectorAll('[data-hour]')].find(x=>x.dataset.hour===t);if(!tl||!b)return;tl.scrollTo({left:tl.scrollLeft+b.getBoundingClientRect().left-tl.getBoundingClientRect().left-(smooth?tl.clientWidth/3:0),behavior:smooth&&!matchMedia('(prefers-reduced-motion: reduce)').matches?'smooth':'auto'})}
     $('daily').addEventListener('click',e=>{const b=e.target.closest('button[data-date]');if(b)selectDate(b.dataset.date)});
     $('daily').addEventListener('keydown',e=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;const i=state.days.indexOf(state.date);if(i<0)return;e.preventDefault();const j=e.key==='Home'?0:e.key==='End'?state.days.length-1:Math.max(0,Math.min(state.days.length-1,i+(e.key==='ArrowRight'?1:-1)));selectDate(state.days[j]);$('daily').querySelector('[data-date="'+state.days[j]+'"]').focus({preventScroll:true})});
     $('details').addEventListener('click',e=>{
      const b=e.target.closest('[data-hour],[data-column-time]');
      if(b){selectedHour(state.availableHours.find(h=>h.t===(b.dataset.hour||b.dataset.columnTime)));return}
      const area=e.target.closest('.chart-area');
      if(area&&state.availableHours.length){const i=chartColumnIndex(area,e.clientX);if(i>=0)selectedHour(state.availableHours[i])}
     });
     $('details').addEventListener('keydown',e=>{if(!e.target.matches('[data-hour]')||!['ArrowLeft','ArrowRight'].includes(e.key))return;e.preventDefault();const i=state.availableHours.findIndex(h=>h.t===e.target.dataset.hour),h=state.availableHours[i+(e.key==='ArrowRight'?1:-1)];if(h){selectedHour(h);$('details').querySelector('[data-hour="'+h.t+'"]').focus()}});
     root.querySelectorAll('[data-step],[data-span],[data-view]').forEach(b=>b.addEventListener('click',()=>{if(b.dataset.step){state.step=Number(b.dataset.step)}else if(b.dataset.span){state.span=Number(b.dataset.span)}else state.view=b.dataset.view;renderDetails({reset:false});if(b.dataset.step&&state.inspected)scrollToHour(state.inspected,false)}));
     $('prev').addEventListener('click',()=>selectDate(state.days[state.days.indexOf(state.date)-1]));
     $('next').addEventListener('click',()=>selectDate(state.days[state.days.indexOf(state.date)+1]));
     $('today').addEventListener('click',()=>selectDate(state.days[0]));
     $('nowScroll').addEventListener('click',()=>{const n=nowLocal(),h=state.availableHours.filter(h=>dateOf(h.t)===todayLocal()&&h.hour<=Number(n.slice(11,13))).at(-1);if(h){selectedHour(h);scrollToHour(h.t)}});
     for(const [id,dir] of [['backScroll',-1],['forwardScroll',1]])$(id).addEventListener('click',()=>{const tl=$('timeline');if(tl)tl.scrollBy({left:dir*tl.clientWidth*.85,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'})});
     $('help').addEventListener('click',()=>$('guide').showModal());$('closeGuide').addEventListener('click',()=>$('guide').close());$('guide').addEventListener('click',e=>{if(e.target===$('guide')){const r=$('guide').getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)$('guide').close()}});
     $('iconLegend').innerHTML=[[0,true],[0,false],[2,true],[3,true],[45,true],[63,true],[73,true],[81,true],[95,true]].map(([c,d])=>'<div>'+icon(c,d)+'<span>'+(!d?'맑음(밤)':wxName(c))+'</span></div>').join('');
     $('retry').addEventListener('click',load);
     function fitTimelineColumns(){
      const tl=$('timeline'),grid=tl?.querySelector('.grid');
      if(!grid||tl.clientWidth<=0||!state.availableHours.length)return;
      // Keep a whole number of time columns on screen. Width never falls below
      // the readable baseline, except on extremely narrow screens where two
      // columns may fit at 104px each.
      const width=tl.clientWidth,min=parseFloat(getComputedStyle(host).getPropertyValue('--col'))||112;
      const count=Math.min(state.availableHours.length,Math.max(1,Math.floor(width/(width<260?104:min))));
      const col=Math.max(width<260?104:min,width/count);
      grid.style.setProperty('--visible-timeline',width+'px');
      if(Math.abs((parseFloat(grid.style.getPropertyValue('--col'))||0)-col)>.01){
       grid.style.setProperty('--col',col+'px');
      }
     }
     // Read actual fractional CSS-grid positions rather than dividing a rounded width.
     // This also captures the browser's used border widths at the current zoom.
     function measureTimeline(grid,origin=grid){
      if(!grid)return null;
      const cells=[...grid.querySelectorAll('.time-cell')];
      if(cells.length!==state.availableHours.length||!cells.length)return null;
      const r=origin.getBoundingClientRect();if(r.width<=0)return null;
      const rects=cells.map(c=>c.getBoundingClientRect());
      const edges=[rects[0].left-r.left,...rects.map(q=>q.right-r.left)];
      if(edges.some((edge,i)=>!finite(edge)||(i>0&&edge<=edges[i-1])))return null;
      return {edges,ruleWidths:cells.map(c=>parseFloat(getComputedStyle(c).borderRightWidth))};
     }
     function resizeChart(){
      fitTimelineColumns();
      const area=root.querySelector('.chart-area');
      if(!area||!state.availableHours.length)return;
      const svg=area.querySelector('svg'),r=(svg||area).getBoundingClientRect();
      if(r.width<=0||r.height<=0)return;
      const measured=measureTimeline(area.closest('.grid'),svg||area);
      area.innerHTML=chart(state.availableHours,r.width,r.height,measured);
      updateTemperatureAxis(state.availableHours,Math.max(160,r.height));
     }
     function revealSelectionOnResize(){
      const ds=$('dailyScroll'),d=[...$('daily').querySelectorAll('[data-date]')].find(b=>b.dataset.date===state.date);
      if(d){const pr=ds.getBoundingClientRect(),r=d.getBoundingClientRect();if(r.left<pr.left||r.right>pr.right)ds.scrollLeft+=r.left-pr.left-(pr.width-r.width)/2}
      const tl=$('timeline'),h=[...$('details').querySelectorAll('[data-hour]')].find(b=>b.dataset.hour===state.inspected);
      if(tl&&h){const tr=tl.getBoundingClientRect(),hr=h.getBoundingClientRect();if(hr.left<tr.left||hr.right>tr.right)scrollToHour(state.inspected,false)}
     }
     const scheduleForecastResize = scheduleLayoutUpdate(() => {
      resizeChart();
      updateDailyScroll();
      revealSelectionOnResize();
      updateScrollButtons();
      scheduleReadingBar();
     });
     window.addEventListener('resize', scheduleForecastResize);
     // A font/layout change can shift a chart band even if the viewport width is unchanged.
     if(typeof ResizeObserver==='function'){
      const scheduleDailyGraph = scheduleLayoutUpdate(() => renderDailyTemperatureGraph());
      const dailyLayoutObserver=new ResizeObserver(scheduleDailyGraph);
      dailyLayoutObserver.observe($('daily'));
     }
     // Keep current-time reference labels accurate while the tab remains open.
     let lastMarkedHour=nowLocal().slice(0,13);
     function updateCurrentMarkers(){
      const now=nowLocal().slice(0,13);
      if(now===lastMarkedHour)return;
      lastMarkedHour=now;
      const sample=currentSample(state.availableHours);
      for(const [selector,timeKey,curClass,refClass] of [['#details [data-hour]','hour','current-time','current-reference'],['#readingGrid [data-reading-time]','readingTime','reading-current','reading-reference']]){
       root.querySelectorAll(selector).forEach(b=>{
        const t=b.dataset[timeKey],cur=t.slice(0,13)===now,ref=!cur&&sample?.t===t,h=state.availableHours.find(h=>h.t===t);
        b.classList.toggle(curClass,cur);b.classList.toggle(refClass,ref);if(cur)b.setAttribute('aria-current','time');else b.removeAttribute('aria-current');
        if(timeKey==='hour')b.classList.toggle('now',cur);
        if(h)b.title=hourTooltip(h)+(ref?'\n현재 시각에 앞서 있는 가장 가까운 예보 기준 시각입니다.':'');
       });
      }
      $('details').querySelectorAll('[data-column-time]').forEach(c=>c.classList.toggle('now',c.dataset.columnTime.slice(0,13)===now));
      resizeChart();updateControls();updateScrollButtons();
     }
     // Refresh automatically while the document is being viewed, without making requests when hidden.
     function tick(){
      if(document.hidden)return;
      updateCurrentMarkers();
      const now=Date.now();
      // 시스템 시각이 뒤로 이동하면 미래 시각의 요청/캐시를 만료된 것으로 처리합니다.
      const retryDue=!lastAttempt||now<lastAttempt||now-lastAttempt>=5*60*1000;
      const refreshDue=!state.fetchedAt||now<state.fetchedAt||now-state.fetchedAt>=30*60*1000||state.days[0]!==todayLocal();
      if(!pending&&retryDue&&refreshDue)void load();
     }
     let timer=null;
     function startTimer(){if(timer===null)timer=setInterval(tick,60*1000)}
     function stopTimer(){if(timer!==null)clearInterval(timer);timer=null}
     document.addEventListener('visibilitychange',()=>{if(document.hidden)stopTimer();else{tick();startTimer()}});
     window.addEventListener('pagehide',stopTimer);
     window.addEventListener('pageshow',()=>{if(!document.hidden){tick();startTimer()}});
     window.addEventListener('online',()=>{if(!document.hidden)void load()});
     // The main app initially hides its container while loading. Measure once it becomes visible.
     if(typeof ResizeObserver==='function'){
      let lastWidth=0;
      new ResizeObserver(([entry])=>{
       const width=entry.contentRect.width;
       if(width>0&&Math.abs(width-lastWidth)>.1){
        lastWidth=width;
        scheduleForecastResize();
       }else if(width===0)lastWidth=0;
      }).observe(host);
     }
     updateControls();void load();if(!document.hidden)startTimer();
     return {refresh:load,setTheme:theme=>{host.dataset.theme=theme;resizeChart();renderDailyTemperatureGraph()}};
    }

    async function refreshAllWeather() {
        if (globalRefreshPending) return;
        globalRefreshPending = true;
        const button = document.getElementById('weatherRefreshAll');
        const label = document.getElementById('weatherRefreshLabel');
        const status = document.getElementById('weatherRefreshStatus');
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
        label.textContent = '갱신 중…';
        status.textContent = '모든 날씨 정보를 새로고침하고 있습니다.';
        try {
            await Promise.allSettled([
                refreshWeatherIfNeeded(true, true),
                detailedForecast?.refresh(),
                comparisonRefresh?.(),
                monthlyWeather?.refresh()
            ]);
        } finally {
            globalRefreshPending = false;
            button.disabled = false;
            button.setAttribute('aria-busy', 'false');
            label.textContent = '새로고침';
            status.textContent = '전체 갱신 요청이 끝났습니다. 각 날씨 섹션의 갱신 상태를 확인해 주세요.';
        }
    }

    // --- EVENT LISTENERS & INITIALIZATION ---
    function setupEventListeners() {
        document.getElementById('weatherRefreshAll').addEventListener('click', refreshAllWeather);
        bindWeatherPeriodTabs(document.getElementById('outfitTabs'), document.getElementById('outfitClosetPanel'), period => {
            outfitPeriod = period;
            renderSelectedOutfit();
        });
        DOM.closeModalButton.onclick = () => DOM.hourlyModal.classList.remove(CONFIG.MODAL_ACTIVE_CLASS);
        window.onclick = event => { if (event.target === DOM.hourlyModal) DOM.hourlyModal.classList.remove(CONFIG.MODAL_ACTIVE_CLASS); };
        window.addEventListener('resize', () => { setupWeatherEffectsCanvas(); if (_appState.weatherEffect.currentEffectType) { startWeatherEffect(_appState.weatherEffect.currentEffectType); } });
        window.addEventListener('message', (event) => { if (event.origin !== window.location.origin || event.source !== window.parent) { console.warn('Blocked a message from an untrusted source:', event.origin); return; } if (event.data && event.data.type === 'setTheme') { applyTheme(event.data.theme === 'dark' ? 'dark' : 'light'); } });
        DOM.forecastContainer.addEventListener('click', event => { const card = getClosestElement(event.target, '.weather-card'); if (card?.dataset.dateStr && card.dataset.dayName && card.dataset.monthDay) { renderHourlyDataInModal(card.dataset.dateStr, card.dataset.dayName, card.dataset.monthDay); } });
        let refreshTimer = null;
        const stopRefreshTimer = () => {
            if (refreshTimer !== null) clearInterval(refreshTimer);
            refreshTimer = null;
        };
        const startRefreshTimer = () => {
            if (!document.hidden && refreshTimer === null) {
                refreshTimer = setInterval(() => {
                    if (!document.hidden) void refreshWeatherIfNeeded();
                }, 60000);
            }
        };
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) stopRefreshTimer();
            else {
                if (!globalRefreshPending) monthlyWeather?.sync();
                void refreshWeatherIfNeeded();
                startRefreshTimer();
            }
        });
        window.addEventListener('pagehide', stopRefreshTimer);
        window.addEventListener('pageshow', () => {
            if (!document.hidden) {
                startRefreshTimer();
                void refreshWeatherIfNeeded();
            }
        });
        startRefreshTimer();
    }

    function initialize() {
        let activeTheme = THEME;
        if (window.parent === window && !urlParams.has('theme')) {
            const scheme = matchMedia('(prefers-color-scheme: dark)');
            const preference = () => {
                try {
                    const saved = localStorage.getItem('theme');
                    if (saved === 'dark' || saved === 'light') return saved;
                } catch { /* Follow the system setting if storage is unavailable. */ }
                return null;
            };
            activeTheme = preference() ?? (scheme.matches ? 'dark' : 'light');
            scheme.addEventListener('change', event => {
                if (!preference()) applyTheme(event.matches ? 'dark' : 'light');
            });
        }
        applyTheme(activeTheme);
        document.body.classList.add('theme-applied');
        setupWeatherEffectsCanvas();
        setupEventListeners();
        void refreshWeatherIfNeeded(true);
        initializeWeatherComparison();
        detailedForecast = initializeDetailedForecast();
    }

    const monthlyWeather = createMonthlyWeather();
    initialize();

})();
