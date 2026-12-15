// Initial configuration
const linesConfig = window.linesConfig || [];
const routeTracks = window.routeTracks || {};
const staticStops = window.staticStops || [];
// ponytail: log solo in sviluppo (localhost), silenzio in produzione
const DEBUG = typeof location !== 'undefined' && (location.hostname === 'localhost' || location.hostname === '127.0.0.1');

// Configuration constants
const CONFIG = {
  REFRESH: {
    // Cadenze di refresh. Più sono basse, più la mappa è "fresca" ma più richieste
    // si fanno all'API: l'API TPL FVG applica un rate-limit per IP e dopo qualche
    // minuto di polling troppo aggressivo BLOCCA il client (le mrcruns iniziano a
    // fallire e le vetture si "congelano" sull'ultima posizione in cache). Questi
    // valori tengono il volume sostenibile anche su sessioni lunghe.
    // Il GPS di mrcruns cambia in blocco per tutte le vetture ogni ~22 s: una
    // sonda leggera (probeTick) guarda una fermata spia e il giro completo parte
    // solo quando le posizioni cambiano. NORMAL_MS/MANY_LINES_MS valgono senza
    // una spia utile, dopo un errore o per recuperare una vettura sparita.
    PROBE_MS: 3000,
    FOLLOWING_MS: 2500,       // vettura seguita (endpoint Runs), ciclo a parte
    PROBE_TIMEOUT_MS: 8000,
    BATCH_SETTLE_MS: 800,     // attesa perché il blocco nuovo arrivi ovunque
    FULL_MAX_MS: 22000,       // un blocco GPS: giro completo anche con la spia ferma
    MAX_CONTINUATIONS: 3,     // giri tagliati dal timeout: riprese immediate
    NORMAL_MS: 4000,      // panoramica (caso tipico, sessione lunga): conservativo
    MANY_LINES_MS: 7000,  // molte linee: ancora più diluito
    MANY_LINES_THRESHOLD: 10,
    TRACK_REFRESH_INTERVAL: 50  // tracciati ~statici: rinfresco molto raro
  },
  SAMPLING: {
    // Tetto pratico di fetch/ciclo: il budget viene diviso fra le linee attive,
    // così a più linee corrispondono meno fermate per linea (i capolinea sono
    // comunque sempre interrogati a parte). MAX limita la densità quando le linee
    // sono poche; MIN evita di degradare troppo con molte linee.
    // ⚠️ Il budget è il principale regolatore del COMPROMESSO precisione/rate-limit:
    // fermate/ciclo ÷ periodo = richieste/secondo verso l'API. Con FETCH_BUDGET=80
    // e NORMAL_MS=4000 il volume sostenuto resta ~15 req/s (gestibile su sessioni
    // lunghe). Alzarlo dà copertura spaziale leggermente migliore ma rischia il
    // blocco IP dopo qualche minuto (vetture congelate). Non superare ~100 senza
    // allungare anche gli intervalli in CONFIG.REFRESH.
    FETCH_BUDGET: 80,
    MIN_STOPS_PER_LINE: 8,
    MAX_STOPS_PER_LINE: 40
  },
  CACHE: {
    // Meno di un blocco GPS; un blocco nuovo fa scadere le voci prima
    // (expireStopCache).
    STOP_RUNS_TTL_MS: 20000
  },
  RUNS: {
    // Endpoint Runs: stesso GPS di mrcruns ma ogni ~10 s e ~5 s prima. Non dà
    // la matricola e numera le corse in altro modo: la
    // vettura si riconosce da fermata + linea + direzione + orario. Elenca le
    // corse per orario PROGRAMMATO: una vettura in ritardo manca dalle fermate
    // dove sarebbe già dovuta passare (vedi getRunsQuery).
    FIX_EVERY_S: 10,
    MAX_JUMP_M: 600,
    HOLD_MS: 20000,           // per quanto un fix Runs prevale su mrcruns
    HOLD_BEHIND_MS: 60000,    // ... se mrcruns è ancora più indietro sul percorso
    FLEET_TICK_MS: 500,
    FLEET_EVERY_MS: 6000,     // ogni vettura, al massimo così spesso
    FLEET_PARALLEL: 3
  },
  LAYOVER: {
    NEAR_END_M: 400,          // sparita entro questa distanza dalla fine = arrivata
    START_RADIUS_M: 300,      // fermate di partenza attorno al capolinea
    MAX_MS: 15 * 60000,       // sosta con partenza nota
    UNKNOWN_MS: 5 * 60000,    // sosta senza partenza nota
    LATE_MS: 3 * 60000        // oltre l'orario di partenza non è più in sosta
  },
  ONBOARD: {
    KEY: 'busmago:onboard:v1',
    EXPIRES_MS: 3 * 3600000,
    STALE_MS: 60000,          // posizione vecchia: la barra lo dice
    LOST_MS: 4 * 60000
  },
  FROZEN: {
    // TPL FVG smette di aggiornare il GPS di una corsa 1-2 minuti dopo la sua
    // fine PROGRAMMATA, anche se la vettura è in ritardo e ancora per strada:
    // resta elencata, con i minuti che scendono, sempre nello stesso punto
    // (misurato il 2026-12-15, 4 vetture su 4; BusOne ripete lo stesso punto).
    AFTER_MS: 60000,          // posizione immobile a corsa scaduta = bloccata
    END_GRACE_MIN: 3,         // mai vista muoversi: oltre questo è già bloccata
    // A bordo il telefono è sulla vettura: il suo GPS la sostituisce.
    PHONE_AFTER_MS: 45000,
    PHONE_EVERY_MS: 7000,
    PHONE_ACCURACY_M: 35,
    PHONE_AHEAD_M: 2500,
    PHONE_NEAR_M: 80,         // telefono accanto alla vettura: è a bordo
    PHONE_MIN_MPS: 4          // ... o corre lungo il percorso (a piedi no)
  },
  RATE: {
    // Tetto di richieste/secondo verso l'API realtime (mrcruns). Il rate-limiter
    // (_rateSlot) SPALMA le richieste di ogni ciclo a questa cadenza invece di
    // spararle tutte insieme con Promise.all: elimina il "burst" istantaneo che,
    // soprattutto alla RIAPERTURA dell'app (cache svuotata → ciclo tutto-rete),
    // faceva scattare il rate-limit per-IP del TPL FVG (mrcruns falliscono →
    // vetture congelate). Vincolo: tenerlo ≥ carico di picco offerto
    // (~fermate_per_ciclo ÷ intervallo_minimo) per non accumulare backlog, e ben
    // SOTTO la soglia reale dell'API. Tarare con lo script api-rate-probe.py.
    MAX_RPS: 36,
    // Throughput REALE misurato via Chrome DevTools Protocol (non è l'API a
    // rallentare: il server risponde in ~200-350ms costanti anche sotto carico).
    // Il vero collo di bottiglia è il browser stesso: l'host TPL FVG parla solo
    // HTTP/1.1 (niente HTTP/2, verificato via ALPN), e ogni browser apre al
    // massimo 6 connessioni PARALLELE per host in HTTP/1.1 — oltre, le richieste
    // si accodano internamente prima ancora di partire sulla rete. ACHIEVABLE_RPS
    // = 6 connessioni ÷ ~350ms/richiesta, con SAFETY_MARGIN di scarto. Usato per
    // dimensionare il campionamento (CONFIG.SAMPLING) così ogni ciclo resta
    // dentro quello che il browser può davvero smaltire, invece di sperare che
    // MAX_RPS basti (non serve: il collo di bottiglia è a monte del rate-limiter).
    ACHIEVABLE_RPS: 17,
    // Richieste mrcruns insieme: una delle 6 connessioni resta libera per Runs,
    // che altrimenti aspetterebbe la fine del giro completo.
    MAX_PARALLEL: 5,
    SAFETY_MARGIN: 0.8
  },
  ANIM: {
    // Fra un fix GPS e l'altro la vettura prosegue lungo il percorso della sua
    // corsa, fermandosi alle fermate. Valori tarati su 12 minuti di posizioni
    // vere (20 vetture) e verificati su una registrazione separata.
    CRUISE_MPS: 5,           // andatura tipica fra due fermate, soste escluse
    DWELL_S: 12,             // sosta prevista a ogni fermata
    AT_STOP_M: 15,           // entro questa distanza il fix è "in fermata"
    LEAD_S: 9,               // mrcruns mostra dov'era la vettura ~9 s prima di Runs
    HORIZON_S: 28,           // oltre questa età del fix non si avanza più
    RUNS_HORIZON_S: 12,
    CATCH_UP_S: 2.5,         // tempo per recuperare lo scarto dalla previsione
    ACCEL_MPS2: 2,
    BRAKE_MPS2: 3,
    CATCH_UP_MPS: 22,        // velocità massima del marker mentre recupera
    MAX_SPEED_MPS: 17,       // ~60 km/h: clamp superiore plausibile in città
    MIN_DT_S: 15,            // due fix visti più vicini: ritardo del dato, non velocità
    RUNS_MIN_DT_S: 7,
    MIN_SPEED_MPS: 0.5,      // sotto: bus considerato fermo
    OFF_ROUTE_M: 35,         // proiezione più lontana = fuori percorso (deviazione)
    SNAP_M: 300,             // gap enorme = corsa/anello nuovo: snap secco
    GAP_MS: 30000,           // senza dati più a lungo (app in background): snap secco
    STOPPED_AFTER_MS: 45000, // nessun fix mosso → velocità 0
    RUNS_STOPPED_AFTER_MS: 25000,
    TURN_S: 0.4,             // tempo di risposta della rotazione
    GLIDE_S: 0.5,            // smaltimento dello scarto dopo una correzione grande
    CAMERA_S: 0.35,          // tempo di risposta della mappa che segue
    MIN_DRAW_PX: 0.1         // spostamenti più piccoli non si ridisegnano
  },
  UI: {
    TOAST_DURATION_MS: 3000,
    SMALL_ICON_THRESHOLD: 10,
    BUS_ICON_SCALE_MAX: 0.92,
    DIRECTIONS_EMPTY_AFTER_MS: 30000,
  },
  MAP: {
    DEFAULT_CENTER: [45.653, 13.776],
    DEFAULT_ZOOM: 14,
    FOLLOW_ZOOM: 15
  },
  STOPS: {
    // stops.js contiene già le sole fermate usate dall'app. Il GeoJSON pubblico
    // TPL FVG e la copia in localStorage restano un fallback per pacchetti
    // statici incompleti o temporaneamente non disponibili.
    GEOJSON_URL: 'https://tplfvg.it/services/geojson/points/?lang=it',
    LS_KEY: 'busmago:stopsIndex:v1',
    TTL_MS: 7 * 24 * 3600 * 1000, // l'elenco fermate cambia di rado
    MIN_ZOOM: 16,                 // sotto questo zoom: niente marker fermata
    MAX_MARKERS: 300,             // tetto di sicurezza nel viewport
    SEARCH_MAX_RESULTS: 8
  },
  BUSONE: {
    // Feed GTFS-RT di BusOne: UNA richiesta per tutte le vetture. Dato più
    // vecchio (1-2 minuti) e parziale rispetto all'API TPL FVG, quindi serve
    // solo da indizio: dice dove interrogare l'API e copre i momenti in cui
    // questa non risponde. Mai mostrato come dato esatto.
    URL: 'https://proxy.busone.app/TPLFVG/gtfs-rt/vehicle-positions.json',
    CLIENT: 'Bus-Mago; https://github.com/BusMago/Bus-Mago',
    USE: 'personal',
    POLL_MS: 30000,
    MAX_AGE_MS: 180000,      // posizione più vecchia: scartata
    NEWER_BY_MS: 90000,      // usata solo se supera di tanto l'ultimo dato TPL
    STOPS_AHEAD: 5           // misurato: in ~60s il bus supera 3 fermate
  },
  STATIC_TRANSIT: {
    URL: './trips.json',
    TIME_TOLERANCE_MIN: 2,
    MAX_AGE_MS: 45 * 24 * 3600 * 1000
  }
};

const normalizeKey = (value) => String(value || '').trim().toUpperCase();

// Testo per il matching di ricerca: minuscole e senza accenti, così
// "universita" trova "Università degli Studi".
const normalizeSearchText = (value) => String(value || '')
  .normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

// directions can be a legacy array of names OR an object keyed by API
// direction. Values may be a single name or a list of terminals per direction
// (e.g. { "A": ["PIAZZA OBERDAN", "PIAZZA TOMMASEO"], "R": ["VILLA CARSIA"] }).
// Normalize to a flat list of destination names.
const directionsList = (d) => {
  if (Array.isArray(d)) return d.flat(Infinity).filter(Boolean);
  if (d && typeof d === 'object') return Object.values(d).flat(Infinity).filter(Boolean);
  return [];
};

// Icone dei tasti del tabellone: un solo sistema SVG in currentColor, tratto
// squadrato (niente glifi Unicode ★ × ▴ › come icone).
const svgIcon = (d, size = 16, fill = false) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" ${fill ? 'fill="currentColor"' : 'fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="square" stroke-linejoin="miter"'} aria-hidden="true"><path d="${d}"/></svg>`;
const STAR_D = 'M12 2.8l2.8 5.9 6.4.8-4.7 4.4 1.2 6.4L12 17.1l-5.7 3.2 1.2-6.4-4.7-4.4 6.4-.8z';
const UI_ICONS = {
  starOn:  svgIcon(STAR_D, 16, true),
  starOff: svgIcon(STAR_D, 16),
  close:   svgIcon('M6 6l12 12M18 6L6 18'),
  up:      svgIcon('M6 15l6-6 6 6'),
  down:    svgIcon('M6 9l6 6 6-6'),
  right:   svgIcon('M9 6l6 6-6 6', 18),
  back:    svgIcon('M20 12H5M11 6l-6 6 6 6'),
  check:   svgIcon('M5 12.5l4.5 4.5L19 7.5'),
  hint:    svgIcon('M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9V16h7v-2.1A6 6 0 0 0 12 3z'),
  warn:    svgIcon('M12 3l10 18H2zM12 10v5M12 18v.01'),
  bell:    svgIcon('M6 17V10a6 6 0 0 1 12 0v7M3.5 17h17M10.5 20.5h3'),
  route:   svgIcon('M7 4v16M17 4v16M4.5 8h5M4.5 15h5M14.5 11h5'),
  external:svgIcon('M14 4h6v6M20 4l-9 9M18 14v6H4V6h6', 13)
};

const BUS_PALETTE = [
  "#b80000",
  "#0086b3",
  "#b8002e",
  "#008f8f",
  "#b30059",
  "#008f00",
  "#7800f0",
  "#478f00",
  "#9500c7",
  "#8f8f00",
  "#0059b3",
  "#8f4700",
  "#008f6b",
  "#a300a3",
  "#008f47",
  "#8f6b00"
];

const LEGEND_GROUPS = {
  UNI: {
    '17': ['SAN CILINO'],
    '17/': ['SAN CILINO'],
    '4': ['VILLA CARSIA'],
    '3': ['CONCONELLO'],
    '51': ['VILLA CARSIA', 'GROZZANA', 'AREA DI RICERCA', 'VIA KETTE 10 (BASOVIZZA)', 'PIAZZA OBERDAN']
  },
  FS: {
    '17/': ['STAZIONE FERROVIARIA'],
    '17': ['VIA DI CAMPO MARZIO'],
    '4': ['PIAZZA OBERDAN', 'PIAZZA TOMMASEO'],
    '51': ['STAZIONE FERROVIARIA'],
    '3': ['STAZIONE FERROVIARIA']
  },
  BARCOLA: {
    '6': [],
    '19': [],
    '20': [],
    '36': []
  }
};

class BusMagoApp {
  constructor() {
    this.state = {
      busMarkers: {}, // key -> L.marker
      vehicleState: {}, // key -> { lat, lon, heading, lastEnrichedBus }
      selectedVehicleKey: null,
      lineVisibility: {},
      lastEnrichedBuses: [],
      routeLayers: {}, // key -> L.polyline
      routeEndpointMarkers: {}, // key -> array of markers
      lastRaces: {},
      trackRefreshCounters: {},
      trackFetchControllers: {},
      trackTriedRaces: {},
      visibleTrackKeys: new Set(),
      userHasInteracted: false,
      isFollowing: false,
      suppressMenuAutoClose: false,
      map: null,
      stopCache: {
        entries: {},
        inFlight: {}
      },
      // Sequenza reale delle fermate per corsa, caricata solo quando una
      // vettura viene selezionata. Una richiesta per race, poi cache di sessione.
      timetables: {
        entries: {},
        inFlight: {},
        controllers: {}
      },
      staticTransit: {
        data: null,
        loading: null,
        failed: false,
        shapeCache: new Map()
      },
      lastInfoSignature: null,
      favorites: {
        key: 'busmago:favorites:v2',
        set: new Set(),
        snapshot: null
      },
      // Fermate preferite: stessa persistenza delle linee (localStorage),
      // ma insieme separato di codici fermata.
      stopFavorites: {
        key: 'busmago:stopFavorites:v1',
        set: new Set()
      },
      theme: {
        key: 'busmago:theme:v1',
        mode: 'dark'
      },
      skin: {
        key: 'busmago:skin:v1',
        mode: 'classic' // 'classic' (look storico/main, default) | 'modern' (Google 2026 glossy)
      },
      legend: {
        filterText: '',
        viewMode: 'grid',
        viewKey: 'busmago:legendView:v1',
        groupKeys: new Set(),
        groupKeysStorageKey: 'busmago:legendGroupKeys:v1'
      },
      directions: {
        knownByLine: {},
        filterByLine: {},
        defaultFilterByLine: {},
        overrideModeByLine: {},
        expandedLineCode: null,
        waitStartedAtByLine: {},
        lastKnownSignature: ''
      },
      departures: {
        collapsed: false,
        storageKey: 'busmago:departuresCollapsed:v1'
      },
      infoPanel: {
        selectedBus: null,
        selectedTrack: null,
        finishedTrip: false,
        selectedInfoLine: null,
        collapsed: false,
        collapsedStorageKey: 'busmago:vehicleCollapsed:v1'
      },
      // Fermata selezionata sulla mappa (pannello arrivi). Mutuamente
      // esclusiva con la selezione vettura: il pannello .info è unico.
      stopPanel: {
        code: null,
        name: null
      },
      lastStopDataMap: null,
      userLocation: null, // {lat, lon, accuracy} dall'ultimo watchPosition
      legendPaletteIndexByCode: {},
      persisted: {
        activeLinesKey: 'busmago:activeLines:v2'
      },
      updateStatus: {
        lastSuccessAt: 0,
        lastErrorAt: 0,
        lastErrorMessage: '',
        lastSelectedMoveAt: 0
      },
      connection: {
        consecutiveErrors: 0
      },
      uiTimers: {
        infoAgeInterval: null,
        refreshTimeout: null,
        directionsStatusTimeout: null
      },
      refreshControl: {
        inFlight: false,
        requestSeq: 0,
        abortController: null
      },
      isHardRefreshing: false,
      wakeLock: null,
      justResumedFromBackground: false, // Flag to force fresh data on first refresh after resume
      // Dead reckoning: stato dell'animatore che fa avanzare i bus lungo il
      // percorso fra un fix GPS reale e l'altro. byKey: vedi feedAnimatorFix.
      anim: { rafId: null, lastStepTs: 0, byKey: {} }
    };

    // DOM Elements
    this.infoDiv = document.querySelector('.info');
    this.legendDiv = document.getElementById('legend');
    this.toastDiv = null;

    // Cache geometria tracciati (trackKey -> {pts, cum, total}), vedi getTrackGeometry.
    this._trackGeom = new Map();
    this._decodedRouteTracks = new Map();

    // BusOne: vettura -> indizio (vedi parseBusOneFeed) e ultimo istante in
    // cui l'API TPL ha visto ogni vettura (per decidere quale dato è più nuovo).
    this._busone = { hints: new Map(), lastTryAt: 0, loading: null };
    this._tplSeenAt = {};
    this._tripProgress = new Map();   // tripKey -> { geom, stopS }
    this._prevLineVehicles = new Map();
    this._recoverLines = new Set();
    this._cycleNo = 0;
    this._conn = { active: 0, waiting: [] };
    this._fastBusy = false;
    this._heartbeat = null;           // { code, positions } fermata spia
    this._batchAt = 0;                // risposte più vecchie = blocco GPS precedente
    this._sweepAt = 0;
    this._continuations = 0;
    this._fullPending = false;        // giro completo già richiesto
    this._tplMoves = new Map();       // vettura -> ultimo spostamento visto su TPL { race, coords, at, moved }
    this._phone = null;               // GPS del telefono a bordo { race, s, at, locked, usedAt }
    this._fastFixes = new Map();      // vettura -> ultimo fix Runs { race, coords, at }
    this._runsAskedAt = new Map();    // vettura -> ultima richiesta Runs
    this._fleetActive = 0;
    this._testStop = null;            // fermata da provare con l'API in errore
    this._fleetReady = false;         // true dopo un giro completo non tagliato
    this._zoomAnimating = false;
    this._moveEndAt = 0;
    this._tripPos = new Map();        // vettura -> { tripKey, s }
    this._onboard = null;             // viaggio in corso ("Sono a bordo")
    this._sheet = null;               // finestra aperta: { render, onPick, html }

    // Indice fermate (da ensureStopsIndex) e marker fermata correnti sulla mappa.
    this.stopsIndex = { byCode: new Map(), list: [], loading: null };
    this.stopsLayer = null;
    this._stopMarkersByCode = new Map();
    this._reducedMotion = !!(typeof window !== 'undefined' && window.matchMedia
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    // Bindings
    this.refreshData = this.refreshData.bind(this);
    this.hardRefreshData = this.hardRefreshData.bind(this);
    this._busAnimStep = this._busAnimStep.bind(this);
  }

  // Feedback aptico (solo dispositivi che supportano l'API Vibration, di fatto
  // mobile Android/Chrome; iOS Safari la ignora silenziosamente). Avvolto in
  // try/catch perché alcuni browser la espongono ma la bloccano senza gesto utente.
  hapticFeedback(pattern) {
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(pattern);
      }
    } catch {}
  }

  // Vocabolario aptico semantico: pochi pattern riconoscibili e coerenti su tutta
  // l'app, così ogni tipo di interazione "si sente" diverso (più intuitivo di una
  // vibrazione unica). Tutti passano da hapticFeedback (no-op dove non supportato).
  //   tap     → tocco leggero per i bottoni-icona dei controlli mappa
  //   toggle  → accensione/spegnimento di una linea o di un preferito
  //   select  → selezione "importante" (es. bus seguito), più netta
  //   success → conferma di un'azione di gruppo (seleziona/azzera tutto, gruppi)
  hapticTap()     { this.hapticFeedback(10); }
  hapticToggle()  { this.hapticFeedback(18); }
  hapticSelect()  { this.hapticFeedback(30); }
  hapticSuccess() { this.hapticFeedback([14, 40, 22]); }

  escapeHtmlAttribute(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  getLegendLineColor(code) {
    const rawCode = String(code ?? '');
    // Memoizzato: chiamata decine di volte per ciclo nei loop dei marker, ma
    // la palette cambia solo in initVisibility (che svuota la cache).
    if (!this._lineColorCache) this._lineColorCache = new Map();
    const hit = this._lineColorCache.get(rawCode);
    if (hit) return hit;
    const colorRotation = { '51': '56', '56': '58', '58': '51', '4': '9', '9': '4' };
    const sourceCode = colorRotation[rawCode] ?? rawCode;
    const idx = this.state.legendPaletteIndexByCode[sourceCode] ?? 0;
    const palette = BUS_PALETTE;
    if (!Array.isArray(palette) || palette.length === 0) return '#0077ff';
    const color = palette[((idx % palette.length) + palette.length) % palette.length];
    this._lineColorCache.set(rawCode, color);
    return color;
  }

  recomputeGroupDefaultFilters() {
    const active = this.state.legend && this.state.legend.groupKeys instanceof Set ? this.state.legend.groupKeys : new Set();
    const out = {};
    active.forEach(key => {
      if (key !== 'UNI' && key !== 'FS' && key !== 'BARCOLA') return;
      const group = LEGEND_GROUPS[key];
      if (!group || typeof group !== 'object') return;
      Object.keys(group).forEach(lineCode => {
        const dests = group[lineCode];
        if (!Array.isArray(dests) || dests.length === 0) return;
        const lc = String(lineCode);
        if (!out[lc]) out[lc] = new Set();
        dests.forEach(d => {
          const dk = normalizeKey(d);
          if (dk) out[lc].add(dk);
        });
      });
    });
    this.state.directions.defaultFilterByLine = out;
  }

  applyGroupLineSelections() {
    const active = this.state.legend && this.state.legend.groupKeys instanceof Set ? this.state.legend.groupKeys : new Set();
    const now = Date.now();
    active.forEach(key => {
      if (key !== 'UNI' && key !== 'FS' && key !== 'BARCOLA') return;
      const group = LEGEND_GROUPS[key];
      if (!group || typeof group !== 'object') return;
      Object.keys(group).forEach(lineCode => {
        const lc = String(lineCode);
        if (!Object.prototype.hasOwnProperty.call(this.state.lineVisibility, lc)) return;
        this.state.lineVisibility[lc] = true;
        if (!this.state.directions.waitStartedAtByLine[lc]) this.state.directions.waitStartedAtByLine[lc] = now;
      });
    });
  }

  toggleLegendGroupKey(key) {
    const k = key === 'UNI' || key === 'FS' || key === 'BARCOLA' ? key : null;
    if (!k) return;
    this.hapticSuccess();
    if (!(this.state.legend.groupKeys instanceof Set)) this.state.legend.groupKeys = new Set();
    
    const wasActive = this.state.legend.groupKeys.has(k);
    if (wasActive) {
      this.state.legend.groupKeys.delete(k);
      // Turn off lines associated with this group if not in other active groups
      const group = LEGEND_GROUPS[k];
      if (group) {
        Object.keys(group).forEach(lc => {
          let inOtherActive = false;
          this.state.legend.groupKeys.forEach(otherGk => {
            if (LEGEND_GROUPS[otherGk] && Object.prototype.hasOwnProperty.call(LEGEND_GROUPS[otherGk], lc)) {
              inOtherActive = true;
            }
          });
          if (!inOtherActive) {
            this.state.lineVisibility[lc] = false;
            delete this.state.directions.waitStartedAtByLine[lc];
            if (this.state.directions.filterByLine) delete this.state.directions.filterByLine[lc];
            if (this.state.directions.overrideModeByLine) delete this.state.directions.overrideModeByLine[lc];
          }
        });
      }
    } else {
      this.state.legend.groupKeys.add(k);
    }

    const active = this.state.legend.groupKeys;
    const affectedLineCodes = new Set();
    active.forEach(gk => {
      const group = LEGEND_GROUPS[gk];
      if (!group || typeof group !== 'object') return;
      Object.keys(group).forEach(lineCode => affectedLineCodes.add(String(lineCode)));
    });

    affectedLineCodes.forEach(lc => {
      if (this.state.directions && this.state.directions.filterByLine) delete this.state.directions.filterByLine[lc];
      if (this.state.directions && this.state.directions.overrideModeByLine) delete this.state.directions.overrideModeByLine[lc];
    });

    this.recomputeGroupDefaultFilters();
    this.applyGroupLineSelections();
    this.saveLegendGroupKeys();
    this.saveActiveLines();
  }

  loadLegendView() {
    try {
      const raw = localStorage.getItem(this.state.legend.viewKey);
      if (raw === 'grid' || raw === 'list') this.state.legend.viewMode = raw;
    } catch {
    }
  }

  saveLegendView() {
    try {
      localStorage.setItem(this.state.legend.viewKey, this.state.legend.viewMode);
    } catch {
    }
  }

  loadLegendGroupKeys() {
    if (!(this.state.legend.groupKeys instanceof Set)) this.state.legend.groupKeys = new Set();
    try {
      const raw = localStorage.getItem(this.state.legend.groupKeysStorageKey);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
          arr.forEach(k => {
            if (k === 'UNI' || k === 'FS' || k === 'BARCOLA') this.state.legend.groupKeys.add(k);
          });
        }
      }
    } catch {
    }

    try {
      const legacy = localStorage.getItem('busmago:legendGroupKey:v1');
      if ((legacy === 'UNI' || legacy === 'FS' || legacy === 'BARCOLA') && this.state.legend.groupKeys.size === 0) {
        this.state.legend.groupKeys.add(legacy);
        localStorage.removeItem('busmago:legendGroupKey:v1');
      }
    } catch {
    }
  }

  saveLegendGroupKeys() {
    try {
      const active = this.state.legend.groupKeys instanceof Set ? Array.from(this.state.legend.groupKeys) : [];
      const filtered = active.filter(k => k === 'UNI' || k === 'FS' || k === 'BARCOLA');
      if (filtered.length > 0) {
        localStorage.setItem(this.state.legend.groupKeysStorageKey, JSON.stringify(filtered));
      } else {
        localStorage.removeItem(this.state.legend.groupKeysStorageKey);
      }
    } catch {
    }
  }

  init() {
    this.loadTheme();
    this.loadSkin();
    this.syncThemeColorMeta();
    this.loadFavorites();
    this.loadDeparturesCollapsed();
    this.loadVehicleCollapsed();
    this.initMap();
    this.initToast();
    this.initConnectionBanner();
    this.initInstall();
    this.initVisibility();
    this.loadActiveLines();
    this.loadLegendView();
    this.loadLegendGroupKeys();
    this.recomputeGroupDefaultFilters();
    this.applyGroupLineSelections();
    this.updateActiveLinesBadge();
    const now = Date.now();
    Object.keys(this.state.lineVisibility).forEach(lineCode => {
      if (this.state.lineVisibility[lineCode] === true && !this.state.directions.waitStartedAtByLine[lineCode]) {
        this.state.directions.waitStartedAtByLine[lineCode] = now;
      }
    });
    this.initDeepLink();
    this.initSheet();
    this.initOnboard();
    this.renderLegend();
    this.setupEvents();
    this.initUserLocation();
    this.renderInfoPanel();

    this.initWelcome();

    // PWA Service Worker registration
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
      });
    }

    // Start loop
    this.scheduleNextRefresh(0);

    // Il pacchetto GTFS esatto (trips.json, ~564 KB) viene caricato quando il
    // browser è idle, o dopo ~3.5s: scaricarlo e parsarlo non deve competere col
    // primo paint né col primo ciclo realtime. Sostituisce richieste solo dopo i
    // controlli di coerenza.
    const loadStaticTransit = () => this.ensureStaticTransitData();
    if ('requestIdleCallback' in window) requestIdleCallback(loadStaticTransit, { timeout: 3500 });
    else setTimeout(loadStaticTransit, 3500);

    // Indice fermate in differita: non deve pesare sul primo paint né sul
    // primo ciclo di refresh.
    setTimeout(() => { this.ensureStopsIndex(); }, 2500);

    setInterval(() => this.fastTick(), CONFIG.REFRESH.FOLLOWING_MS);
    setInterval(() => this.fleetTick(), CONFIG.RUNS.FLEET_TICK_MS);

    this.state.uiTimers.infoAgeInterval = setInterval(() => {
      if (this.state.selectedVehicleKey || this.state.stopPanel.code) this.updateInfoAgeBadge();
    }, 1000);
  }

  loadDeparturesCollapsed() {
    try {
      const raw = localStorage.getItem(this.state.departures.storageKey);
      if (raw === '1') {
        this.state.departures.collapsed = true;
        return;
      }
      if (raw === '0') {
        this.state.departures.collapsed = false;
        return;
      }
    } catch {
    }

    const prefersCollapsed = typeof window !== 'undefined' && window.matchMedia
      ? window.matchMedia('(max-width: 600px)').matches
      : false;
    this.state.departures.collapsed = prefersCollapsed;
  }

  saveDeparturesCollapsed() {
    try {
      localStorage.setItem(this.state.departures.storageKey, this.state.departures.collapsed ? '1' : '0');
    } catch {
    }
  }

  toggleDeparturesCollapsed() {
    this.state.departures.collapsed = !this.state.departures.collapsed;
    this.saveDeparturesCollapsed();
    this.renderInfoPanel();
  }

  // Collapse del pannello info-vettura (come "Prossime partenze"): comprime corpo
  // e footer lasciando solo l'header (badge linea + destinazione), per liberare
  // schermo su mobile. La preferenza persiste e vale anche per le selezioni successive.
  loadVehicleCollapsed() {
    try {
      const raw = localStorage.getItem(this.state.infoPanel.collapsedStorageKey);
      if (raw === '1') { this.state.infoPanel.collapsed = true; return; }
      if (raw === '0') { this.state.infoPanel.collapsed = false; return; }
    } catch {
    }
  }

  saveVehicleCollapsed() {
    try {
      localStorage.setItem(this.state.infoPanel.collapsedStorageKey, this.state.infoPanel.collapsed ? '1' : '0');
    } catch {
    }
  }

  toggleVehicleCollapsed() {
    this.state.infoPanel.collapsed = !this.state.infoPanel.collapsed;
    this.saveVehicleCollapsed();
    this.renderInfoPanel();
  }

  // Rende un overlay modale accessibile da tastiera: Esc per chiudere, focus
  // intrappolato al suo interno e ripristinato all'elemento di partenza alla
  // chiusura. Ritorna { open, close } da agganciare a show/hide del modale.
  _bindOverlayA11y(overlay, closeFn) {
    if (!overlay) return { open() {}, close() {} };
    const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    let prevFocus = null;

    const focusables = () => Array.from(overlay.querySelectorAll(FOCUSABLE))
      .filter(el => el.offsetWidth || el.offsetHeight || el.getClientRects().length);

    const onKeydown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation(); // non far chiudere anche la legenda dietro
        closeFn();
        return;
      }
      if (e.key !== 'Tab') return;
      const nodes = focusables();
      if (!nodes.length) { e.preventDefault(); return; }
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !overlay.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !overlay.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    };

    return {
      open() {
        prevFocus = document.activeElement;
        overlay.addEventListener('keydown', onKeydown);
        // Il solo controllo focusabile della guida è il pulsante in fondo:
        // focalizzarlo all'apertura faceva scorrere il dialogo fino al CTA,
        // nascondendo logo, titolo e primo passaggio. Il contenitore del dialogo
        // è un punto di ingresso accessibile e non altera la posizione di scroll.
        const dialog = overlay.querySelector('[role="dialog"]') || overlay;
        dialog.setAttribute('tabindex', '-1');
        dialog.scrollTop = 0;
        dialog.focus({ preventScroll: true });
      },
      close() {
        overlay.removeEventListener('keydown', onKeydown);
        if (prevFocus && document.contains(prevFocus) && typeof prevFocus.focus === 'function') {
          prevFocus.focus();
        }
        prevFocus = null;
      }
    };
  }

  initWelcome() {
    const WELCOME_KEY = 'busmago:welcomed:v1';
    const overlay = document.getElementById('welcome-overlay');
    const closeBtn = document.getElementById('welcome-close');
    const helpBtn = document.getElementById('help-btn');
    if (!overlay || !closeBtn) return;

    const a11y = this._bindOverlayA11y(overlay, () => dismiss());

    const dismiss = () => {
      overlay.style.display = 'none';
      a11y.close();
      try { localStorage.setItem(WELCOME_KEY, '1'); } catch {}
    };

    const show = () => { overlay.style.display = 'flex'; a11y.open(); };

    closeBtn.addEventListener('click', dismiss);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) dismiss();
    });

    if (helpBtn) {
      helpBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        show();
      });
    }

    try {
      if (localStorage.getItem(WELCOME_KEY) !== '1') show();
    } catch {}
  }

  initInstall() {
    const installBtn = document.getElementById('install-btn');
    const modal = document.getElementById('install-modal');
    const modalClose = document.getElementById('install-modal-close');
    const stepsEl = document.getElementById('install-steps');
    if (!installBtn) return;

    const ua = navigator.userAgent || '';
    const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

    // Già aperta come app installata: nessun bottone d'installazione.
    if (isStandalone) return;

    let deferredPrompt = null;

    // Android/Chrome (e desktop compatibili): intercettiamo il prompt nativo
    // di installazione per offrirlo con UN TAP dal nostro bottone, invece di
    // mandare l'utente a istruzioni esterne.
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredPrompt = e;
      installBtn.style.display = 'flex';
    });

    window.addEventListener('appinstalled', () => {
      deferredPrompt = null;
      installBtn.style.display = 'none';
      this.showToast('App installata!', 'success', UI_ICONS.check);
    });

    // iOS Safari non espone beforeinstallprompt (Apple non consente
    // l'installazione automatica): mostriamo comunque il bottone, che apre la
    // guida passo-passo in-app.
    if (isIOS) installBtn.style.display = 'flex';

    const shareGlyph = `<svg class="step-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3"></path><path d="M8 7l4-4 4 4"></path><path d="M5 12v7a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-7"></path></svg>`;

    const buildSteps = () => {
      if (!stepsEl) return;
      if (isIOS) {
        stepsEl.innerHTML =
          `<div class="welcome-step"><span class="welcome-step-icon">1</span><span class="welcome-step-text">In <strong>Safari</strong>, tocca il tasto <strong>Condividi</strong> ${shareGlyph} nella barra in basso</span></div>` +
          `<div class="welcome-step"><span class="welcome-step-icon">2</span><span class="welcome-step-text">Scorri e scegli <strong>«Aggiungi alla schermata Home»</strong></span></div>` +
          `<div class="welcome-step"><span class="welcome-step-icon">3</span><span class="welcome-step-text">Conferma con <strong>«Aggiungi»</strong>: l'icona comparirà tra le tue app</span></div>`;
      } else {
        stepsEl.innerHTML =
          `<div class="welcome-step"><span class="welcome-step-icon">1</span><span class="welcome-step-text">In <strong>Chrome</strong>, apri il menu <strong>⋮</strong> in alto a destra</span></div>` +
          `<div class="welcome-step"><span class="welcome-step-icon">2</span><span class="welcome-step-text">Tocca <strong>«Installa app»</strong> (o <strong>«Aggiungi a schermata Home»</strong>)</span></div>` +
          `<div class="welcome-step"><span class="welcome-step-icon">3</span><span class="welcome-step-text">Conferma: Bus Mago si aprirà a schermo intero come un'app</span></div>`;
      }
    };

    const a11y = this._bindOverlayA11y(modal, () => closeModal());
    const openModal = () => { buildSteps(); if (modal) { modal.style.display = 'flex'; a11y.open(); } };
    const closeModal = () => { if (modal) { modal.style.display = 'none'; a11y.close(); } };

    installBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (deferredPrompt) {
        // Percorso ottimale: dialog d'installazione nativo, un solo tap.
        deferredPrompt.prompt();
        try {
          const choice = await deferredPrompt.userChoice;
          if (choice && choice.outcome === 'accepted') installBtn.style.display = 'none';
        } catch {}
        deferredPrompt = null;
      } else {
        // Fallback (iOS o browser senza prompt nativo): guida in-app.
        openModal();
      }
    });

    if (modalClose) modalClose.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); closeModal(); });
    if (modal) modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
  }

  applyTileLayer() {
    if (!this.state.map) return;
    const isDark = this.state.theme.mode === 'dark';
    const url = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
    // BusOne chiede l'attribuzione a chi usa i suoi feed.
    const attribution = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors · dati TPL FVG e <a href="https://busone.app">BusOne</a>';
    // OSM è la base affidabile per entrambe le skin. Il tema scuro viene
    // ottenuto via CSS; Glossy mantiene una resa leggermente più morbida.
    const className = isDark
      ? (this.state.skin.mode === 'modern' ? 'dark-mode-tiles modern-dark-mode-tiles' : 'dark-mode-tiles')
      : 'modern-light-mode-tiles'; // chiaro: base desaturata in entrambe le skin
    if (this.tileLayer) {
      this.state.map.removeLayer(this.tileLayer);
      this.tileLayer = null;
    }
    this.tileLayer = L.tileLayer(url, {
      maxZoom: 19,
      attribution,
      className,
      subdomains: 'abc',
      keepBuffer: 15,
      updateWhenIdle: false,
      updateWhenZooming: false,
      fadeAnimation: false
    }).addTo(this.state.map);
  }

  initMap() {
    this.state.map = L.map('map', { zoomControl: false, preferCanvas: true }).setView(CONFIG.MAP.DEFAULT_CENTER, CONFIG.MAP.DEFAULT_ZOOM);
    this.applyTileLayer();
    // Canvas dedicato alle fermate con tolerance: estende l'area di tap dei
    // circleMarker (raggio pochi px) a una zona premibile col dito senza
    // dover zoomare al massimo. Il pane dedicato lo tiene SEMPRE sopra il
    // canvas di default (tracciati, cerchio GPS): quel canvas viene
    // ri-aggiunto al DOM quando i suoi layer cambiano e senza pane finiva
    // sopra alle fermate, che smettevano di ricevere hover e click.
    this.state.map.createPane('stopsPane').style.zIndex = 450; // overlay 400 < fermate < marker 600
    this._stopsRenderer = L.canvas({ tolerance: 12, pane: 'stopsPane' });
    this.stopsLayer = L.layerGroup().addTo(this.state.map);

    // Smooth bus gliding: disable the CSS transition while the map is moving
    // (drag, zoom, or programmatic pan) — otherwise Leaflet's marker
    // repositioning at moveend makes every marker visibly slide. Re-enable on
    // the next frame once the movement has settled.
    const mapEl = this.state.map.getContainer();
    const disableGlide = () => mapEl.classList.add('map-interacting');
    const enableGlide = () => { requestAnimationFrame(() => mapEl.classList.remove('map-interacting')); };
    this.state.map.on('movestart zoomstart', disableGlide);
    this.state.map.on('moveend zoomend', enableGlide);
    this.state.map.on('zoomanim', () => { this._zoomAnimating = true; });
    this.state.map.on('zoomend', () => { this._zoomAnimating = false; });
  }

  loadTheme() {
    try {
      const raw = localStorage.getItem(this.state.theme.key);
      if (raw === 'light' || raw === 'dark') this.state.theme.mode = raw;
    } catch {
    }
    document.documentElement.dataset.theme = this.state.theme.mode;
  }

  setTheme(mode) {
    if (mode !== 'light' && mode !== 'dark') return;
    this.state.theme.mode = mode;
    document.documentElement.dataset.theme = mode;
    try {
      localStorage.setItem(this.state.theme.key, mode);
    } catch {
    }

    const btn = document.getElementById('theme-toggle-btn');
    if (btn) btn.innerHTML = this.getThemeIconSvg(mode);

    this.applyTileLayer();
    this.syncThemeColorMeta();
    this.restyleUserLocation();
    this.updateStopMarkers({ restyle: true });

    this.renderLegend();
    this.updateBusMarkers(this.state.lastEnrichedBuses);
  }

  // Icona del tasto tema (luna = scuro attivo, sole = chiaro), in currentColor.
  getThemeIconSvg(mode) {
    return mode === 'dark'
      ? '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M20.5 14.6A8.5 8.5 0 0 1 9.4 3.5a8.5 8.5 0 1 0 11.1 11.1z"/></svg>'
      : '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="square" aria-hidden="true"><circle cx="12" cy="12" r="4.2"/><path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8"/></svg>';
  }

  loadSkin() {
    try {
      const raw = localStorage.getItem(this.state.skin.key);
      if (raw === 'classic' || raw === 'modern') this.state.skin.mode = raw;
    } catch {
    }
    document.documentElement.dataset.skin = this.state.skin.mode;
  }

  setSkin(mode) {
    if (mode !== 'classic' && mode !== 'modern') return;
    if (this.state.skin.mode === mode) return;
    this.state.skin.mode = mode;
    document.documentElement.dataset.skin = mode;
    try {
      localStorage.setItem(this.state.skin.key, mode);
    } catch {
    }

    this.applyTileLayer();
    this.syncThemeColorMeta();
    this.restyleUserLocation();
    this.updateStopMarkers({ restyle: true });
    this.renderLegend();
    this.updateBusMarkers(this.state.lastEnrichedBuses);
  }

  // Centro mappa per seguire un bus: su mobile il pannello info sta in alto e
  // copre la parte superiore, quindi il bus va centrato nell'area libera sotto
  // di esso (spostamento verso il basso di metà altezza del pannello).
  followCenter(latlng) {
    const d = this.getFollowOffset();
    const map = this.state.map;
    if (!d) return latlng;
    const z = map.getZoom();
    return map.unproject(map.project(latlng, z).subtract([0, d]), z);
  }

  getFollowOffset() {
    const info = this.infoDiv;
    if (!this.state.map || !info || window.innerWidth > 600 || info.style.display === 'none') return 0;
    return Math.max(0, Math.round(info.getBoundingClientRect().bottom / 2));
  }

  // Valore CORRENTE di una variabile CSS del tema: serve dove i colori non
  // passano dal CSS (layer canvas di Leaflet: cerchio accuratezza, marker
  // fermate). Va riletto a ogni cambio tema/skin.
  getCssVar(name) {
    try {
      return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    } catch {
      return '';
    }
  }

  // Riapplica il colore GPS (--locate) agli elementi disegnati su canvas (non
  // ristilizzabili via CSS) dopo un cambio tema/skin.
  restyleUserLocation() {
    const circle = this.state.userAccuracyCircle;
    if (!circle) return;
    const brand = this.getCssVar('--locate') || '#3d8bff';
    circle.setStyle({ color: brand, fillColor: brand });
  }

  // Allinea <meta theme-color> (colore barra di stato del browser/PWA) al --bg
  // EFFETTIVO, che dipende da tema E skin (classic+light è chiaro, glossy è sempre
  // scuro). Prima era fisso su #121212: in tema chiaro la barra restava scura.
  syncThemeColorMeta() {
    try {
      const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
      if (!bg) return;
      let meta = document.querySelector('meta[name="theme-color"]');
      if (!meta) {
        meta = document.createElement('meta');
        meta.setAttribute('name', 'theme-color');
        document.head.appendChild(meta);
      }
      meta.setAttribute('content', bg);
    } catch {}
  }

  updateRefreshButtonVisual() {
    const btn = document.getElementById('refresh-btn');
    if (!btn) return;
    // Spin ONLY on a user-triggered hard refresh, never on silent auto-refresh.
    if (this.state.isHardRefreshing) {
      btn.classList.add('refreshing');
    } else {
      btn.classList.remove('refreshing');
    }
  }

  loadStopFavorites() {
    try {
      const raw = localStorage.getItem(this.state.stopFavorites.key);
      if (!raw) return;
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) this.state.stopFavorites.set = new Set(arr.filter(x => typeof x === 'string'));
    } catch {
    }
  }

  saveStopFavorites() {
    try {
      localStorage.setItem(this.state.stopFavorites.key, JSON.stringify(Array.from(this.state.stopFavorites.set)));
    } catch {
    }
  }

  toggleStopFavorite(code) {
    const c = String(code || '');
    if (!c) return;
    if (this.state.stopFavorites.set.has(c)) this.state.stopFavorites.set.delete(c);
    else this.state.stopFavorites.set.add(c);
    this.hapticToggle();
    this.saveStopFavorites();
    // La stella nel pannello fermata e la sezione preferiti in legenda
    // riflettono subito il nuovo stato (il flag è nella signature del pannello).
    this.renderInfoPanel();
    if (this.isLegendVisible()) this.renderLegend({ skipInfoPanel: true });
  }

  loadFavorites() {
    this.loadStopFavorites();
    try {
      const raw = localStorage.getItem(this.state.favorites.key);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) this.state.favorites.set = new Set(arr.filter(x => typeof x === 'string'));
        return;
      }

      const legacyRaw = localStorage.getItem('busmago:favorites:v1');
      if (!legacyRaw) return;
      const legacyArr = JSON.parse(legacyRaw);
      if (!Array.isArray(legacyArr)) return;

      const migrated = new Set();
      legacyArr.forEach(x => {
        if (typeof x !== 'string') return;
        const label = x.includes(' - ') ? x.split(' - ')[0].trim() : x.trim();
        const line = linesConfig.find(l => l.code === label || l.label === label);
        if (line) migrated.add(line.code);
      });

      this.state.favorites.set = migrated;
      try {
        localStorage.setItem(this.state.favorites.key, JSON.stringify(Array.from(migrated)));
        localStorage.removeItem('busmago:favorites:v1');
      } catch {
      }
    } catch {
    }
  }

  saveFavorites() {
    try {
      localStorage.setItem(this.state.favorites.key, JSON.stringify(Array.from(this.state.favorites.set)));
    } catch {
    }
  }

  updateActiveLinesBadge() {
    const badge = document.getElementById('active-lines-badge');
    if (!badge) return;
    const count = Object.keys(this.state.lineVisibility || {}).filter(k => this.state.lineVisibility[k] === true).length;
    if (count > 0) {
      badge.textContent = String(count);
      const label = count === 1 ? '1 linea attiva' : `${count} linee attive`;
      badge.setAttribute('aria-label', `${label}, apri pannello`);
      badge.title = `${label}: apri pannello`;
      badge.style.display = 'inline-flex';
    } else {
      badge.style.display = 'none';
    }
  }

  saveActiveLines() {
    // Una linea spenta riparte da zero quando si riaccende. Non quelle solo
    // nascoste dal filtro "Preferiti", che torneranno com'erano.
    const directions = this.state.directions;
    const hidden = this.state.favorites.snapshot || {};
    Object.keys(this.state.lineVisibility).forEach(k => {
      if (this.state.lineVisibility[k] === true || hidden[k] === true) return;
      delete directions.waitStartedAtByLine[k];
      delete directions.filterByLine[k];
      delete directions.overrideModeByLine[k];
    });
    try {
      const active = Object.keys(this.state.lineVisibility).filter(k => this.state.lineVisibility[k] === true);
      localStorage.setItem(this.state.persisted.activeLinesKey, JSON.stringify(active));
    } catch {
    }
    this.updateActiveLinesBadge();
  }

  loadActiveLines() {
    try {
      const raw = localStorage.getItem(this.state.persisted.activeLinesKey);
      if (raw) {
        const arr = JSON.parse(raw);
        if (!Array.isArray(arr)) return;
        const set = new Set(arr.filter(x => typeof x === 'string'));
        Object.keys(this.state.lineVisibility).forEach(k => {
          this.state.lineVisibility[k] = set.has(k);
        });
        this.updateActiveLinesBadge();
        return;
      }

      const legacyRaw = localStorage.getItem('busmago:activeLines:v1');
      if (!legacyRaw) {
        this.updateActiveLinesBadge();
        return;
      }
      const legacyArr = JSON.parse(legacyRaw);
      if (!Array.isArray(legacyArr)) {
        this.updateActiveLinesBadge();
        return;
      }

      const migrated = new Set();
      legacyArr.forEach(x => {
        if (typeof x !== 'string') return;
        const label = x.includes(' - ') ? x.split(' - ')[0].trim() : x.trim();
        const line = linesConfig.find(l => l.code === label || l.label === label);
        if (line) migrated.add(line.code);
      });

      Object.keys(this.state.lineVisibility).forEach(k => {
        this.state.lineVisibility[k] = migrated.has(k);
      });

      try {
        localStorage.setItem(this.state.persisted.activeLinesKey, JSON.stringify(Array.from(migrated)));
        localStorage.removeItem('busmago:activeLines:v1');
      } catch {
      }
    } catch {
    }
    this.updateActiveLinesBadge();
  }

  toggleFavorite(key) {
    if (this.state.favorites.set.has(key)) this.state.favorites.set.delete(key);
    else this.state.favorites.set.add(key);
    this.hapticToggle();
    this.saveFavorites();
    this.renderLegend();
  }

  async requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    if (this.state.wakeLock) return;
    try {
      this.state.wakeLock = await navigator.wakeLock.request('screen');
      this.state.wakeLock.addEventListener('release', () => {
        this.state.wakeLock = null;
      });
    } catch {}
  }

  releaseWakeLock() {
    if (this._onboard) return; // a bordo lo schermo deve restare acceso
    if (this.state.wakeLock) {
      this.state.wakeLock.release().catch(() => {});
      this.state.wakeLock = null;
    }
  }

  compactStopCache() {
    // Un minuto di grazia oltre la scadenza: la voce scaduta è il ripiego di
    // fetchStopRuns su timeout/errore e la fonte del pannello fermata fra due
    // cicli. Cancellarla subito (un ciclo dura più del TTL) li lasciava vuoti.
    const now = Date.now() - 60000;
    Object.keys(this.state.stopCache.entries).forEach(key => {
      if (this.state.stopCache.entries[key].expiresAt < now) {
        delete this.state.stopCache.entries[key];
      }
    });
  }

  // Fa scadere le risposte più vecchie di minOkAt. Restano come ripiego su
  // errore (compactStopCache le tiene ancora un minuto).
  expireStopCache(minOkAt) {
    const expired = Date.now() - 1;
    Object.values(this.state.stopCache.entries).forEach(entry => {
      if ((entry.okAt || 0) < minOkAt) entry.expiresAt = Math.min(entry.expiresAt, expired);
    });
  }

  // Rate-limiter deterministico: restituisce una Promise che si risolve quando è
  // lecito far partire la PROSSIMA richiesta, distanziando le partenze di
  // 1000/MAX_RPS ms. Converte il Promise.all di un ciclo (decine di fetch
  // simultanee) in uno stream regolare ≤ MAX_RPS req/s, senza burst.
  // ponytail: lock globale a singolo slot; basta e avanza per un solo client.
  _rateSlot() {
    const minGap = 1000 / CONFIG.RATE.MAX_RPS;
    const now = Date.now();
    const at = Math.max(now, this._rateNext || 0);
    this._rateNext = at + minGap;
    const wait = at - now;
    return wait > 0 ? new Promise(r => setTimeout(r, wait)) : Promise.resolve();
  }

  // Coda delle richieste mrcruns. urgent = passa davanti al giro completo.
  async _withConnection(urgent, send) {
    const conn = this._conn;
    if (conn.active < CONFIG.RATE.MAX_PARALLEL) conn.active++;
    else await new Promise(go => (urgent ? conn.waiting.unshift(go) : conn.waiting.push(go)));
    try {
      return await send();
    } finally {
      const next = conn.waiting.shift(); // il posto passa al prossimo
      if (next) next();
      else conn.active--;
    }
  }

  // Ripiego su errore/timeout: l'ultima risposta reale, ma solo se recente.
  // Oltre, le vetture resterebbero congelate a tempo indeterminato.
  staleRuns(entry) {
    return entry && Date.now() - (entry.okAt || 0) < CONFIG.BUSONE.NEWER_BY_MS ? entry.data : [];
  }

  async fetchStopRuns(stopCode, signal = null, urgent = false) {
    const cached = this.state.stopCache.entries[stopCode];
    if (cached && cached.expiresAt > Date.now()) return cached.data;
    const stale = () => this.staleRuns(cached);

    const inFlight = this.state.stopCache.inFlight[stopCode];
    if (inFlight) return inFlight;

    const fetchOptions = signal ? { signal } : {};
    // Attende lo slot del rate-limiter PRIMA di partire: le N richieste di un ciclo
    // escono spalmate a ≤ MAX_RPS invece che tutte nello stesso istante.
    const p = this._rateSlot().then(() => this._withConnection(urgent, () => {
      if (signal && signal.aborted) return stale();
      const ts = Date.now();
      return fetch(`https://realtime.tplfvg.it/API/v1.0/polemonitor/mrcruns?StopCode=${stopCode}&IsUrban=true&_=${ts}`, fetchOptions)
        .then(r => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json();
        })
        .then(data => {
          const normalized = Array.isArray(data) ? data : [];
          // okAt = ultima risposta REALE: refreshData lo usa per capire se il
          // ciclo ha ricevuto qualcosa o sta girando solo sulla cache.
          this.state.stopCache.entries[stopCode] = { data: normalized, expiresAt: ts + CONFIG.CACHE.STOP_RUNS_TTL_MS, okAt: ts };
          return normalized;
        });
    }))
      .catch((err) => {
        if (err && err.name === 'AbortError') {
          delete this.state.stopCache.inFlight[stopCode];
          return stale();
        }
        const fallback = stale();
        this.state.stopCache.entries[stopCode] = { data: fallback, expiresAt: Date.now() + 1000, okAt: cached ? cached.okAt || 0 : 0, failedAt: Date.now() };
        return fallback;
      })
      .finally(() => {
        delete this.state.stopCache.inFlight[stopCode];
      });

    this.state.stopCache.inFlight[stopCode] = p;
    return p;
  }

  decodeRoutePolyline(encoded) {
    if (typeof encoded !== 'string' || !encoded) return [];
    const points = [];
    let index = 0;
    let lat = 0;
    let lng = 0;
    const readDelta = () => {
      let result = 0;
      let shift = 0;
      let byte;
      do {
        if (index >= encoded.length || shift > 30) throw new Error('Polyline statica non valida');
        byte = encoded.charCodeAt(index++) - 63;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20);
      return (result & 1) ? ~(result >> 1) : (result >> 1);
    };
    try {
      while (index < encoded.length) {
        lat += readDelta();
        lng += readDelta();
        points.push([lng / 1e5, lat / 1e5]);
      }
    } catch {
      return [];
    }
    return points;
  }

  getDefaultTrackCoordinates(trackKey) {
    const stored = routeTracks[trackKey];
    if (Array.isArray(stored)) return stored;
    if (typeof stored !== 'string') return [];
    if (this._decodedRouteTracks.has(trackKey)) return this._decodedRouteTracks.get(trackKey);
    const decoded = this.decodeRoutePolyline(stored);
    this._decodedRouteTracks.set(trackKey, decoded);
    return decoded;
  }

  ensureStaticTransitData() {
    const store = this.state.staticTransit;
    if (store.data) return Promise.resolve(store.data);
    if (store.loading) return store.loading;
    // Errore (es. avvio offline): nuovo tentativo dopo un minuto, non mai più.
    if (store.failed && Date.now() < (store.retryAt || 0)) return Promise.resolve(null);
    store.loading = fetch(CONFIG.STATIC_TRANSIT.URL)
      .then(response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      })
      .then(data => {
        if (!data || !Array.isArray(data.shapes) || !Array.isArray(data.stopPatterns)
          || !Array.isArray(data.timePatterns) || !data.trips || typeof data.trips !== 'object') {
          throw new Error('Pacchetto GTFS statico non valido');
        }
        const generatedAt = Date.parse(data.generated || '');
        if (!Number.isFinite(generatedAt) || Date.now() - generatedAt > CONFIG.STATIC_TRANSIT.MAX_AGE_MS) {
          throw new Error('Pacchetto GTFS statico scaduto');
        }
        store.data = data;
        store.failed = false;
        return data;
      })
      .catch(error => {
        store.failed = true;
        // Pacchetto scaduto/non valido: riprova di rado (un deploy nuovo arriva
        // comunque via SW); errore di rete: riprova dopo un minuto.
        store.retryAt = Date.now() + (/scaduto|non valido/.test(String(error && error.message)) ? 3600000 : 60000);
        if (DEBUG) console.warn('Dati GTFS statici non disponibili:', error);
        return null;
      })
      .finally(() => { store.loading = null; });
    return store.loading;
  }

  normalizeTransitLabel(value) {
    return normalizeSearchText(value).replace(/[^a-z0-9]+/g, ' ').trim().toUpperCase();
  }

  parseScheduledMinute(value) {
    const match = String(value || '').match(/(?:T|^)(\d{1,2}):(\d{2})(?::\d{2})?/);
    return match ? Number(match[1]) * 60 + Number(match[2]) : null;
  }

  getStaticTripMatch(item) {
    const data = this.state.staticTransit.data;
    if (!data || !item) return null;
    const lineCode = String(item.lineCode || item.LineCode || '').toUpperCase();
    const direction = normalizeKey(item.direction || item.Direction || '');
    const race = String(item.race || item.Race || '');
    const destination = item.destination || item.Destination || '';
    const stopCode = String(item.detectedAtStop || item._detectedAtStop || '');
    const scheduled = item.scheduledTime || item.Time || '';
    if (!lineCode || !direction || !race || !destination || !stopCode || !scheduled) return null;

    const tripKey = `${lineCode}|${direction}|${race}`;
    const entry = data.trips[tripKey];
    if (!Array.isArray(entry) || entry.length < 5) return null;
    const [shapeIndex, stopPatternIndex, timePatternIndex, startMinute, staticDestination] = entry;
    if (this.normalizeTransitLabel(destination) !== this.normalizeTransitLabel(staticDestination)) return null;

    const stopPattern = data.stopPatterns[stopPatternIndex];
    const timePattern = data.timePatterns[timePatternIndex];
    if (!Array.isArray(stopPattern) || !Array.isArray(timePattern) || stopPattern.length !== timePattern.length) return null;
    const liveMinute = this.parseScheduledMinute(scheduled);
    if (!Number.isFinite(liveMinute)) return null;
    const consistent = stopPattern.some((code, index) => {
      if (String(code) !== stopCode) return false;
      const expected = Number(startMinute) + Number(timePattern[index]);
      const delta = Math.abs((((expected - liveMinute) % 1440) + 2160) % 1440 - 720);
      return delta <= CONFIG.STATIC_TRANSIT.TIME_TOLERANCE_MIN;
    });
    if (!consistent) return null;

    let coordinates = this.state.staticTransit.shapeCache.get(shapeIndex);
    if (!coordinates) {
      coordinates = this.decodeRoutePolyline(data.shapes[shapeIndex]);
      if (coordinates.length < 2) return null;
      this.state.staticTransit.shapeCache.set(shapeIndex, coordinates);
    }
    return { tripKey, coordinates, stopPattern, timePattern, startMinute: Number(startMinute) };
  }

  buildStaticTimetableEntry(bus) {
    const match = this.getStaticTripMatch(bus);
    if (!match) return null;
    const stops = match.stopPattern.map((code, index) => {
      const indexed = this.stopsIndex.byCode.get(String(code));
      return {
        code: String(code),
        name: indexed ? indexed.name : '',
        scheduledMinute: match.startMinute + Number(match.timePattern[index])
      };
    });
    return { status: 'ready', source: 'gtfs', stops };
  }

  getTimetableKey(bus) {
    if (!bus || !bus.race || !bus.direction) return '';
    const lineToken = String(bus.lineToken || bus.lineCode || '').trim();
    if (!lineToken) return '';
    return `${lineToken}|${normalizeKey(bus.direction)}|${String(bus.race)}`;
  }

  abortTimetableRequestsExcept(keepKey = '') {
    const controllers = this.state.timetables.controllers;
    Object.keys(controllers).forEach(key => {
      if (key === keepKey) return;
      controllers[key].abort();
      delete controllers[key];
    });
  }

  ensureVehicleTimetable(bus) {
    const key = this.getTimetableKey(bus);
    if (!key) return Promise.resolve(null);
    const store = this.state.timetables;
    const cached = store.entries[key];
    if (cached && cached.status === 'ready') {
      // Le chiavi Race possono essere riutilizzate: una voce GTFS resta valida
      // solo finché anche l'osservazione realtime più recente coincide.
      if (cached.source !== 'gtfs' || this.getStaticTripMatch(bus)) return Promise.resolve(cached);
      delete store.entries[key];
    }
    if (cached && cached.status === 'error' && cached.retryAt > Date.now()) return Promise.resolve(cached);
    if (store.inFlight[key]) return store.inFlight[key];

    this.abortTimetableRequestsExcept(key);
    const controller = new AbortController();
    store.controllers[key] = controller;
    store.entries[key] = { status: 'loading', stops: [] };

    let lineToken = String(bus.lineToken || bus.lineCode || '').trim();
    if (lineToken && !/^T/i.test(lineToken)) lineToken = `T${lineToken}`;
    const url = `https://realtime.tplfvg.it/API/v1.0/polemonitor/getlinetimetable?Line=${encodeURIComponent(lineToken)}&Direction=${encodeURIComponent(bus.direction)}&Race=${encodeURIComponent(bus.race)}`;

    const promise = this.ensureStaticTransitData()
      .then(() => {
        if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const staticEntry = this.buildStaticTimetableEntry(bus);
        if (staticEntry) {
          store.entries[key] = staticEntry;
          return staticEntry;
        }

        // Nessuna corrispondenza GTFS certa: il realtime resta la fonte di
        // verità e mantiene il comportamento precedente.
        return this._rateSlot()
          .then(() => {
            if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
            return fetch(url, { signal: controller.signal });
          })
          .then(response => {
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return response.json();
          })
          .then(data => {
            if (!Array.isArray(data) || !data.length) throw new Error('Orario corsa vuoto');
            const stops = data
              .slice()
              .sort((a, b) => Number(a.SequenceNumber || 0) - Number(b.SequenceNumber || 0))
              .map(item => ({
                code: String(item.StopCode || '').trim(),
                name: String(item.StopDescription || item.StopName || item.StopCode || '').trim()
              }))
              .filter(item => item.code);
            if (!stops.length) throw new Error('Orario corsa senza fermate');
            const entry = { status: 'ready', source: 'api', stops };
            store.entries[key] = entry;
            return entry;
          });
      })
      .catch(err => {
        if (err && err.name === 'AbortError') {
          delete store.entries[key];
          return null;
        }
        store.entries[key] = { status: 'error', stops: [], retryAt: Date.now() + 60000 };
        if (DEBUG) console.warn('Sequenza corsa non disponibile:', err);
        return store.entries[key];
      })
      .finally(() => {
        delete store.inFlight[key];
        delete store.controllers[key];
        if (this.state.selectedVehicleKey === bus.key) {
          this.state.lastInfoSignature = null;
          this.renderInfoPanel();
        }
      });

    store.inFlight[key] = promise;
    return promise;
  }

  // ===== BusOne: indizi complementari all'API TPL =====

  getLineByCode() {
    if (!this._lineByCode) {
      this._lineByCode = new Map(linesConfig.map(l => [String(l.code).toUpperCase(), l]));
    }
    return this._lineByCode;
  }

  // Una richiesta ogni POLL_MS, mai in background. Qualunque errore lascia
  // gli indizi precedenti (che scadono da soli per età): senza BusOne l'app
  // lavora esattamente come prima.
  fetchBusOneHints() {
    const B = CONFIG.BUSONE;
    const store = this._busone;
    const now = Date.now();
    if (document.hidden || store.loading || now - store.lastTryAt < B.POLL_MS) return store.loading;
    store.lastTryAt = now;
    store.loading = fetch(B.URL, { headers: { 'X-BusOne-Client': B.CLIENT, 'X-BusOne-Use': B.USE } })
      .then(response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      })
      .then(feed => { store.hints = this.parseBusOneFeed(feed); })
      .catch(err => { if (DEBUG) console.warn('Indizi BusOne non disponibili:', err); })
      .finally(() => { store.loading = null; });
    return store.loading;
  }

  // Tiene solo le vetture con corsa riconosciuta di una linea configurata.
  // trip_id "TPLFVG#1:T09A-00-1567" = linea 9, direzione A, corsa 1567: la
  // stessa chiave LineCode|Direction|Race di trips.json.
  parseBusOneFeed(feed) {
    const hints = new Map();
    const lines = this.getLineByCode();
    (feed && Array.isArray(feed.entity) ? feed.entity : []).forEach(entity => {
      const v = entity && entity.vehicle;
      const m = v && v.trip && /:T(.+?)([AR])-\d+-([^-]+)$/.exec(String(v.trip.trip_id || ''));
      const id = v && v.vehicle ? String(v.vehicle.id || '') : '';
      const lineConf = m && lines.get(m[1].replace(/^0+/, '').toUpperCase());
      const lat = v && v.position ? Number(v.position.latitude) : NaN;
      const lon = v && v.position ? Number(v.position.longitude) : NaN;
      const at = v ? Number(v.timestamp) * 1000 : NaN;
      if (!id || !lineConf || !Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(at)) return;
      hints.set(id, {
        vehicle: id, lineCode: lineConf.code, direction: m[2], race: m[3],
        coords: [lat, lon], stopCode: String(v.stop_id || ''), at
      });
    });
    return hints;
  }

  // Indizi ancora utilizzabili (per età) delle linee attive.
  getFreshHints() {
    const minAt = Date.now() - CONFIG.BUSONE.MAX_AGE_MS;
    return [...this._busone.hints.values()]
      .filter(h => h.at >= minAt && this.state.lineVisibility[h.lineCode] === true);
  }

  hintTripEntry(hint) {
    const data = this.state.staticTransit.data;
    const entry = data ? data.trips[`${String(hint.lineCode).toUpperCase()}|${hint.direction}|${hint.race}`] : null;
    return Array.isArray(entry) ? entry : null;
  }

  // Fermata da interrogare per una vettura nota solo a BusOne: il dato ha
  // ~1 minuto, quindi la sua "prossima fermata" è già alle spalle. Si guarda
  // qualche fermata più avanti nella sequenza della corsa.
  hintTargetStop(hint) {
    const entry = this.hintTripEntry(hint);
    const pattern = entry ? this.state.staticTransit.data.stopPatterns[entry[1]] : null;
    if (!Array.isArray(pattern) || !pattern.length) return hint.stopCode || null;
    const idx = pattern.indexOf(hint.stopCode);
    return String(pattern[Math.min(pattern.length - 1, Math.max(0, idx) + CONFIG.BUSONE.STOPS_AHEAD)]);
  }

  // Nome destinazione come configurato in lines.js (serve a tracciato e
  // filtro direzioni); '' se la corsa non è nel pacchetto statico.
  hintDestination(hint) {
    const entry = this.hintTripEntry(hint);
    const lineConf = this.getLineByCode().get(String(hint.lineCode).toUpperCase());
    if (!entry || !lineConf) return '';
    return directionsList(lineConf.directions)
      .find(name => this.normalizeTransitLabel(name) === entry[4]) || '';
  }

  // Aggiunge alle vetture del ciclo quelle per cui BusOne ha un dato PIÙ
  // NUOVO dell'ultimo visto dall'API TPL (avvio, vetture sfuggite al
  // campionamento, API bloccata). Sono marcate provisional: marker attenuato,
  // niente animazione, niente ritardo. Il primo dato TPL le sostituisce.
  mergeHintBuses(byVehicle) {
    const B = CONFIG.BUSONE;
    this.getFreshHints().forEach(h => {
      if (h.at - (this._tplSeenAt[h.vehicle] || 0) < B.NEWER_BY_MS) return;
      const lineConf = this.getLineByCode().get(String(h.lineCode).toUpperCase());
      let existing = byVehicle[h.vehicle];
      if (existing && existing.layover) {
        // Ancora al capolinea: la sosta dice di più. Altrimenti è ripartita.
        if (this.haversineMeters(existing.coords[0], existing.coords[1], h.coords[0], h.coords[1]) < CONFIG.LAYOVER.START_RADIUS_M) return;
        existing = null;
      }
      byVehicle[h.vehicle] = {
        ...(existing || {
          vehicle: h.vehicle, race: h.race, direction: h.direction,
          lineToken: `T${String(lineConf.code).padStart(2, '0')}`,
          destination: this.hintDestination(h), departure: '', isStarted: true,
          nextPasses: '', lineLabel: lineConf.label,
          lineColor: this.getLegendLineColor(lineConf.code), lineCode: lineConf.code
        }),
        coords: h.coords, scheduledTime: '', arrivalRaw: '', detectedAtStop: '',
        note: 'Posizione ritardata di circa un minuto (fonte BusOne)',
        provisional: true
      };
    });
  }

  // Posizione d'arco di ogni fermata lungo la shape della corsa, calcolata una
  // volta per corsa. Le fermate sono proiettate in sequenza (ognuna non prima
  // della precedente) così i percorsi che ripassano sulla stessa strada non
  // confondono l'ordine. Null finché l'indice fermate non è caricato.
  getTripProgress(match) {
    let entry = this._tripProgress.get(match.tripKey);
    if (entry) return entry;
    if (!this.stopsIndex.byCode.size) return null;
    const geom = this._geomFromPts(match.coordinates.map(pair => ({ lat: pair[1], lng: pair[0] })));
    let fromIdx = 0;
    const stopS = match.stopPattern.map(code => {
      const stop = this.stopsIndex.byCode.get(String(code));
      if (!stop) return null;
      const p = this.projectToTrack(geom, stop.lat, stop.lng, fromIdx);
      fromIdx = p.segIdx;
      return p.s;
    });
    entry = { geom, stopS };
    if (this._tripProgress.size > 400) this._tripProgress.clear();
    this._tripProgress.set(match.tripKey, entry);
    return entry;
  }

  // Fermata della corsa abbastanza avanti rispetto alla vettura da restare
  // "davanti" fino al ciclo successivo: lì mrcruns la riporta di sicuro.
  // Null se la corsa non coincide col GTFS o la vettura è fuori percorso
  // (la linea torna allora al campionamento completo).
  computeTargetStop(bus) {
    const pos = this.getTripPosition(bus);
    if (!pos) return null;
    this._tripPos.set(String(bus.vehicle), { tripKey: pos.match.tripKey, s: pos.s });
    const ahead = pos.s + 300;
    const idx = pos.stopS.findIndex(s => s !== null && s >= ahead);
    return String(pos.match.stopPattern[idx === -1 ? pos.match.stopPattern.length - 1 : idx]);
  }

  // Posizione della vettura lungo la sua corsa GTFS, o null se la corsa non
  // coincide o la vettura è fuori percorso.
  getTripPosition(bus, coords = bus.coords) {
    const match = this.getStaticTripMatch(bus);
    const progress = match ? this.getTripProgress(match) : null;
    if (!progress) return null;
    const last = this._tripPos.get(String(bus.vehicle));
    const expected = last && last.tripKey === match.tripKey ? null : this.getScheduledS(bus, match, progress.stopS);
    const p = expected === null
      ? this.projectNear(progress.geom, coords[0], coords[1], last && last.tripKey === match.tripKey ? last.s : null, 1000, 60)
      : this.projectNear(progress.geom, coords[0], coords[1], expected - 640, 1340, CONFIG.ANIM.OFF_ROUTE_M);
    return p.distM > 60 ? null : { match, geom: progress.geom, stopS: progress.stopS, s: p.s };
  }

  // Punto del percorso in cui la vettura dovrebbe essere, da orario e ritardo:
  // alla prima osservazione dice su quale ramo di un anello si trova.
  getScheduledS(bus, match, stopS) {
    const delay = this.computeDelayMinutes(bus);
    if (delay === null) return null;
    const now = new Date();
    const minute = this.minuteDiff(now.getHours() * 60 + now.getMinutes() - delay, match.startMinute);
    const next = match.timePattern.findIndex((t, i) => stopS[i] !== null && Number(t) >= minute);
    return next === -1 ? null : stopS[next];
  }

  // Campione ridotto che ruota a ogni ciclo: nel giro di pochi cicli copre
  // tutto il percorso con una frazione delle richieste. Serve a scoprire le
  // vetture che né il ciclo precedente né BusOne conoscono.
  sampleRotating(stops, target, phase) {
    const unique = [...new Set((Array.isArray(stops) ? stops : []).map(String).filter(Boolean))];
    const wanted = Math.max(0, Math.min(unique.length, Math.floor(Number(target) || 0)));
    const step = unique.length / (wanted || 1);
    const shift = (phase * 0.618) % 1;
    return Array.from({ length: wanted }, (_, i) => unique[Math.floor((i + shift) * step)]);
  }

  // ===== Indice fermate (nomi + coordinate) e marker sulla mappa =====

  // Carica prima l'indice statico generato dal GTFS. Il GeoJSON realtime resta
  // una rete di sicurezza solo se mancano codici o coordinate valide.
  async ensureStopsIndex() {
    if (this.stopsIndex.list.length) return this.stopsIndex;
    if (this.stopsIndex.loading) return this.stopsIndex.loading;

    this.stopsIndex.loading = (async () => {
      if (!this._knownStopCodes) {
        this._knownStopCodes = new Set(
          linesConfig.flatMap(l => Array.isArray(l.stops) ? l.stops : []).map(String)
        );
      }
      const staticRows = Array.isArray(staticStops)
        ? staticStops.filter(row => Array.isArray(row) && this._knownStopCodes.has(String(row[0])))
        : [];
      if (staticRows.length) {
        this._applyStopsIndex(staticRows);
        if (this.stopsIndex.byCode.size === this._knownStopCodes.size) {
          this.stopsIndex.loading = null;
          return this.stopsIndex;
        }
      }

      let stored = null;
      try { stored = JSON.parse(localStorage.getItem(CONFIG.STOPS.LS_KEY)); } catch {}
      const fresh = !!(stored && Array.isArray(stored.stops)
        && (Date.now() - (stored.ts || 0)) < CONFIG.STOPS.TTL_MS);
      if (!fresh) {
        try {
          const res = await fetch(CONFIG.STOPS.GEOJSON_URL);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const geojson = await res.json();
          stored = { ts: Date.now(), stops: this._extractStopsFromGeojson(geojson) };
          try { localStorage.setItem(CONFIG.STOPS.LS_KEY, JSON.stringify(stored)); } catch {}
        } catch (e) {
          // Rete giù o risposta rotta: feature degradata in silenzio,
          // si continua con l'eventuale copia scaduta.
          if (DEBUG) console.warn('Indice fermate non aggiornato:', e);
        }
      }
      if (stored && Array.isArray(stored.stops)) {
        const merged = new Map(staticRows.map(row => [String(row[0]), row]));
        stored.stops.forEach(row => {
          if (Array.isArray(row) && row.length >= 4) merged.set(String(row[0]), row);
        });
        this._applyStopsIndex(Array.from(merged.values()));
      }
      this.stopsIndex.loading = null;
      return this.stopsIndex;
    })();
    return this.stopsIndex.loading;
  }

  _extractStopsFromGeojson(geojson) {
    if (!this._knownStopCodes) {
      this._knownStopCodes = new Set(
        linesConfig.flatMap(l => Array.isArray(l.stops) ? l.stops : []).map(String)
      );
    }
    const out = [];
    const seen = new Set();
    const features = geojson && Array.isArray(geojson.features) ? geojson.features : [];
    features.forEach(f => {
      const props = f && f.properties;
      const code = props ? String(props.code || '') : '';
      if (!code || seen.has(code) || !this._knownStopCodes.has(code)) return;
      const coords = f.geometry && Array.isArray(f.geometry.coordinates) ? f.geometry.coordinates : null;
      if (!coords || coords.length < 2) return;
      seen.add(code);
      // Formato compatto per localStorage: [code, name, lat, lng]
      out.push([code, String(props.name || code), +(+coords[1]).toFixed(6), +(+coords[0]).toFixed(6)]);
    });
    return out;
  }

  _applyStopsIndex(rows) {
    const list = [];
    const byCode = new Map();
    rows.forEach(row => {
      if (!Array.isArray(row) || row.length < 4) return;
      const stop = {
        code: String(row[0]),
        name: String(row[1]),
        lat: +row[2],
        lng: +row[3],
        nameNorm: normalizeSearchText(row[1])
      };
      if (!Number.isFinite(stop.lat) || !Number.isFinite(stop.lng)) return;
      list.push(stop);
      byCode.set(stop.code, stop);
    });
    this.stopsIndex.list = list;
    this.stopsIndex.byCode = byCode;
    this.updateStopMarkers();
  }

  // Marker fermata: solo a zoom alto e solo nel viewport (con margine), con
  // tetto di sicurezza e diff per codice (si tocca solo il delta, niente churn
  // durante il pan). Disegnati su canvas (preferCanvas): i colori non passano
  // dal CSS, quindi vanno riletti dal tema con getCssVar e riapplicati al
  // cambio tema/skin (restyle:true).
  updateStopMarkers({ restyle = false } = {}) {
    const map = this.state.map;
    if (!map || !this.stopsLayer) return;
    const markers = this._stopMarkersByCode;
    const zoomOk = map.getZoom() >= CONFIG.STOPS.MIN_ZOOM;

    const wanted = [];
    if (zoomOk && this.stopsIndex.list.length) {
      const bounds = map.getBounds().pad(0.15);
      for (const stop of this.stopsIndex.list) {
        if (bounds.contains([stop.lat, stop.lng])) {
          wanted.push(stop);
          if (wanted.length >= CONFIG.STOPS.MAX_MARKERS) break;
        }
      }
    }
    const wantedCodes = new Set(wanted.map(s => s.code));

    const selectedCode = this.state.stopPanel.code;
    // Due stili calcolati UNA volta (getComputedStyle), non per ogni marker.
    const styleOn = this.getStopMarkerStyle(true);
    const styleOff = this.getStopMarkerStyle(false);
    for (const [code, marker] of [...markers]) {
      if (!wantedCodes.has(code)) {
        this.stopsLayer.removeLayer(marker);
        markers.delete(code);
      } else if (restyle) {
        marker.setStyle(code === selectedCode ? styleOn : styleOff);
      }
    }
    wanted.forEach(stop => {
      if (markers.has(stop.code)) return;
      // bubblingMouseEvents:false — il click NON deve risalire alla mappa,
      // dove il listener globale deselezionerebbe subito la fermata.
      const marker = L.circleMarker([stop.lat, stop.lng], {
        ...(stop.code === selectedCode ? styleOn : styleOff),
        renderer: this._stopsRenderer,
        pane: 'stopsPane',
        bubblingMouseEvents: false
      }).bindTooltip(stop.name, { direction: 'top', offset: [0, -6] });
      marker.on('click', () => this.selectStop(stop.code));
      marker.addTo(this.stopsLayer);
      markers.set(stop.code, marker);
    });

    if (markers.size > 0) this.maybeShowStopHint();
  }

  // Suggerimento una tantum alla prima comparsa dei marker fermata: i pallini
  // da soli non comunicano di essere toccabili (su touch niente hover/cursore).
  maybeShowStopHint() {
    if (this._stopHintShown) return;
    this._stopHintShown = true;
    const KEY = 'busmago:stopHintShown:v1';
    try {
      if (localStorage.getItem(KEY)) return;
      localStorage.setItem(KEY, '1');
    } catch {}
    this.showToast('Tocca una fermata per vedere gli arrivi', 'info', UI_ICONS.hint);
  }

  getStopMarkerStyle(isSelected) {
    // Anello blu brand (non grigio): deve leggersi come elemento interattivo.
    // Selezionata = pallino pieno invertito (riempimento brand, bordo surface).
    const brand = this.getCssVar('--brand') || '#0077ff';
    const surface = this.getCssVar('--surface') || '#ffffff';
    return {
      radius: isSelected ? 8 : 6,
      weight: 2,
      color: isSelected ? surface : brand,
      opacity: 0.9,
      fillColor: isSelected ? brand : surface,
      fillOpacity: 0.9
    };
  }

  _setStopMarkerSelected(code, isSelected) {
    const marker = this._stopMarkersByCode.get(String(code || ''));
    if (marker) marker.setStyle(this.getStopMarkerStyle(isSelected));
  }

  // ===== Pannello arrivi a fermata =====

  selectStop(stopCode) {
    const code = String(stopCode || '');
    if (!code) return;
    const prev = this.state.stopPanel.code;
    if (prev === code) return;
    if (prev) this._setStopMarkerSelected(prev, false);

    // Selezione esplicita di una fermata: il "torna alla fermata" della
    // vettura non deve più scattare (e deselectVehicle non deve riaprire
    // la fermata precedente); un eventuale aggancio vettura in sospeso
    // decade (l'utente ha cambiato obiettivo).
    this._returnToStopCode = null;
    this._pendingDeepLink = null;
    // Mutua esclusione col pannello vettura (il .info è unico).
    this.deselectVehicle();
    this.state.isFollowing = false;
    this.releaseWakeLock();

    const stop = this.stopsIndex.byCode.get(code) || null;
    this.state.stopPanel = { code, name: stop ? stop.name : code };
    this._setStopMarkerSelected(code, true);
    this.hapticSelect();

    // Prima richiesta subito (passa da rate-limiter, cache e inFlight
    // condivisi col ciclo); poi la fermata resta fresca perché refreshData
    // la mette in testa alla lista di ogni ciclo.
    this.fetchStopRuns(code, null, true).finally(() => {
      if (this.state.stopPanel.code === code) this.renderInfoPanel();
    });
    this.updateUrlHash();
    this.renderInfoPanel();
  }

  deselectStop() {
    const code = this.state.stopPanel.code;
    if (!code) return;
    this._setStopMarkerSelected(code, false);
    this.state.stopPanel = { code: null, name: null };
    this.updateUrlHash();
    this.renderInfoPanel();
  }

  // "3 min" → 3, "In transito" → 0, "HH:MM" → minuti da adesso (per ordinare
  // gli arrivi); null se non interpretabile.
  parseArrivalToMinutes(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    if (/^in transito$/i.test(s)) return 0;
    const m = /^(\d+)\s*min/i.exec(s);
    if (m) return parseInt(m[1], 10);
    const hm = /^(\d{1,2}):(\d{2})$/.exec(s);
    if (hm) {
      const now = new Date();
      let mins = (parseInt(hm[1], 10) * 60 + parseInt(hm[2], 10)) - (now.getHours() * 60 + now.getMinutes());
      if (mins < -60) mins += 1440; // orario oltre la mezzanotte
      return mins;
    }
    return null;
  }

  // Arrivi alla fermata selezionata, SOLO dalla cache (zero richieste extra):
  // le corse arrivano da mrcruns già scaricata. Raggruppati per linea e
  // destinazione (una riga con più orari), ordinati per arrivo più vicino.
  // Ritorna null se i dati non sono ancora mai arrivati.
  getStopArrivalItems(stopCode) {
    const entry = this.state.stopCache.entries[stopCode];
    const runs = entry && Array.isArray(entry.data) ? entry.data : null;
    if (!runs) return null;

    // Vetture già tracciate dall'app (linea attiva e intercettata dal
    // polling): le loro righe diventano cliccabili → tracking diretto.
    const trackedByVehicle = new Map();
    (this.state.lastEnrichedBuses || []).forEach(b => {
      if (b && b.vehicle) trackedByVehicle.set(String(b.vehicle), b);
    });

    const byKey = new Map();
    runs.forEach(r => {
      const lineCode = String(r.LineCode || '').trim().toUpperCase();
      const destRaw = String(r.Destination || '').trim();
      if (!lineCode && !destRaw) return;
      const arrivalRaw = String(r.ArrivalTime || '').trim();
      const eta = this.parseArrivalToMinutes(arrivalRaw);
      const key = `${lineCode}|${normalizeKey(destRaw)}`;
      let item = byKey.get(key);
      if (!item) {
        // Le linee fuori da lines.js (es. extraurbane in transito) non hanno
        // un colore in palette: badge neutro invece di un colore fuorviante.
        const isKnownLine = this.state.legendPaletteIndexByCode[lineCode] !== undefined;
        item = {
          lineCode: lineCode || '?',
          destinationKey: normalizeKey(destRaw),
          destinationLabel: destRaw,
          originLabel: '',
          times: [],
          note: '',
          isStarted: false,
          badgeColor: isKnownLine ? null : 'var(--text-muted)',
          knownLine: isKnownLine,
          etaMin: null,
          vehicleKey: null,
          pendingVehicle: null
        };
        byKey.set(key, item);
      }
      if (arrivalRaw && item.times.length < 4) item.times.push(arrivalRaw);
      if (!item.note && r.Note) item.note = String(r.Note).trim();
      if (r.IsStarted !== false) item.isStarted = true;
      if (eta !== null && (item.etaMin === null || eta < item.etaMin)) item.etaMin = eta;
      if (!item.vehicleKey && r.Vehicle) {
        const tracked = trackedByVehicle.get(String(r.Vehicle));
        if (tracked) item.vehicleKey = tracked.key;
      }
      // Vettura con matricola ma non (ancora) tracciata: la riga resta
      // cliccabile lo stesso, il tap attiva la linea e aggancia la vettura
      // al primo ciclo che la vede (solo linee note: le altre non sono
      // attivabili né tracciabili).
      if (item.knownLine && !item.pendingVehicle && r.Vehicle && r.IsStarted !== false) {
        item.pendingVehicle = String(r.Vehicle).trim();
      }
    });

    const items = [...byKey.values()];
    items.sort((a, b) => {
      const ea = a.etaMin === null ? Infinity : a.etaMin;
      const eb = b.etaMin === null ? Infinity : b.etaMin;
      if (ea !== eb) return ea - eb;
      return a.lineCode.localeCompare(b.lineCode, undefined, { numeric: true, sensitivity: 'base' });
    });
    return items;
  }

  // Badge età dati condiviso (stesso markup del pannello vettura, aggiornato
  // in place da updateInfoAgeBadge).
  buildAgeBadgeHtml() {
    const age = this.getAgeBadgeState();
    return `<span id="info-update-badge" class="info-age-badge ${age.offline ? 'info-age-badge--offline' : 'info-age-badge--online'}" title="${this.escapeHtmlAttribute(age.title)}">${age.text}</span>`;
  }

  buildStopPanelHtml() {
    const { code, name } = this.state.stopPanel;
    if (!code) return '';
    const items = this.getStopArrivalItems(code);
    let rows;
    if (items === null) {
      rows = `<div class="departures-empty">In attesa dati…</div>`;
    } else if (!items.length) {
      rows = `<div class="departures-empty">Nessuna corsa imminente</div>`;
    } else {
      rows = items.map(it => this.buildDepartureRowHtml(it)).join('');
    }
    const tplUrl = `https://realtime.tplfvg.it/?stopcode=${encodeURIComponent(code)}`;
    return `
      <div class="stop-panel">
        <div class="info-header">
          <div class="stop-panel-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="square" aria-hidden="true"><rect x="6" y="2.5" width="12" height="9" rx="1"/><path d="M12 11.5V22M8.5 22h7M9.5 7h5"/></svg></div>
          <div class="info-heading">
            <div class="info-destination">${this.escapeHtmlAttribute(name || code)}</div>
            <div class="info-subtitle">Fermata ${this.escapeHtmlAttribute(code)}</div>
          </div>
          ${this.buildAgeBadgeHtml()}
          ${(() => {
            const isFav = this.state.stopFavorites.set.has(code);
            const label = isFav ? 'Rimuovi dai preferiti' : 'Aggiungi ai preferiti';
            return `<button id="stop-fav-btn" class="vehicle-deselect-btn vehicle-collapse-toggle stop-fav-btn ${isFav ? 'is-active' : ''}" type="button" aria-pressed="${isFav ? 'true' : 'false'}" aria-label="${label}" title="${label}">${isFav ? UI_ICONS.starOn : UI_ICONS.starOff}</button>`;
          })()}
          ${this.buildShareButtonHtml()}
          <button id="stop-deselect-btn" class="vehicle-deselect-btn vehicle-collapse-toggle" type="button" aria-label="Chiudi pannello fermata" title="Chiudi">${UI_ICONS.close}</button>
        </div>
        <div class="departures-body">${rows}</div>
        <a class="stop-panel-tpl-link" href="${tplUrl}" target="_blank">Orari ufficiali TPL FVG ${UI_ICONS.external}</a>
      </div>`;
  }

  // Sezione FERMATE nella tendina della legenda: match per nome (senza
  // accenti/maiuscole) o per codice esatto, max SEARCH_MAX_RESULTS risultati.
  buildStopSearchResultsHtml(rawFilter) {
    const q = normalizeSearchText(rawFilter);
    if (q.length < 2) return '';
    if (!this.stopsIndex.list.length) {
      // Indice non ancora pronto: kick del caricamento e re-render al termine.
      this.ensureStopsIndex().then(() => {
        if ((this.state.legend.filterText || '').trim() && this.isLegendVisible()) {
          this.renderLegend({ skipInfoPanel: true });
        }
      });
      return `<div class="legend-header-row"><div class="legend-section-title legend-chip">FERMATE</div></div>
        <div class="stop-results-empty">Caricamento fermate…</div>`;
    }
    // Raccoglie TUTTI i match (~1400 fermate: costo trascurabile) e poi
    // ordina: tagliare prima dell'ordinamento perdeva i match migliori.
    // Match più vicino all'inizio del nome prima, a parità nome più corto.
    const matches = [];
    for (const stop of this.stopsIndex.list) {
      const at = stop.nameNorm.indexOf(q);
      if (at !== -1 || stop.code.toLowerCase() === q) {
        matches.push({ stop, rank: at }); // -1 = match sul codice, in cima
      }
    }
    matches.sort((a, b) => {
      // Le preferite salgono in cima ai risultati.
      const fa = this.state.stopFavorites.set.has(a.stop.code) ? 0 : 1;
      const fb = this.state.stopFavorites.set.has(b.stop.code) ? 0 : 1;
      if (fa !== fb) return fa - fb;
      if (a.rank !== b.rank) return a.rank - b.rank;
      return a.stop.name.length - b.stop.name.length;
    });
    const out = matches.slice(0, CONFIG.STOPS.SEARCH_MAX_RESULTS).map(m => m.stop);
    if (!out.length) return '';
    return `<div class="legend-header-row"><div class="legend-section-title legend-chip">FERMATE</div></div>
      <div class="stop-results">${out.map(s => this.buildStopResultRowHtml(s)).join('')}</div>`;
  }

  formatDistance(distMeters) {
    if (distMeters == null || !Number.isFinite(distMeters)) return '';
    if (distMeters < 1000) return `${distMeters} m`;
    return `${(distMeters / 1000).toFixed(1)} km`;
  }

  // Estrae esattamente target codici distinti distribuiti sull'intero elenco.
  // Viene usato sia dal campionamento iniziale sia dal diradamento adattivo:
  // tagliare la testa dell'array concentrerebbe tutte le richieste nella prima
  // metà del percorso quando molte linee sono attive.
  sampleUniformDistinct(stops, target) {
    const unique = [];
    const seenCodes = new Set();
    (Array.isArray(stops) ? stops : []).forEach(stopCode => {
      const code = String(stopCode || '');
      if (!code || seenCodes.has(code)) return;
      seenCodes.add(code);
      unique.push(code);
    });
    const wanted = Math.max(0, Math.min(unique.length, Math.floor(Number(target) || 0)));
    if (wanted === 0) return [];
    if (unique.length <= wanted) return unique;
    if (wanted === 1) return [unique[Math.floor((unique.length - 1) / 2)]];

    const picked = [];
    const usedIndexes = new Set();
    const lastIdx = unique.length - 1;
    for (let i = 0; i < wanted; i++) {
      let idx = Math.round((i / (wanted - 1)) * lastIdx);
      while (usedIndexes.has(idx) && idx < lastIdx) idx++;
      while (usedIndexes.has(idx) && idx > 0) idx--;
      if (usedIndexes.has(idx)) continue;
      usedIndexes.add(idx);
      picked.push(unique[idx]);
    }
    return picked;
  }

  // Riga fermata condivisa fra risultati di ricerca, fermate vicine e preferite
  // (stesso markup → stesso listener delegato .stop-result).
  buildStopResultRowHtml(s, distMeters = null) {
    const isFav = this.state.stopFavorites.set.has(s.code);
    const distStr = distMeters !== null ? this.formatDistance(distMeters) : '';
    const distHtml = distStr ? `<span class="stop-result-dist">${this.escapeHtmlAttribute(distStr)}</span>` : '';
    const icon = distMeters !== null
      ? '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5z"/></svg>'
      : (isFav
        ? '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M12 2.5l2.9 6.1 6.6.8-4.9 4.5 1.3 6.6L12 17.2l-5.9 3.3 1.3-6.6-4.9-4.5 6.6-.8z"/></svg>'
        : '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="square" aria-hidden="true"><rect x="6" y="2.5" width="12" height="9" rx="1"/><path d="M12 11.5V22M8.5 22h7M9.5 7h5"/></svg>');
    const iconCls = distMeters !== null ? 'stop-result-icon--nearby' : (isFav ? 'stop-result-icon--fav' : '');
    return `<button type="button" class="stop-result" data-stop-code="${this.escapeHtmlAttribute(s.code)}" data-lat="${s.lat}" data-lng="${s.lng}">
        <span class="stop-result-icon ${iconCls}" aria-hidden="true">${icon}</span>
        <span class="stop-result-name">${this.escapeHtmlAttribute(s.name)}</span>
        ${distHtml}
        <span class="stop-result-code">${this.escapeHtmlAttribute(s.code)}</span>
      </button>`;
  }

  // Sezione "FERMATE VICINE" in legenda basata sulla posizione GPS dell'utente.
  buildNearbyStopsHtml() {
    const uloc = this.state.userLocation;
    if (!uloc || !Number.isFinite(uloc.lat) || !Number.isFinite(uloc.lon)) return '';
    if (!this.stopsIndex.list.length) {
      this.ensureStopsIndex().then(() => {
        if (this.isLegendVisible()) this.renderLegend({ skipInfoPanel: true });
      });
      return '';
    }
    const withDist = [];
    for (const stop of this.stopsIndex.list) {
      const dist = Math.round(this.haversineMeters(uloc.lat, uloc.lon, stop.lat, stop.lng));
      withDist.push({ stop, dist });
    }
    withDist.sort((a, b) => a.dist - b.dist);
    // Prima un risultato per luogo: nodi come Piazza Goldoni hanno molte
    // paline a pochi metri e non devono occupare da soli tutta la sezione.
    // Se entro 1.2 km ci sono meno di cinque luoghi distinti, completiamo con
    // le altre paline in ordine di distanza.
    const withinRange = withDist.filter(item => item.dist <= 1200);
    const nearby = [];
    const deferred = [];
    const seenNames = new Set();
    withinRange.forEach(item => {
      const nameKey = normalizeSearchText(item.stop.name);
      if (nameKey && !seenNames.has(nameKey) && nearby.length < 5) {
        seenNames.add(nameKey);
        nearby.push(item);
      } else {
        deferred.push(item);
      }
    });
    for (const item of deferred) {
      if (nearby.length >= 5) break;
      nearby.push(item);
    }
    if (!nearby.length) return '';
    return `<div class="legend-header-row"><div class="legend-section-title legend-chip">FERMATE VICINE</div></div>
      <div class="stop-results">${nearby.map(item => this.buildStopResultRowHtml(item.stop, item.dist)).join('')}</div>`;
  }

  // Sezione "FERMATE PREFERITE" in legenda quando non si sta cercando:
  // accesso rapido persistente, speculare ai preferiti delle linee.
  buildFavoriteStopsHtml() {
    const favs = Array.from(this.state.stopFavorites.set);
    if (!favs.length) return '';
    if (!this.stopsIndex.list.length) {
      // Nomi e coordinate arrivano dall'indice: kick e re-render al termine.
      this.ensureStopsIndex().then(() => {
        if (this.isLegendVisible()) this.renderLegend({ skipInfoPanel: true });
      });
      return `<div class="legend-header-row"><div class="legend-section-title legend-chip">FERMATE PREFERITE</div></div>
        <div class="stop-results-empty">Caricamento fermate…</div>`;
    }
    const stops = favs
      .map(c => this.stopsIndex.byCode.get(c))
      .filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name, 'it'));
    if (!stops.length) return '';
    return `<div class="legend-header-row"><div class="legend-section-title legend-chip">FERMATE PREFERITE</div></div>
      <div class="stop-results">${stops.map(s => this.buildStopResultRowHtml(s)).join('')}</div>`;
  }

  // Selezione di una fermata dai risultati di ricerca: chiude la legenda,
  // porta la mappa sulla fermata (zoom ≥ soglia marker) e apre il pannello.
  goToStopFromSearch(code, lat, lng) {
    this.hideLegend();
    const map = this.state.map;
    if (map && Number.isFinite(lat) && Number.isFinite(lng)) {
      this.suppressMenuAutoCloseUntilMapSettles();
      map.setView([lat, lng], Math.max(CONFIG.STOPS.MIN_ZOOM + 1, map.getZoom()));
    }
    this.selectStop(code);
  }

  initToast() {
    this.toastDiv = document.createElement('div');
    this.toastDiv.className = 'toast-notification';
    document.body.appendChild(this.toastDiv);
  }

  // ===== Banner persistente di stato connessione =====
  // A differenza del toast (3s) resta visibile finché i dati non tornano
  // freschi: senza vettura selezionata era l'unico indicatore mancante.
  initConnectionBanner() {
    this.connectionBannerDiv = document.createElement('div');
    this.connectionBannerDiv.className = 'connection-banner';
    this.connectionBannerDiv.setAttribute('role', 'status');
    // Icona SVG statica + testo fisso: nessun contenuto esterno nell'HTML.
    this.connectionBannerDiv.innerHTML = `${UI_ICONS.warn}<span>Dati non aggiornati — problemi di connessione</span>`;
    document.body.appendChild(this.connectionBannerDiv);
  }

  isConnectionBannerVisible() {
    return !!(this.connectionBannerDiv && this.connectionBannerDiv.classList.contains('show'));
  }

  showConnectionBanner() {
    if (this.connectionBannerDiv) this.connectionBannerDiv.classList.add('show');
  }

  hideConnectionBanner() {
    if (this.connectionBannerDiv) this.connectionBannerDiv.classList.remove('show');
  }

  // Con l'API bloccata ma BusOne disponibile la mappa non è ferma: mostra
  // posizioni ritardate, e il banner lo dice.
  setConnectionBannerDelayed(delayed) {
    const span = this.connectionBannerDiv && this.connectionBannerDiv.querySelector('span');
    if (span) {
      span.textContent = delayed
        ? 'Posizioni ritardate di circa un minuto'
        : 'Dati non aggiornati — problemi di connessione';
    }
  }

  // ===== Deep-link (#linea= / #fermata= / #bus=linea:vettura) e condivisione =====

  // Attiva una linea come se fosse stata accesa dalla legenda (persistita).
  // Usata dai deep-link e dal follow di una vettura la cui linea non è
  // ancora selezionata. Ritorna false se il codice non è in lines.js.
  activateLine(code) {
    const target = String(code || '').trim().toUpperCase();
    const known = linesConfig.find(l => String(l.code).toUpperCase() === target);
    if (!known) return false;
    if (this.state.lineVisibility[known.code] !== true) {
      this.state.lineVisibility[known.code] = true;
      if (!this.state.directions.waitStartedAtByLine[known.code]) {
        this.state.directions.waitStartedAtByLine[known.code] = Date.now();
      }
      this.saveActiveLines();
    }
    return true;
  }

  initDeepLink() {
    let params;
    try { params = new URLSearchParams((location.hash || '').replace(/^#/, '')); } catch { return; }

    const activateLine = (code) => this.activateLine(code);

    const linea = params.get('linea');
    if (linea) activateLine(linea);

    const bus = params.get('bus');
    if (bus) {
      // Formato linea:vettura — la linea serve attiva, altrimenti il polling
      // non intercetterebbe mai quella vettura.
      const sep = bus.indexOf(':');
      const lineCode = sep === -1 ? '' : bus.slice(0, sep);
      const vehicle = sep === -1 ? '' : bus.slice(sep + 1).trim();
      if (lineCode && vehicle && activateLine(lineCode)) {
        this._pendingDeepLink = { vehicle, triesLeft: 8 };
      }
    }

    const fermata = params.get('fermata');
    if (fermata) {
      const code = fermata.trim();
      // L'indice serve per nome e coordinate: al termine si centra e si apre.
      this.ensureStopsIndex().then(() => {
        const stop = this.stopsIndex.byCode.get(code);
        if (stop && this.state.map) {
          this.suppressMenuAutoCloseUntilMapSettles();
          this.state.map.setView([stop.lat, stop.lng], Math.max(CONFIG.STOPS.MIN_ZOOM + 1, this.state.map.getZoom()));
        }
        this.selectStop(code);
      });
    }
  }

  // Scrive nella URL la selezione corrente (replaceState: la history resta
  // pulita). Vettura → #bus=linea:vettura; fermata → #fermata=codice.
  updateUrlHash() {
    let hash = '';
    if (this.state.stopPanel.code) {
      hash = `fermata=${encodeURIComponent(this.state.stopPanel.code)}`;
    } else {
      const bus = this.state.infoPanel ? this.state.infoPanel.selectedBus : null;
      if (bus && bus.lineCode && bus.vehicle && this.state.selectedVehicleKey) {
        hash = `bus=${encodeURIComponent(bus.lineCode)}:${encodeURIComponent(bus.vehicle)}`;
      }
    }
    try {
      history.replaceState(null, '', hash ? `#${hash}` : location.pathname + location.search);
    } catch {}
  }

  // Freccia "torna alla fermata": compare solo quando la vettura è stata
  // selezionata dal pannello fermata (_returnToStopCode).
  buildBackToStopButtonHtml() {
    if (!this._returnToStopCode) return '';
    return `<button id="vehicle-back-btn" class="vehicle-deselect-btn vehicle-collapse-toggle" type="button" aria-label="Torna alla fermata" title="Torna alla fermata">${UI_ICONS.back}</button>`;
  }

  // Bottone condividi (header pannello vettura e fermata; SVG in
  // currentColor, si adatta ai temi). Al massimo uno presente per volta.
  buildShareButtonHtml() {
    const icon = `<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11c.54.5 1.25.81 2.04.81a3 3 0 1 0-3-3c0 .24.04.47.09.7L8.04 9.81A2.99 2.99 0 0 0 3 12a3 3 0 0 0 5.04 2.19l7.12 4.16c-.05.21-.08.43-.08.65a2.92 2.92 0 1 0 2.92-2.92z"/></svg>`;
    return `<button id="share-btn" class="vehicle-deselect-btn vehicle-collapse-toggle" type="button" aria-label="Condividi link" title="Condividi">${icon}</button>`;
  }

  async shareSelection() {
    const url = location.href;
    try {
      if (navigator.share) {
        await navigator.share({ title: 'Bus Mago', url });
        return;
      }
      throw new Error('share-non-supportato');
    } catch (e) {
      if (e && e.name === 'AbortError') return; // condivisione annullata
      try {
        await navigator.clipboard.writeText(url);
        this.showToast('Link copiato negli appunti');
      } catch {
        this.showToast('Impossibile condividere il link', 'error');
      }
    }
  }

  // icon: SVG statico da UI_ICONS (mai input esterno); il messaggio resta testo.
  showToast(message, type = 'info', icon = '') {
    if (!this.toastDiv) return;
    this.toastDiv.textContent = message;
    if (icon) this.toastDiv.insertAdjacentHTML('afterbegin', icon);
    this.toastDiv.className = `toast-notification show ${type}`;
    // Hide after timeout (il timer del toast precedente non deve chiudere questo)
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
        if (this.toastDiv) this.toastDiv.classList.remove('show');
    }, CONFIG.UI.TOAST_DURATION_MS);
  }

  initVisibility() {
    linesConfig.forEach((l, idx) => {
      this.state.lineVisibility[l.code] = false;
      this.state.legendPaletteIndexByCode[l.code] = idx;
    });

    const idx3 = this.state.legendPaletteIndexByCode['3'];
    const idx10 = this.state.legendPaletteIndexByCode['10'];
    if (typeof idx3 === 'number' && typeof idx10 === 'number') {
      this.state.legendPaletteIndexByCode['3'] = idx10;
      this.state.legendPaletteIndexByCode['10'] = idx3;
    }
    // Unico punto che riassegna la palette: invalida la cache dei colori.
    if (this._lineColorCache) this._lineColorCache.clear();
  }

  setupEvents() {
    const map = this.state.map;

    const themeBtn = document.getElementById('theme-toggle-btn');
    if (themeBtn) {
      themeBtn.innerHTML = this.getThemeIconSvg(this.state.theme.mode);
      themeBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.hapticTap();
        this.setTheme(this.state.theme.mode === 'dark' ? 'light' : 'dark');
      });
    }

    const refreshBtn = document.getElementById('refresh-btn');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.hapticTap();
        this.hardRefreshData();
      });
    }
    
    // Map interaction
    map.on('zoomstart', () => this.handleInteraction());
    map.on('zoomend', () => {
      if (this.state.map) this.updateBusMarkers(this.state.lastEnrichedBuses);
    });
    // Marker fermata: ricalcolo del viewport a fine pan/zoom.
    map.on('moveend zoomend', () => this.updateStopMarkers());
    map.on('dragstart', () => {
        this.handleInteraction();
        this.state.isFollowing = false;
        this.releaseWakeLock();
    });
    map.on('click', (e) => {
      this.handleInteraction();
      const oe = e && e.originalEvent ? e.originalEvent : null;
      if (oe && oe._stopped) return;
      const t = oe && oe.target ? oe.target : null;
      if (t && t.closest) {
        if (t.closest('.leaflet-interactive, .leaflet-marker-icon, .leaflet-marker-shadow')) return;
      }
      this.deselectVehicle();
      this.deselectStop();
      this.state.isFollowing = false;
      this.releaseWakeLock();
    });

    // Menu toggle
    const menuToggle = document.getElementById('menu-toggle');
    if (menuToggle) {
        // Toglie il focus da input/bottone della barra di ricerca: senza,
        // l'alone :focus-within resterebbe acceso alla chiusura (il click sul
        // bottone o l'Escape non spostano da soli il focus fuori dalla barra).
        const blurSearchBar = () => {
            const bar = document.getElementById('map-search-bar');
            const active = document.activeElement;
            if (bar && active && bar.contains(active) && typeof active.blur === 'function') {
                active.blur();
            }
        };

        const toggleMenuFn = (e) => {
            if (e) {
              e.preventDefault();
              e.stopPropagation();
            }
            this.hapticTap();
            const willShow = !this.isLegendVisible();
            if (willShow) {
              this.legendDiv.style.display = 'block';
              this.renderLegend();
            } else {
              this.hideLegend();
              blurSearchBar();
            }
        };

        menuToggle.addEventListener('click', toggleMenuFn);

        const activeLinesBadge = document.getElementById('active-lines-badge');
        if (activeLinesBadge) {
          activeLinesBadge.addEventListener('click', toggleMenuFn);
        }

        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') return;
            if (this.isLegendVisible()) {
                this.hideLegend();
                blurSearchBar();
            }
        });
    }

    // Floating search bar — opens legend and filters lines
    const mapSearchInput = document.getElementById('map-search-input');
    if (mapSearchInput) {
      mapSearchInput.addEventListener('input', (e) => {
        this.state.legend.filterText = e.target.value;
        this.syncSearchClearBtn();
        if (!this.isLegendVisible()) {
          this.legendDiv.style.display = 'block';
        }
        this.renderLegend({ skipInfoPanel: true });
      });
      // Invio = ho finito di digitare: blur per far sparire la tastiera
      // su mobile (i risultati restano visibili nella legenda).
      mapSearchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          mapSearchInput.blur();
        }
      });
      mapSearchInput.addEventListener('focus', () => {
        // Preload dell'indice fermate: pronto per quando l'utente digita.
        this.ensureStopsIndex();
        if (!this.isLegendVisible()) {
          this.legendDiv.style.display = 'block';
          this.renderLegend();
        }
      });
    }
    const mapSearchClear = document.getElementById('map-search-clear');
    if (mapSearchClear) {
      mapSearchClear.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.hapticTap();
        if (mapSearchInput) {
          mapSearchInput.value = '';
          mapSearchInput.focus();
        }
        this.state.legend.filterText = '';
        this.syncSearchClearBtn();
        if (this.isLegendVisible()) this.renderLegend({ skipInfoPanel: true });
      });
    }

    // Stato rete del browser: offline → banner subito; online → si nasconde
    // (il primo ciclo buono conferma e azzera il contatore errori).
    window.addEventListener('offline', () => this.showConnectionBanner());
    window.addEventListener('online', () => this.hideConnectionBanner());

    // Custom zoom buttons (replace Leaflet built-in)
    const zoomInBtn = document.getElementById('zoom-in-btn');
    if (zoomInBtn) {
      zoomInBtn.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        this.hapticTap();
        if (this.state.map) this.state.map.zoomIn();
      });
    }
    const zoomOutBtn = document.getElementById('zoom-out-btn');
    if (zoomOutBtn) {
      zoomOutBtn.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        this.hapticTap();
        if (this.state.map) this.state.map.zoomOut();
      });
    }

    // Handle app visibility changes:
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        // When returning to foreground: reset EVERYTHING for fresh data!
        // Reset refresh control flags
        if (this.state.refreshControl.abortController) {
          this.state.refreshControl.abortController.abort();
        }
        this.state.refreshControl.abortController = null;
        this.state.refreshControl.inFlight = false;
        
        // Clear all caches to get fresh data immediately!
        this.state.stopCache = {
          entries: {},
          inFlight: {}
        };
        
        // Reset last known signature for directions to ensure fresh data
        this.state.directions.lastKnownSignature = '';
        
        // Set flag to force fresh data for first refresh!
        this.state.justResumedFromBackground = true;
        
        if (this.state.isFollowing && this.state.selectedVehicleKey) this.requestWakeLock();
        this.resumeOnboard();
        // Force immediate refresh with NO CACHE!
        this.scheduleNextRefresh(0);
      } else {
        // In background: FERMA del tutto il loop. Prima il timer di refresh
        // restava schedulato e continuava a interrogare l'API mentre l'app era
        // "chiusa"/in background — richieste sprecate che bruciavano il budget di
        // rate-limit, così al ritorno in foreground le mrcruns erano già bloccate
        // (vetture congelate). Ora alla riapertura si riparte da zero, pulito.
        if (this.state.uiTimers.refreshTimeout) {
          clearTimeout(this.state.uiTimers.refreshTimeout);
          this.state.uiTimers.refreshTimeout = null;
        }
        if (this.state.refreshControl.abortController) {
          this.state.refreshControl.abortController.abort();
        }
        this.state.refreshControl.inFlight = false;
        this.stopBusAnimator(); // niente rAF in background (riparte col refresh)
        this.releaseWakeLock();
      }
    });

    if (this.infoDiv) {
      // Touch swipe detection per il pannello mobile: swipe giù espande, swipe su comprime.
      let touchStartY = null;
      let touchStartX = null;
      this.infoDiv.addEventListener('touchstart', (e) => {
        if (e.touches && e.touches.length === 1) {
          touchStartY = e.touches[0].clientY;
          touchStartX = e.touches[0].clientX;
        }
      }, { passive: true });

      this.infoDiv.addEventListener('touchend', (e) => {
        if (touchStartY === null || !e.changedTouches || e.changedTouches.length !== 1) return;
        const deltaY = e.changedTouches[0].clientY - touchStartY;
        const deltaX = Math.abs(e.changedTouches[0].clientX - touchStartX);
        touchStartY = null;
        touchStartX = null;

        if (Math.abs(deltaY) > 40 && Math.abs(deltaY) > deltaX * 1.4) {
          if (deltaY > 0) {
            // Swipe verso il basso -> espandi
            if (this.state.selectedVehicleKey && this.state.infoPanel.collapsed) {
              this.toggleVehicleCollapsed();
            } else if (this.state.stopPanel.code && this.state.departures.collapsed) {
              this.toggleDeparturesCollapsed();
            }
          } else {
            // Swipe verso l'alto -> comprimi
            if (this.state.selectedVehicleKey && !this.state.infoPanel.collapsed) {
              this.toggleVehicleCollapsed();
            } else if (this.state.stopPanel.code && !this.state.departures.collapsed) {
              this.toggleDeparturesCollapsed();
            }
          }
        }
      }, { passive: true });

      this.infoDiv.addEventListener('click', (e) => {
        const t = e && e.target ? e.target : null;
        if (t && t.closest && t.closest('#info-sheet-handle')) {
          e.preventDefault();
          e.stopPropagation();
          if (this.state.selectedVehicleKey) this.toggleVehicleCollapsed();
          else if (this.state.stopPanel.code) this.toggleDeparturesCollapsed();
          return;
        }
        const chipBtn = t && t.closest ? t.closest('.info-line-chip[data-info-line]') : null;
        if (chipBtn) {
          e.preventDefault();
          e.stopPropagation();
          const lc = chipBtn.dataset.infoLine;
          if (lc === this.state.infoPanel.selectedInfoLine) {
            this.clearInfoLine();
          } else {
            // Un'unica vettura in circolazione su questa linea: selezionala
            // direttamente, come se si fosse premuta sulla mappa, invece di
            // limitarsi a filtrare le partenze.
            const busesOnLine = (this.state.lastEnrichedBuses || []).filter(b =>
              String(b.lineCode) === String(lc) && this.state.lineVisibility[b.lineCode] === true);
            if (busesOnLine.length === 1) {
              this.selectVehicleByKey(busesOnLine[0].key);
            } else {
              this.selectInfoLine(lc);
            }
          }
          return;
        }
        const action = t && t.closest ? t.closest('[data-action]') : null;
        if (action) {
          e.preventDefault();
          e.stopPropagation();
          if (action.dataset.action === 'line') this.openLineView(action.dataset.line);
          else this.openOnboardSheet(this.state.selectedVehicleKey);
          return;
        }
        if (t && t.closest && t.closest('#departures-toggle')) {
          e.preventDefault();
          e.stopPropagation();
          this.toggleDeparturesCollapsed();
          return;
        }
        if (t && t.closest && t.closest('#vehicle-collapse-toggle')) {
          e.preventDefault();
          e.stopPropagation();
          this.toggleVehicleCollapsed();
          return;
        }
        if (t && t.closest && t.closest('#stop-deselect-btn')) {
          e.preventDefault();
          e.stopPropagation();
          this.deselectStop();
          return;
        }
        if (t && t.closest && t.closest('#stop-fav-btn')) {
          e.preventDefault();
          e.stopPropagation();
          if (this.state.stopPanel.code) this.toggleStopFavorite(this.state.stopPanel.code);
          return;
        }
        if (t && t.closest && t.closest('#share-btn')) {
          e.preventDefault();
          e.stopPropagation();
          this.hapticTap();
          this.shareSelection();
          return;
        }
        if (t && t.closest && t.closest('#vehicle-back-btn')) {
          e.preventDefault();
          e.stopPropagation();
          this.hapticTap();
          this.deselectVehicle(); // torna alla fermata (_returnToStopCode)
          return;
        }
        const stopRow = t && t.closest ? t.closest('.vehicle-stop-row') : null;
        if (stopRow && stopRow.dataset.stopCode) {
          e.preventDefault();
          e.stopPropagation();
          this.hapticSelect();
          this.selectStop(stopRow.dataset.stopCode, stopRow.dataset.stopName || stopRow.dataset.stopCode);
          return;
        }
        const followRow = t && t.closest ? t.closest('[data-vehicle-key]') : null;
        if (followRow) {
          e.preventDefault();
          e.stopPropagation();
          // Dal pannello fermata: tracking della vettura, con ritorno alla
          // fermata alla deselezione.
          if (this.state.stopPanel.code) this._returnToStopCode = this.state.stopPanel.code;
          this.selectVehicleByKey(followRow.dataset.vehicleKey);
          return;
        }
        const pendingRow = t && t.closest ? t.closest('[data-pending-vehicle]') : null;
        if (pendingRow) {
          e.preventDefault();
          e.stopPropagation();
          // Nel frattempo la vettura può essere entrata nel tracking (la
          // riga può essere stantia di un ciclo): follow immediato.
          const already = (this.state.lastEnrichedBuses || []).find(b =>
            String(b.vehicle) === pendingRow.dataset.pendingVehicle);
          if (already) {
            if (this.state.stopPanel.code) this._returnToStopCode = this.state.stopPanel.code;
            this.selectVehicleByKey(already.key);
            return;
          }
          // Vettura non ancora tracciata: attiva la sua linea e lascia che
          // il primo ciclo che la vede la selezioni (stesso meccanismo del
          // deep-link #bus=). Il pannello fermata resta aperto nel frattempo.
          if (this.activateLine(pendingRow.dataset.pendingLine)) {
            if (this.state.stopPanel.code) this._returnToStopCode = this.state.stopPanel.code;
            this._pendingDeepLink = { vehicle: pendingRow.dataset.pendingVehicle, triesLeft: 8 };
            this.hapticSelect();
            this.showToast('Aggancio della vettura…');
            this.scheduleNextRefresh(0);
          }
          return;
        }
      });
    }
  }

  isLegendVisible() {
    if (!this.legendDiv) return false;
    const s = window.getComputedStyle(this.legendDiv);
    return s && s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
  }

  // Chiusura unica della legenda: qualunque via di uscita (toggle, Escape,
  // interazione mappa, selezione) pulisce anche la barra di ricerca, così
  // alla riapertura si riparte dall'elenco completo.
  hideLegend() {
    if (this.legendDiv) this.legendDiv.style.display = 'none';
    const input = document.getElementById('map-search-input');
    this.state.legend.filterText = '';
    if (input) {
      input.value = '';
      if (document.activeElement === input) input.blur();
    }
    this.syncSearchClearBtn();
  }

  // Mostra la ✕ nella barra solo quando c'è del testo da cancellare.
  syncSearchClearBtn() {
    const btn = document.getElementById('map-search-clear');
    const input = document.getElementById('map-search-input');
    if (btn) btn.style.display = input && input.value ? 'flex' : 'none';
  }

  updateKnownDirectionsFromStopData(stopDataMap) {
    const nextKnown = {};

    linesConfig.forEach(lineConf => {
      if (!lineConf || !lineConf.code) return;
      if (this.state.lineVisibility[lineConf.code] !== true) return;

      const stops = Array.isArray(lineConf.stops) ? lineConf.stops : [];
      stops.forEach(sCode => {
        const runs = stopDataMap && stopDataMap[sCode];
        if (!Array.isArray(runs)) return;
        runs.forEach(r => {
          if (((r.LineCode || '').toUpperCase()) !== lineConf.code) return;
          const lat = Number(r.Latitude || 0);
          const lon = Number(r.Longitude || 0);
          if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat === 0 || lon === 0) return;
          const destRaw = String(r.Destination || '').trim();
          const destKey = normalizeKey(destRaw);
          if (!destKey) return;

          if (!nextKnown[lineConf.code]) nextKnown[lineConf.code] = {};
          if (!nextKnown[lineConf.code][destKey]) nextKnown[lineConf.code][destKey] = destRaw || destKey;
        });
      });
    });

    this.setKnownDirections(nextKnown);
  }

  setKnownDirections(nextKnown) {
    const signatureParts = [];
    Object.keys(nextKnown).sort().forEach(lineCode => {
      const obj = nextKnown[lineCode];
      Object.keys(obj).sort().forEach(destKey => {
        signatureParts.push(`${lineCode}|${destKey}|${obj[destKey]}`);
      });
    });
    const nextSignature = signatureParts.join('||');
    const prevSignature = this.state.directions.lastKnownSignature || '';

    this.state.directions.knownByLine = nextKnown;
    this.state.directions.lastKnownSignature = nextSignature;

    const filterByLine = this.state.directions.filterByLine || {};
    Object.keys(filterByLine).forEach(lineCode => {
      const set = filterByLine[lineCode];
      if (!(set instanceof Set)) return;
      const knownForLine = nextKnown[lineCode] || null;
      const knownKeys = knownForLine ? Object.keys(knownForLine) : [];
      if (!knownForLine || knownKeys.length <= 1) return;
      const nextSet = new Set();
      knownKeys.forEach(k => {
        if (set.has(k)) nextSet.add(k);
      });
      if (nextSet.size === 0) return;
      filterByLine[lineCode] = nextSet;
    });

    if (nextSignature !== prevSignature && this.isLegendVisible()) {
      this.renderLegend();
    }
  }

  isDirectionAllowed(lineCode, destination) {
    const directions = this.state.directions || {};
    const modeByLine = directions.overrideModeByLine && typeof directions.overrideModeByLine === 'object' ? directions.overrideModeByLine : {};
    const mode = modeByLine[lineCode];
    if (mode === 'all') return true;

    const filterByLine = directions.filterByLine && typeof directions.filterByLine === 'object' ? directions.filterByLine : {};
    const defaultByLine = directions.defaultFilterByLine && typeof directions.defaultFilterByLine === 'object' ? directions.defaultFilterByLine : {};
    const baseSet = mode === 'set' ? filterByLine[lineCode] : defaultByLine[lineCode];
    if (!(baseSet instanceof Set) || baseSet.size === 0) return true;

    const destKey = normalizeKey(destination);
    return baseSet.has(destKey);
  }

  toggleDirectionFilter(lineCode, destKey) {
    if (!lineCode) return;
    const key = normalizeKey(destKey);
    if (!key) return;

    if (!this.state.directions.filterByLine) this.state.directions.filterByLine = {};
    if (!this.state.directions.overrideModeByLine) this.state.directions.overrideModeByLine = {};

    const mode = this.state.directions.overrideModeByLine[lineCode];
    const existing = this.state.directions.filterByLine[lineCode];
    const defaultSet = this.state.directions.defaultFilterByLine && this.state.directions.defaultFilterByLine[lineCode] instanceof Set
      ? this.state.directions.defaultFilterByLine[lineCode]
      : null;

    let next;
    if (mode === 'all') {
      next = new Set();
    } else if (mode === 'set') {
      next = existing instanceof Set ? new Set(existing) : (defaultSet instanceof Set ? new Set(defaultSet) : new Set());
    } else {
      next = defaultSet instanceof Set ? new Set(defaultSet) : new Set();
    }

    if (next.has(key)) next.delete(key);
    else next.add(key);

    const knownForLine = this.state.directions.knownByLine && this.state.directions.knownByLine[lineCode] ? this.state.directions.knownByLine[lineCode] : null;
    const knownKeys = knownForLine && typeof knownForLine === 'object' ? Object.keys(knownForLine) : [];
    if (knownKeys.length >= 2 && next.size >= knownKeys.length) {
      delete this.state.directions.filterByLine[lineCode];
      this.state.directions.overrideModeByLine[lineCode] = 'all';
      return;
    }

    if (next.size === 0) {
      delete this.state.directions.filterByLine[lineCode];
      this.state.directions.overrideModeByLine[lineCode] = 'all';
    } else {
      this.state.directions.filterByLine[lineCode] = next;
      this.state.directions.overrideModeByLine[lineCode] = 'set';
    }
  }

  clearDirectionFilter(lineCode) {
    if (!lineCode) return;
    if (!this.state.directions.overrideModeByLine) this.state.directions.overrideModeByLine = {};
    this.state.directions.overrideModeByLine[lineCode] = 'all';
    if (this.state.directions.filterByLine && this.state.directions.filterByLine[lineCode]) delete this.state.directions.filterByLine[lineCode];
  }

  handleInteraction() {
    if (this.state.suppressMenuAutoClose) return;
    this.state.userHasInteracted = true;
    if (this.legendDiv.style.display === 'block') {
      this.hideLegend();
    }
  }

  suppressMenuAutoCloseUntilMapSettles() {
    this.state.suppressMenuAutoClose = true;
    const map = this.state.map;
    let cleared = false;
    const clear = () => {
      if (cleared) return;
      cleared = true;
      this.state.suppressMenuAutoClose = false;
    };

    if (map) {
      map.once('moveend', clear);
      map.once('zoomend', clear);
    }

    setTimeout(clear, 1200);
  }

  // Seleziona una vettura per chiave, come se si fosse premuto il suo marker
  // sulla mappa: usata sia dal click sul marker sia dalla chip "Informazioni"
  // quando una linea ha una sola vettura in circolazione (selezione diretta,
  // senza passare dal solo filtro linea).
  selectVehicleByKey(key) {
    this.deselectStop(); // mutua esclusione col pannello fermata
    this.state.selectedVehicleKey = key;
    this.state.updateStatus.lastSelectedMoveAt = 0;
    this.state.isFollowing = true;
    this.hapticSelect(); // selezione bus: vibrazione netta
    this.requestWakeLock();
    // vehicleState viene POTATO da updateBusMarkers per le vetture senza
    // marker (= linee non attive), nello stesso ciclo che le arricchisce:
    // per le vetture selezionate dal pannello fermata va usato il fallback
    // su lastEnrichedBuses, che non è filtrato per visibilità.
    let cur = (this.state.vehicleState[key] && this.state.vehicleState[key].lastEnrichedBus) || null;
    if (!cur) cur = (this.state.lastEnrichedBuses || []).find(b => b.key === key) || null;
    // Selezione nuova: azzera la grazia anti-"corsa terminata" e, se la
    // vettura non ha uno stato noto, scarta l'eventuale bus precedente (la
    // grazia non deve mostrare le info di un'ALTRA vettura).
    this._selectedMissingCycles = 0;
    if (!cur && this.state.infoPanel) this.state.infoPanel.selectedBus = null;
    // Vettura di una linea non ancora selezionata (tipico: arrivi di un'altra
    // linea nel pannello fermata): senza attivare la linea il polling non la
    // intercetterebbe e al ciclo dopo risulterebbe "corsa terminata".
    if (cur && cur.lineCode && this.state.lineVisibility[cur.lineCode] !== true) {
      if (this.activateLine(cur.lineCode)) this.scheduleNextRefresh(0);
    }
    this.updateInfoFromBus(cur);
    // Dopo il pannello (la sua altezza sposta il centro) e sul marker visibile.
    if (cur && cur.coords) {
      this.state.lastFollowCoords = [cur.coords[0], cur.coords[1]];
      this.state.map.panTo(this.followCenter(L.latLng(this.getAnimatedCoords(key) || cur.coords)), { animate: true });
    }
    this.updateUrlHash();
    if (this.legendDiv.style.display === 'block') {
      this.hideLegend();
    }
    this.updateBusMarkers(this.state.lastEnrichedBuses);
  }

  deselectVehicle() {
    const hadVehicle = !!this.state.selectedVehicleKey;
    const hadInfoLine = !!(this.state.infoPanel && this.state.infoPanel.selectedInfoLine);
    if (!hadVehicle && !hadInfoLine) return;
    // Vettura selezionata DAL pannello fermata: alla deselezione si torna lì.
    const returnStop = hadVehicle ? this._returnToStopCode : null;
    this._returnToStopCode = null;
    if (hadVehicle) {
      this.releaseWakeLock();
      this.abortTimetableRequestsExcept();
      this.state.selectedVehicleKey = null;
      if (this.state.departures) this.state.departures.collapsed = true;
    }
    if (this.state.infoPanel) {
      this.state.infoPanel.selectedBus = null;
      this.state.infoPanel.selectedTrack = null;
      this.state.infoPanel.finishedTrip = false;
      this.state.infoPanel.selectedInfoLine = null;
    }
    this.updateUrlHash();
    this.renderInfoPanel();
    this.updateBusMarkers(this.state.lastEnrichedBuses);
    if (returnStop) this.selectStop(returnStop);
  }

  initUserLocation() {
    if ("geolocation" in navigator) {
      let userMarker = null;
      let userAccuracyCircle = null;
      let firstLocationUpdate = true;
      let lastLat = null;
      let lastLon = null;
  
      navigator.geolocation.watchPosition(position => {
        const lat = position.coords.latitude;
        const lon = position.coords.longitude;
        const accuracy = position.coords.accuracy;
        
        lastLat = lat;
        lastLon = lon;
        // Copia nello state: serve alla riga "Distanza da te" del pannello.
        this.state.userLocation = { lat, lon, accuracy };
        this.notePhonePosition(lat, lon, accuracy);

        if (userMarker) {
          userMarker.setLatLng([lat, lon]);
          userAccuracyCircle.setLatLng([lat, lon]);
          userAccuracyCircle.setRadius(accuracy);
        } else {
          userMarker = L.marker([lat, lon], {
            icon: L.divIcon({
              className: 'user-location-marker',
              // Colore via classe CSS: segue var(--brand) di tema/skin.
              html: '<div class="user-location-dot"></div>',
              iconSize: [20, 20],
              iconAnchor: [10, 10]
            })
          }).addTo(this.state.map).bindPopup("Areo qua! 📍");

          // Il cerchio è disegnato su canvas: il colore va letto dal tema e
          // riapplicato a ogni cambio skin/tema (restyleUserLocation).
          const brand = this.getCssVar('--locate') || '#3d8bff';
          userAccuracyCircle = L.circle([lat, lon], {
            color: brand,
            fillColor: brand,
            fillOpacity: 0.15,
            radius: accuracy,
            weight: 1
          }).addTo(this.state.map);
          this.state.userAccuracyCircle = userAccuracyCircle;
        }
        
        if (firstLocationUpdate) {
          firstLocationUpdate = false;
          // Link condiviso (#fermata=/#bus=) o selezione già attiva: il primo
          // fix non deve portare via la vista dall'oggetto aperto.
          if (!this.state.stopPanel.code && !this.state.selectedVehicleKey && !this._pendingDeepLink) {
            this.suppressMenuAutoCloseUntilMapSettles();
            this.state.map.setView([lat, lon], 15);
          }
        }

        // "Fermate vicine" in legenda: ridisegno solo se ci si è spostati
        // davvero (con alta precisione i fix arrivano anche ogni secondo).
        const lr = this._legendLocAt;
        const movedForLegend = !lr || this.haversineMeters(lr[0], lr[1], lat, lon) > 25;
        if (movedForLegend && this.isLegendVisible() && !(this.state.legend.filterText || '').trim()) {
          this._legendLocAt = [lat, lon];
          this.renderLegend({ skipInfoPanel: true });
        }
      }, error => {
        if (DEBUG) console.warn("Geolocation access denied or error: " + error.message);
      }, {
        enableHighAccuracy: true,
        maximumAge: 10000,
        timeout: 10000
      });
      
      // Recenter button logic
      const recenterBtn = document.getElementById('recenter-btn');
      if (recenterBtn) {
        recenterBtn.style.display = 'flex';
        recenterBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (lastLat !== null && lastLon !== null) {
            this.hapticTap();
            this.suppressMenuAutoCloseUntilMapSettles();
            this.state.map.setView([lastLat, lastLon], 15);
          } else {
            this.showToast("Posizione non ancora rilevata. Controlla i permessi.", "error");
          }
        });
      }
    }
  }

  renderLegend({ skipInfoPanel = false } = {}) {
    if (!this.legendDiv) return;
    const prevScrollTop = this.legendDiv.scrollTop;
    let html = '<div class="sheet-handle" aria-hidden="true"></div>';
    if (this.state.uiTimers.directionsStatusTimeout) {
      clearTimeout(this.state.uiTimers.directionsStatusTimeout);
      this.state.uiTimers.directionsStatusTimeout = null;
    }
    
    const favoritesOnly = this.legendDiv.dataset.favoritesOnly === '1';
    const viewMode = this.state.legend.viewMode === 'list' ? 'list' : 'grid';
    const filterValue = (this.state.legend.filterText || '').trim();
    const iconTarget = viewMode === 'grid' ? 'list' : 'grid';
    const iconLabel = iconTarget === 'list' ? 'Passa a lista' : 'Passa a griglia';
    const svgGrid = `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><g fill="currentColor"><rect x="3" y="3" width="4" height="4" rx="1"/><rect x="10" y="3" width="4" height="4" rx="1"/><rect x="17" y="3" width="4" height="4" rx="1"/><rect x="3" y="10" width="4" height="4" rx="1"/><rect x="10" y="10" width="4" height="4" rx="1"/><rect x="17" y="10" width="4" height="4" rx="1"/><rect x="3" y="17" width="4" height="4" rx="1"/><rect x="10" y="17" width="4" height="4" rx="1"/><rect x="17" y="17" width="4" height="4" rx="1"/></g></svg>`;
    const svgList = `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><g fill="currentColor"><circle cx="6" cy="6" r="1.5"/><rect x="9" y="5" width="12" height="2" rx="1"/><circle cx="6" cy="12" r="1.5"/><rect x="9" y="11" width="12" height="2" rx="1"/><circle cx="6" cy="18" r="1.5"/><rect x="9" y="17" width="12" height="2" rx="1"/></g></svg>`;
    const iconSvg = iconTarget === 'list' ? svgList : svgGrid;

    // Search is handled by the external #map-search-input in the floating search bar

    // Aspetto (skin) toggle: Moderno | Classico
    const skinMode = this.state.skin.mode === 'classic' ? 'classic' : 'modern';
    html += `<div class="legend-skin-row">
              <span class="legend-skin-label">Aspetto</span>
              <div class="legend-skin-toggle" role="group" aria-label="Scegli aspetto">
                <button type="button" class="legend-skin-opt ${skinMode === 'classic' ? 'is-active' : ''}" data-skin-opt="classic" aria-pressed="${skinMode === 'classic' ? 'true' : 'false'}">Classico</button>
                <button type="button" class="legend-skin-opt ${skinMode === 'modern' ? 'is-active' : ''}" data-skin-opt="modern" aria-pressed="${skinMode === 'modern' ? 'true' : 'false'}">Glossy</button>
              </div>
            </div>`;

    const filterText = normalizeSearchText(this.state.legend.filterText);

    // Preferiti + Deseleziona tutte: una riga, mezza colonna ciascuno
    html += `<div class="legend-actions-row">
              <button id="favorites-only-btn" class="legend-action-btn legend-action-toggle ${favoritesOnly ? 'is-active' : ''}" type="button" aria-pressed="${favoritesOnly ? 'true' : 'false'}">PREFERITI</button>
              <button id="clear-all-lines" type="button">Deseleziona tutte</button>
            </div>`;

    const groupKeys = (this.state.legend && this.state.legend.groupKeys instanceof Set) ? this.state.legend.groupKeys : new Set();
    const uniActive = groupKeys.has('UNI');
    const fsActive = groupKeys.has('FS');
    const barcolaActive = groupKeys.has('BARCOLA');
    html += `<hr class="legend-grid-separator">`;
    // Tre cerchi a tutta larghezza per entrambi i temi
    html += `<div class="legend-group-row">
              <button id="legend-group-uni" class="legend-group-btn ${uniActive ? 'is-active' : ''}" type="button" aria-label="Gruppo UNI" aria-pressed="${uniActive ? 'true' : 'false'}"><img class="legend-group-icon" src="img/units.webp" alt=""></button>
              <button id="legend-group-fs" class="legend-group-btn ${fsActive ? 'is-active' : ''}" type="button" aria-label="Gruppo FS" aria-pressed="${fsActive ? 'true' : 'false'}"><img class="legend-group-icon" src="img/icona_fs.webp" alt=""></button>
              <button id="legend-group-barcola" class="legend-group-btn ${barcolaActive ? 'is-active' : ''}" type="button" aria-label="Gruppo BARCOLA" aria-pressed="${barcolaActive ? 'true' : 'false'}"><img class="legend-group-icon" src="img/barcola.webp" alt=""></button>
            </div>`;
    html += `<hr class="legend-grid-separator">`;

    const activeLineCodes = Object.keys(this.state.lineVisibility).filter(k => this.state.lineVisibility[k] === true);
    if (activeLineCodes.length > 0) {
      html += `<div class="legend-header-row">
                <div class="legend-section-title legend-chip">SELEZIONATE & DIREZIONI</div>
              </div>`;
      html += `<div class="selected-lines-panel">`;

      const expanded = this.state.directions ? this.state.directions.expandedLineCode : null;
      const knownByLine = (this.state.directions && this.state.directions.knownByLine) ? this.state.directions.knownByLine : {};
      const filterByLine = (this.state.directions && this.state.directions.filterByLine) ? this.state.directions.filterByLine : {};
      const defaultFilterByLine = (this.state.directions && this.state.directions.defaultFilterByLine) ? this.state.directions.defaultFilterByLine : {};
      const overrideModeByLine = (this.state.directions && this.state.directions.overrideModeByLine) ? this.state.directions.overrideModeByLine : {};
      const waitStartedAtByLine = (this.state.directions && this.state.directions.waitStartedAtByLine) ? this.state.directions.waitStartedAtByLine : {};
      const now = Date.now();
      let nextRerenderInMs = null;

      activeLineCodes.forEach(lineCode => {
        const lineColor = this.getLegendLineColor(lineCode);
        const known = knownByLine[lineCode] && typeof knownByLine[lineCode] === 'object' ? knownByLine[lineCode] : {};
        const userSet = filterByLine[lineCode] instanceof Set ? filterByLine[lineCode] : null;
        const defaultSet = defaultFilterByLine[lineCode] instanceof Set ? defaultFilterByLine[lineCode] : null;
        const overrideMode = overrideModeByLine && typeof overrideModeByLine === 'object' ? overrideModeByLine[lineCode] : null;

        const knownKeys = Object.keys(known);
        knownKeys.sort((a, b) => {
          const la = String(known[a] || a);
          const lb = String(known[b] || b);
          return la.localeCompare(lb);
        });

        let summary = 'Tutte';
        const knownSet = new Set(knownKeys);
        let effectiveSelectedSet = null;

        if (knownKeys.length === 0) {
          let startedAt = Number(waitStartedAtByLine[lineCode] || 0);
          if (!startedAt) {
            startedAt = now;
            waitStartedAtByLine[lineCode] = now;
          }
          const age = startedAt > 0 ? (now - startedAt) : 0;
          const remaining = CONFIG.UI.DIRECTIONS_EMPTY_AFTER_MS - age;
          if (remaining > 0) {
            nextRerenderInMs = nextRerenderInMs === null ? remaining : Math.min(nextRerenderInMs, remaining);
          }
          summary = age >= CONFIG.UI.DIRECTIONS_EMPTY_AFTER_MS ? 'Nessuna vettura in circolazione' : 'In attesa dati…';
        } else if (knownKeys.length === 1) {
          summary = String(known[knownKeys[0]] || knownKeys[0]);
        } else {
          let baseSet = null;
          if (overrideMode === 'all') baseSet = null;
          else if (overrideMode === 'set') baseSet = userSet;
          else baseSet = defaultSet;

          if (baseSet instanceof Set && baseSet.size > 0) {
            const presentSelected = new Set();
            baseSet.forEach(k => { if (knownSet.has(k)) presentSelected.add(k); });
            if (presentSelected.size > 0) {
              if (presentSelected.size >= knownKeys.length) effectiveSelectedSet = null;
              else effectiveSelectedSet = presentSelected;
            } else {
              effectiveSelectedSet = baseSet; // direzione scelta, ora senza vetture
            }
          }

          if (effectiveSelectedSet instanceof Set && effectiveSelectedSet.size > 0) {
            const selected = Array.from(effectiveSelectedSet);
            selected.sort((a, b) => {
              const la = String(known[a] || a);
              const lb = String(known[b] || b);
              return la.localeCompare(lb);
            });
            const first = selected[0];
            const firstLabel = String(known[first] || first);
            summary = selected.length > 1 ? `${firstLabel} +${selected.length - 1}` : firstLabel;
          }
        }

        const isExpandable = knownKeys.length >= 2;
        const isExpanded = isExpandable && expanded === lineCode;
        if (!isExpandable && this.state.directions.expandedLineCode === lineCode) this.state.directions.expandedLineCode = null;

        html += `<div class="selected-line-tile" style="--line-color:${lineColor};">`;
        if (isExpandable) {
          html += `<button type="button" class="selected-line-toggle" data-line="${this.escapeHtmlAttribute(lineCode)}" aria-expanded="${isExpanded ? 'true' : 'false'}">
                    <span class="selected-line-code">${this.escapeHtmlAttribute(lineCode)}</span>
                    <span class="selected-line-meta">${this.escapeHtmlAttribute(summary)}</span>
                    <span class="selected-line-chevron" aria-hidden="true"></span>
                  </button>`;
        } else {
          html += `<div class="selected-line-static" aria-label="Linea ${this.escapeHtmlAttribute(lineCode)}">
                    <span class="selected-line-code">${this.escapeHtmlAttribute(lineCode)}</span>
                    <span class="selected-line-meta">${this.escapeHtmlAttribute(summary)}</span>
                    <span class="selected-line-spacer" aria-hidden="true"></span>
                  </div>`;
        }

        if (isExpanded) {
          const allActive = !(effectiveSelectedSet instanceof Set && effectiveSelectedSet.size > 0);
          html += `<div class="selected-line-menu" role="group" aria-label="Direzioni ${this.escapeHtmlAttribute(lineCode)}">`;
          knownKeys.forEach(destKey => {
            const label = String(known[destKey] || destKey);
            const active = allActive || (effectiveSelectedSet instanceof Set && effectiveSelectedSet.has(destKey));
            html += `<button type="button" class="selected-line-chip ${active ? 'is-active' : ''}" data-line="${this.escapeHtmlAttribute(lineCode)}" data-dest="${this.escapeHtmlAttribute(destKey)}">${this.escapeHtmlAttribute(label)}</button>`;
          });
          html += `<button type="button" class="selected-line-chip ${allActive ? 'is-active' : ''}" data-line="${this.escapeHtmlAttribute(lineCode)}" data-dest="__ALL__">Tutte</button>`;
          html += `</div>`;
        }

        html += `</div>`;
      });

      html += `</div>`;
      html += `<hr class="legend-grid-separator">`;

      if (nextRerenderInMs !== null) {
        this.state.uiTimers.directionsStatusTimeout = setTimeout(() => {
          if (this.isLegendVisible()) this.renderLegend();
        }, Math.max(0, Math.ceil(nextRerenderInMs + 25)));
      }
    }

    // Risultati fermate PRIMA del blocco linee: la barra promette
    // "Cerca linea o fermata" e chi cerca per nome cerca quasi sempre una fermata.
    // Senza filtro, compaiono le fermate vicine (se GPS attivo) e le preferite.
    if (filterValue) {
      html += this.buildStopSearchResultsHtml(filterValue);
    } else {
      html += this.buildNearbyStopsHtml();
      html += this.buildFavoriteStopsHtml();
    }

    html += `<div class="legend-header-row">
              <div class="legend-section-title legend-chip">LINEE</div>
              <button id="legend-view-toggle" class="legend-view-toggle legend-chip" type="button" aria-label="${iconLabel}" title="${iconLabel}">${iconSvg}</button>
            </div>`;

    // Lines
    html += `<div class="legend-lines legend-lines--${viewMode}">`;
    const NIGHT_CODES = ["A", "B", "C", "D"];
    const nowHour = new Date().getHours();
    const isNightTime = nowHour >= 22 || nowHour < 6;
    const rawLines = Array.isArray(linesConfig) ? [...linesConfig] : [];
    const idx17 = rawLines.findIndex(l => l && l.code === '17');
    const idx17s = rawLines.findIndex(l => l && l.code === '17/');
    if (idx17 !== -1 && idx17s !== -1 && idx17 > idx17s) {
      const tmp = rawLines[idx17]; rawLines[idx17] = rawLines[idx17s]; rawLines[idx17s] = tmp;
    }
    // At night, move night lines to the top; by day keep them at the bottom
    const nightLines = rawLines.filter(l => l && NIGHT_CODES.includes(l.code));
    const dayLines   = rawLines.filter(l => l && !NIGHT_CODES.includes(l.code));
    const orderedLines = isNightTime ? [...nightLines, ...dayLines] : [...dayLines, ...nightLines];

    let separatorAdded = false;
    let renderedLineCount = 0;
    orderedLines.forEach(l => {
      const isFavorite = this.state.favorites.set.has(l.code);
      if (favoritesOnly && !isFavorite) return;
      if (filterText) {
        // Stessa normalizzazione della ricerca fermate: senza accenti/maiuscole.
        const hay = normalizeSearchText(`${l.code} ${l.label} ${directionsList(l.directions).join(' ')}`);
        if (!hay.includes(filterText)) return;
      }

      // Separatore notte/giorno solo DOPO i filtri e solo fra due tile
      // effettivamente mostrate (prima poteva restare un <hr> orfano).
      const isNight = NIGHT_CODES.includes(l.code);
      if (!separatorAdded && renderedLineCount > 0 && isNight !== isNightTime) {
        html += '<hr class="legend-grid-separator">';
        separatorAdded = true;
      }

      const safeKey = this.escapeHtmlAttribute(l.code);
      const activeClass = this.state.lineVisibility[l.code] ? 'active-line' : '';
      const favSymbol = isFavorite ? UI_ICONS.starOn : UI_ICONS.starOff;
      const favClass = isFavorite ? 'is-favorite' : '';
      const title = this.escapeHtmlAttribute(l.label || l.code);
      const pressed = this.state.lineVisibility[l.code] ? 'true' : 'false';
      const tileColor = this.getLegendLineColor(l.code);
      const dirsArr = directionsList(l.directions);
      const dirsText = dirsArr.join(' • ');
      const hasLabel = l.label && l.label !== l.code;
      const lineName = hasLabel ? l.label : (dirsText || l.code);
      const subText = hasLabel ? dirsText : '';
      renderedLineCount++;
      const listMeta = viewMode === 'list'
        ? `<span class="legend-line-meta"><span class="legend-line-name"><span>${this.escapeHtmlAttribute(lineName)}</span></span>${subText ? `<span class="legend-line-dirs"><span>${this.escapeHtmlAttribute(subText)}</span></span>` : ''}</span>`
        : '';
      html += `<div class="legend-line-tile ${activeClass}" style="--line-color:${tileColor};" title="${title}">
                <button type="button" class="legend-line-select" data-key="${safeKey}" aria-pressed="${pressed}">
                  <span class="legend-line-code">${this.escapeHtmlAttribute(l.code)}</span>
                  ${listMeta}
                </button>
                <button type="button" class="fav-btn legend-line-fav ${favClass}" data-fav="${safeKey}" aria-label="Preferito ${title}">${favSymbol}</button>
              </div>`;
    });
    html += `</div>`;
    if (renderedLineCount === 0) {
      html += `<div class="stop-results-empty">${filterText ? 'Nessuna linea trovata' : 'Nessuna linea nei preferiti'}</div>`;
    }

    // "Select All"
    const allSelected = Object.keys(this.state.lineVisibility)
      .every(k => this.state.lineVisibility[k]);

    html += `<button id="select-all-lines-btn" class="legend-action-btn legend-action-toggle ${allSelected ? 'is-active' : ''}" type="button" aria-pressed="${allSelected ? 'true' : 'false'}">SELEZIONA TUTTO</button>`;

    this.legendDiv.innerHTML = html;
    this.legendDiv.scrollTop = prevScrollTop;

    // Add Listeners
    this.setupLegendListeners();
    if (!skipInfoPanel) this.renderInfoPanel();
    if (viewMode === 'list') this._initMarqueeItems();
  }

  _initMarqueeItems() {
    // Continuous ticker: duplicate text so the loop is seamless (span = [text][gap][text]),
    // animate translateX(0 → -50%) at a fixed pixel/s speed so all items scroll equally fast.
    const SPEED_PX_S = 38;   // pixels per second — same for every item
    const GAP = '    •    '; // "    •    "
    requestAnimationFrame(() => {
      const wrappers = this.legendDiv
        ? this.legendDiv.querySelectorAll('.legend-line-name, .legend-line-dirs')
        : [];
      wrappers.forEach(wrapper => {
        const span = wrapper.querySelector('span');
        if (!span) return;
        // Reset to plain text before measuring (strip any previous duplication)
        if (span._tickerOriginal !== undefined) {
          span.textContent = span._tickerOriginal;
        }
        span.classList.remove('scrolling');
        span.style.removeProperty('--ticker-dur');
        const textW = span.scrollWidth;
        const containerW = wrapper.clientWidth;
        if (textW <= containerW + 4) return; // fits — no ticker needed
        // Store original and duplicate: [text][gap][text]
        span._tickerOriginal = span.textContent;
        span.textContent = span._tickerOriginal + GAP + span._tickerOriginal;
        // One "cycle" = scrollWidth/2 pixels (one copy + one gap)
        const oneCycleW = span.scrollWidth / 2;
        const dur = oneCycleW / SPEED_PX_S;
        span.style.setProperty('--ticker-dur', `${dur.toFixed(2)}s`);
        span.classList.add('scrolling');
      });
    });
  }

  preserveLegendScroll(anchorEl, action) {
    if (!this.legendDiv || !anchorEl || typeof action !== 'function') {
      if (typeof action === 'function') action();
      return;
    }
    const container = this.legendDiv;
    const containerRect = container.getBoundingClientRect();
    const beforeTop = anchorEl.getBoundingClientRect().top - containerRect.top;
    action();
    const afterRect = container.getBoundingClientRect();
    const afterTop = anchorEl.getBoundingClientRect().top - afterRect.top;
    const delta = afterTop - beforeTop;
    if (Number.isFinite(delta) && delta !== 0) container.scrollTop += delta;
  }

  preserveLegendScrollByLineKey(lineKey, action) {
    if (!this.legendDiv || !lineKey || typeof action !== 'function') {
      if (typeof action === 'function') action();
      return;
    }
    const container = this.legendDiv;
    const selectorKey = (window.CSS && typeof window.CSS.escape === 'function') ? window.CSS.escape(String(lineKey)) : String(lineKey).replace(/"/g, '\\"');
    const anchorBefore = container.querySelector(`button.legend-line-select[data-key="${selectorKey}"]`);
    if (!anchorBefore) {
      action();
      return;
    }
    const containerRect = container.getBoundingClientRect();
    const beforeTop = anchorBefore.getBoundingClientRect().top - containerRect.top;
    action();
    const anchorAfter = container.querySelector(`button.legend-line-select[data-key="${selectorKey}"]`);
    if (!anchorAfter) return;
    const afterRect = container.getBoundingClientRect();
    const afterTop = anchorAfter.getBoundingClientRect().top - afterRect.top;
    const delta = afterTop - beforeTop;
    if (Number.isFinite(delta) && delta !== 0) container.scrollTop += delta;
  }

  setupLegendListeners() {
    this.legendDiv.querySelectorAll('.stop-result').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.goToStopFromSearch(
          btn.dataset.stopCode,
          parseFloat(btn.dataset.lat),
          parseFloat(btn.dataset.lng)
        );
      });
    });

    const viewToggle = document.getElementById('legend-view-toggle');
    if (viewToggle) {
      viewToggle.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.state.legend.viewMode = this.state.legend.viewMode === 'list' ? 'grid' : 'list';
        this.saveLegendView();
        this.renderLegend({ skipInfoPanel: true });
      });
    }

    this.legendDiv.querySelectorAll('[data-skin-opt]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.setSkin(btn.dataset.skinOpt);
      });
    });

    const favoritesOnlyBtn = document.getElementById('favorites-only-btn');
    if (favoritesOnlyBtn) {
      const enabledNow = this.legendDiv.dataset.favoritesOnly === '1';
      favoritesOnlyBtn.classList.toggle('is-active', enabledNow);
      favoritesOnlyBtn.setAttribute('aria-pressed', enabledNow ? 'true' : 'false');

      favoritesOnlyBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (this.state.legend.groupKeys instanceof Set) this.state.legend.groupKeys.clear();
        this.recomputeGroupDefaultFilters();
        this.saveLegendGroupKeys();

        const enabled = this.legendDiv.dataset.favoritesOnly !== '1';
        this.legendDiv.dataset.favoritesOnly = enabled ? '1' : '0';

        if (enabled) {
          this.state.favorites.snapshot = { ...this.state.lineVisibility };
          Object.keys(this.state.lineVisibility).forEach(k => {
            this.state.lineVisibility[k] = this.state.favorites.set.has(k);
          });
          this.updateBusMarkers(this.state.lastEnrichedBuses);
          this.updateTrackStyles();
          this.saveActiveLines();
        } else {
          if (this.state.favorites.snapshot) {
            this.state.lineVisibility = { ...this.state.favorites.snapshot };
            this.state.favorites.snapshot = null;
            this.updateBusMarkers(this.state.lastEnrichedBuses);
            this.updateTrackStyles();
            this.saveActiveLines();
          }
        }

        this.renderLegend();
        this.scheduleNextRefresh(0);
      });
    }

    const favButtons = this.legendDiv.querySelectorAll('button.fav-btn[data-fav]');
    favButtons.forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const k = btn.getAttribute('data-fav');
        if (k) this.toggleFavorite(k);
      });
    });

    // Clear All Button
    const clearAllBtn = document.getElementById('clear-all-lines');
    if (clearAllBtn) {
        clearAllBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.hapticSuccess();
            if (this.state.legend.groupKeys instanceof Set) this.state.legend.groupKeys.clear();
            this.recomputeGroupDefaultFilters();
            this.saveLegendGroupKeys();
            Object.keys(this.state.lineVisibility).forEach(k => {
              this.state.lineVisibility[k] = false;
              if (this.legendDiv.dataset.favoritesOnly === '1' && this.state.favorites.snapshot) {
                this.state.favorites.snapshot[k] = false;
              }
            });
            this.updateBusMarkers(this.state.lastEnrichedBuses);
            this.updateTrackStyles();
            this.saveActiveLines();
            this.renderLegend();
            this.scheduleNextRefresh(0);
        });
    }

    // Query unica: riusata sia per "Seleziona tutte" sia per il binding dei click sotto.
    const lineButtons = this.legendDiv.querySelectorAll('button.legend-line-select[data-key]');

    // Select All
    const selectAllBtn = document.getElementById('select-all-lines-btn');
    if (selectAllBtn) {
      const allSelectedNow = Object.keys(this.state.lineVisibility)
        .every(k => this.state.lineVisibility[k] === true);
      selectAllBtn.classList.toggle('is-active', allSelectedNow);
      selectAllBtn.setAttribute('aria-pressed', allSelectedNow ? 'true' : 'false');

      selectAllBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();

        this.hapticSuccess();
        const allSelectedNext = !Object.keys(this.state.lineVisibility)
          .every(k => this.state.lineVisibility[k] === true);

        const now = Date.now();
        lineButtons.forEach(btn => {
          const k = btn.getAttribute('data-key');
          if (!k) return;
          this.state.lineVisibility[k] = allSelectedNext;
          if (this.legendDiv.dataset.favoritesOnly === '1' && this.state.favorites.snapshot) {
            this.state.favorites.snapshot[k] = allSelectedNext;
          }
          if (allSelectedNext) {
            if (!this.state.directions.waitStartedAtByLine[k]) this.state.directions.waitStartedAtByLine[k] = now;
          }
          btn.setAttribute('aria-pressed', allSelectedNext ? 'true' : 'false');
          const tile = btn.closest('.legend-line-tile');
          if (tile) tile.classList.toggle('active-line', allSelectedNext);
        });
        if (!allSelectedNext) this.state.directions.expandedLineCode = null;

        selectAllBtn.classList.toggle('is-active', allSelectedNext);
        selectAllBtn.setAttribute('aria-pressed', allSelectedNext ? 'true' : 'false');

        this.updateBusMarkers(this.state.lastEnrichedBuses);
        this.updateTrackStyles();
        this.saveActiveLines();
        this.renderLegend();
        this.scheduleNextRefresh(0);
      });
    }

    lineButtons.forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();

        const k = btn.getAttribute('data-key');
        if (!k) return;

        this.hapticToggle();
        this.preserveLegendScrollByLineKey(k, () => {
          const next = !this.state.lineVisibility[k];
          this.state.lineVisibility[k] = next;
          if (this.legendDiv.dataset.favoritesOnly === '1' && this.state.favorites.snapshot) {
            this.state.favorites.snapshot[k] = next;
          }
          btn.setAttribute('aria-pressed', next ? 'true' : 'false');

          const tile = btn.closest('.legend-line-tile');
          if (tile) tile.classList.toggle('active-line', next);

          if (next) {
            if (!this.state.directions.waitStartedAtByLine[k]) this.state.directions.waitStartedAtByLine[k] = Date.now();
          } else {
            if (this.state.directions.expandedLineCode === k) this.state.directions.expandedLineCode = null;
          }

          if (selectAllBtn) {
            const allSelectedNow = Object.keys(this.state.lineVisibility)
              .every(key => this.state.lineVisibility[key] === true);
            selectAllBtn.classList.toggle('is-active', allSelectedNow);
            selectAllBtn.setAttribute('aria-pressed', allSelectedNow ? 'true' : 'false');
          }

          this.updateBusMarkers(this.state.lastEnrichedBuses);
          this.updateTrackStyles();
          this.saveActiveLines();
          this.renderLegend();
          this.scheduleNextRefresh(0);
        });
      });
    });

    const groupUniBtn = document.getElementById('legend-group-uni');
    if (groupUniBtn) {
      groupUniBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.toggleLegendGroupKey('UNI');
        this.updateBusMarkers(this.state.lastEnrichedBuses);
        this.updateTrackStyles();
        this.saveActiveLines();
        this.renderLegend();
        this.scheduleNextRefresh(0);
      });
    }

    const groupFsBtn = document.getElementById('legend-group-fs');
    if (groupFsBtn) {
      groupFsBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.toggleLegendGroupKey('FS');
        this.updateBusMarkers(this.state.lastEnrichedBuses);
        this.updateTrackStyles();
        this.saveActiveLines();
        this.renderLegend();
        this.scheduleNextRefresh(0);
      });
    }

    const groupBarcolaBtn = document.getElementById('legend-group-barcola');
    if (groupBarcolaBtn) {
      groupBarcolaBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.toggleLegendGroupKey('BARCOLA');
        this.updateBusMarkers(this.state.lastEnrichedBuses);
        this.updateTrackStyles();
        this.saveActiveLines();
        this.renderLegend();
        this.scheduleNextRefresh(0);
      });
    }

    const selectedLineToggles = this.legendDiv.querySelectorAll('button.selected-line-toggle[data-line]');
    selectedLineToggles.forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const lineCode = btn.getAttribute('data-line');
        if (!lineCode) return;
        const expanded = this.state.directions ? this.state.directions.expandedLineCode : null;
        this.state.directions.expandedLineCode = expanded === lineCode ? null : lineCode;
        this.renderLegend({ skipInfoPanel: true });
      });
    });

    const selectedLineChips = this.legendDiv.querySelectorAll('button.selected-line-chip[data-line][data-dest]');
    selectedLineChips.forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const lineCode = btn.getAttribute('data-line');
        const dest = btn.getAttribute('data-dest');
        if (!lineCode || !dest) return;
        if (dest === '__ALL__') this.clearDirectionFilter(lineCode);
        else this.toggleDirectionFilter(lineCode, dest);
        // Il tracciato della direzione riaccesa compare subito, non al prossimo giro.
        this.processTracks(this.state.lastStopDataMap || {});
        this.updateBusMarkers(this.state.lastEnrichedBuses);
        this.updateTrackStyles();
        this.renderLegend();
      });
    });
  }

  // Cadenza dei giri completi quando non li detta la fermata spia.
  getRefreshIntervalMs() {
    const activeLineCount = Object.keys(this.state.lineVisibility).filter(k => this.state.lineVisibility[k] === true).length;

    if (activeLineCount > CONFIG.REFRESH.MANY_LINES_THRESHOLD) return CONFIG.REFRESH.MANY_LINES_MS;
    return CONFIG.REFRESH.NORMAL_MS;
  }

  // probe = true: il prossimo passo è la sonda leggera. Non scavalca mai un
  // giro completo già richiesto (linea accesa, fermata aperta, ripresa).
  scheduleNextRefresh(delayMs, probe = false) {
    if (probe && this._fullPending) return;
    if (this.state.uiTimers.refreshTimeout) {
      clearTimeout(this.state.uiTimers.refreshTimeout);
      this.state.uiTimers.refreshTimeout = null;
    }
    // App in background: niente polling (il ciclo interrotto al passaggio in
    // background lo riarmava dal suo finally). Riparte da visibilitychange.
    if (document.hidden) return;

    this._fullPending = !probe;
    const ms = typeof delayMs === 'number' ? delayMs : this.getRefreshIntervalMs();
    this.state.uiTimers.refreshTimeout = setTimeout(() => {
      if (probe) this.probeTick();
      else this.refreshData();
    }, ms);
  }

  scheduleProbe() {
    this.scheduleNextRefresh(CONFIG.REFRESH.PROBE_MS, true);
  }

  // ===== Sonda: quando sono cambiate le posizioni =====

  heartbeatPositions(runs) {
    const out = new Map();
    (runs || []).forEach(r => {
      if (r.IsStarted && r.Latitude && r.Vehicle) out.set(`${r.Vehicle}|${r.Race}`, `${r.Latitude},${r.Longitude}`);
    });
    return out;
  }

  // Spia = la fermata del giro con più vetture in arrivo. "In transito" non
  // conta: quella vettura sta per sparire dall'elenco.
  pickHeartbeat(stopCodes) {
    let best = null;
    stopCodes.forEach(code => {
      const entry = this.state.stopCache.entries[code];
      if (!entry || (entry.okAt || 0) < this._batchAt) return;
      const coming = entry.data.filter(r => !/transito/i.test(r.ArrivalTime || ''));
      const count = this.heartbeatPositions(coming).size;
      if (count && (!best || count > best.count)) best = { code, count, positions: this.heartbeatPositions(entry.data) };
    });
    return best;
  }

  // Una fermata spia e quella aperta nel pannello. Se la
  // spia mostra posizioni nuove il blocco GPS è cambiato: giro completo.
  // Con l'API in errore prova una fermata: insistere con i giri completi
  // allungherebbe un blocco.
  async probeTick() {
    const control = this.state.refreshControl;
    if (document.hidden || control.inFlight) return; // refreshData si riprogramma da sé
    const hb = this._heartbeat;
    const failing = this.state.connection.consecutiveErrors > 0 && this._testStop;
    if (!failing && (!hb || Date.now() - this._sweepAt >= CONFIG.REFRESH.FULL_MAX_MS)) return this.refreshData();

    const seq = control.requestSeq;
    const controller = new AbortController();
    control.abortController = controller;
    const deadline = setTimeout(() => controller.abort(), CONFIG.REFRESH.PROBE_TIMEOUT_MS);
    const startedAt = Date.now();
    const stops = failing ? [failing] : [...new Set([hb.code, this.state.stopPanel.code].filter(Boolean))];
    stops.forEach(code => {
      const entry = this.state.stopCache.entries[code];
      if (entry) entry.expiresAt = startedAt - 1;
    });
    await Promise.all(stops.map(code => this.fetchStopRuns(code, controller.signal, true)));
    clearTimeout(deadline);
    // Superata da un giro completo, dal background o da una ripresa.
    if (document.hidden || seq !== control.requestSeq || control.abortController !== controller) return;

    const entry = this.state.stopCache.entries[stops[0]];
    const answered = entry && (entry.okAt || 0) >= startedAt;
    if (failing && !answered) {
      this.noteRefreshError(new Error('Nessuna risposta dal server'));
      // Le posizioni di riserva (BusOne) continuano ad aggiornarsi.
      this.fetchBusOneHints();
      const cachedMap = {};
      Object.keys(this.state.lastStopDataMap || {}).forEach(code => {
        cachedMap[code] = this.staleRuns(this.state.stopCache.entries[code]);
      });
      const enriched = await this.renderCycle(cachedMap, seq);
      if (!enriched || document.hidden) return;
      this.setConnectionBannerDelayed(enriched.some(b => b.provisional));
      return this.scheduleProbe();
    }
    if (failing || !answered) return this.refreshData(); // sonda fallita: decide il giro completo
    const positions = this.heartbeatPositions(entry.data);
    const common = [...positions.keys()].filter(k => hb.positions.has(k));
    if (!common.length || common.some(k => positions.get(k) !== hb.positions.get(k))) {
      this._batchAt = startedAt;
      this.scheduleNextRefresh(CONFIG.REFRESH.BATCH_SETTLE_MS);
      return;
    }
    hb.positions = positions;
    // Nessun cambio: ciò che è sulla mappa è ancora l'ultimo dato disponibile.
    this.state.updateStatus.lastSuccessAt = Date.now();
    this.renderInfoPanel();
    this.scheduleProbe();
  }

  // ===== Vettura seguita: posizione dall'endpoint Runs =====

  // Chi è a bordo ha la precedenza sulla vettura selezionata.
  getFastBus() {
    const key = this._onboard ? this._onboard.vehicle : this.state.selectedVehicleKey;
    const bus = (this.state.lastEnrichedBuses || []).find(b => b.key === key);
    return bus && bus.vehicle && !bus.provisional && !bus.layover ? bus : null;
  }

  // Dove chiedere Runs: la prima fermata davanti alla vettura in cui il suo
  // orario programmato non è ancora passato. Lì è anche la prima della sua
  // linea, perché l'orario di chi la precede è già scaduto.
  getRunsQuery(bus) {
    const ahead = this.getStopsAhead(bus);
    const now = new Date();
    const nowMinute = now.getHours() * 60 + now.getMinutes();
    const item = ahead && ahead.exact ? ahead.stops.find(s => Number.isFinite(s.scheduledMinute)
      && this.minuteDiff(s.scheduledMinute, nowMinute) >= 1) : null;
    return item ? { code: String(item.stop.code), minute: item.scheduledMinute } : null;
  }

  // a - b in minuti, a cavallo della mezzanotte (-720..719).
  minuteDiff(a, b) {
    return (((a - b) % 1440) + 2160) % 1440 - 720;
  }

  matchRun(runs, bus, minute) {
    const dist = r => this.haversineMeters(bus.coords[0], bus.coords[1], r.Latitude, r.Longitude);
    return (Array.isArray(runs) ? runs : [])
      .filter(r => r.IsStarted && r.Latitude && r.Line === bus.lineToken && r.Direction === bus.direction
        && Math.abs(this.minuteDiff(this.parseScheduledMinute(r.Time), minute)) <= 1 && dist(r) <= CONFIG.RUNS.MAX_JUMP_M)
      .sort((a, b) => dist(a) - dist(b))[0] || null;
  }

  // Ciclo a parte: un giro completo può durare molti secondi.
  async fastTick() {
    if (document.hidden || this._fastBusy || this.state.connection.consecutiveErrors || !this.getFastBus()) return;
    this._fastBusy = true;
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), CONFIG.REFRESH.PROBE_TIMEOUT_MS);
    await this.refreshFastVehicle(controller.signal);
    clearTimeout(deadline);
    this._fastBusy = false;
  }

  // Non rifiuta mai: senza un fix Runs valido resta il dato di mrcruns.
  async refreshFastVehicle(signal) {
    const bus = this.getFastBus();
    const query = bus ? this.getRunsQuery(bus) : null;
    if (query) await this.fetchRunsFix(bus, query, signal);
  }

  // Le altre vetture, a turno da quella chiesta da più tempo. Prima quelle
  // inquadrate; con le richieste che avanzano anche quelle fuori, così sono già
  // aggiornate quando si sposta la mappa. Usano la coda di mrcruns, passando davanti al giro completo: la
  // connessione riservata resta alla vettura seguita. Non prima che un giro sia
  // arrivato in fondo (avvio, refresh manuale), né se l'API è in difficoltà.
  async fleetTick() {
    if (document.hidden || this._fleetActive >= CONFIG.RUNS.FLEET_PARALLEL || !this._fleetReady || this.state.connection.consecutiveErrors) return;
    const next = this.pickFleetQuery();
    if (!next) return;
    this._fleetActive++;
    const controller = new AbortController();
    let deadline = null;
    await this._withConnection(true, () => {
      deadline = setTimeout(() => controller.abort(), CONFIG.REFRESH.PROBE_TIMEOUT_MS);
      return this.fetchRunsFix(next.bus, next.query, controller.signal);
    });
    clearTimeout(deadline);
    this._fleetActive--;
  }

  pickFleetQuery() {
    const map = this.state.map;
    if (!map) return null;
    const now = Date.now();
    const askedAt = b => this._runsAskedAt.get(b.vehicle) || 0;
    const followed = this.getFastBus();
    const bounds = map.getBounds().pad(0.1);
    const waiting = (this.state.lastEnrichedBuses || [])
      .filter(b => b.vehicle && b !== followed && !b.provisional && !b.layover && this.state.busMarkers[b.key]
        && now - askedAt(b) >= CONFIG.RUNS.FLEET_EVERY_MS)
      .sort((a, b) => bounds.contains(b.coords) - bounds.contains(a.coords) || askedAt(a) - askedAt(b));
    for (const bus of waiting) {
      this._runsAskedAt.set(bus.vehicle, now);
      const query = this.getRunsQuery(bus);
      if (query) return { bus, query };
    }
    return null;
  }

  async fetchRunsFix(bus, query, signal) {
    try {
      await this._rateSlot();
      const response = await fetch(`https://realtime.tplfvg.it/API/v1.0/polemonitor/Runs?StopCode=${encodeURIComponent(query.code)}&_=${Date.now()}`, { signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const runs = await response.json();
      if (signal.aborted) return;
      const run = this.matchRun(runs, bus, query.minute);
      if (run) this.applyFastFix(bus.key, bus.race, run);
      this.applyPassingRuns(runs, query.code, bus);
    } catch (err) {
      if (DEBUG && err && err.name !== 'AbortError') console.warn('Runs non disponibile:', err);
    }
  }

  // La stessa risposta contiene spesso altre vetture visibili dirette lì.
  applyPassingRuns(runs, stopCode, asked) {
    if (!Array.isArray(runs)) return;
    const lines = new Set(runs.map(r => `${r.Line}|${r.Direction}`));
    (this.state.lastEnrichedBuses || []).forEach(b => {
      if (b.key === asked.key || !b.vehicle || b.provisional || b.layover || !this.state.busMarkers[b.key]
        || !lines.has(`${b.lineToken}|${b.direction}`)) return;
      const ahead = this.getStopsAhead(b);
      const item = ahead && ahead.exact ? ahead.stops.find(s => String(s.stop.code) === stopCode) : null;
      const run = item ? this.matchRun(runs, b, item.scheduledMinute) : null;
      if (!run) return;
      this._runsAskedAt.set(b.vehicle, Date.now());
      this.applyFastFix(b.key, b.race, run);
    });
  }

  applyFastFix(key, race, run) {
    const buses = this.state.lastEnrichedBuses || [];
    const index = buses.findIndex(b => b.key === key);
    const bus = buses[index];
    if (!bus || bus.race !== race || bus.layover) return;
    let coords = [Number(run.Latitude.toFixed(6)), Number(run.Longitude.toFixed(6))];
    this.noteTplPosition(bus, coords);
    if (this.isPhoneDriving(bus)) return;
    // Stesso punto a meno dell'arrotondamento diverso fra i due endpoint.
    if (this.haversineMeters(coords[0], coords[1], bus.coords[0], bus.coords[1]) < 3) coords = bus.coords;
    const now = Date.now();
    const last = this._fastFixes.get(bus.vehicle);
    const continuing = last && last.race === bus.race && now - last.at < CONFIG.RUNS.HOLD_MS;
    // Al primo aggancio Runs può essere ancora indietro: si aspetta che superi
    // la posizione già mostrata invece di far arretrare la vettura.
    const rec = this.state.anim.byKey[key];
    if (rec && !continuing) {
      const p = this.projectNear(rec.geom, coords[0], coords[1], rec.lastFixS, CONFIG.RUNS.MAX_JUMP_M, CONFIG.ANIM.OFF_ROUTE_M);
      if (p.distM <= CONFIG.ANIM.OFF_ROUTE_M && p.s < rec.lastFixS - 5) return;
    }
    this.applyPosition(bus, coords);
  }

  // Posizione nuova di una vettura già sulla mappa (Runs o telefono a bordo).
  applyPosition(bus, coords) {
    const key = bus.key;
    const now = Date.now();
    const buses = this.state.lastEnrichedBuses;
    const index = buses.indexOf(bus);
    this._fastFixes.set(bus.vehicle, { race: bus.race, coords, at: now });
    this._tplSeenAt[bus.vehicle] = now;
    // Solo la posizione: minuti e ritardo restano quelli di mrcruns, con il
    // loro seenAt.
    const updated = this.enrichBus({ ...bus, coords, carried: false, fixAt: now, fixEvery: CONFIG.RUNS.FIX_EVERY_S });
    const next = buses.map((b, i) => (i === index ? updated : b));
    const isSelected = this.state.selectedVehicleKey === key;
    // Le vetture animate le disegna l'animatore: niente ridisegno generale.
    if (isSelected || !this.state.anim.byKey[key]) this.updateBusMarkers(next);
    else this.state.lastEnrichedBuses = next;
    this.syncBusAnimator();
    if (isSelected) this.noteSelectedUpdate(updated);
    if (this._onboard && this._onboard.vehicle === key) this.updateOnboard();
    this.renderSheet();
  }

  // ===== Posizioni bloccate a corsa scaduta =====

  // Quando TPL ha mostrato l'ultima volta la vettura in un punto diverso.
  noteTplPosition(bus, coords) {
    const last = this._tplMoves.get(bus.vehicle);
    const same = last && last.race === bus.race;
    if (same && this.haversineMeters(last.coords[0], last.coords[1], coords[0], coords[1]) < 3) return;
    this._tplMoves.set(bus.vehicle, { race: bus.race, coords, at: Date.now(), moved: !!same });
  }

  isFrozen(bus) {
    const move = this._tplMoves.get(bus.vehicle);
    if (!move || move.race !== bus.race || bus.provisional || bus.layover || this.isPhoneDriving(bus)) return false;
    const match = this.getStaticTripMatch(bus);
    if (!match) return false;
    const now = new Date();
    const late = this.minuteDiff(now.getHours() * 60 + now.getMinutes(), match.startMinute + Number(match.timePattern[match.timePattern.length - 1]));
    if (late < 0 || (now - move.at < CONFIG.FROZEN.AFTER_MS && (move.moved || late < CONFIG.FROZEN.END_GRACE_MIN))) return false;
    const pos = this.getTripPosition(bus);
    return !pos || pos.geom.total - pos.s > CONFIG.LAYOVER.NEAR_END_M; // in fondo è arrivata, non bloccata
  }

  // Il marker della vettura su cui si viaggia segue adesso il telefono.
  isPhoneDriving(bus) {
    const phone = this._phone;
    const move = this._tplMoves.get(bus.vehicle);
    return !!(phone && this._onboard && this._onboard.vehicle === bus.key && phone.race === bus.race
      && Date.now() - phone.usedAt < CONFIG.RUNS.HOLD_BEHIND_MS
      && move && Date.now() - move.at >= CONFIG.FROZEN.PHONE_AFTER_MS);
  }

  // A bordo, con la posizione TPL bloccata: la vettura è dov'è il telefono.
  // Vale solo se il telefono sta viaggiando sul percorso della corsa, davanti
  // all'ultima posizione nota: chi aspetta alla fermata non la tira a sé.
  notePhonePosition(lat, lon, accuracy) {
    const F = CONFIG.FROZEN;
    const bus = this._onboard && (this.state.lastEnrichedBuses || []).find(b => b.key === this._onboard.vehicle);
    if (!bus || bus.race !== this._onboard.race || bus.provisional || bus.layover || !(accuracy <= F.PHONE_ACCURACY_M)) return;
    const pos = this.getTripPosition(bus);
    if (!pos) return;
    const now = Date.now();
    const here = this.projectNear(pos.geom, lat, lon, pos.s, F.PHONE_AHEAD_M, CONFIG.ANIM.OFF_ROUTE_M);
    if (here.distM > CONFIG.ANIM.OFF_ROUTE_M) { this._phone = null; return; }
    if (!this._phone || this._phone.race !== bus.race) this._phone = { race: bus.race, s: here.s, at: now, locked: false, usedAt: 0 };
    const phone = this._phone;
    if (this.haversineMeters(lat, lon, bus.coords[0], bus.coords[1]) <= F.PHONE_NEAR_M) phone.locked = true;
    if (now - phone.at >= 10000) {
      const mps = (here.s - phone.s) / ((now - phone.at) / 1000);
      if (mps >= F.PHONE_MIN_MPS && mps <= 2 * CONFIG.ANIM.MAX_SPEED_MPS) phone.locked = true;
      phone.s = here.s;
      phone.at = now;
    }
    const move = this._tplMoves.get(bus.vehicle);
    const stuck = this.isFrozen(bus) || (move && now - move.at >= F.PHONE_AFTER_MS);
    if (!phone.locked || !stuck || here.s < pos.s - 60 || here.s - pos.s > F.PHONE_AHEAD_M || now - phone.usedAt < F.PHONE_EVERY_MS) return;
    phone.usedAt = now;
    // Fermi, il GPS oscilla: il marker non arretra.
    this.applyPosition(bus, here.s > pos.s ? [lat, lon] : bus.coords);
  }

  // Età mostrata nel pannello: per una vettura è quella della sua posizione,
  // non dell'ultima risposta del server (che può riguardare altre fermate).
  getAgeBadgeState() {
    const { lastSuccessAt, lastErrorAt } = this.state.updateStatus;
    if ((lastErrorAt || 0) > (lastSuccessAt || 0)) {
      return { offline: true, text: 'offline', title: 'Aggiornamento non riuscito: dati non aggiornati' };
    }
    const bus = this.state.stopPanel.code ? null : this.state.infoPanel.selectedBus;
    let at = lastSuccessAt || 0;
    if (bus && bus.provisional) at = (this._busone.hints.get(String(bus.vehicle)) || {}).at || 0;
    else if (bus && !bus.layover) {
      const move = this._tplMoves.get(bus.vehicle);
      at = this.isPhoneDriving(bus) ? this._phone.usedAt : move ? move.at : at;
    }
    if (!at) return { offline: false, text: '?', title: 'Età del dato sconosciuta' };
    const sec = Math.max(0, Math.floor((Date.now() - at) / 1000));
    const text = sec < 100 ? `${sec}s fa` : `${Math.round(sec / 60)} min fa`;
    return { offline: !!(bus && bus.frozen), text, title: `${bus ? 'Ultimo cambio di posizione' : 'Aggiornato'}: ${text}` };
  }

  noteSelectedUpdate(bus) {
    if (bus && bus.moved) {
      this.state.updateStatus.lastSelectedMoveAt = Date.now();
      // aggiornamento posizione del bus seguito: micro-vibrazione discreta.
      // Solo durante il follow attivo, per non disturbare a ogni ciclo.
      if (this.state.isFollowing) this.hapticFeedback(12);
    }
    this.updateInfoFromBus(bus);
  }

  async hardRefreshData() {
    this.state.isHardRefreshing = true;
    this.updateRefreshButtonVisual();

    // 1. Clear all markers from map
    Object.values(this.state.busMarkers).forEach(marker => {
      if (marker && this.state.map) {
        this.state.map.removeLayer(marker);
      }
    });
    this.state.busMarkers = {};

    // 2. Clear track layers
    Object.values(this.state.routeLayers).forEach(layer => {
      if (layer && this.state.map) {
        this.state.map.removeLayer(layer);
      }
    });
    this.state.routeLayers = {};

    // 3. Clear endpoint markers
    Object.values(this.state.routeEndpointMarkers).forEach(markers => {
      markers.forEach(marker => {
        if (marker && this.state.map) {
          this.state.map.removeLayer(marker);
        }
      });
    });
    this.state.routeEndpointMarkers = {};

    // 4. Clear vehicle state and other data
    this.state.vehicleState = {};
    this.state.anim.byKey = {};
    this.stopBusAnimator();
    this._trackGeom.clear();
    this.state.lastEnrichedBuses = [];
    this._fleetReady = false;
    this._continuations = 0;
    this.state.lastStopDataMap = null;
    this.state.stopCache = {
      entries: {},
      inFlight: {}
    };
    this.state.trackRefreshCounters = {};
    this.state.lastRaces = {};
    this.state.trackTriedRaces = {};
    this.state.visibleTrackKeys = new Set();
    this.state.directions.knownByLine = {};
    this.state.directions.lastKnownSignature = '';

    // 5. Update UI
    this.updateBusMarkers([]);
    this.updateTrackStyles();
    this.renderLegend({ skipInfoPanel: true });

    // 6. Now do a fresh data fetch. Un ciclo già in corso viene scavalcato
    // (refreshData lo aborta): altrimenti il refresh manuale non partirebbe.
    this.state.refreshControl.inFlight = false;
    await this.refreshData();

    // 7. Done
    this.state.isHardRefreshing = false;
    this.updateRefreshButtonVisual();
  }

  // Dopo un giro completo: riprende subito quello tagliato dal timeout, ripete
  // a cadenza normale se c'è qualcosa da recuperare, altrimenti passa alla sonda.
  scheduleAfterSweep(completed, cutOff) {
    const resume = cutOff && this._continuations < CONFIG.REFRESH.MAX_CONTINUATIONS;
    this._continuations = resume ? this._continuations + 1 : 0;
    if (completed && !resume) this._fleetReady = true;
    if (this._fullPending) return;
    if (resume) this.scheduleNextRefresh(250);
    else if (completed && this._heartbeat && !this._recoverLines.size && !this._pendingDeepLink) this.scheduleProbe();
    // API in errore: una fermata sola finché non risponde (probeTick).
    else if (this.state.connection.consecutiveErrors) this.scheduleProbe();
    else this.scheduleNextRefresh(this.getRefreshIntervalMs());
  }

  noteRefreshError(err) {
    this.state.updateStatus.lastErrorAt = Date.now();
    this.state.updateStatus.lastErrorMessage = (err && err.message) ? String(err.message) : 'Errore di connessione';
    if (DEBUG) console.error("Errore aggiornamento dati", err);
    // Dopo qualche errore consecutivo (anti-flap sul singolo timeout) il
    // toast temporaneo lascia il posto al banner persistente.
    this.state.connection.consecutiveErrors++;
    if (this.state.connection.consecutiveErrors >= 3) {
      this.showConnectionBanner();
    } else if (!this.isConnectionBannerVisible()) {
      this.showToast("Errore di connessione. Riprovo...", "error");
    }
    this.renderInfoPanel();
  }

  // Linea da interrogare: accesa, oppure quella su cui si sta viaggiando.
  isLineTracked(lineCode) {
    return this.state.lineVisibility[lineCode] === true || !!(this._onboard && this._onboard.lineCode === lineCode);
  }

  async refreshData() {
    // Safety check: if inFlight has been stuck for too long, reset it
    // This prevents the app from freezing if visibility change missed something
    if (this.state.refreshControl.inFlight) {
      const now = Date.now();
      const lastSuccess = this.state.updateStatus.lastSuccessAt;
      const lastError = this.state.updateStatus.lastErrorAt;
      const lastActivity = Math.max(lastSuccess, lastError);
      const timeSinceLastActivity = lastActivity > 0 ? (now - lastActivity) : 30000;

      // If no activity for more than 30 seconds, reset inFlight flag
      if (timeSinceLastActivity > 30000) {
        this.state.refreshControl.inFlight = false;
      } else {
        this.scheduleNextRefresh(this.getRefreshIntervalMs());
        return;
      }
    }
    
    // La ripresa di un giro tagliato aspetta le richieste già partite.
    const previous = this.state.refreshControl.abortController;
    const continuing = this._continuations > 0 && previous && !previous.signal.aborted;
    if (previous && !continuing) previous.abort();
    const controller = continuing ? previous : new AbortController();
    this.state.refreshControl.abortController = controller;

    const requestId = ++this.state.refreshControl.requestSeq;
    this.state.refreshControl.inFlight = true;
    this._fullPending = false;
    this._sweepAt = Date.now();
    let completed = false;
    let cutOff = false;

    // Salvaguardia anti-stallo: senza un timeout, se anche UNA sola fermata non
    // risponde, Promise.all resterebbe appesa e il ciclo non si chiuderebbe,
    // bloccando ogni refresh successivo fino al reset di sicurezza a 30s (cicli
    // congelati, posizioni vecchie). Allo scadere il ciclo si chiude con i dati
    // già arrivati (cache per gli altri). Le richieste lente NON si interrompono:
    // le raccoglie la ripresa; si annullano solo se la ripresa non c'è.
    const cycleTimeoutMs = Math.max(3000, this.getRefreshIntervalMs() + 1500);
    let cycleDeadline = null;
    const cut = new Promise(resolve => {
      cycleDeadline = setTimeout(() => { cutOff = true; resolve(); }, cycleTimeoutMs);
    });

    try {
        const activeLineCount = Object.keys(this.state.lineVisibility).filter(k => this.state.lineVisibility[k] === true).length;
        
        // Quante fermate interrogare per linea. lines.js contiene l'elenco
        // COMPLETO ordinato spazialmente (capolinea agli estremi), quindi va
        // SEMPRE campionato per non interrogarne centinaia. Il campionamento per
        // indice include sempre il primo e l'ultimo (= i due capolinea) piu'
        // alcuni intermedi distribuiti lungo il percorso: basta per intercettare
        // tutti i bus in servizio senza sovraccaricare l'API.
        // Densita' di campionamento DERIVATA DA UN BUDGET: dividiamo il tetto di
        // fetch/ciclo per il numero di linee attive (clamp fra MIN e MAX). Cosi'
        // con ~5 linee (caso tipico) ogni linea ottiene la copertura massima,
        // mentre salendo di linee le fermate per linea scendono in modo graduale
        // mantenendo il totale entro ~FETCH_BUDGET. I capolinea sono comunque
        // sempre interrogati a parte (vedi sotto).
        const { FETCH_BUDGET, MIN_STOPS_PER_LINE, MAX_STOPS_PER_LINE } = CONFIG.SAMPLING;
        const stopsLimitPerLine = Math.max(
            MIN_STOPS_PER_LINE,
            Math.min(MAX_STOPS_PER_LINE, Math.round(FETCH_BUDGET / Math.max(1, activeLineCount)))
        );

        // Due insiemi separati per PRIORITIZZARE i capolinea nello stream a budget:
        // i capolinea (dove converge ogni corsa) vengono richiesti PRIMA delle fermate
        // intermedie campionate, così prendono gli slot iniziali del rate-limiter e
        // restano freschi anche se il deadline del ciclo taglia la coda sotto carico.
        const terminalStops = new Set();
        // Polling MIRATO: per ogni vettura già nota si interroga la fermata
        // poco più avanti sul suo percorso (dal ciclo precedente, o dagli
        // indizi BusOne per le vetture mai viste). Una linea le cui vetture
        // hanno tutte un bersaglio scende a un campione ridotto e rotante, che
        // serve solo a scoprire vetture nuove; se una vettura sparisce, la
        // linea torna per un ciclo al campionamento completo (_recoverLines).
        this.fetchBusOneHints();
        // La ripresa di un giro tagliato ripete lo stesso campione: le fermate
        // già risposte arrivano dalla cache, si chiedono solo le mancanti.
        const cycleNo = this._continuations ? this._cycleNo : ++this._cycleNo;
        const targetStops = new Set();
        const knownByLine = new Map();
        (this.state.lastEnrichedBuses || []).forEach(b => {
            if (b.provisional || !this.isLineTracked(b.lineCode)) return;
            if (b.layover) {
                b.layover.startStops.forEach(s => targetStops.add(s));
                // All'ora di partenza conta come vettura senza bersaglio: la
                // linea torna al campione completo, che la ritrova in corsa.
                if (!b.layover.nextAt || b.layover.nextAt > Date.now()) return;
            }
            if (!knownByLine.has(b.lineCode)) knownByLine.set(b.lineCode, []);
            knownByLine.get(b.lineCode).push(b);
            if (b.targetStop) targetStops.add(b.targetStop);
        });
        const tplVehicles = new Set([...knownByLine.values()].flat().map(b => String(b.vehicle)));
        this.getFreshHints().forEach(h => {
            const stop = tplVehicles.has(h.vehicle) ? null : this.hintTargetStop(h);
            if (stop) targetStops.add(stop);
        });
        // Campionate raccolte PER LINEA (non ancora in un Set unico): servono intatte
        // per poterle diradare proporzionalmente nel passo successivo, se il totale
        // non entra nel tempo che il ciclo ha davvero a disposizione.
        const perLineSamples = [];
        let hasActiveLines = false;

        linesConfig.forEach(l => {
            const isLineActive = this.isLineTracked(l.code);

            if (isLineActive) {
                hasActiveLines = true;

                // Campiona le fermate lungo il percorso (ordinate spazialmente).
                // Campionamento UNIFORME: minimizza il gap massimo fra due fermate
                // interrogate, che e' cio' che determina se un bus "sfugge" (mrcruns
                // riporta una corsa solo se la fermata e' ancora davanti al bus, entro
                // 2-4 corse). Una distribuzione uniforme garantisce la copertura
                // peggiore migliore lungo TUTTO il percorso, inclusi i tratti subito
                // dopo i capolinea (dove il bus appena partito non e' piu' davanti al
                // capolinea di partenza). Garantiamo inoltre un numero di fermate
                // DISTINTE pari al target: avanziamo all'indice libero piu' vicino in
                // caso di collisione di arrotondamento (prima il Set ne perdeva diverse).
                const src = Array.isArray(l.stops) ? l.stops : [];
                const known = knownByLine.get(l.code) || [];
                const targeted = known.length > 0 && known.every(b => b.targetStop) && !this._recoverLines.has(l.code);
                // Linea mirata: le vetture note hanno già la loro fermata, il
                // campione rotante serve solo a SCOPRIRE vetture nuove. I giri
                // sono uno per blocco GPS (~22 s), quindi gira a ogni ciclo.
                const stopsToUse = !targeted
                    ? this.sampleUniformDistinct(src, stopsLimitPerLine)
                    : this.sampleRotating(src, Math.max(3, Math.round(stopsLimitPerLine / 2)), cycleNo);

                perLineSamples.push(stopsToUse);

                // Interroga SEMPRE i capolinea: li' convergono tutti i bus della
                // linea (ogni corsa e' diretta a un capolinea), quindi garantiscono
                // di intercettare ogni vettura indipendentemente dal campionamento.
                // Vanno nel set prioritario (richiesti per primi).
                if (Array.isArray(l.terminals)) {
                    l.terminals.forEach(s => terminalStops.add(s));
                }
            }
        });

        // Nessuna linea attiva: si esce subito, A MENO CHE una fermata sia
        // selezionata — in quel caso il ciclo prosegue interrogando solo lei
        // (si può guardare una fermata senza accendere linee).
        const selectedStopCode = this.state.stopPanel.code;
        // Fermata "ponte" durante il follow avviato dal pannello fermata:
        // quella fermata è l'unica che ha già visto la vettura, quindi resta
        // interrogata finché il campionamento della linea (magari appena
        // attivata) non la intercetta da solo. Costo max +1 richiesta/ciclo.
        const followBridgeStop = (!selectedStopCode && this.state.selectedVehicleKey && this._returnToStopCode)
            ? this._returnToStopCode : null;
        if (!hasActiveLines && !selectedStopCode) {
            this.updateBusMarkers([]);
            this.updateTrackStyles();
            return;
        }

        if (requestId !== this.state.refreshControl.requestSeq) return;

        // Diradamento ADATTIVO delle campionate: quante richieste il ciclo puo'
        // davvero smaltire entro il suo timeout di sicurezza (cycleTimeoutMs, gia'
        // calcolato sopra), al throughput REALE del browser (CONFIG.RATE.ACHIEVABLE_RPS,
        // non MAX_RPS: il collo di bottiglia sono le 6 connessioni HTTP/1.1 per host,
        // non il rate-limiter). I capolinea sono intoccabili (vengono sempre interrogati
        // tutti); il budget residuo va alle campionate, ridotte proporzionalmente in
        // modo UNIFORME su tutte le linee se non entrano — così con poche linee attive
        // (es. 5) il budget avanza e la precisione resta quella piena calcolata sopra,
        // mentre con tante linee attive (es. tutte) si riduce solo quel che serve per
        // non far scartare nulla dal watchdog anti-stallo (mai piu' di quanto il ciclo
        // possa completare, invece di sperare e perdere pacchetti a meta').
        const achievableTotal = Math.floor(CONFIG.RATE.ACHIEVABLE_RPS * (cycleTimeoutMs / 1000) * CONFIG.RATE.SAFETY_MARGIN);
        terminalStops.forEach(s => targetStops.delete(s));
        // Con moltissime linee i bersagli non entrano tutti nel ciclo: se ne
        // tiene una finestra che ruota, così nessuna vettura resta sempre fuori.
        const targetBudget = Math.max(0, achievableTotal - terminalStops.size);
        if (targetStops.size > targetBudget) {
            const all = [...targetStops];
            const start = (cycleNo * targetBudget) % all.length;
            targetStops.clear();
            [...all.slice(start), ...all.slice(0, start)].slice(0, targetBudget).forEach(s => targetStops.add(s));
        }
        const sampleBudget = Math.max(0, achievableTotal - terminalStops.size - targetStops.size);
        const desiredSampleTotal = perLineSamples.reduce((sum, stops) => sum + stops.length, 0);
        const shrink = desiredSampleTotal > sampleBudget && desiredSampleTotal > 0
            ? sampleBudget / desiredSampleTotal
            : 1;

        // Quote intere con metodo dei maggiori resti: il totale non supera mai
        // sampleBudget e gli slot residui vanno alle linee più penalizzate
        // dall'arrotondamento. Ogni quota viene poi ricampionata su TUTTO il suo
        // percorso, non presa dalla testa dell'array.
        const quotas = perLineSamples.map(stops => {
            const exact = stops.length * shrink;
            return { target: Math.floor(exact), remainder: exact - Math.floor(exact), max: stops.length };
        });
        let remainingSlots = Math.max(0, sampleBudget - quotas.reduce((sum, q) => sum + q.target, 0));
        quotas
            .map((q, index) => ({ q, index }))
            .sort((a, b) => b.q.remainder - a.q.remainder || a.index - b.index)
            .forEach(({ q }) => {
                if (remainingSlots > 0 && q.target < q.max) {
                    q.target++;
                    remainingSlots--;
                }
            });

        const sampleStops = new Set();
        perLineSamples.forEach((stops, index) => {
            const keep = shrink >= 1 ? stops : this.sampleUniformDistinct(stops, quotas[index].target);
            keep.forEach(s => sampleStops.add(s));
        });

        // Ordine = fermata selezionata PRIMA di tutto (pannello arrivi: deve
        // restare fresca, costo max +1 richiesta/ciclo — gratis se è già un
        // capolinea/campionata grazie a cache+inFlight), poi capolinea, poi le
        // intermedie non già coperte. Il rate-limiter assegna gli slot
        // nell'ordine di questo array.
        const headStops = [];
        if (selectedStopCode) headStops.push(selectedStopCode);
        if (followBridgeStop) headStops.push(followBridgeStop);
        const headSet = new Set(headStops);
        const priorityStops = [
            ...headStops,
            ...[...terminalStops].filter(s => !headSet.has(s)),
            ...[...targetStops].filter(s => !headSet.has(s))
        ];
        const prioritySet = new Set(priorityStops);
        const stopsList = [
            ...priorityStops,
            ...[...sampleStops].filter(s => !prioritySet.has(s))
        ];

        // 2. Fetch data (Async/Await)
        // Si riusano solo risposte dell'ultimo blocco GPS. Senza una fermata
        // spia che lo segnali vale l'età: poco meno dell'intervallo.
        const cycleStart = Date.now();
        if (this.state.justResumedFromBackground) {
          this.state.justResumedFromBackground = false;
          this.expireStopCache(cycleStart);
        } else {
          this.expireStopCache(this._heartbeat || this._continuations
            ? this._batchAt
            : cycleStart - Math.max(1000, this.getRefreshIntervalMs() - 500));
        }
        this._testStop = stopsList[0] || null;
        const requests = stopsList.map(code => Promise.race([
            this.fetchStopRuns(code, controller.signal),
            cut.then(() => this.staleRuns(this.state.stopCache.entries[code]))
        ]));

        // Primo disegno anticipato: a mappa vuota (avvio, ripresa, refresh
        // manuale) le vetture compaiono appena rispondono capolinea e fermate
        // mirate, senza aspettare il resto del campione.
        if (priorityStops.length < stopsList.length && Object.keys(this.state.busMarkers).length === 0) {
            const first = await Promise.all(requests.slice(0, priorityStops.length));
            if (requestId !== this.state.refreshControl.requestSeq) return;
            const partialMap = {};
            priorityStops.forEach((code, idx) => { partialMap[code] = Array.isArray(first[idx]) ? first[idx] : []; });
            if (!(await this.renderCycle(partialMap, requestId))) return;
        }
        const results = await Promise.all(requests);

        if (requestId !== this.state.refreshControl.requestSeq) return;

        // fetchStopRuns non rifiuta mai (ripiega sulla cache): se NESSUNA fermata
        // ha una risposta reale recente, il ciclo è fallito (rete giù o IP
        // bloccato dal rate-limit) e va segnalato invece di dire "aggiornato".
        // Il ciclo prosegue comunque (tracciati statici e ultima cache restano
        // disegnati) e l'errore viene sollevato solo prima di dichiararlo buono.
        // Finestra = TTL massimo possibile: una cache ancora valida conta come fresca.
        // Se invece almeno metà delle fermate è stata rifiutata in questo ciclo e
        // nessuna ha risposto, la cache non conta: è già un errore.
        const entryOf = c => this.state.stopCache.entries[c] || {};
        const freshSince = cycleStart - CONFIG.CACHE.STOP_RUNS_TTL_MS;
        const refused = stopsList.filter(c => entryOf(c).failedAt >= cycleStart).length * 2 >= stopsList.length
          && !stopsList.some(c => entryOf(c).okAt >= cycleStart);
        const noFreshData = stopsList.length > 0
          && (refused || !stopsList.some(c => (entryOf(c).okAt || 0) >= freshSince));

        // Map results
        const stopDataMap = {};
        stopsList.forEach((code, idx) => {
            stopDataMap[code] = Array.isArray(results[idx]) ? results[idx] : [];
        });

        const enriched = await this.renderCycle(stopDataMap, requestId);
        if (!enriched) return;

        // Vetture viste al ciclo scorso e sparite in questo: la loro linea
        // torna per un ciclo al campionamento completo.
        const lineVehicles = new Map();
        enriched.forEach(b => {
            // Le linee spente si vedono solo di passaggio: niente da recuperare.
            if (b.provisional || b.carried || !this.isLineTracked(b.lineCode)) return;
            if (!lineVehicles.has(b.lineCode)) lineVehicles.set(b.lineCode, new Set());
            lineVehicles.get(b.lineCode).add(b.key);
        });
        this._recoverLines = new Set();
        this._prevLineVehicles.forEach((keys, lineCode) => {
            const current = lineVehicles.get(lineCode) || new Set();
            if ([...keys].some(k => !current.has(k))) this._recoverLines.add(lineCode);
        });
        this._prevLineVehicles = lineVehicles;

        let selected = null;
        this.setConnectionBannerDelayed(enriched.some(b => b.provisional));
        this._heartbeat = noFreshData ? null : this.pickHeartbeat(stopsList);
        if (noFreshData) throw new Error('Nessuna risposta dal server');

        // Update selected info
        if (this.state.selectedVehicleKey) {
            selected = enriched.find(b => b.key === this.state.selectedVehicleKey);
        }
        this.state.updateStatus.lastSuccessAt = Date.now();
        this.state.updateStatus.lastErrorMessage = '';
        // Ciclo buono: lo stato di connessione degradata rientra da solo.
        this.state.connection.consecutiveErrors = 0;
        this.hideConnectionBanner();

        this.noteSelectedUpdate(selected);
        // Pannello fermata: ridisegno con gli arrivi appena scaricati.
        if (this.state.stopPanel.code) this.renderInfoPanel();

        // Deep-link #bus= in attesa: la vettura può comparire solo dopo
        // qualche ciclo (o mai, se non è in servizio).
        if (this._pendingDeepLink) {
          const wanted = this._pendingDeepLink.vehicle;
          const target = enriched.find(b => String(b.vehicle) === wanted);
          if (target) {
            this._pendingDeepLink = null;
            this.selectVehicleByKey(target.key);
          } else if (--this._pendingDeepLink.triesLeft <= 0) {
            this._pendingDeepLink = null;
            this.showToast('Vettura non trovata', 'error');
          }
        }
        completed = true;

    } catch (err) {
        this.noteRefreshError(err);
    } finally {
        clearTimeout(cycleDeadline);
        // Solo il ciclo più recente chiude e riprogramma: un ciclo superato
        // (reset dopo il resume, hard refresh) non deve azzerare l'inFlight
        // di quello nuovo né armare un secondo timer.
        if (requestId === this.state.refreshControl.requestSeq) {
          this.state.refreshControl.inFlight = false;
          this.compactStopCache();
          this.scheduleAfterSweep(completed, cutOff);
          if (!this._continuations) controller.abort();
        }
    }
  }

  // mrcruns ripete con qualche secondo di ritardo le posizioni già viste su
  // Runs: finché il fix Runs è recente la vettura seguita non torna indietro.
  holdFastFix(b) {
    const fast = this._fastFixes.get(b.vehicle);
    if (!fast || b.layover || b.provisional || b.race !== fast.race) return b;
    const age = Date.now() - fast.at;
    if (age >= CONFIG.RUNS.HOLD_BEHIND_MS) { this._fastFixes.delete(b.vehicle); return b; }
    if (age >= CONFIG.RUNS.HOLD_MS) {
      const mine = this.getTripPosition(b, fast.coords);
      const theirs = this.getTripPosition(b);
      if (!mine || !theirs || theirs.s >= mine.s) return b;
    }
    return { ...b, coords: fast.coords, fixAt: fast.at, fixEvery: CONFIG.RUNS.FIX_EVERY_S };
  }

  // Orientamento, animazione e fermata bersaglio di una vettura appena letta.
  enrichBus(b) {
    const key = b.key || b.vehicle || `NO_VEHICLE_${b.coords[0]}_${b.coords[1]}`;
    const prev = this.state.vehicleState[key];
    // null = orientamento davvero ignoto → il marker resta un cerchio
    // senza punta (niente "nord" a caso) finché non arriva un heading.
    let heading = (prev && typeof prev.heading === 'number') ? prev.heading : null;
    let headingFromMove = prev ? !!prev.headingFromMove : false;
    const moved = !prev || prev.lat !== b.coords[0] || prev.lon !== b.coords[1];

    if (prev && prev.lat !== undefined && (prev.lat !== b.coords[0] || prev.lon !== b.coords[1])) {
        // Movimento osservato fra due cicli: è l'orientamento più affidabile.
        heading = this.computeBearing(prev.lat, prev.lon, b.coords[0], b.coords[1]);
        headingFromMove = true;
    } else if (!headingFromMove && heading === null) {
        // Prima apparizione (o vettura ancora ferma): non sappiamo ancora da
        // dove arriva, ma sappiamo dove va. Orientiamo l'icona lungo il
        // tracciato verso la destinazione, così non punta mai "in su" di
        // default. Resta valido finché il movimento reale non subentra.
        // (Solo quando l'heading è ancora ignoto: un bus fermo già
        // orientato non deve rifare la proiezione O(n) a ogni ciclo.)
        const t = this.computeTrackHeading(b.lineCode, b.destination, b.coords[0], b.coords[1]);
        if (t != null) heading = t;
    }

    // Dead reckoning: registra il fix; se il bus è animabile l'heading
    // mostrato è quello del segmento corrente del tracciato (unica
    // fonte per marker e pannello, coerente col moto animato).
    // Le posizioni BusOne (vecchie di ~1 minuto) non si estrapolano.
    const still = b.provisional || b.layover;
    const animHeading = still ? null : this.feedAnimatorFix(b, key, moved);
    if (still) delete this.state.anim.byKey[key];
    if (animHeading != null) heading = animHeading;
    b.targetStop = still ? null : this.computeTargetStop(b);
    b.frozen = this.isFrozen(b);

    this.state.vehicleState[key] = {
      lat: b.coords[0],
      lon: b.coords[1],
      heading: heading,
      headingFromMove: headingFromMove,
      moved: moved,
      lastEnrichedBus: b
    };
    b.heading = heading;
    b.key = key;
    b.moved = moved;
    return b;
  }

  // Dai dati grezzi delle fermate ai marker: vetture, deduplica, indizi
  // BusOne, tracciati, orientamento. Chiamata una volta per ciclo, più una
  // anticipata coi soli dati prioritari quando la mappa è ancora vuota.
  // Ritorna le vetture arricchite, o null se il ciclo è stato superato.
  async renderCycle(stopDataMap, requestId) {
    this.state.lastStopDataMap = stopDataMap;

    // 3. Process Vehicles
    // Passata unica su tutte le fermate: la linea di ogni corsa viene risolta
    // con una mappa O(1) per LineCode invece di re-iterare linesConfig per ogni
    // corsa (prima era O(linee × fermate × corse)). La mappa e' costante e
    // viene costruita una sola volta.
    const lineByCode = this.getLineByCode();
    const buses = [];
    Object.keys(stopDataMap).forEach(sCode => {
        const runs = stopDataMap[sCode];
        const okAt = (this.state.stopCache.entries[sCode] || {}).okAt || 0;
        runs.forEach(r => {
            const code = (r.LineCode || "").toUpperCase();
            const lineConf = lineByCode.get(code);
            if (!lineConf) return;
            const lat = r.Latitude || 0;
            const lon = r.Longitude || 0;
            if (lat === 0 || lon === 0) return;
            // Ultimo istante in cui l'API ha davvero visto la vettura.
            if (r.Vehicle && okAt > (this._tplSeenAt[r.Vehicle] || 0)) this._tplSeenAt[r.Vehicle] = okAt;
            buses.push({
                coords: [lat, lon],
                vehicle: r.Vehicle || "",
                race: String(r.Race || ""),
                lineToken: String(r.Line || ""),
                direction: r.Direction || "",
                destination: r.Destination || "",
                departure: r.Departure || "",
                note: r.Note || "",
                isStarted: r.IsStarted !== false,
                nextPasses: r.NextPasses || "",
                scheduledTime: r.Time || "",
                arrivalRaw: r.ArrivalTime || "",
                lineLabel: lineConf.label,
                lineColor: this.getLegendLineColor(lineConf.code),
                lineCode: lineConf.code,
                detectedAtStop: sCode,
                seenAt: okAt
            });
        });
    });

    // 4. Deduplicate and Enrich
    // The same vehicle appears at multiple stops, sometimes with different
    // destinations (e.g. limited runs). Prefer the record that carries a
    // Race (a real in-service run) instead of arbitrarily keeping the last.
    // A parità di vettura vince la corsa di una linea attiva, poi quella già
    // partita, poi quella con Race: la stessa matricola compare anche sulla
    // corsa SUCCESSIVA (magari di un'altra linea) e senza un criterio fisso il
    // risultato dipendeva dall'ordine delle fermate interrogate.
    const rank = b => (this.state.lineVisibility[b.lineCode] === true ? 4 : 0) + (b.isStarted ? 2 : 0) + (b.race ? 1 : 0);
    const byVehicle = {};
    buses.forEach(b => {
        const k = b.vehicle || `NO_VEHICLE_${b.coords[0]}_${b.coords[1]}`;
        const existing = byVehicle[k];
        if (!existing) { byVehicle[k] = b; return; }
        // A parità vince la risposta più nuova: capolinea e campione possono
        // venire dalla cache con una posizione già superata.
        const delta = rank(b) - rank(existing);
        if (delta > 0 || (delta === 0 && b.seenAt > existing.seenAt)) byVehicle[k] = b;
    });

    Object.values(byVehicle).forEach(b => { if (b.vehicle) this.noteTplPosition(b, b.coords); });

    // Vettura vista al ciclo scorso e assente in questo: resta un ciclo alla
    // posizione nota (mrcruns ha buchi, e il polling mirato perde la vettura
    // quando cambia corsa al capolinea). La linea va in recupero e al ciclo
    // dopo la ritrova col campione completo, senza che il marker lampeggi.
    // Se invece era in fondo alla corsa resta in sosta al capolinea.
    const graceSince = Date.now() - 45000; // due blocchi GPS
    (this.state.lastEnrichedBuses || []).forEach(p => {
        if (!p.vehicle || p.provisional || byVehicle[p.vehicle]) return;
        if (!this.isLineTracked(p.lineCode)) return;
        // TPL toglie la corsa scaduta, ma chi è a bordo la sta ancora usando.
        if (this.isPhoneDriving(p)) {
            const pos = this.getTripPosition(p);
            if (pos && pos.geom.total - pos.s > 50) { byVehicle[p.vehicle] = { ...p, carried: false }; return; }
        }
        const layover = p.layover ? p : this.startLayover(p);
        if (layover) { byVehicle[p.vehicle] = layover; return; }
        if (p.carried) return;
        if ((this._tplSeenAt[p.vehicle] || 0) < graceSince) return;
        byVehicle[p.vehicle] = { ...p, carried: true };
    });

    this.assignLayoverDepartures(byVehicle);
    this.mergeHintBuses(byVehicle);
    const uniqueBuses = Object.values(byVehicle);

    // 4bis. Tracciati PRIMA dell'enrichment: al primo ciclo (o linea appena
    // attivata) attendiamo brevemente i LineGeoTrack mancanti, così
    // computeTrackHeading trova già le polyline e i bus nascono orientati
    // lungo il percorso invece di puntare a nord. Nei cicli successivi
    // l'array è vuoto → zero attesa. reorientStationaryBuses resta come
    // rete di sicurezza per i tracciati che sforano il tetto.
    // Retry del pacchetto GTFS fallito (il primo caricamento resta differito
    // all'idle in init); no-op finché non scade retryAt.
    if (this.state.staticTransit.failed) this.ensureStaticTransitData();
    const pendingTracks = this.processTracks(stopDataMap);
    if (pendingTracks.length > 0) {
        await Promise.race([
            Promise.all(pendingTracks),
            new Promise(res => setTimeout(res, 2000))
        ]);
        if (requestId !== this.state.refreshControl.requestSeq) return null;
    }

    const enriched = uniqueBuses.map(b => this.enrichBus(this.holdFastFix(b)));

    this.updateKnownDirectionsFromStopData(stopDataMap);
    this.updateBusMarkers(enriched);
    this.syncBusAnimator();
    this.updateOnboard();
    this.renderSheet();
    return enriched;
  }

  processTracks(stopDataMap) {
    const visible = new Set();
    // Le funzioni asincrone avviate sotto consultano lo stesso Set mentre viene
    // popolato; pubblicarlo subito evita che una corsa valida venga scartata
    // confrontandola con l'insieme del ciclo precedente.
    this.state.visibleTrackKeys = visible;
    // Promise dei tracciati ANCORA SENZA layer: il chiamante
    // può attenderle (con tetto) così il primo render nasce già orientato.
    const pendingFirstTracks = [];
    const jobs = [];

    linesConfig.forEach(lineConf => {
        if (this.state.lineVisibility[lineConf.code] !== true) return;

        const allRuns = [];
        lineConf.stops.forEach(sCode => {
            const runs = stopDataMap[sCode];
            if (!Array.isArray(runs)) return;
            runs.forEach(r => {
                if ((r.LineCode || "").toUpperCase() === lineConf.code) {
                  allRuns.push({ ...r, _detectedAtStop: String(sCode) });
                }
            });
        });

        const runsByDest = new Map();
        allRuns.forEach(r => {
            const destRaw = (r.Destination || "").trim();
            const destKey = normalizeKey(destRaw);
            if (!destKey || !r.Race) return;
            if (!runsByDest.has(destKey)) runsByDest.set(destKey, []);
            const candidates = runsByDest.get(destKey);
            const raceKey = `${String(r.Line || r.LineCode || '')}|${String(r.Direction || '')}|${String(r.Race)}`;
            if (!candidates.some(candidate => candidate.raceKey === raceKey)) {
              candidates.push({ run: r, raceKey });
            }
        });

        // Mostra tutte le destinazioni configurate anche quando nel singolo
        // campione mrcruns non compare una corsa utile. Le destinazioni osservate
        // dal realtime coprono subito anche deviazioni e varianti nuove.
        const destinations = new Map();
        directionsList(lineConf.directions).forEach(destination => {
          const key = normalizeKey(destination);
          if (key) destinations.set(key, String(destination).trim());
        });
        runsByDest.forEach((candidates, key) => {
          const first = candidates[0] && candidates[0].run;
          if (first && !destinations.has(key)) destinations.set(key, String(first.Destination || key).trim());
        });

        destinations.forEach((destination, destKey) => {
            if (!this.isDirectionAllowed(lineConf.code, destKey)) return;

            const trackKey = `${lineConf.code}_${destKey}`;
            visible.add(trackKey);

            if (!this.state.trackRefreshCounters[trackKey]) this.state.trackRefreshCounters[trackKey] = 0;
            const counter = this.state.trackRefreshCounters[trackKey] || 0;
            let layer = this.state.routeLayers[trackKey];

            // Disegniamo subito la shape stradale predefinita. Se la corsa è
            // coerente col GTFS usiamo la sua shape esatta; in caso contrario
            // LineGeoTrack resta il fallback realtime.
            if (!layer) {
              const staticJob = Promise.resolve(this.ensureStaticTrackLayer(trackKey, lineConf, destination));
              jobs.push({ promise: staticJob, wasMissing: true });
              layer = this.state.routeLayers[trackKey];
            }

            let candidates = (runsByDest.get(destKey) || []).slice();
            candidates.sort((a, b) => {
              const ar = a.run, br = b.run;
              return Number(br.IsStarted === true) - Number(ar.IsStarted === true)
                || Number(!!br.Vehicle) - Number(!!ar.Vehicle);
            });

            // Se linea, direzione, corsa, destinazione e orario alla fermata
            // coincidono col GTFS, la shape specifica di quella corsa è sicura e
            // non serve interrogare LineGeoTrack. Qualunque incongruenza lascia
            // invece lavorare il realtime qui sotto.
            const staticMatch = candidates
              .map(candidate => ({ candidate, match: this.getStaticTripMatch(candidate.run) }))
              .find(item => item.match);
            if (staticMatch) {
              const current = this.state.routeLayers[trackKey];
              const sameRealtimeRace = current && current.options.trackSource === 'api'
                && current.options.trackRaceKey === staticMatch.candidate.raceKey;
              if (!sameRealtimeRace && (!current || current.options.trackRaceKey !== staticMatch.candidate.raceKey
                || current.options.trackSource === 'static')) {
                this.updateTrackLayer(
                  trackKey,
                  lineConf,
                  destination,
                  [staticMatch.match.coordinates],
                  'gtfs',
                  staticMatch.candidate.raceKey
                );
              }
              this.state.lastRaces[trackKey] = String(staticMatch.candidate.run.Race || '');
              this.state.trackRefreshCounters[trackKey] = counter + 1;
              return;
            }

            // Il JSON viene caricato in background. Aspettiamo il ciclo seguente
            // prima di ripiegare sul realtime, evitando richieste premature.
            if (!this.state.staticTransit.data && !this.state.staticTransit.failed) {
              this.state.trackRefreshCounters[trackKey] = counter + 1;
              return;
            }

            let tried = new Set(this.state.trackTriedRaces[trackKey] || []);
            const periodicRetry = counter >= CONFIG.REFRESH.TRACK_REFRESH_INTERVAL;
            if (periodicRetry) tried = new Set();
            const untried = candidates.filter(candidate => !tried.has(candidate.raceKey));
            const isExact = !!(layer && layer.options.trackSource === 'api');
            const exactRaceStillPresent = isExact && candidates.some(candidate => candidate.raceKey === layer.options.trackRaceKey);
            const shouldFetch = !this.state.trackFetchControllers[trackKey]
              && untried.length > 0
              && (!isExact || periodicRetry || !exactRaceStillPresent);

            if (shouldFetch) {
              this.state.trackRefreshCounters[trackKey] = 0;
              const exactJob = this.fetchTrackCandidates(trackKey, lineConf, destination, untried, tried);
              jobs.push({ promise: exactJob, wasMissing: !layer });
            } else {
              this.state.trackRefreshCounters[trackKey] = counter + 1;
            }
        });
    });

    jobs.forEach(job => {
      if (job.wasMissing) pendingFirstTracks.push(job.promise);
    });

    // Prune stale counters and abort pending fetches for track keys no longer active
    Object.keys(this.state.trackRefreshCounters).forEach(key => {
      if (!visible.has(key)) {
        if (this.state.trackFetchControllers[key]) {
          this.state.trackFetchControllers[key].abort();
          delete this.state.trackFetchControllers[key];
        }
        delete this.state.trackRefreshCounters[key];
        delete this.state.lastRaces[key];
        delete this.state.trackTriedRaces[key];
      }
    });

    return pendingFirstTracks;
  }

  async fetchTrackCandidates(trackKey, lineConf, destination, candidates, tried) {
    const controller = new AbortController();
    this.state.trackFetchControllers[trackKey] = controller;
    try {
      for (const candidate of candidates) {
        if (controller.signal.aborted || !this.state.visibleTrackKeys.has(trackKey)) return false;
        tried.add(candidate.raceKey);
        this.state.trackTriedRaces[trackKey] = Array.from(tried);

        const run = candidate.run;
        let lineToken = String(run.Line || run.LineCode || '').trim();
        if (lineToken && !/^T/i.test(lineToken)) lineToken = `T${lineToken}`;
        const race = String(run.Race || '').trim();
        const direction = String(run.Direction || '').trim();
        if (!lineToken || !race) continue;

        const url = `https://realtime.tplfvg.it/API/v1.0/polemonitor/LineGeoTrack?Line=${encodeURIComponent(lineToken)}&Direction=${encodeURIComponent(direction)}&Race=${encodeURIComponent(race)}&_=${Date.now()}`;
        try {
          await this._rateSlot();
          if (controller.signal.aborted) return false;
          const response = await fetch(url, { signal: controller.signal });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const track = await response.json();
          if (!this.state.visibleTrackKeys.has(trackKey)) return false;
          if (this.updateTrackLayer(trackKey, lineConf, destination, track, 'api', candidate.raceKey)) {
            this.state.lastRaces[trackKey] = race;
            return true;
          }
        } catch (err) {
          if (err && err.name === 'AbortError') return false;
          if (DEBUG) console.warn(`Tracciato ${trackKey}, corsa ${race} non disponibile:`, err);
        }
      }
      return false;
    } finally {
      if (this.state.trackFetchControllers[trackKey] === controller) {
        delete this.state.trackFetchControllers[trackKey];
      }
    }
  }

  ensureStaticTrackLayer(trackKey, lineConf, destination) {
    const existing = this.state.routeLayers[trackKey];
    if (existing && existing.options.trackSource === 'api') return true;
    if (!this.state.visibleTrackKeys.has(trackKey)) return false;
    if (this.state.lineVisibility[lineConf.code] !== true) return false;

    const coordinates = this.getDefaultTrackCoordinates(trackKey);
    if (coordinates.length < 2) return false;
    return this.updateTrackLayer(trackKey, lineConf, destination, [coordinates], 'static');
  }

  updateTrackLayer(trackKey, lineConf, destination, trackData, source = 'api', raceKey = '') {
      const paletteColor = this.getLegendLineColor(lineConf.code);
      const pts = [];
      (Array.isArray(trackData) ? trackData : []).forEach(segment => {
          if (Array.isArray(segment)) {
              segment.forEach(pair => {
                  if (Array.isArray(pair) && pair.length === 2) {
                      const lat = Number(pair[1]);
                      const lng = Number(pair[0]);
                      if (Number.isFinite(lat) && Number.isFinite(lng)) pts.push([lat, lng]);
                  }
              });
          }
      });
      if (pts.length < 2) return false;

      const current = this.state.routeLayers[trackKey];
      // Una shape statica arrivata in ritardo non deve degradare una
      // geometria precisa già caricata dall'API.
      if (source !== 'api' && current && current.options.trackSource === 'api'
        && (!raceKey || current.options.trackRaceKey === raceKey)) return true;

      // Update existing or create new
      if (current) {
          // Just update geometry, do not remove/add (prevents flicker and layout thrashing)
          current.setLatLngs(pts);
          current.options.destination = destination;
          current.options.trackSource = source;
          current.options.trackRaceKey = raceKey;
          this._trackGeom.delete(trackKey); // geometria cambiata: invalida la cache
      } else {
          const polyline = L.polyline(pts, {
            color: paletteColor,
            weight: 3.5,
            trackSource: source,
            trackRaceKey: raceKey
          }).addTo(this.state.map);
          this.state.routeLayers[trackKey] = polyline;
          polyline.options.lineCode = lineConf.code;
          polyline.options.destination = destination;

          polyline.on('click', (e) => {
              const oe = e && e.originalEvent ? e.originalEvent : e;
              if (oe) {
                L.DomEvent.preventDefault(oe);
                L.DomEvent.stopPropagation(oe);
              }
              this.selectTrack(trackKey, lineConf);
          });
      }

      // Endpoints: creati UNA volta, poi solo riposizionati/ricolorati.
      // Prima venivano rimossi e ricreati (con rebinding dei listener) a ogni
      // update del tracciato: churn di layer inutile.
      if (pts.length > 0) {
          const start = pts[0];
          const end = pts[pts.length - 1];
          const existing = this.state.routeEndpointMarkers[trackKey];
          if (Array.isArray(existing) && existing.length === 2 && existing.every(m => m && m.setLatLng && m.setStyle)) {
              existing[0].setLatLng(start);
              existing[1].setLatLng(end);
              existing.forEach(m => m.setStyle({ color: paletteColor, fillColor: paletteColor }));
          } else {
              if (existing) existing.forEach(m => this.state.map.removeLayer(m));
              const startMarker = L.circleMarker(start, { radius: 6, color: paletteColor, fillColor: paletteColor, fillOpacity: 1, weight: 2 }).addTo(this.state.map);
              const endMarker = L.circleMarker(end, { radius: 6, color: paletteColor, fillColor: paletteColor, fillOpacity: 1, weight: 2 }).addTo(this.state.map);
              [startMarker, endMarker].forEach(m => {
                m.on('click', (e) => {
                  const oe = e && e.originalEvent ? e.originalEvent : e;
                  if (oe) {
                    L.DomEvent.preventDefault(oe);
                    L.DomEvent.stopPropagation(oe);
                  }
                  this.selectTrack(trackKey, lineConf);
                });
              });
              this.state.routeEndpointMarkers[trackKey] = [startMarker, endMarker];
          }
      }

      this.updateTrackStyles();

      // Il tracciato è appena arrivato: orienta subito le vetture che erano
      // apparse prima che fosse pronto (così non restano puntate "in su").
      this.reorientStationaryBuses();
      return true;
  }

  updateBusMarkers(buses) {
    this.state.lastEnrichedBuses = buses || [];
    const newKeys = new Set();
    
    const zoom = this.state.map ? this.state.map.getZoom() : CONFIG.MAP.DEFAULT_ZOOM;
    const zoomScale = this.getBusIconZoomScale(zoom);
    const showLabel = this.shouldShowBusLabel(zoom);

    const activeLineCount = Object.keys(this.state.lineVisibility).filter(k => this.state.lineVisibility[k] === true).length;
    const useSmallIcons = activeLineCount >= CONFIG.UI.SMALL_ICON_THRESHOLD;
    // Teardrop ("goccia") marker — square box, border-radius makes the drop shape
    const dropSize = useSmallIcons ? 30 : 44;
    const iconSize = [dropSize, dropSize];
    const iconAnchor = [Math.floor(dropSize / 2), Math.floor(dropSize / 2)];
    const sizeClass = useSmallIcons ? 'small' : 'large';

    if (buses && buses.length > 0) {
      buses.forEach(b => {
        if (this.state.lineVisibility[b.lineCode] !== true) return;
        if (!this.isDirectionAllowed(b.lineCode, b.destination)) return;

        newKeys.add(b.key);

        const paletteColor = this.getLegendLineColor(b.lineCode);
        const isClassicSkin = this.state.skin.mode === 'classic';
        // Numero sempre bianco: la goccia è una paletta a colore pieno in
        // entrambi i temi (i colori della palette reggono il bianco).
        const labelTextColor = '#fff';

        let isSelected = false;
        if (this.state.selectedVehicleKey) {
            if (this.state.selectedVehicleKey.startsWith("TRACK_")) {
                const trackKey = this.state.selectedVehicleKey.substring(6);
                const busTrackKey = `${b.lineCode}_${normalizeKey(b.destination)}`;
                if (trackKey === busTrackKey) isSelected = true;
            } else if (b.key === this.state.selectedVehicleKey) {
                isSelected = true;
            }
        }

        let opacity = (this.state.selectedVehicleKey && !isSelected) ? 0.3 : 1.0;
        // Il dimming per linea-info vale solo quando NON c'è una vettura selezionata
        // (la selezione vettura ha la precedenza sulla sovrimpressione di linea).
        if (!this.state.selectedVehicleKey && this.state.infoPanel.selectedInfoLine && b.lineCode !== this.state.infoPanel.selectedInfoLine) {
          opacity = 0.35;
        }
        // Posizione da BusOne (ritardata) o sosta al capolinea: marker attenuato.
        if (b.provisional || b.layover || b.frozen) opacity *= 0.55;
        const heading = typeof b.heading === 'number' ? b.heading : 0;
        const hasHeading = typeof b.heading === 'number';
        // Selezione: bordo giallo segnale (lo stesso dello stato attivo in UI).
        const selectionBorderColor = '#ffcc00';
        const borderStyle = isSelected ? `border: 3px solid ${selectionBorderColor};` : '';
        const labelText = showLabel ? b.lineLabel : '';
        // Classico: tinta piena. Glossy: paletta laccata (chiaro→scuro in diagonale).
        const dropBg = isClassicSkin
          ? paletteColor
          : `linear-gradient(150deg, color-mix(in srgb, ${paletteColor} 86%, #fff) 0%, ${paletteColor} 55%, color-mix(in srgb, ${paletteColor} 80%, #000) 100%)`;
        // Teardrop: border-radius 50% 50% 50% 0 has a sharp corner at bottom-left
        // (pointing SW = 225°). Rotating by heading+135° aims that point toward the
        // travel direction. With no heading we keep a plain circle (no false point).
        // The wrapper rotates+scales; the number counter-rotates to stay upright.
        const prevMarker = this.state.busMarkers[b.key] || null;
        // Rotazione cumulativa ad arco breve (condivisa con l'animatore).
        const dropRot = this._cumDropRot(prevMarker, hasHeading ? (heading + 135) : 0);
        const dropRadius = hasHeading ? '50% 50% 50% 0' : '50%';
        // Bus animato dal dead-reckoning: il refresh NON deve teletrasportarlo
        // indietro al fix grezzo — si disegna alla posizione animata corrente.
        const rec = this.state.anim.byKey[b.key];
        const shownPoint = rec ? this.getShownPoint(rec) : null;
        const animCoords = shownPoint && [shownPoint.lat, shownPoint.lng];
        const displayCoords = animCoords || b.coords;
        const iconHtml = `<div class="bus-marker-wrap" style="transform:rotate(${dropRot}deg) scale(${zoomScale});opacity:${opacity}"><div class="bus-drop ${sizeClass}" style="background:${dropBg};border-radius:${dropRadius};${borderStyle}"><span style="transform:rotate(${-dropRot}deg);color:${labelTextColor};">${labelText}</span></div></div>`;

        let marker;
        if (this.state.busMarkers[b.key]) {
            // Update existing
            marker = this.state.busMarkers[b.key];
            const prev = marker.getLatLng();
            const samePos = prev && prev.lat === displayCoords[0] && prev.lng === displayCoords[1];
            if (!samePos) marker.setLatLng(displayCoords);
            marker.setZIndexOffset(isSelected ? 1000 : 0);
            
            // Optimization: Update DOM directly to preserve smooth transition
            const currentIcon = marker.options.icon;
            const isSameSize = currentIcon && currentIcon.options && currentIcon.options.className && currentIcon.options.className.includes(sizeClass);
            let updated = false;

            if (isSameSize) {
                const el = marker.getElement();
                if (el) {
                    // Bus non più animato (fuori rotta/tracciato sparito):
                    // togli la transition corta, torna il glide standard 1.2s.
                    if (!animCoords && el.classList.contains('bus-anim')) el.classList.remove('bus-anim');
                    const wrap = el.querySelector('.bus-marker-wrap');
                    const iconDiv = wrap && wrap.querySelector('.bus-drop');
                    if (wrap && iconDiv) {
                        wrap.style.transform = `rotate(${dropRot}deg) scale(${zoomScale})`;
                        wrap.style.opacity = String(opacity);
                        iconDiv.style.background = dropBg;
                        iconDiv.style.borderRadius = dropRadius;
                        iconDiv.style.border = isSelected ? `3px solid ${selectionBorderColor}` : '';
                        const span = iconDiv.querySelector('span');
                        if (span) {
                            if (span.textContent !== labelText) span.textContent = labelText;
                            span.style.transform = `rotate(${-dropRot}deg)`;
                            span.style.color = labelTextColor;
                        }
                        updated = true;
                    }
                }
            }
            
            if (!updated) {
                 const newIcon = L.divIcon({
                    className: `bus-icon-wrapper ${sizeClass}`,
                    html: iconHtml,
                    iconSize: iconSize,
                    iconAnchor: iconAnchor
                });
                marker.setIcon(newIcon);
            }
        } else {
            // Create new
             const icon = L.divIcon({
                className: `bus-icon-wrapper ${sizeClass}`,
                html: iconHtml,
                iconSize: iconSize,
                iconAnchor: iconAnchor
              });

             marker = L.marker(displayCoords, { icon: icon, zIndexOffset: isSelected ? 1000 : 0 }).addTo(this.state.map);
             this.state.busMarkers[b.key] = marker;

             // Bind the click handler ONCE. It resolves the current bus by key
             // from vehicleState at click-time, so it never needs re-binding.
             const markerKey = b.key;
             marker.on('click', (e) => {
                 const oe = e && e.originalEvent ? e.originalEvent : e;
                 if (oe) {
                   L.DomEvent.preventDefault(oe);
                   L.DomEvent.stopPropagation(oe);
                 }
                 this.selectVehicleByKey(markerKey);
             });
        }

        marker._dropRotCum = dropRot;
        if (animCoords) this._placeMarker(marker, animCoords[0], animCoords[1]);

        // Follow logic: la mappa scorre INSIEME al bus seguito non appena si
        // muove, tenendolo centrato. Per non litigare con la gente che trascina
        // la mappa, ripaniamo solo quando le coordinate del bus CAMBIANO davvero
        // rispetto all'ultima posizione su cui abbiamo centrato (un refresh in
        // cui il bus è fermo non sposta la vista). La micro-soglia evita pan
        // inutili per oscillazioni GPS sotto il metro.
        // Per i bus ANIMATI il centraggio lo fa l'animatore a ogni passo
        // (_followStep): questo panTo litigherebbe con lui.
        if (!animCoords && isSelected && this.state.isFollowing && !this.state.selectedVehicleKey.startsWith("TRACK_")) {
            const map = this.state.map;
            const last = this.state.lastFollowCoords;
            const moved = !last ||
                Math.abs(last[0] - b.coords[0]) > 1e-5 ||
                Math.abs(last[1] - b.coords[1]) > 1e-5;
            if (moved) {
                this.state.lastFollowCoords = [b.coords[0], b.coords[1]];
                map.panTo(this.followCenter(L.latLng(b.coords)), { animate: true, duration: 0.8, easeLinearity: 0.25 });
            }
        }
      });
    }

    // Remove old markers and stale vehicle state
    Object.keys(this.state.busMarkers).forEach(key => {
        if (!newKeys.has(key)) {
            this.state.map.removeLayer(this.state.busMarkers[key]);
            delete this.state.busMarkers[key];
        }
    });
    // Niente animazione per vetture sparite o di linee spente.
    Object.keys(this.state.anim.byKey).forEach(key => {
        if (!newKeys.has(key)) delete this.state.anim.byKey[key];
    });
    Object.keys(this.state.vehicleState).forEach(key => {
        if (!newKeys.has(key)) delete this.state.vehicleState[key];
    });

    this.updateTrackStyles();
    // Update fleet chip bar in info panel whenever bus data changes
    this.renderInfoPanel();
  }

  updateTrackStyles() {
    let targetTrackKey = null;
    if (this.state.selectedVehicleKey) {
        if (this.state.selectedVehicleKey.startsWith("TRACK_")) {
            targetTrackKey = this.state.selectedVehicleKey.substring(6);
        } else {
            if (this.state.lastEnrichedBuses) {
                const selectedBus = this.state.lastEnrichedBuses.find(b => b.key === this.state.selectedVehicleKey);
                if (selectedBus) {
                    targetTrackKey = `${selectedBus.lineCode}_${normalizeKey(selectedBus.destination)}`;
                }
            }
        }
    }

    Object.keys(this.state.routeLayers).forEach(tKey => {
        const layer = this.state.routeLayers[tKey];
        const endpoints = this.state.routeEndpointMarkers[tKey];
        if (!layer) return;

        const lineCode = layer.options.lineCode;
        const paletteColor = this.getLegendLineColor(lineCode);
        const isVisibleByLine = this.state.lineVisibility[lineCode] === true;
        const isVisibleByData = this.state.visibleTrackKeys instanceof Set ? this.state.visibleTrackKeys.has(tKey) : true;
        const idxDir = tKey.indexOf('_');
        const destKeyForDir = idxDir !== -1 ? tKey.slice(idxDir + 1) : '';
        const isVisibleByDirection = this.isDirectionAllowed(lineCode, destKeyForDir);

        const isVisible = isVisibleByLine && isVisibleByData && isVisibleByDirection;

        // Nascosto = fuori dalla mappa (non solo trasparente): i cerchi degli
        // estremi con opacity 0 restavano cliccabili e ridisegnati sul canvas.
        if (!isVisible) {
            layer.remove();
            if (endpoints) endpoints.forEach(e => e.remove());
            return;
        }
        if (!this.state.map.hasLayer(layer)) {
            layer.addTo(this.state.map);
            if (endpoints) endpoints.forEach(e => e.addTo(this.state.map));
        }

        // Visible
        let opacity = 1.0;
        if (this.state.selectedVehicleKey) {
            if (tKey !== targetTrackKey) {
                opacity = 0.35;
            } else {
                layer.bringToFront();
            }
        } else if (this.state.infoPanel.selectedInfoLine && lineCode !== this.state.infoPanel.selectedInfoLine) {
            opacity = 0.35;
        } else if (this.state.infoPanel.selectedInfoLine && lineCode === this.state.infoPanel.selectedInfoLine) {
            layer.bringToFront();
        }

        // Stile invariato: niente setStyle (ognuno ridisegna il canvas).
        const styleKey = `${paletteColor}|${opacity}`;
        if (layer._styleKey === styleKey) return;
        layer._styleKey = styleKey;
        layer.setStyle({ color: paletteColor, opacity: opacity, weight: 3 });
        if (endpoints) {
            endpoints.forEach(e => {
                if (e.setStyle) e.setStyle({ color: paletteColor, fillColor: paletteColor, opacity: opacity, fillOpacity: opacity });
                else if (e.setOpacity) e.setOpacity(opacity);
            });
        }
    });

  }

  updateInfoFromBus(bus) {
    if (!bus) {
      if (this.state.selectedVehicleKey && !this.state.selectedVehicleKey.startsWith('TRACK_')) {
        // Vettura selezionata ma assente da QUESTO ciclo: mrcruns può avere
        // buchi temporanei (tipico subito dopo il follow dal pannello
        // fermata, con la linea appena attivata). Qualche ciclo di grazia
        // con le ultime info note (il badge età dice quanto sono vecchie)
        // prima di dichiarare la corsa terminata.
        this._selectedMissingCycles = (this._selectedMissingCycles || 0) + 1;
        if (this._selectedMissingCycles < 3 && this.state.infoPanel.selectedBus) {
          this.renderInfoPanel();
          return;
        }
        this.state.infoPanel.selectedBus = null;
        this.state.infoPanel.selectedTrack = null;
        this.state.infoPanel.finishedTrip = true;
      } else {
        this.state.infoPanel.selectedBus = null;
        this.state.infoPanel.finishedTrip = false;
      }
      this.renderInfoPanel();
      return;
    }
    this._selectedMissingCycles = 0;

    if (this.state.selectedVehicleKey && this.state.selectedVehicleKey.startsWith('TRACK_')) {
      this.state.infoPanel.selectedTrack = null;
    }
    this.state.infoPanel.selectedBus = bus;
    this.state.infoPanel.finishedTrip = false;
    // Caricamenti indipendenti dal refresh realtime: una sola sequenza per
    // race e indice fermate condiviso. Al completamento ridisegnano il pannello.
    this.ensureVehicleTimetable(bus);
    if (!this.stopsIndex.list.length) this.ensureStopsIndex().then(() => {
      if (this.state.selectedVehicleKey === bus.key) {
        this.state.lastInfoSignature = null;
        this.renderInfoPanel();
      }
    });
    this.renderInfoPanel();
  }

  updateInfoAgeBadge() {
    if (!this.infoDiv || this.infoDiv.style.display === 'none') return;
    const vehicleRoot = this.infoDiv.querySelector('.vehicle-info, .stop-panel');
    if (!vehicleRoot) return;
    const badge = vehicleRoot.querySelector('#info-update-badge');
    if (!badge) return;

    const age = this.getAgeBadgeState();
    badge.classList.toggle('info-age-badge--offline', age.offline);
    badge.classList.toggle('info-age-badge--online', !age.offline);
    badge.textContent = age.text;
    badge.title = age.title;
  }

  updateInfoFromTrack(lineConf, direction) {
    this.abortTimetableRequestsExcept();
    if (!lineConf) {
      this.state.infoPanel.selectedTrack = null;
      this.renderInfoPanel();
      return;
    }
    this.state.infoPanel.selectedBus = null;
    this.state.infoPanel.finishedTrip = false;
    this.state.infoPanel.selectedTrack = {
      lineCode: String(lineConf.code || ''),
      lineLabel: String(lineConf.label || lineConf.code || ''),
      destination: String(direction || '')
    };
    this.renderInfoPanel();
  }

  // Tocco su un tracciato o su un suo capolinea. La destinazione si legge dal
  // layer: cambia quando cambia la variante mostrata.
  selectTrack(trackKey, lineConf) {
    this._returnToStopCode = null;
    this.deselectStop(); // il pannello è unico
    this.state.isFollowing = false;
    this.releaseWakeLock();
    this.state.selectedVehicleKey = `TRACK_${trackKey}`;
    this.state.departures.collapsed = false;
    this.updateInfoFromTrack(lineConf, this.state.routeLayers[trackKey].options.destination);
    if (this.legendDiv.style.display === 'block') this.hideLegend();
    this.updateUrlHash();
    this.updateBusMarkers(this.state.lastEnrichedBuses);
  }

  selectInfoLine(lineCode) {
    this.state.infoPanel.selectedInfoLine = lineCode || null;
    this.renderInfoPanel();
    this.updateBusMarkers(this.state.lastEnrichedBuses);
  }

  clearInfoLine() {
    this.state.infoPanel.selectedInfoLine = null;
    this.renderInfoPanel();
    this.updateBusMarkers(this.state.lastEnrichedBuses);
  }

  buildInfoChipsHtml(selectedInfoLine) {
    const buses = this.state.lastEnrichedBuses || [];
    const byLine = {};
    buses.forEach(b => {
      if (this.state.lineVisibility[b.lineCode] !== true) return;
      const lc = b.lineCode;
      if (!byLine[lc]) byLine[lc] = { count: 0, color: this.getLegendLineColor(lc), label: b.lineLabel || lc };
      byLine[lc].count++;
    });
    const entries = Object.entries(byLine);
    if (!entries.length) return '';
    // Il colore linea passa come variabile: la resa della paletta (piatta o
    // meccanica) la decide il CSS della skin.
    const chips = entries.map(([lc, { count, color, label }]) => {
      const isSelected = lc === selectedInfoLine;
      const selectedClass = isSelected ? ' info-chip--selected' : '';
      const busIcon = `<svg class="info-chip-bus-icon" viewBox="0 0 24 24" width="11" height="11" fill="currentColor" aria-hidden="true"><path d="M4 16c0 .88.39 1.67 1 2.22V20a1 1 0 0 0 1 1h1a1 1 0 0 0 1-1v-1h8v1a1 1 0 0 0 1 1h1a1 1 0 0 0 1-1v-1.78c.61-.55 1-1.34 1-2.22V6c0-3.5-3.58-4-8-4S4 2.5 4 6v10zm3.5 1a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm9 0a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zM18 11H6V6h12v5z"/></svg>`;
      return `<button type="button" class="info-line-chip${selectedClass}" data-info-line="${this.escapeHtmlAttribute(lc)}" style="--line-color:${color}" aria-pressed="${isSelected}">
      <span class="info-line-chip-code">${this.escapeHtmlAttribute(label)}</span>
      <span class="info-line-chip-count">${busIcon}${count}</span>
      ${this.getLineDelayDotHtml(lc)}
    </button>`;
    }).join('');
    return `<div class="info-chips-row">${chips}</div>`;
  }

  buildDeparturesForLine(lineCode) {
    const lc = String(lineCode);
    const collapsed = !!(this.state.departures && this.state.departures.collapsed);
    const btnLabel = collapsed ? 'Apri' : 'Chiudi';
    const icon = collapsed ? UI_ICONS.down : UI_ICONS.up;
    const bodyStyle = collapsed ? 'display:none;' : '';
    const items = this.getDeparturesItems([lc], null);
    if (!items.length) {
      const hasData = !!(this.state.lastStopDataMap && typeof this.state.lastStopDataMap === 'object');
      if (!hasData) {
        return `<div class="departures-section"><div class="departures-header"><div class="departures-title">Prossime partenze</div></div><div class="departures-body"><div class="departures-empty">In attesa dati…</div></div></div>`;
      }
      return '';
    }
    const body = items.map(it => this.buildDepartureRowHtml(it)).join('');
    return `<div class="departures-section">
    <div class="departures-header">
      <div class="departures-title">Prossime partenze</div>
      <button id="departures-toggle" class="departures-toggle" type="button" aria-label="${btnLabel}" aria-expanded="${collapsed ? 'false' : 'true'}">${icon}</button>
    </div>
    <div class="departures-body" style="${bodyStyle}">${body}</div>
  </div>`;
  }

  renderInfoPanel() {
    if (!this.infoDiv) return;

    const vehicleSelected = !!this.state.selectedVehicleKey && !this.state.selectedVehicleKey.startsWith('TRACK_');
    const selectedInfoLine = this.state.infoPanel.selectedInfoLine;
    const activeLineCodes = Object.keys(this.state.lineVisibility).filter(k => this.state.lineVisibility[k] === true);
    const stopCode = this.state.stopPanel.code;

    // Firma PRIMA di costruire l'HTML: il metodo è chiamato più volte per
    // ciclo e la costruzione (partenze, prossime fermate proiettate sul
    // tracciato) è la parte costosa. Skin nella firma: le chip ne dipendono.
    const vehicleSig = this.getVehicleInfoSignature();
    const fleetSig = (this.state.lastEnrichedBuses || []).filter(b => this.state.lineVisibility[b.lineCode] === true).length;
    const depSig = selectedInfoLine ? `L:${selectedInfoLine}` : (vehicleSelected ? `V:${this.state.selectedVehicleKey}` : '');
    // Firma della modalità fermata: senza, il guard qui sotto congelerebbe il
    // pannello ad arrivi invariati (stesso bug già visto per arrivalRaw).
    let stopSig = '';
    if (stopCode) {
      const stopItems = this.getStopArrivalItems(stopCode);
      stopSig = `S:${stopCode}:${this.state.stopFavorites.set.has(stopCode) ? 1 : 0}:` + (stopItems === null ? 'wait' : stopItems.map(it => `${it.lineCode}|${it.destinationKey}|${it.times.join(',')}|${it.note}|${it.isStarted ? 1 : 0}`).join('~'));
    }
    const signature = `${vehicleSig}|${depSig}|${this.state.departures.collapsed ? 1 : 0}|${this.state.infoPanel.collapsed ? 1 : 0}|${activeLineCodes.join(',')}|${this.state.directions.lastKnownSignature || ''}|${this.state.selectedVehicleKey || ''}|${selectedInfoLine || ''}|${this.state.updateStatus.lastSuccessAt || 0}|${fleetSig}|${stopSig}|${this.state.skin.mode}`;
    if (signature === this.state.lastInfoSignature) return;
    this.state.lastInfoSignature = signature;

    // Build content based on mode
    let combined = '';

    if (stopCode) {
      // MODE 4: fermata selezionata — arrivi in tempo reale (esclusiva con
      // la selezione vettura, garantita da selectStop/selectVehicleByKey).
      combined = this.buildStopPanelHtml();
    } else if (vehicleSelected || (this.state.selectedVehicleKey && this.state.selectedVehicleKey.startsWith('TRACK_'))) {
      // MODE 3: vehicle/track selected — existing behavior
      const vehicleHtml = this.buildVehicleInfoHtml();
      const departuresHtml = this.buildDeparturesHtml();
      const busSection = `${vehicleHtml || ''}${vehicleHtml && departuresHtml ? '<div class="info-section-divider"></div>' : ''}${departuresHtml || ''}`;
      combined = busSection;
    } else {
      // MODE 1 or 2: no vehicle selected
      const chipsHtml = this.buildInfoChipsHtml(selectedInfoLine);
      if (!chipsHtml) {
        this.infoDiv.style.display = 'none';
        this.infoDiv.innerHTML = '';
        this.state.lastInfoSignature = null;
        return;
      }
      const departuresHtml = selectedInfoLine ? this.buildDeparturesForLine(selectedInfoLine) : '';
      combined = `<div class="info-header-row">
      <div class="info-section-label">Informazioni</div>
    </div>
    ${chipsHtml}
    ${selectedInfoLine ? `<div class="info-actions">${this.buildLineViewButtonHtml(selectedInfoLine)}</div>` : ''}
    ${departuresHtml ? '<div class="info-section-divider"></div>' + departuresHtml : ''}`;
    }

    if (!combined) {
      this.infoDiv.style.display = 'none';
      this.infoDiv.innerHTML = '';
      return;
    }

    // Palette che cambiano valore (minuti, ritardo) girano come sul tabellone:
    // confronto per chiave data-flap fra il vecchio e il nuovo contenuto.
    const prevFlaps = new Map();
    if (!this._reducedMotion) {
      this.infoDiv.querySelectorAll('[data-flap]').forEach(el => prevFlaps.set(el.dataset.flap, el.textContent));
    }
    this.infoDiv.innerHTML = `<div class="info-sheet-handle" id="info-sheet-handle" aria-hidden="true"></div>` + combined;
    if (prevFlaps.size) {
      this.infoDiv.querySelectorAll('[data-flap]').forEach(el => {
        const before = prevFlaps.get(el.dataset.flap);
        if (before !== undefined && before !== el.textContent) el.classList.add('flap-flip');
      });
    }
    this.infoDiv.style.display = 'block';
  }

  getVehicleInfoSignature() {
    const track = this.state.infoPanel && this.state.infoPanel.selectedTrack ? this.state.infoPanel.selectedTrack : null;
    if (track) return `T:${track.lineCode}|${track.destination}`;
    if (this.state.infoPanel && this.state.infoPanel.finishedTrip && this.state.selectedVehicleKey && !this.state.selectedVehicleKey.startsWith('TRACK_')) {
      return `F:${this.state.selectedVehicleKey}`;
    }
    const bus = this.state.infoPanel ? this.state.infoPanel.selectedBus : null;
    if (!bus) return '';
    // Velocità/distanza come stringhe FORMATTATE: cambiano solo quando cambia
    // il testo mostrato (niente churn), ma senza di esse il guard anti-re-render
    // bloccherebbe l'aggiornamento delle righe (stesso bug visto per arrivalRaw).
    const timetableKey = this.getTimetableKey(bus);
    const timetable = timetableKey ? this.state.timetables.entries[timetableKey] : null;
    const timetableSig = timetable ? `${timetable.status}:${timetable.stops ? timetable.stops.length : 0}` : 'none';
    return `B:${bus.key || ''}|${bus.lineCode || ''}|${bus.destination || ''}|${bus.departure || ''}|${bus.race || ''}|${bus.vehicle || ''}|${bus.note || ''}|${bus.arrivalRaw || ''}|${this.getVehicleSpeedText(bus.key) || ''}|${this.getVehicleDistanceText(bus) || ''}|${timetableSig}|${bus.layover ? bus.layover.nextAt || 'sosta' : ''}|${bus.frozen ? 'bloccata' : ''}`;
  }

  getForcedDeparturesFilter() {
    const baseLineCodes = Object.keys(this.state.lineVisibility).filter(k => this.state.lineVisibility[k] === true);
    let lineCodes = baseLineCodes;
    let forcedDestinationKeyByLine = null;
    const selectedBus = this.state.infoPanel ? this.state.infoPanel.selectedBus : null;
    // Only force the filter to a single line when a vehicle is GENUINELY selected.
    // Without this guard a stale selectedBus would pin the panel to one line even
    // after deselection — when nothing is selected we want all active lines shown.
    const vehicleSelected = !!this.state.selectedVehicleKey && !this.state.selectedVehicleKey.startsWith('TRACK_');
    if (vehicleSelected && selectedBus && selectedBus.lineCode) {
      const lc = String(selectedBus.lineCode);
      if (this.state.lineVisibility[lc] === true) {
        lineCodes = [lc];
        const dk = normalizeKey(selectedBus.destination || '');
        if (dk) forcedDestinationKeyByLine = { [lc]: dk };
      }
    } else if (this.state.selectedVehicleKey && this.state.selectedVehicleKey.startsWith('TRACK_')) {
      const track = this.state.infoPanel ? this.state.infoPanel.selectedTrack : null;
      if (track && track.lineCode) {
        const lc = String(track.lineCode);
        if (this.state.lineVisibility[lc] === true) {
          lineCodes = [lc];
          const dk = normalizeKey(track.destination || '');
          if (dk) forcedDestinationKeyByLine = { [lc]: dk };
        }
      }
    }
    return { lineCodes, forcedDestinationKeyByLine };
  }

  // Prossime fermate della corsa: individua le fermate successive lungo il
  // tracciato rispetto alla posizione del bus e ne calcola distanza ed ETA stimato.
  // Fermate che la vettura ha ancora davanti, in ordine: { exact, stops } con
  // stops = [{ stop, remDist, scheduledMinute }]. exact = sequenza vera della
  // corsa (GTFS o orario TPL). null = non calcolabile o in caricamento.
  getStopsAhead(bus) {
    if (!bus || bus.layover || !bus.lineCode || !bus.destination || !this.stopsIndex.byCode.size) return null;
    const coords = this.getAnimatedCoords(bus.key) || bus.coords;

    // Corsa GTFS: le fermate sono proiettate in sequenza, quindi su anelli e
    // andata/ritorno ognuna sta sul suo ramo.
    const pos = bus.provisional ? null : this.getTripPosition(bus, coords);
    if (pos) {
      const stops = [];
      pos.match.stopPattern.forEach((code, i) => {
        const stop = this.stopsIndex.byCode.get(String(code));
        if (!stop || pos.stopS[i] === null || pos.stopS[i] < pos.s - 15) return;
        stops.push({
          stop, remDist: Math.max(0, Math.round(pos.stopS[i] - pos.s)),
          scheduledMinute: pos.match.startMinute + Number(pos.match.timePattern[i])
        });
      });
      return { exact: true, stops };
    }

    const lineConf = this.getLineByCode().get(String(bus.lineCode).toUpperCase());
    const geom = this.getTrackGeometry(`${bus.lineCode}_${normalizeKey(bus.destination)}`);
    if (!lineConf || !Array.isArray(lineConf.stops) || !geom) return null;
    const timetable = this.state.timetables.entries[this.getTimetableKey(bus)];
    if (timetable && timetable.status === 'loading') return null;
    const exact = !!(timetable && timetable.status === 'ready' && timetable.stops.length);
    const sourceStops = exact ? timetable.stops : lineConf.stops.map(code => ({ code: String(code), name: '' }));

    let candidateStops = [];
    const seenCodes = new Set();
    for (const source of sourceStops) {
      const codeStr = String(source.code || '');
      if (seenCodes.has(codeStr)) continue;
      const stop = this.stopsIndex.byCode.get(codeStr);
      if (!stop) continue;
      const proj = this.projectToTrack(geom, stop.lat, stop.lng);
      if (proj.distM < 75) {
        seenCodes.add(codeStr);
        candidateStops.push({
          stop: { ...stop, name: source.name || stop.name },
          s: proj.s,
          distFromTrack: proj.distM,
          scheduledMinute: Number.isFinite(source.scheduledMinute) ? source.scheduledMinute : null
        });
      }
    }

    // Il fallback geometrico include tutte le paline della linea, anche quelle
    // sull'altro lato della strada. Per non mostrare doppioni visivi conserviamo
    // la palina più vicina al tracciato per ogni nome/area di circa 100 metri.
    if (!exact) {
      const byPlace = new Map();
      candidateStops.forEach(item => {
        const placeKey = `${normalizeSearchText(item.stop.name)}|${Math.round(item.stop.lat * 1000)}|${Math.round(item.stop.lng * 1000)}`;
        const existing = byPlace.get(placeKey);
        if (!existing || item.distFromTrack < existing.distFromTrack) byPlace.set(placeKey, item);
      });
      candidateStops = [...byPlace.values()];
    }

    // Alcune geometrie arrivano orientate al contrario. La sequenza timetable
    // stabilisce il verso corretto confrontando la prima e l'ultima proiezione.
    const first = candidateStops[0];
    const last = candidateStops[candidateStops.length - 1];
    const forward = !exact || !first || !last || last.s >= first.s;
    const toProgress = s => forward ? s : geom.total - s;
    const busProgress = toProgress(this.projectToTrack(geom, coords[0], coords[1]).s);
    const stops = candidateStops
      .map(item => ({ ...item, progress: toProgress(item.s) }))
      .filter(item => item.progress >= busProgress - 15 && item.progress <= geom.total + 20)
      .sort((a, b) => a.progress - b.progress)
      .map(item => ({
        stop: item.stop, remDist: Math.max(0, Math.round(item.progress - busProgress)),
        scheduledMinute: item.scheduledMinute
      }));
    return { exact, stops };
  }

  formatClock(minute) {
    const m = ((Math.round(minute) % 1440) + 1440) % 1440;
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  }

  getStopEtaLabel(bus, item, delay) {
    if (Number.isFinite(item.scheduledMinute)) {
      const live = Number.isFinite(delay);
      return `${this.formatClock(item.scheduledMinute + (live ? delay : 0))} ${live ? 'stimato' : 'programmato'}`;
    }
    const rec = this.state.anim.byKey[bus.key];
    const speed = rec && Number(rec.speed) >= 2 ? Number(rec.speed) : 5;
    return item.remDist < 70 ? 'In arrivo' : `~${Math.max(1, Math.round(item.remDist / speed / 60))} min`;
  }

  buildVehicleUpcomingStopsHtml(bus, collapseBodyStyle = '') {
    const timetable = this.state.timetables.entries[this.getTimetableKey(bus)];
    const ahead = this.getStopsAhead(bus);
    if (!ahead && !bus.layover && timetable && timetable.status === 'loading') {
      return `
        <div class="vehicle-stops-section" style="${collapseBodyStyle}">
          <div class="vehicle-stops-header"><span class="vehicle-stops-title">Prossime fermate</span></div>
          <div class="vehicle-stops-loading">Caricamento percorso della corsa…</div>
        </div>`;
    }
    if (!ahead || !ahead.stops.length) return '';

    const delay = this.computeDelayMinutes(bus);
    // Posizione bloccata: le fermate già passate si riconoscono dall'orario
    // stimato, e le distanze non valgono più.
    const now = new Date();
    const nowMinute = now.getHours() * 60 + now.getMinutes();
    const stops = bus.frozen
      ? ahead.stops.filter(s => !Number.isFinite(s.scheduledMinute) || this.minuteDiff(s.scheduledMinute + (delay || 0), nowMinute) >= 0)
      : ahead.stops;
    if (!stops.length) return '';
    const rowsHtml = stops.slice(0, 5).map((item, idx) => {
      const isFirst = idx === 0;
      return `
        <button type="button" class="vehicle-stop-row ${isFirst ? 'vehicle-stop-row--next' : ''}" data-stop-code="${this.escapeHtmlAttribute(item.stop.code)}" data-stop-name="${this.escapeHtmlAttribute(item.stop.name)}" title="Vedi arrivi a ${this.escapeHtmlAttribute(item.stop.name)}">
          <div class="vehicle-stop-dot ${isFirst ? 'vehicle-stop-dot--next' : ''}"></div>
          <div class="vehicle-stop-name">${this.escapeHtmlAttribute(item.stop.name)}</div>
          <div class="vehicle-stop-eta">${this.escapeHtmlAttribute(this.getStopEtaLabel(bus, item, delay))}${bus.frozen ? '' : ` · ${this.escapeHtmlAttribute(this.formatDistance(item.remDist))}`}</div>
        </button>
      `;
    }).join('');

    return `
      <div class="vehicle-stops-section" style="${collapseBodyStyle}">
        <div class="vehicle-stops-header">
          <span class="vehicle-stops-title">Prossime fermate</span>
        </div>
        <div class="vehicle-stops-list">
          <div class="vehicle-stops-line-track"></div>
          ${rowsHtml}
        </div>
      </div>
    `;
  }

  // ===== Sosta al capolinea =====

  // La vettura p è sparita dall'API: se era in fondo alla corsa, e il capolinea
  // ha risposto dopo senza più elencarla, è arrivata. Altrimenti null.
  startLayover(p) {
    const pos = this.getTripPosition(p);
    if (!pos) return null;
    const code = String(pos.match.stopPattern[pos.match.stopPattern.length - 1]);
    const endS = pos.stopS[pos.stopS.length - 1];
    const stop = this.stopsIndex.byCode.get(code);
    const entry = this.state.stopCache.entries[code];
    if (!stop || endS === null || endS - pos.s > CONFIG.LAYOVER.NEAR_END_M) return null;
    if (!entry || (entry.okAt || 0) <= (this._tplSeenAt[p.vehicle] || 0)) return null;
    return {
      ...p, coords: [stop.lat, stop.lng], carried: false, arrivalRaw: '', note: '',
      layover: {
        at: Date.now(), stopName: stop.name, startStops: this.getStartStopsNear(p.lineCode, stop),
        nextAt: null, nextDest: ''
      }
    };
  }

  // Corse GTFS della linea: [direzione, voce di trips.json].
  getLineTrips(lineCode) {
    const data = this.state.staticTransit.data;
    const prefix = `${String(lineCode).toUpperCase()}|`;
    return data ? Object.keys(data.trips).filter(k => k.startsWith(prefix)).map(k => [k.split('|')[1], data.trips[k]]) : [];
  }

  getStartStopsNear(lineCode, stop) {
    const data = this.state.staticTransit.data;
    const starts = new Set(this.getLineTrips(lineCode).map(([, entry]) => String(data.stopPatterns[entry[1]][0])));
    return [...starts].filter(code => {
      const s = this.stopsIndex.byCode.get(code);
      return s && this.haversineMeters(stop.lat, stop.lng, s.lat, s.lng) <= CONFIG.LAYOVER.START_RADIUS_M;
    });
  }

  // L'API elenca la prossima corsa in partenza ma senza matricola: si assegna
  // alla vettura che aspetta da più tempo. È una stima, e il testo lo dice.
  assignLayoverDepartures(byVehicle) {
    const now = Date.now();
    const data = this.state.staticTransit.data;
    const taken = new Set();
    Object.values(byVehicle).filter(b => b.layover).sort((a, b) => a.layover.at - b.layover.at).forEach(b => {
      const lineCode = String(b.lineCode).toUpperCase();
      const next = b.layover.startStops
        .flatMap(code => ((this.state.stopCache.entries[code] || {}).data || []).map(run => ({ code, run })))
        .filter(({ code, run }) => {
          if (run.IsStarted !== false || String(run.LineCode).toUpperCase() !== lineCode) return false;
          const trip = data && data.trips[`${lineCode}|${run.Direction}|${run.Race}`];
          return !!trip && String(data.stopPatterns[trip[1]][0]) === code && !taken.has(`${run.Direction}|${run.Race}`);
        })
        .map(({ run }) => ({ run, at: new Date(run.Time).getTime() }))
        .filter(x => x.at > now - CONFIG.LAYOVER.LATE_MS)
        .sort((x, y) => x.at - y.at)[0];
      if (next) taken.add(`${next.run.Direction}|${next.run.Race}`);
      // Partenza già assegnata e non più elencata: è partita o sta partendo,
      // non le si passa quella dopo.
      const known = b.layover.nextAt && (!next || (b.layover.nextAt <= now && next.at > b.layover.nextAt));
      const layover = known || !next ? b.layover : { ...b.layover, nextAt: next.at, nextDest: next.run.Destination || '' };
      const expired = now - layover.at > (layover.nextAt ? CONFIG.LAYOVER.MAX_MS : CONFIG.LAYOVER.UNKNOWN_MS)
        || (layover.nextAt && now > layover.nextAt + CONFIG.LAYOVER.LATE_MS);
      if (expired) delete byVehicle[b.vehicle];
      else byVehicle[b.vehicle] = { ...b, layover };
    });
  }

  getLayoverText(bus) {
    const { nextAt, nextDest } = bus.layover;
    if (!nextAt) return 'In sosta, prossima partenza non ancora nota';
    const d = new Date(nextAt);
    return `In sosta, riparte probabilmente alle ${this.formatClock(d.getHours() * 60 + d.getMinutes())}${nextDest ? ` per ${nextDest}` : ''}`;
  }

  // ===== Finestra a elenco (scelta fermata, vista linea) =====

  initSheet() {
    this.sheetDiv = document.getElementById('sheet-overlay');
    if (!this.sheetDiv) return;
    this._sheetA11y = this._bindOverlayA11y(this.sheetDiv, () => this.closeSheet());
    this.sheetDiv.addEventListener('click', (e) => {
      if (e.target === this.sheetDiv || e.target.closest('#sheet-close')) { this.closeSheet(); return; }
      const btn = e.target.closest('[data-pick]');
      if (btn && this._sheet) this._sheet.onPick(btn.dataset.pick, btn.dataset.value);
    });
  }

  openSheet(title, wide, render, onPick) {
    if (!this.sheetDiv) return;
    this.hapticTap();
    this._sheet = { render, onPick, html: null };
    document.getElementById('sheet-title').textContent = title;
    this.sheetDiv.querySelector('.welcome-modal').classList.toggle('sheet--wide', wide);
    this.renderSheet();
    this.sheetDiv.style.display = 'flex';
    this._sheetA11y.open();
  }

  closeSheet() {
    if (!this._sheet) return;
    this._sheet = null;
    this.sheetDiv.style.display = 'none';
    this._sheetA11y.close();
  }

  // Richiamata a ogni dato nuovo: lo scorrimento è del contenitore e resta, il
  // focus va rimesso sullo stesso elemento.
  renderSheet() {
    if (!this._sheet) return;
    const html = this._sheet.render();
    if (html === this._sheet.html) return;
    this._sheet.html = html;
    const body = document.getElementById('sheet-body');
    const focused = body.contains(document.activeElement) ? document.activeElement.dataset : null;
    const { pick, value } = focused || {};
    body.innerHTML = html;
    if (!focused) return;
    const again = [...body.querySelectorAll('[data-pick]')].find(el => el.dataset.pick === pick && el.dataset.value === value);
    (again || this.sheetDiv.querySelector('[role="dialog"]')).focus({ preventScroll: true });
  }

  // ===== "Sono a bordo": avviso prima della fermata di discesa =====

  initOnboard() {
    this.onboardDiv = document.createElement('div');
    this.onboardDiv.className = 'onboard-bar';
    this.onboardDiv.hidden = true;
    document.body.appendChild(this.onboardDiv);
    this.onboardDiv.addEventListener('click', (e) => {
      if (e.target.closest('#onboard-end')) this.endOnboard('Avviso annullato');
      else if (this._onboard && (this.state.lastEnrichedBuses || []).some(b => b.key === this._onboard.vehicle)) {
        this.selectVehicleByKey(this._onboard.vehicle);
      }
    });
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(CONFIG.ONBOARD.KEY)); } catch {}
    if (!saved || !saved.vehicle || !saved.stopCode || !(Date.now() - saved.startedAt < CONFIG.ONBOARD.EXPIRES_MS)
      || !this.activateLine(saved.lineCode)) return;
    this._onboard = saved;
    this.resumeOnboard();
  }

  // Avvio o ritorno in primo piano: la vettura va ritrovata prima di poter dire
  // che è persa.
  resumeOnboard() {
    if (!this._onboard) return;
    this._onboard.seenAt = Date.now();
    this._onboard.left = null;
    this.requestWakeLock();
    this.renderOnboard();
  }

  openOnboardSheet(vehicleKey) {
    const find = () => (this.state.lastEnrichedBuses || []).find(b => b.key === vehicleKey);
    const render = () => {
      const bus = find();
      const ahead = this.getStopsAhead(bus);
      if (!ahead || !ahead.exact || !ahead.stops.length) {
        return '<p class="sheet-note">Le fermate di questa corsa non sono disponibili in questo momento.</p>';
      }
      const delay = this.computeDelayMinutes(bus);
      return `<p class="sheet-note">Dove scendi? Il telefono vibra poco prima. Tieni aperta l'app: in background non può avvisarti. Su iPhone niente vibrazione, solo l'avviso sullo schermo.</p>
        <div class="vehicle-stops-list" style="--line-color:${this.getLegendLineColor(bus.lineCode)}"><div class="vehicle-stops-line-track"></div>${ahead.stops.map(item => `
          <button type="button" class="vehicle-stop-row" data-pick="stop" data-value="${this.escapeHtmlAttribute(item.stop.code)}">
            <span class="vehicle-stop-dot"></span>
            <span class="vehicle-stop-name">${this.escapeHtmlAttribute(item.stop.name)}</span>
            <span class="vehicle-stop-eta">${this.escapeHtmlAttribute(this.getStopEtaLabel(bus, item, delay))}</span>
          </button>`).join('')}</div>`;
    };
    this.openSheet('Sono a bordo', false, render, (kind, code) => {
      const bus = find();
      this.closeSheet();
      if (bus) this.startOnboard(bus, code);
    });
  }

  startOnboard(bus, stopCode) {
    const stop = this.stopsIndex.byCode.get(stopCode);
    if (!stop) return;
    this._onboard = {
      vehicle: bus.key, lineCode: bus.lineCode, race: bus.race, stopCode, stopName: stop.name,
      startedAt: Date.now(), alerted: 0
    };
    this.saveOnboard();
    this.hapticSuccess();
    this.resumeOnboard();
    this.updateOnboard();
    this.state.lastInfoSignature = null; // il tasto "Sono a bordo" sparisce
    this.renderInfoPanel();
  }

  saveOnboard() {
    try {
      if (this._onboard) localStorage.setItem(CONFIG.ONBOARD.KEY, JSON.stringify(this._onboard));
      else localStorage.removeItem(CONFIG.ONBOARD.KEY);
    } catch {}
  }

  endOnboard(message, type = 'info') {
    this._onboard = null;
    this.saveOnboard();
    if (!(this.state.isFollowing && this.state.selectedVehicleKey)) this.releaseWakeLock();
    this.renderOnboard();
    this.state.lastInfoSignature = null;
    this.renderInfoPanel();
    this.showToast(message, type);
  }

  // A ogni posizione nuova: quante fermate mancano. Avvisa due volte, quando la
  // discesa è la fermata dopo la prossima e quando è la prossima: la posizione
  // ha ~10 s di ritardo e fra due fermate può passare meno di un minuto.
  updateOnboard() {
    const trip = this._onboard;
    if (!trip) return;
    const bus = (this.state.lastEnrichedBuses || []).find(b => b.key === trip.vehicle);
    const live = bus && !bus.provisional && !bus.carried && !bus.frozen;
    if (live && (bus.layover || bus.race !== trip.race)) {
      this.hapticFeedback([400, 150, 400]);
      this.endOnboard('Corsa finita: sei al capolinea');
      return;
    }
    // seenAt = quando l'API ha risposto: con la rete giù il giro riusa la cache
    // e la posizione sembrerebbe ancora buona.
    if (live) trip.seenAt = Math.max(trip.seenAt, bus.seenAt || 0, bus.fixAt || 0);
    if (Date.now() - trip.seenAt > CONFIG.ONBOARD.LOST_MS) {
      this.hapticFeedback([400, 150, 400]);
      this.endOnboard('Vettura persa: controlla tu la fermata', 'error');
      return;
    }
    if (live && !this.state.timetables.entries[this.getTimetableKey(bus)]) this.ensureVehicleTimetable(bus);
    const ahead = live ? this.getStopsAhead(bus) : null;
    if (ahead && ahead.exact) {
      trip.left = ahead.stops.findIndex(item => String(item.stop.code) === trip.stopCode);
      if (trip.left === -1) {
        this.hapticFeedback([400, 150, 400]);
        this.endOnboard(`Fermata raggiunta: ${trip.stopName}`, 'success');
        return;
      }
      const level = trip.left === 0 ? 2 : trip.left === 1 ? 1 : 0;
      if (level > trip.alerted) {
        trip.alerted = level;
        this.saveOnboard();
        this.hapticFeedback(level === 2 ? [500, 150, 500, 150, 500] : [400, 150, 400]);
        this.showToast(level === 2 ? `Scendi alla prossima: ${trip.stopName}` : `Preparati: fra due fermate ${trip.stopName}`, 'success');
      }
    }
    this.renderOnboard();
  }

  renderOnboard() {
    if (!this.onboardDiv) return;
    const trip = this._onboard;
    this.onboardDiv.hidden = !trip;
    document.body.classList.toggle('has-onboard', !!trip);
    if (!trip) return;
    const stale = Date.now() - trip.seenAt > CONFIG.ONBOARD.STALE_MS;
    const status = stale ? 'Segnale perso, controlla tu'
      : trip.left === null ? 'Cerco la vettura…'
      : trip.left === 0 ? 'Prossima fermata'
      : `Tra ${trip.left + 1} fermate`;
    this.onboardDiv.classList.toggle('is-near', !stale && trip.left !== null && trip.left <= 1);
    const html = `<button type="button" class="onboard-main" title="Mostra la vettura">
        <span class="onboard-line" style="--line-color:${this.getLegendLineColor(trip.lineCode)}">${this.escapeHtmlAttribute(trip.lineCode)}</span>
        <span class="onboard-text"><span class="onboard-status">${status}</span><span class="onboard-stop">Scendi a ${this.escapeHtmlAttribute(trip.stopName)}</span></span>
      </button>
      <button type="button" id="onboard-end" class="onboard-end" aria-label="Annulla avviso di discesa" title="Annulla avviso">${UI_ICONS.close}</button>`;
    if (html !== this._onboardHtml) { this._onboardHtml = html; this.onboardDiv.innerHTML = html; }
  }

  // ===== Vista linea: le due direzioni come strisce =====

  openLineView(lineCode) {
    const conf = this.getLineByCode().get(String(lineCode).toUpperCase());
    if (!conf) return;
    // Al primo avvio trips.json può non essere ancora arrivato.
    Promise.all([this.ensureStaticTransitData(), this.ensureStopsIndex()]).then(() => this.renderSheet());
    this.openSheet(`Linea ${conf.label}`, true, () => this.buildLineViewHtml(conf.code), (kind, value) => {
      this.closeSheet();
      if (kind === 'bus') { this.selectVehicleByKey(value); return; }
      const stop = this.stopsIndex.byCode.get(value);
      if (stop) this.goToStopFromSearch(stop.code, stop.lat, stop.lng);
    });
  }

  // Per direzione: percorso principale, vetture collocate prima della loro
  // prossima fermata, minuti (da orario) che le separano dalla vettura davanti.
  getLineStrips(lineCode) {
    const data = this.state.staticTransit.data;
    const buses = (this.state.lastEnrichedBuses || []).filter(b => b.lineCode === lineCode);
    const placed = new Set();
    const byDir = new Map();
    this.getLineTrips(lineCode).forEach(([dir, entry]) => {
      if (!byDir.has(dir)) byDir.set(dir, new Map());
      const patterns = byDir.get(dir);
      const item = patterns.get(entry[1]) || { trips: 0, live: 0, times: data.timePatterns[entry[2]] };
      item.trips++;
      patterns.set(entry[1], item);
    });
    const ahead = new Map();
    buses.forEach(b => {
      const match = b.provisional ? null : this.getStaticTripMatch(b);
      if (match) byDir.get(match.tripKey.split('|')[1]).get(data.trips[match.tripKey][1]).live++;
      const info = this.getStopsAhead(b);
      if (info && info.exact) ahead.set(b, info.stops);
    });

    const strips = [...byDir.keys()].sort().map(dir => {
      // Il percorso più battuto adesso; senza vetture, quello più frequente.
      const [index, main] = [...byDir.get(dir)].sort((a, b) => b[1].live - a[1].live || b[1].trips - a[1].trips)[0];
      const codes = data.stopPatterns[index].map(String);
      const onStrip = [];
      const resting = [];
      buses.filter(b => normalizeKey(b.direction) === normalizeKey(dir)).forEach(b => {
        if (b.layover) { resting.push(b); placed.add(b); return; }
        const next = (ahead.get(b) || []).find(item => codes.includes(String(item.stop.code)));
        if (!next) return;
        // Percorsi ad anello: la stessa fermata può stare in testa e in coda.
        const before = ahead.get(b).length > 1 ? codes.indexOf(String(next.stop.code)) : codes.lastIndexOf(String(next.stop.code));
        // 5 m/s = velocità commerciale, mai più del tempo fra le due fermate.
        const leg = before > 0 ? main.times[before] - main.times[before - 1] : 0;
        onStrip.push({ bus: b, before, minute: main.times[before] - Math.min(leg, next.remDist / 300), gap: null });
        placed.add(b);
      });
      onStrip.sort((a, b) => a.before - b.before || a.minute - b.minute);
      onStrip.forEach((item, i) => {
        if (onStrip[i + 1]) item.gap = Math.max(0, Math.round(onStrip[i + 1].minute - item.minute));
      });
      return { dir, codes, buses: onStrip, resting };
    });
    return { strips, others: buses.filter(b => !placed.has(b)) };
  }

  buildLineViewHtml(lineCode) {
    const esc = v => this.escapeHtmlAttribute(v);
    if (!this.state.staticTransit.data) {
      return `<p class="sheet-note">${this.state.staticTransit.failed ? 'Percorso non disponibile: riprova fra un minuto.' : 'Caricamento del percorso…'}</p>`;
    }
    const { strips, others } = this.getLineStrips(lineCode);
    if (!strips.length) return `<p class="sheet-note">Per questa linea non c'è un percorso da mostrare.</p>`;
    const name = code => (this.stopsIndex.byCode.get(code) || { name: code }).name;
    const busRow = (b, text) => {
      const delay = b.layover ? null : this.getDelayBadge(b);
      return `<li><button type="button" class="strip-bus" data-pick="bus" data-value="${esc(b.key)}" title="Segui la vettura ${esc(b.vehicle)}">
        <span class="strip-bus-flap">${esc(b.lineLabel)}</span>
        <span class="strip-bus-text">${delay ? `<span class="strip-bus-delay">${esc(delay.text)}</span>` : ''}${text ? `<span>${esc(text)}</span>` : ''}</span>
      </button></li>`;
    };
    const gapText = gap => gap === null ? '' : gap < 1 ? 'Attaccato al bus davanti' : `${gap} min dal bus davanti`;
    const columns = strips.map(strip => {
      const rows = strip.codes.map((code, i) => strip.buses.filter(x => x.before === i).map(x => busRow(x.bus, gapText(x.gap))).join('')
        + `<li><button type="button" class="strip-stop" data-pick="stop" data-value="${esc(code)}">${esc(name(code))}</button></li>`).join('');
      const rest = strip.resting.map(b => busRow(b, this.getLayoverText(b))).join('');
      return `<section class="strip"><h2 class="strip-title"><span>Verso</span> ${esc(name(strip.codes[strip.codes.length - 1]))}</h2><ol class="strip-list">${rows}${rest}</ol></section>`;
    }).join('');
    const extra = others.length
      ? `<section class="strip-others"><h2 class="strip-title">Non collocabili sul percorso</h2><ul class="strip-list">${others.map(b => busRow(b, b.destination)).join('')}</ul></section>` : '';
    const empty = strips.some(s => s.buses.length || s.resting.length) || others.length
      ? '' : '<p class="sheet-note">Nessuna vettura in circolazione in questo momento.</p>';
    return `<div style="--line-color:${this.getLegendLineColor(lineCode)}">${empty}<div class="strips">${columns}</div>${extra}</div>`;
  }

  // Tasti sotto i dati: avviso di discesa (solo con fermate certe) e vista linea.
  buildVehicleActionsHtml(bus, style) {
    const ahead = this.getStopsAhead(bus);
    const isMine = !!this._onboard && this._onboard.vehicle === bus.key;
    const board = ahead && ahead.exact && ahead.stops.length && !isMine
      ? `<button type="button" class="info-action" data-action="onboard">${UI_ICONS.bell}Sono a bordo</button>` : '';
    return `<div class="info-actions" style="${style}">${board}${this.buildLineViewButtonHtml(bus.lineCode)}</div>`;
  }

  buildLineViewButtonHtml(lineCode) {
    return `<button type="button" class="info-action" data-action="line" data-line="${this.escapeHtmlAttribute(lineCode)}">${UI_ICONS.route}Vista linea</button>`;
  }

  buildVehicleInfoHtml() {
    const track = this.state.infoPanel && this.state.infoPanel.selectedTrack ? this.state.infoPanel.selectedTrack : null;
    if (track) {
      return `
        <div class="vehicle-info" style="--line-color: ${this.getLegendLineColor(track.lineCode)}">
          <div class="info-header" style="border-bottom: none; margin-bottom: 0; padding-bottom: 0;">
            <div class="info-line-badge" style="--line-color: ${this.getLegendLineColor(track.lineCode)}">${this.escapeHtmlAttribute(track.lineLabel)}</div>
            <div class="info-destination">${this.escapeHtmlAttribute(track.destination)}</div>
          </div>
        </div>
      `;
    }

    if (this.state.infoPanel && this.state.infoPanel.finishedTrip && this.state.selectedVehicleKey && !this.state.selectedVehicleKey.startsWith('TRACK_')) {
      return `
        <div class="vehicle-info vehicle-info--ended">
          <div class="info-header">
            ${this.buildBackToStopButtonHtml()}
            <div class="info-line-badge info-line-badge--ended">FINE</div>
            <div class="info-destination info-destination--ended">Corsa terminata</div>
          </div>
          <div class="info-empty-note">
            Il veicolo non è più rilevato dal sistema. È probabile che abbia raggiunto il capolinea.
          </div>
        </div>
      `;
    }

    // Only show the vehicle card when a vehicle is genuinely selected; a stale
    // selectedBus must not render a highlighted card after deselection.
    const vehicleSelected = !!this.state.selectedVehicleKey && !this.state.selectedVehicleKey.startsWith('TRACK_');
    const bus = (vehicleSelected && this.state.infoPanel) ? this.state.infoPanel.selectedBus : null;
    if (!bus) return '';

    const lineBadgeColor = bus.lineCode ? this.getLegendLineColor(bus.lineCode) : (bus.lineColor || '#666');
    const lineLabel = bus.lineLabel || (bus.lineCode || '-');

    const collapsed = !!(this.state.infoPanel && this.state.infoPanel.collapsed);
    const collapseBodyStyle = collapsed ? 'display:none;' : '';
    const collapseIcon = collapsed ? UI_ICONS.down : UI_ICONS.up;
    const collapseLabel = collapsed ? 'Espandi info vettura' : 'Comprimi info vettura';
    const delayBadge = this.getDelayBadge(bus);
    const speedText = bus.frozen ? null : this.getVehicleSpeedText(bus.key);
    const distText = bus.frozen ? null : this.getVehicleDistanceText(bus);

    const statChip = (label, value) => `
          <div class="info-stat">
            <span class="info-stat-label">${this.escapeHtmlAttribute(label)}</span>
            <span class="info-stat-value">${this.escapeHtmlAttribute(value)}</span>
          </div>`;
    const statsHtml = [
      statChip('Corsa', bus.race || '-'),
      statChip('Vettura', bus.vehicle || '-'),
      speedText ? statChip('Velocità', speedText) : '',
      distText ? statChip('Distanza da te', distText) : '',
      delayBadge ? `
          <div class="info-stat">
            <span class="info-stat-label">Ritardo</span>
            <span class="info-stat-pill delay-pill--${delayBadge.cls}" data-flap="delay">${this.escapeHtmlAttribute(delayBadge.text)}</span>
          </div>` : ''
    ].join('');

    return `
      <div class="vehicle-info ${collapsed ? 'vehicle-info--collapsed' : ''}" style="--line-color: ${lineBadgeColor}">
        <div class="info-header">
          ${this.buildBackToStopButtonHtml()}
          <div class="info-line-badge" style="--line-color: ${lineBadgeColor}">${this.escapeHtmlAttribute(lineLabel)}</div>
          <div class="info-heading">
            <div class="info-destination">${this.escapeHtmlAttribute(bus.destination || '-')}</div>
            <div class="info-subtitle" title="Partenza: ${this.escapeHtmlAttribute(bus.departure || '-')}">
              <span class="origin-tag">Da</span>${this.escapeHtmlAttribute(bus.departure || '-')}
            </div>
          </div>
          ${this.buildAgeBadgeHtml()}
          ${this.buildShareButtonHtml()}
          <button id="vehicle-collapse-toggle" class="vehicle-deselect-btn vehicle-collapse-toggle" type="button" aria-label="${collapseLabel}" aria-expanded="${collapsed ? 'false' : 'true'}" title="${collapsed ? 'Espandi' : 'Comprimi'}">${collapseIcon}</button>
        </div>
        <div class="info-stats" style="${collapseBodyStyle}">${statsHtml}
        </div>
        ${bus.note ? `<div class="info-note" style="${collapseBodyStyle}"><span class="note-tag">Nota</span><span>${this.escapeHtmlAttribute(bus.note)}</span></div>` : ''}
        ${bus.frozen ? `<div class="info-note" style="${collapseBodyStyle}"><span class="note-tag">Nota</span><span>Posizione bloccata: TPL FVG non aggiorna più il GPS dopo la fine prevista della corsa. Il bus è probabilmente più avanti.</span></div>` : ''}
        ${bus.layover ? `<div class="info-layover" style="${collapseBodyStyle}"><strong>${this.escapeHtmlAttribute(bus.layover.stopName)}</strong>${this.escapeHtmlAttribute(this.getLayoverText(bus))}</div>` : ''}
        ${this.buildVehicleActionsHtml(bus, collapseBodyStyle)}
        ${this.buildVehicleUpcomingStopsHtml(bus, collapseBodyStyle)}
      </div>
    `;
  }

  // Riga di una singola partenza (linea+destinazione+orari): condivisa fra
  // buildDeparturesHtml (vettura selezionata) e buildDeparturesForLine (chip
  // "Informazioni" senza vettura) così le due modalità restano allineate.
  buildDepartureRowHtml(it) {
    const badgeColor = it.badgeColor || this.getLegendLineColor(it.lineCode);
    const destLabel = it.destinationLabel ? this.escapeHtmlAttribute(it.destinationLabel) : this.escapeHtmlAttribute(it.destinationKey || '');

    const meta = it.originLabel ? `<span class="origin-tag">Da</span>${this.escapeHtmlAttribute(it.originLabel)}` : '';
    const runningDot = it.isStarted === true ? `<span class="departures-running-dot" title="Bus in servizio"></span>` : '';
    
    let right;
    if (it.times && it.times.length) {
      const first = it.times[0];
      const rest = it.times.slice(1);
      const isTransit = normalizeSearchText(first).includes('transito');
      const primaryCls = isTransit ? 'departure-time-primary departure-time-primary--transit' : 'departure-time-primary';
      const primaryHtml = `<span class="${primaryCls}" data-flap="${this.escapeHtmlAttribute(`${it.lineCode}|${it.destinationKey}`)}">${this.escapeHtmlAttribute(first)}</span>`;
      const secondaryHtml = rest.length ? `<span class="departure-times-secondary">${rest.map(t => this.escapeHtmlAttribute(t)).join(' · ')}</span>` : '';
      right = `<div class="departures-times">${runningDot}${primaryHtml}${secondaryHtml}</div>`;
    } else {
      right = `<div class="departures-times departures-times--empty">${this.escapeHtmlAttribute(it.message || 'In attesa dati…')}</div>`;
    }

    // Riga cliccabile (pannello fermata): vettura già tracciata → follow
    // immediato; vettura nota ma non ancora tracciata → attivazione linea e
    // aggancio al primo ciclo che la vede.
    const followable = !!(it.vehicleKey || it.pendingVehicle);
    const rowClass = followable ? 'departures-line departures-line--clickable' : 'departures-line';
    const rowTag = followable ? 'button' : 'div';
    let rowAttrs = '';
    if (it.vehicleKey) {
      rowAttrs = ` type="button" title="Segui questa vettura" data-vehicle-key="${this.escapeHtmlAttribute(it.vehicleKey)}"`;
    } else if (it.pendingVehicle) {
      rowAttrs = ` type="button" title="Segui questa vettura" data-pending-vehicle="${this.escapeHtmlAttribute(it.pendingVehicle)}" data-pending-line="${this.escapeHtmlAttribute(it.lineCode)}"`;
    }

    return `
      <${rowTag} class="${rowClass}"${rowAttrs}>
        <div class="departures-line-badge" style="background-color:${badgeColor};">${this.escapeHtmlAttribute(it.lineCode)}</div>
        <div class="departures-line-main">
          <div class="departures-dest">${destLabel}</div>
          ${meta ? `<div class="departures-meta">${meta}</div>` : ''}
          ${it.note ? `<div class="departures-note"><span class="note-tag">Nota</span>${this.escapeHtmlAttribute(it.note)}</div>` : ''}
          ${right}
        </div>
        ${followable ? '<span class="departures-follow-chevron" aria-hidden="true">' + UI_ICONS.right + '</span>' : ''}
      </${rowTag}>
    `;
  }

  buildDeparturesHtml() {
    const baseActiveLineCodes = Object.keys(this.state.lineVisibility).filter(k => this.state.lineVisibility[k] === true);
    if (baseActiveLineCodes.length === 0) return '';

    const forced = this.getForcedDeparturesFilter();
    const { lineCodes: activeLineCodes, forcedDestinationKeyByLine } = forced;

    const collapsed = !!(this.state.departures && this.state.departures.collapsed);
    const btnLabel = collapsed ? 'Apri' : 'Chiudi';
    const icon = collapsed ? UI_ICONS.down : UI_ICONS.up;
    const bodyStyle = collapsed ? 'display:none;' : '';

    const items = this.getDeparturesItems(activeLineCodes, forcedDestinationKeyByLine);
    let body = '';

    if (items.length === 0) {
      // Only show "waiting for data" while data has genuinely not loaded yet.
      // Once data is present, hide the section entirely — the selected lines are
      // still represented by the fleet chips, so we never show a stale placeholder.
      const hasData = !!(this.state.lastStopDataMap && typeof this.state.lastStopDataMap === 'object');
      if (!hasData) {
        body = `<div class="departures-empty">In attesa dati…</div>`;
      } else {
        return '';
      }
    } else {
      body = items.map(it => this.buildDepartureRowHtml(it)).join('');
    }

    return `
      <div class="departures-section">
        <div class="departures-header">
          <div class="departures-title">Prossime partenze</div>
          <button id="departures-toggle" class="departures-toggle" type="button" aria-label="${btnLabel}" aria-expanded="${collapsed ? 'false' : 'true'}">${icon}</button>
        </div>
        <div class="departures-body" style="${bodyStyle}">
          ${body}
        </div>
      </div>
    `;
  }

  getDeparturesItems(activeLineCodes, forcedDestinationKeyByLine = null) {
    const stopDataMap = this.state.lastStopDataMap && typeof this.state.lastStopDataMap === 'object' ? this.state.lastStopDataMap : null;
    const directions = this.state.directions || {};
    const knownByLine = directions.knownByLine && typeof directions.knownByLine === 'object' ? directions.knownByLine : {};
    const filterByLine = directions.filterByLine && typeof directions.filterByLine === 'object' ? directions.filterByLine : {};
    const defaultFilterByLine = directions.defaultFilterByLine && typeof directions.defaultFilterByLine === 'object' ? directions.defaultFilterByLine : {};
    const overrideModeByLine = directions.overrideModeByLine && typeof directions.overrideModeByLine === 'object' ? directions.overrideModeByLine : {};

    const out = [];

    activeLineCodes.forEach(lineCode => {
      const lc = String(lineCode);
      const lineConf = Array.isArray(linesConfig) ? linesConfig.find(l => l && l.code === lc) : null;
      const stops = lineConf && Array.isArray(lineConf.stops) ? lineConf.stops : [];
      const stopA = stops.length ? String(stops[0]) : null;
      const stopB = stops.length ? String(stops[stops.length - 1]) : null;
      const forcedKeyForLine = forcedDestinationKeyByLine && forcedDestinationKeyByLine[lc] ? String(forcedDestinationKeyByLine[lc]) : '';

      const known = knownByLine[lc] && typeof knownByLine[lc] === 'object' ? knownByLine[lc] : {};
      const knownKeys = Object.keys(known);

      const mode = overrideModeByLine[lc];
      const userSet = filterByLine[lc] instanceof Set ? filterByLine[lc] : null;
      const defaultSet = defaultFilterByLine[lc] instanceof Set ? defaultFilterByLine[lc] : null;

      const availableKeysFromStopData = new Set();
      if (stopDataMap && stops.length > 0) {
        stops.forEach(sCode => {
          const runs = stopDataMap[sCode];
          if (!Array.isArray(runs)) return;
          runs.forEach(r => {
            if (String((r.LineCode || '')).toUpperCase() !== lc) return;
            const dk = normalizeKey(String(r.Destination || '').trim());
            if (dk) availableKeysFromStopData.add(dk);
          });
        });
      }

      let destKeys = [];
      if (forcedKeyForLine) {
        destKeys = [forcedKeyForLine];
      } else
      if (mode === 'set' && userSet instanceof Set && userSet.size > 0) {
        const base = Array.from(userSet);
        if (availableKeysFromStopData.size > 0) destKeys = base.filter(k => availableKeysFromStopData.has(String(k)));
        else destKeys = base;
      } else if (defaultSet instanceof Set && defaultSet.size > 0) {
        const base = Array.from(defaultSet);
        if (availableKeysFromStopData.size > 0) destKeys = base.filter(k => availableKeysFromStopData.has(String(k)));
        else destKeys = base;
      } else if (knownKeys.length > 0) {
        destKeys = knownKeys;
      } else if (availableKeysFromStopData.size > 0) {
        destKeys = Array.from(availableKeysFromStopData);
      }

      if (destKeys.length === 0) {
        if (forcedKeyForLine) {
          out.push({
            lineCode: lc,
            destinationKey: '',
            destinationLabel: '',
            originLabel: '',
            times: [],
            message: 'Nessun dato disponibile'
          });
        }
        return;
      }

      destKeys.forEach(destKey => {
        const dk = String(destKey);
        const destLabel = String(known[dk] || dk);

        let originStop = stopA;
        if (stopDataMap && stopA && stopB && stopA !== stopB) {
          const aHas = Array.isArray(stopDataMap[stopA]) && stopDataMap[stopA].some(r => String((r.LineCode || '')).toUpperCase() === lc && normalizeKey(r.Destination) === dk);
          const bHas = Array.isArray(stopDataMap[stopB]) && stopDataMap[stopB].some(r => String((r.LineCode || '')).toUpperCase() === lc && normalizeKey(r.Destination) === dk);
          if (aHas && !bHas) originStop = stopA;
          else if (!aHas && bHas) originStop = stopB;
          else originStop = stopA;
        }

        let originLabel = '';
        let times = [];
        let message = '';
        let note = '';
        let isStarted = null;
        if (!stopDataMap || !originStop || !Array.isArray(stopDataMap[originStop])) {
          if (!forcedKeyForLine) return;
          message = 'In attesa dati…';
        } else {
          const runs = stopDataMap[originStop].filter(r => String((r.LineCode || '')).toUpperCase() === lc && normalizeKey(r.Destination) === dk);
          const bestWithNext = runs.find(r => String(r.NextPasses || '').trim()) || null;
          const best = bestWithNext || (forcedKeyForLine ? (runs[0] || null) : null);
          if (!best) {
            if (!forcedKeyForLine) return;
            message = 'Nessun dato disponibile';
          } else {
            originLabel = String(best.Departure || '').trim();
            note = String(best.Note || '').trim();
            isStarted = best.IsStarted !== false;
            const raw = String(best.NextPasses || '').trim();
            if (raw) {
              times = raw.split('-').map(x => x.trim()).filter(Boolean).slice(0, 8);
            } else {
              if (!forcedKeyForLine) return;
              message = 'Nessuna corsa imminente';
            }
          }
        }

        out.push({
          lineCode: lc,
          destinationKey: dk,
          destinationLabel: destLabel,
          originLabel,
          times,
          message,
          note,
          isStarted
        });
      });
    });

    out.sort((a, b) => {
      const la = a.lineCode.localeCompare(b.lineCode, undefined, { numeric: true, sensitivity: 'base' });
      if (la !== 0) return la;
      return String(a.destinationLabel || a.destinationKey || '').localeCompare(String(b.destinationLabel || b.destinationKey || ''), undefined, { sensitivity: 'base' });
    });

    return out;
  }

  getBusIconZoomScale(zoom) {
    const z = typeof zoom === 'number' ? zoom : CONFIG.MAP.DEFAULT_ZOOM;
    const base = CONFIG.MAP.DEFAULT_ZOOM;
    const max = 19;
    const tRaw = (z - base) / (max - base);
    const t = Math.max(0, Math.min(1, tRaw));
    const eased = 1 - Math.pow(1 - t, 3);
    const minScale = 0.64;
    const maxScale = Math.max(minScale, Number(CONFIG.UI.BUS_ICON_SCALE_MAX) || 1.0);
    return minScale + (maxScale - minScale) * eased;
  }

  shouldShowBusLabel(zoom) {
    const z = typeof zoom === 'number' ? zoom : CONFIG.MAP.DEFAULT_ZOOM;
    return z >= (CONFIG.MAP.DEFAULT_ZOOM + 1);
  }

  // ===== Geometria dei tracciati (cache + proiezione + campionamento) =====

  // Geometria di una polyline per trackKey: punti, distanze cumulative in
  // metri (equirettangolari: più che sufficienti su scala urbana) e lunghezza
  // totale. La cache si valida per IDENTITÀ dell'array di getLatLngs():
  // setLatLngs lo sostituisce, quindi una geometria nuova si invalida da sola
  // (più il delete esplicito in updateTrackLayer, cintura e bretelle).
  // Null per i tracciati assenti.
  getTrackGeometry(trackKey) {
    if (!trackKey) return null;
    const layer = this.state.routeLayers[trackKey];
    if (!layer || typeof layer.getLatLngs !== 'function') return null;
    const pts = layer.getLatLngs();
    if (!Array.isArray(pts) || pts.length < 2) return null;
    const cached = this._trackGeom.get(trackKey);
    if (cached && cached.pts === pts) return cached;
    const geom = this._geomFromPts(pts);
    this._trackGeom.set(trackKey, geom);
    return geom;
  }

  _geomFromPts(pts) {
    const cum = new Float64Array(pts.length);
    let total = 0;
    for (let i = 1; i < pts.length; i++) {
      const midLat = (pts[i - 1].lat + pts[i].lat) / 2;
      const dx = (pts[i].lng - pts[i - 1].lng) * 111320 * Math.cos(midLat * Math.PI / 180);
      const dy = (pts[i].lat - pts[i - 1].lat) * 110540;
      total += Math.sqrt(dx * dx + dy * dy);
      cum[i] = total;
    }
    return { pts, cum, total };
  }

  // Proietta un punto sul SEGMENTO più vicino della polyline (non sul vertice:
  // con vertici radi o curve strette il vertice più vicino può appartenere al
  // segmento sbagliato). Longitudine scalata con cos(lat) per non distorcere.
  // Ritorna: s = posizione d'arco in metri, distM = distanza perpendicolare,
  // segIdx = indice del segmento.
  // minS/maxS limitano la ricerca a un tratto del percorso (vedi projectNear).
  projectToTrack(geom, lat, lon, fromIdx = 0, minS = -Infinity, maxS = Infinity) {
    const pts = geom.pts;
    const kLon = Math.cos(lat * Math.PI / 180);
    let bestD2 = Infinity, bestI = fromIdx, bestT = 0;
    for (let i = fromIdx; i < pts.length - 1; i++) {
      if (geom.cum[i + 1] < minS || geom.cum[i] > maxS) continue;
      const ax = (pts[i].lng - lon) * kLon, ay = pts[i].lat - lat;
      const bx = (pts[i + 1].lng - lon) * kLon, by = pts[i + 1].lat - lat;
      const dx = bx - ax, dy = by - ay;
      const len2 = dx * dx + dy * dy;
      // t = proiezione scalare della vettura sul segmento, clampata [0,1]
      const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
      const px = ax + t * dx, py = ay + t * dy;
      const d2 = px * px + py * py;
      if (d2 < bestD2) { bestD2 = d2; bestI = i; bestT = t; }
    }
    const segLen = geom.cum[bestI + 1] - geom.cum[bestI];
    return {
      s: geom.cum[bestI] + bestT * segLen,
      distM: Math.sqrt(bestD2) * 111320,
      segIdx: bestI
    };
  }

  // Proiezione che tiene conto di dov'era la vettura: su anelli e percorsi che
  // ripassano sulla stessa strada il punto più vicino può stare sull'altro
  // ramo. Prima si cerca poco avanti all'ultima posizione, poi ovunque.
  projectNear(geom, lat, lon, hintS, aheadM, maxDistM) {
    if (hintS != null) {
      const near = this.projectToTrack(geom, lat, lon, 0, hintS - 60, hintS + aheadM);
      if (near.distM <= maxDistM) return near;
    }
    return this.projectToTrack(geom, lat, lon);
  }

  // Punto (e heading) alla posizione d'arco s. Avanza dall'hint: il moto
  // dell'animatore è monotono, quindi il costo è ammortizzato O(1).
  trackPointAt(geom, s, hintIdx) {
    const pts = geom.pts, cum = geom.cum;
    const target = Math.max(0, Math.min(s, geom.total));
    let i = Math.max(0, Math.min(hintIdx || 0, pts.length - 2));
    if (cum[i] > target) i = 0; // hint oltre il target (snap all'indietro): riparti
    while (i < pts.length - 2 && cum[i + 1] < target) i++;
    const segLen = cum[i + 1] - cum[i];
    const t = segLen > 0 ? (target - cum[i]) / segLen : 0;
    const lat = pts[i].lat + (pts[i + 1].lat - pts[i].lat) * t;
    const lng = pts[i].lng + (pts[i + 1].lng - pts[i].lng) * t;
    return { lat, lng, heading: this.headingAlongTrack(geom, target, lat, lng, i), segIdx: i };
  }

  // Heading "lisciato": punta verso un punto più avanti sul tracciato (non il
  // solo segmento corrente). Alcune fermate hanno nella geometria del percorso
  // piccoli zig-zag perpendicolari (baia di fermata): guardando solo il
  // segmento locale la punta del bus li seguirebbe uno a uno. Guardando ~25m
  // più avanti quei micro-segmenti vengono attraversati senza influenzare
  // l'orientamento mostrato.
  headingAlongTrack(geom, s, lat, lng, hintIdx) {
    const LOOKAHEAD_M = 25;
    const pts = geom.pts, cum = geom.cum;
    const ahead = Math.min(s + LOOKAHEAD_M, geom.total);
    let j = Math.max(0, Math.min(hintIdx || 0, pts.length - 2));
    if (ahead - s < 1) {
      // Troppo vicino alla fine del tracciato per guardare avanti: segmento corrente.
      return this.computeBearing(pts[j].lat, pts[j].lng, pts[j + 1].lat, pts[j + 1].lng);
    }
    while (j < pts.length - 2 && cum[j + 1] < ahead) j++;
    const segLen = cum[j + 1] - cum[j];
    const t = segLen > 0 ? (ahead - cum[j]) / segLen : 0;
    const aLat = pts[j].lat + (pts[j + 1].lat - pts[j].lat) * t;
    const aLng = pts[j].lng + (pts[j + 1].lng - pts[j].lng) * t;
    return this.computeBearing(lat, lng, aLat, aLng);
  }

  // Heading dedotto dalla geometria del tracciato per linea+destinazione
  // (la polyline della Race va da partenza a destinazione).
  // Null se il tracciato non è ancora disponibile.
  computeTrackHeading(lineCode, destination, lat, lon) {
    const geom = this.getTrackGeometry(`${lineCode}_${normalizeKey(destination)}`);
    if (!geom) return null;
    const p = this.projectToTrack(geom, lat, lon);
    return this.headingAlongTrack(geom, p.s, lat, lon, p.segIdx);
  }

  // ===== Animatore =====
  // Fra un fix GPS e l'altro ogni vettura avanza lungo il percorso verso la
  // posizione prevista (predictTrackS), con accelerazione e frenata limitate e
  // MAI in retromarcia. Le vetture senza percorso, fuori rotta o con
  // prefers-reduced-motion non hanno record e restano al comportamento
  // classico (glide CSS in retta fra i fix).

  // Percorso su cui misurare la vettura: la shape della SUA corsa con le
  // fermate, altrimenti il tracciato della linea (che può essere sostituito da
  // quello di un'altra variante: vedi il cambio di geometria qui sotto).
  getAnimTrack(bus) {
    const match = this.getStaticTripMatch(bus);
    const progress = match ? this.getTripProgress(match) : null;
    if (progress) return progress;
    const geom = this.getTrackGeometry(`${bus.lineCode}_${normalizeKey(bus.destination)}`);
    return geom ? { geom, stopS: [] } : null;
  }

  // Chiamata dall'enrichment per ogni bus a ogni ciclo. Ritorna l'heading da
  // mostrare (direzione del segmento corrente) o null se non animabile.
  feedAnimatorFix(bus, key, moved) {
    if (this._reducedMotion) return null;
    const A = CONFIG.ANIM;
    const byKey = this.state.anim.byKey;
    const track = this.getAnimTrack(bus);
    if (!track) { delete byKey[key]; return null; }
    const geom = track.geom;
    const now = Date.now();
    const prev = byKey[key];
    const known = prev && prev.geom === geom ? prev : null;
    const placed = known || !track.stopS.length ? null : this.getTripPosition(bus);
    const p = this.projectNear(geom, bus.coords[0], bus.coords[1], known ? known.lastFixS : placed && placed.s,
      known ? A.MAX_SPEED_MPS * (now - known.lastFixAt) / 1000 + 100 : 100, A.OFF_ROUTE_M);
    if (p.distM > A.OFF_ROUTE_M) { delete byKey[key]; return null; } // deviazione: fallback glide

    // Correzione grande: il marker scivola sul punto nuovo invece di saltarci.
    const shown = prev && now - prev.fedAt <= A.GAP_MS ? this.getShownPoint(prev) : null;
    const glide = () => {
      const rec = byKey[key];
      if (!shown) return;
      const to = this.trackPointAt(geom, rec.s, rec.segIdx);
      if (this.haversineMeters(shown.lat, shown.lng, to.lat, to.lng) < 1000) {
        rec.shift = { lat: shown.lat - to.lat, lng: shown.lng - to.lng };
      }
    };
    const reset = () => {
      const heading = this.trackPointAt(geom, p.s, p.segIdx).heading;
      byKey[key] = {
        geom, stopS: track.stopS, s: p.s, segIdx: p.segIdx, v: 0,
        lastFixS: p.s, lastFixAt: now, fedAt: now, fixEvery: bus.fixEvery, fixAt: bus.fixAt,
        still: false,  // Runs ha già risposto di nuovo con la stessa posizione
        speed: null,   // ignota finché non osserviamo due fix mossi
        heading
      };
      glide();
      return heading;
    };
    if (!prev) return reset();

    let rec = prev;
    if (!known) {
      // Percorso cambiato (corsa nuova, variante, pacchetto GTFS appena
      // arrivato): i metri del vecchio non valgono sul nuovo, si riparte dal
      // punto in cui la vettura è disegnata.
      const from = this.trackPointAt(prev.geom, prev.s, prev.segIdx);
      const q = this.projectNear(geom, from.lat, from.lng, p.s - A.SNAP_M, 2 * A.SNAP_M, A.OFF_ROUTE_M);
      if (q.distM > A.OFF_ROUTE_M || Math.abs(q.s - p.s) > A.SNAP_M) return reset();
      rec = byKey[key] = { ...prev, geom, stopS: track.stopS, s: q.s, segIdx: q.segIdx, lastFixS: p.s };
    }
    const silent = now - rec.fedAt > A.GAP_MS;
    rec.fedAt = now;

    if (moved) {
      const ds = p.s - rec.lastFixS;
      // Arco all'indietro: corsa/anello nuovo o riproiezione su un altro
      // ramo. Snap secco: raro e corretto (il bus è davvero ripartito altrove).
      if (ds < -30) return reset();
      // Passando da mrcruns a Runs (o viceversa) il ritardo del dato cambia di
      // diversi secondi: ds/dt darebbe una velocità falsa, si tiene la precedente.
      if (known && rec.fixEvery === bus.fixEvery) {
        const dt = Math.min(60, Math.max(bus.fixEvery ? A.RUNS_MIN_DT_S : A.MIN_DT_S, (now - rec.lastFixAt) / 1000));
        const vNew = Math.min(A.MAX_SPEED_MPS, Math.max(0, ds / dt));
        // Il primo intervallo è il meno affidabile (non si sa quanto fosse
        // vecchio il primo fix): si media con l'andatura tipica.
        rec.speed = 0.4 * (rec.speed == null ? A.CRUISE_MPS : rec.speed) + 0.6 * vNew;
        if (p.s < rec.s) rec.speed *= 0.7; // previsione troppo veloce: probabilmente è ferma
        if (rec.speed < A.MIN_SPEED_MPS) rec.speed = 0;
      }
      rec.fixEvery = bus.fixEvery;
      if (silent || p.s - rec.s > A.SNAP_M) {
        rec.s = Math.max(rec.s, p.s);
        rec.segIdx = p.segIdx;
        rec.v = 0;
        rec.dispHeading = null;
        rec.heading = this.trackPointAt(geom, rec.s, rec.segIdx).heading;
        glide();
      } else if (p.s - rec.s > 5) {
        // Fix davanti al marker: si va subito sul punto vero (scivolando in
        // GLIDE_S) invece di rincorrerlo con accelerazione limitata.
        rec.s = p.s;
        rec.segIdx = p.segIdx;
        rec.v = Math.max(rec.v, rec.speed || 0);
        glide();
      }
      rec.lastFixS = p.s;
      rec.lastFixAt = now;
      rec.still = false;
    } else {
      if (rec.fixEvery && bus.fixAt > rec.fixAt) rec.still = true;
      // Più fix GPS senza spostamento: fermo davvero.
      if (now - rec.lastFixAt > (rec.still ? A.RUNS_STOPPED_AFTER_MS : A.STOPPED_AFTER_MS)) rec.speed = 0;
    }
    rec.fixAt = bus.fixAt;
    return rec.heading;
  }

  // Dove sarà la vettura `seconds` dopo l'ultimo fix: andatura fra la tipica e
  // quella osservata, con una sosta a ogni fermata incontrata.
  predictTrackS(rec, seconds) {
    const A = CONFIG.ANIM;
    if (!rec.speed) return rec.lastFixS; // ferma, o velocità ancora ignota
    const cruise = rec.stopS.length ? (A.CRUISE_MPS + Math.max(2, rec.speed)) / 2 : rec.speed;
    let s = rec.lastFixS;
    let left = seconds;
    for (const stop of rec.stopS) {
      if (stop === null || stop < s - A.AT_STOP_M) continue;
      if (Math.abs(stop - rec.lastFixS) <= A.AT_STOP_M) { left -= 0.6 * A.DWELL_S; continue; } // sosta già iniziata
      if (left <= (stop - s) / cruise) break;
      left -= (stop - s) / cruise + A.DWELL_S;
      s = stop;
    }
    return Math.min(rec.geom.total, s + cruise * Math.max(0, left));
  }

  // Secondi trascorsi dal rilevamento, fino al massimo oltre cui non si prevede:
  // presto se Runs conferma che è ferma, più tardi se manca solo la risposta.
  getFixAge(rec, now) {
    const A = CONFIG.ANIM;
    const age = (now - rec.lastFixAt) / 1000;
    return Math.min(age, rec.still ? A.RUNS_HORIZON_S : A.HORIZON_S) + (rec.fixEvery ? 0 : A.LEAD_S);
  }

  // Posizione animata corrente di una vettura, o null se non animata.
  getAnimatedCoords(key) {
    const rec = this.state.anim.byKey[key];
    if (!rec) return null;
    const pt = this.trackPointAt(rec.geom, rec.s, rec.segIdx);
    return [pt.lat, pt.lng];
  }

  // Dove il marker è disegnato: sul percorso, più lo scarto in smaltimento.
  getShownPoint(rec, pt = this.trackPointAt(rec.geom, rec.s, rec.segIdx)) {
    return rec.shift ? { ...pt, lat: pt.lat + rec.shift.lat, lng: pt.lng + rec.shift.lng } : pt;
  }

  stopBusAnimator() {
    if (this.state.anim.rafId != null) cancelAnimationFrame(this.state.anim.rafId);
    this.state.anim.rafId = null;
    this.state.anim.lastStepTs = 0;
  }

  // Avvia/ferma il loop secondo lo stato: fermo con documento nascosto,
  // reduced-motion o nessuna vettura che debba ancora muoversi.
  syncBusAnimator() {
    const anim = this.state.anim;
    const canRun = !document.hidden && !this._reducedMotion && Object.values(anim.byKey).some(r =>
      r.shift || r.v > 0.05 || r.s < this.predictTrackS(r, this.getFixAge(r, Infinity)) - 0.3);
    if (canRun && anim.rafId == null) {
      anim.lastStepTs = 0;
      anim.rafId = requestAnimationFrame(this._busAnimStep);
    } else if (!canRun && anim.rafId != null) {
      this.stopBusAnimator();
    }
  }

  // Un SOLO loop rAF per tutti i bus. Il calcolo è a ogni fotogramma; il DOM si
  // tocca solo quando lo spostamento è visibile (_placeMarker).
  _busAnimStep(ts) {
    const A = CONFIG.ANIM;
    const anim = this.state.anim;
    anim.rafId = requestAnimationFrame(this._busAnimStep);
    const dt = anim.lastStepTs ? Math.min(0.25, (ts - anim.lastStepTs) / 1000) : 0;
    anim.lastStepTs = ts;
    const map = this.state.map;
    if (!map || dt <= 0) return;
    const now = Date.now();
    const zoomScale = this.getBusIconZoomScale(map.getZoom());
    let anyMoving = false;

    Object.keys(anim.byKey).forEach(key => {
      const rec = anim.byKey[key];
      const age = this.getFixAge(rec, now);
      const goal = this.predictTrackS(rec, age);
      const wanted = Math.min(A.CATCH_UP_MPS, Math.max(0,
        this.predictTrackS(rec, age + 1) - goal + (goal - rec.s) / A.CATCH_UP_S));
      rec.v += Math.max(-A.BRAKE_MPS2 * dt, Math.min(A.ACCEL_MPS2 * dt, wanted - rec.v));
      const followed = this.state.isFollowing && this.state.selectedVehicleKey === key;
      const sNew = Math.min(rec.geom.total, rec.s + rec.v * dt);
      if (rec.shift) {
        const keep = Math.exp(-dt / A.GLIDE_S);
        rec.shift = { lat: rec.shift.lat * keep, lng: rec.shift.lng * keep };
        if (Math.abs(rec.shift.lat) + Math.abs(rec.shift.lng) < 2e-6) rec.shift = null;
      } else if (sNew - rec.s < 1e-4) {
        if (followed) this._followStep(map, this.trackPointAt(rec.geom, rec.s, rec.segIdx), dt, ts);
        return;
      }
      anyMoving = true;
      const pt = this.getShownPoint(rec, this.trackPointAt(rec.geom, sNew, rec.segIdx));
      rec.s = sNew;
      rec.segIdx = pt.segIdx;
      // Filtro sull'heading mostrato (arco breve, come _cumDropRot): il
      // lookahead di headingAlongTrack riduce già gli scarti vicino alle
      // fermate ma non li azzera.
      if (rec.dispHeading == null) rec.dispHeading = pt.heading;
      else {
        const hDelta = ((pt.heading - rec.dispHeading) % 360 + 540) % 360 - 180;
        rec.dispHeading += hDelta * (1 - Math.exp(-dt / A.TURN_S));
      }
      const smoothHeading = ((rec.dispHeading % 360) + 360) % 360;
      rec.heading = smoothHeading;
      const vs = this.state.vehicleState[key];
      if (vs) {
        vs.heading = smoothHeading;
        if (vs.lastEnrichedBus) vs.lastEnrichedBus.heading = smoothHeading;
      }

      const marker = this.state.busMarkers[key];
      if (marker && this._placeMarker(marker, pt.lat, pt.lng)) this._writeMarkerRotation(marker, smoothHeading, zoomScale);
      if (followed) this._followStep(map, pt, dt, ts);
    });

    if (!anyMoving) this.syncBusAnimator(); // tutti fermi: loop spento se nessuno deve ripartire
  }

  // Posizione di un punto nel riquadro della mappa SENZA arrotondare al pixel,
  // come fa invece Leaflet: a velocità urbane un bus fa pochi pixel al secondo
  // e si muoverebbe a scatti.
  _exactLayerPoint(map, lat, lng) {
    return map.project([lat, lng]).subtract(map.getPixelOrigin());
  }

  // Ritorna true se il marker è stato spostato.
  _placeMarker(marker, lat, lng) {
    const map = this.state.map;
    const el = marker.getElement();
    if (!el) return false;
    marker._latlng = L.latLng(lat, lng); // setLatLng arrotonderebbe la posizione
    if (this._zoomAnimating) return false; // lo zoom lo sta animando Leaflet
    if (!el.classList.contains('bus-anim')) el.classList.add('bus-anim');
    const pos = this._exactLayerPoint(map, lat, lng);
    const drawn = L.DomUtil.getPosition(el);
    if (drawn && Math.abs(pos.x - drawn.x) + Math.abs(pos.y - drawn.y) < CONFIG.ANIM.MIN_DRAW_PX) return false;
    L.DomUtil.setPosition(el, pos);
    return true;
  }

  // La mappa insegue la vettura seguita con un leggero ritardo, anche lei
  // senza arrotondamenti. Ferma mentre l'utente zooma o un pan è in corso.
  _followStep(map, pt, dt, ts) {
    if (this._zoomAnimating || map.getContainer().classList.contains('map-interacting')) return;
    const settle = ts - this._moveEndAt > 1000;
    if (settle) {
      this._moveEndAt = ts;
      this._followOffset = this.getFollowOffset();
    }
    const pane = map.getPane('mapPane');
    const panePos = L.DomUtil.getPosition(pane);
    const size = map.getSize();
    const off = this._exactLayerPoint(map, pt.lat, pt.lng).add(panePos)
      .subtract([size.x / 2, size.y / 2 + (this._followOffset || 0)]);
    if (Math.abs(off.x) + Math.abs(off.y) < CONFIG.ANIM.MIN_DRAW_PX) return;
    this.state.lastFollowCoords = [pt.lat, pt.lng];
    L.DomUtil.setPosition(pane, panePos.subtract(off.multiplyBy(1 - Math.exp(-dt / CONFIG.ANIM.CAMERA_S))));
    map.fire('move');
    // Riquadri, tracciati e fermate si aggiornano a fine movimento: una volta
    // al secondo basta.
    if (settle) map.fire('moveend');
  }

  // Rotazione cumulativa ad arco breve: il nuovo angolo resta a ±180° dal
  // precedente, così la transition CSS non fa mai il giro lungo
  // (350°→10° = +20° in avanti, non −340° all'indietro).
  _cumDropRot(marker, targetDeg) {
    let rot = targetDeg;
    if (marker && typeof marker._dropRotCum === 'number') {
      const delta = ((targetDeg - marker._dropRotCum) % 360 + 540) % 360 - 180;
      rot = marker._dropRotCum + delta;
    }
    if (marker) marker._dropRotCum = rot;
    return rot;
  }

  // Scrive i due transform di rotazione (wrap ruota+scala, numero contro-ruota).
  // L'animatore tocca SOLO questi e la posizione: tutto il resto del marker
  // (HTML, colori, opacità, selezione) resta di proprietà di updateBusMarkers.
  _writeMarkerRotation(marker, headingDeg, zoomScale) {
    const el = marker.getElement();
    if (!el) return;
    const wrap = el.querySelector('.bus-marker-wrap');
    if (!wrap) return;
    const dropRot = this._cumDropRot(marker, headingDeg + 135);
    wrap.style.transform = `rotate(${dropRot}deg) scale(${zoomScale})`;
    const span = wrap.querySelector('span');
    if (span) span.style.transform = `rotate(${-dropRot}deg)`;
  }

  // Quando un tracciato arriva (async, dopo il primo render), riorienta le
  // vetture apparse prima che fosse pronto e che non si sono ancora mosse.
  reorientStationaryBuses() {
    const buses = this.state.lastEnrichedBuses;
    if (!Array.isArray(buses) || buses.length === 0) return;
    let changed = false;
    buses.forEach(b => {
      const st = this.state.vehicleState[b.key];
      if (!st || st.headingFromMove) return;
      const t = this.computeTrackHeading(b.lineCode, b.destination, b.coords[0], b.coords[1]);
      if (t == null || t === st.heading) return;
      st.heading = t;
      b.heading = t;
      changed = true;
    });
    if (changed) this.updateBusMarkers(buses);
  }

  // Ritardo = (adesso + minuti dal countdown live "ArrivalTime") - orario
  // pianificato ("Time"). Il countdown ("N min") compare solo per corse già
  // tracciate via GPS; per le altre l'API ripete l'orario pianificato come
  // etichetta ("HH:MM"), quindi la regex non combacia e non mostriamo nulla
  // (niente ritardo inventato per corse non ancora partite).
  computeDelayMinutes(bus) {
    if (!bus || !bus.arrivalRaw || !bus.scheduledTime) return null;
    const raw = bus.arrivalRaw.trim();
    let minutesFromNow;
    const m = /^(\d+)\s*min/i.exec(raw);
    if (m) {
      minutesFromNow = parseInt(m[1], 10);
    } else if (/^in transito$/i.test(raw)) {
      // Il bus sta transitando ORA dalla fermata (countdown a zero).
      minutesFromNow = 0;
    } else {
      // Corsa non ancora tracciata via GPS (l'API ripete l'orario pianificato
      // come etichetta, es. "11:35"): nessun ritardo mostrabile.
      return null;
    }
    const scheduled = new Date(bus.scheduledTime).getTime();
    if (Number.isNaN(scheduled)) return null;
    const predicted = (bus.seenAt || Date.now()) + minutesFromNow * 60000;
    return Math.round((predicted - scheduled) / 60000);
  }

  // Soglie condivise fra badge vettura e semaforo di linea in legenda.
  getDelayLevel(delayMin) {
    if (delayMin <= -3) return 'early';
    if (delayMin <= 2) return 'ok';
    if (delayMin <= 7) return 'minor';
    return 'major';
  }

  // I colori del badge vengono dalle classi .delay-pill--* (variabili tema),
  // così restano coerenti in entrambe le skin e in tema chiaro/scuro.
  getDelayBadge(bus) {
    const delay = this.computeDelayMinutes(bus);
    if (delay === null) return null;
    const cls = this.getDelayLevel(delay);
    if (cls === 'early') return { text: `In anticipo (${Math.abs(delay)} min)`, cls };
    if (cls === 'ok') return { text: 'In orario', cls };
    return { text: `+${delay} min`, cls };
  }

  // Ritardo MEDIANO delle corse tracciate di una linea (robusto agli
  // outlier); null se nessuna corsa ha un countdown interpretabile.
  // Zero richieste: lavora sui bus già in memoria.
  computeLineDelayStats(lineCode) {
    const delays = (this.state.lastEnrichedBuses || [])
      .filter(b => String(b.lineCode) === String(lineCode))
      .map(b => this.computeDelayMinutes(b))
      .filter(d => d !== null)
      .sort((a, b) => a - b);
    if (!delays.length) return null;
    const mid = Math.floor(delays.length / 2);
    return delays.length % 2 ? delays[mid] : Math.round((delays[mid - 1] + delays[mid]) / 2);
  }

  // Pallino semaforo nella chip "Informazioni" della linea: il pannello si
  // ridisegna a ogni ciclo buono (la firma include lastSuccessAt), quindi il
  // valore resta fresco senza aggiornamenti in place.
  getLineDelayDotHtml(lineCode) {
    const delay = this.computeLineDelayStats(lineCode);
    if (delay === null) return '';
    const level = this.getDelayLevel(delay);
    const title = this.describeLineDelay(delay);
    return `<span class="line-delay-dot line-delay-dot--${level}" title="${this.escapeHtmlAttribute(title)}"></span>`;
  }

  describeLineDelay(delay) {
    if (delay <= -3) return `Linea in anticipo (mediana ${Math.abs(delay)} min)`;
    if (delay <= 2) return 'Linea in orario';
    return `Linea in ritardo (mediana +${delay} min)`;
  }

  computeBearing(lat1, lon1, lat2, lon2) {
    const toRad = x => x * Math.PI / 180;
    const φ1 = toRad(lat1);
    const φ2 = toRad(lat2);
    const Δλ = toRad(lon2 - lon1);
    const y = Math.sin(Δλ) * Math.cos(φ2);
    const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
    const θ = Math.atan2(y, x);
    return (θ * 180 / Math.PI + 360) % 360;
  }

  haversineMeters(lat1, lon1, lat2, lon2) {
    const toRad = x => x * Math.PI / 180;
    const R = 6371000;
    const dφ = toRad(lat2 - lat1);
    const dλ = toRad(lon2 - lon1);
    const a = Math.sin(dφ / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dλ / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }

  // Velocità stimata della vettura (dal dead reckoning). Null se ignota
  // (bus non animato o primo fix): la riga del pannello non compare.
  getVehicleSpeedText(key) {
    const rec = this.state.anim.byKey[key];
    if (!rec || rec.speed == null) return null;
    const kmh = rec.speed * 3.6;
    return kmh < 2 ? 'Ferma' : `${Math.round(kmh)} km/h`;
  }

  // Distanza in linea d'aria utente → bus. Null senza geolocalizzazione.
  getVehicleDistanceText(bus) {
    const u = this.state.userLocation;
    if (!u || !bus || !Array.isArray(bus.coords)) return null;
    const target = this.getAnimatedCoords(bus.key) || bus.coords;
    const m = this.haversineMeters(u.lat, u.lon, target[0], target[1]);
    return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`;
  }
}

// Initialize
const app = new BusMagoApp();
document.addEventListener('DOMContentLoaded', () => {
    app.init();
});
