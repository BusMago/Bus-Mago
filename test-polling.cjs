// Self-check del polling mirato e degli indizi BusOne, sui metodi reali di
// script.js con rete, DOM e Leaflet finti. Uso: node test-polling.cjs
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const el = () => ({
  style: {}, dataset: {}, innerHTML: '',
  classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
  setAttribute() {}, addEventListener() {}, appendChild() {}, insertAdjacentHTML() {},
  querySelector() { return null; }, querySelectorAll() { return []; }
});
const layer = (latlngs, options = {}) => ({
  latlngs, options: { ...options },
  addTo() { return this; }, on() { return this; }, remove() { return this; },
  setLatLngs(v) { this.latlngs = v; return this; }, getLatLngs() { return this.latlngs; },
  setLatLng(v) { this.ll = v; return this; }, getLatLng() { return this.ll || null; },
  setStyle() { return this; }, bringToFront() {}, setZIndexOffset() {}, getElement() { return null; }, setIcon() {}
});

const requested = [];       // codici fermata chiesti all'API finta
let stopResponses = {};     // codice fermata -> corse
let busoneFeed = { entity: [] };
let tplDown = false;
let runsResponses = {};     // come stopResponses, per l'endpoint Runs

const context = {
  window: { innerWidth: 1200 },
  document: { hidden: false, addEventListener() {}, querySelector: el, getElementById: el, createElement: el, body: el(), head: el(), documentElement: el() },
  location: { hostname: 'example.test', hash: '', pathname: '/', search: '', href: 'http://example.test/' },
  history: { replaceState() {} }, navigator: {},
  localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
  getComputedStyle: () => ({ getPropertyValue: () => '', display: 'none' }),
  AbortController, DOMException, URLSearchParams, console,
  setTimeout, clearTimeout, setInterval, clearInterval,
  requestAnimationFrame() { return 1; }, cancelAnimationFrame() {},
  fetch: async url => {
    const u = String(url);
    if (u.includes('busone.app')) return { ok: true, json: async () => busoneFeed };
    const fast = /\/Runs\?StopCode=([^&]+)/.exec(u);
    if (fast) return { ok: !tplDown, status: 429, json: async () => runsResponses[fast[1]] || [] };
    const m = /mrcruns\?StopCode=([^&]+)/.exec(u);
    if (m) {
      requested.push(m[1]);
      if (tplDown) return { ok: false, status: 429, json: async () => [] };
      return { ok: true, json: async () => stopResponses[m[1]] || [] };
    }
    throw new Error(`Fetch inattesa: ${u}`);
  },
  L: {
    polyline: (pts, o) => layer(pts.map(p => ({ lat: p[0], lng: p[1] })), o),
    circleMarker: (p, o) => layer(p, o),
    marker: (p, o) => { const m = layer(p, o); m.ll = { lat: p[0], lng: p[1] }; return m; },
    divIcon: o => ({ options: o }),
    latLng: (a, b) => (Array.isArray(a) ? { lat: a[0], lng: a[1] } : { lat: a, lng: b }),
    DomEvent: { preventDefault() {}, stopPropagation() {} }
  }
};
context.window.getComputedStyle = context.getComputedStyle;
vm.createContext(context);
for (const file of ['lines.js', 'stops.js', 'tracks.js', 'script.js']) {
  vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
}
const app = vm.runInContext('app', context);
const CONFIG = vm.runInContext('CONFIG', context);
const configs = context.window.linesConfig;

app.state.map = { removeLayer() {}, hasLayer() { return true; }, getZoom() { return 14; }, panTo() {} };
const everywhere = () => ({ pad() { return this; }, contains: () => true });
app.state.map.getBounds = everywhere;
app.infoDiv = el();
app.legendDiv = el();
app.initConnectionBanner();
app.initVisibility();
app._rateSlot = async () => {};
const scheduled = [];       // { ms, probe } chiesti dall'app
app.scheduleNextRefresh = (ms, probe = false) => { scheduled.push({ ms, probe }); };
app.showToast = () => {};
app.state.staticTransit.data = JSON.parse(fs.readFileSync('trips.json', 'utf8'));
const data = app.state.staticTransit.data;

const hhmm = minute => `${String(Math.floor((minute % 1440) / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
const resetCycleState = () => {
  requested.length = 0;
  app.state.stopCache = { entries: {}, inFlight: {} };
};

(async () => {
  await app.ensureStopsIndex();

  // --- sampleRotating: quota esatta, codici distinti, copertura nel tempo
  const line = configs.find(c => c.stops.length > 40);
  const seen = new Set();
  for (let phase = 0; phase < 12; phase++) {
    const sample = app.sampleRotating(line.stops, 4, phase);
    assert.equal(sample.length, 4);
    assert.equal(new Set(sample).size, 4);
    sample.forEach(code => seen.add(code));
  }
  assert(seen.size >= 30, `il campione rotante copre poco: ${seen.size} fermate in 12 cicli`);

  // --- una corsa GTFS con capolinea configurato, usata come vettura finta
  const fixture = Object.entries(data.trips).map(([key, entry]) => {
    const [lineCode, direction, race] = key.split('|');
    const config = configs.find(c => c.code === lineCode);
    const pattern = data.stopPatterns[entry[1]];
    const destination = config && config.directions.find(name => app.normalizeTransitLabel(name) === entry[4]);
    return { key, entry, lineCode, direction, race, config, pattern, destination };
  }).find(f => f.config && f.destination && f.direction === 'A' && f.pattern.length >= 20
    && f.pattern.every(code => app.stopsIndex.byCode.has(String(code))));
  assert(fixture, 'serve una corsa GTFS lunga di una linea configurata');
  const times = data.timePatterns[fixture.entry[2]];
  const at = index => app.stopsIndex.byCode.get(String(fixture.pattern[index]));
  const run = (stopIndex, busIndex, vehicle) => ({
    Line: `T${fixture.lineCode.padStart(2, '0')}`, LineCode: fixture.lineCode, Direction: fixture.direction,
    Race: fixture.race, Destination: fixture.destination, Vehicle: vehicle, IsStarted: true,
    Time: `2026-11-16T${hhmm(fixture.entry[3] + times[stopIndex])}:00`, ArrivalTime: '3 min',
    Latitude: at(busIndex).lat, Longitude: at(busIndex).lng
  });

  // --- computeTargetStop: una fermata più avanti della vettura, nella sua corsa
  const busAt = 5;
  const seenAt = fixture.pattern.length - 1; // vista dal capolinea
  const bus = {
    lineCode: fixture.lineCode, direction: fixture.direction, race: fixture.race,
    destination: fixture.destination, detectedAtStop: String(fixture.pattern[seenAt]),
    scheduledTime: run(seenAt, busAt, 'V1').Time, coords: [at(busAt).lat, at(busAt).lng]
  };
  const target = app.computeTargetStop(bus);
  const targetIndex = fixture.pattern.indexOf(target);
  assert(targetIndex > busAt, `bersaglio ${target} (indice ${targetIndex}) non è davanti alla vettura (indice ${busAt})`);
  assert.equal(app.computeTargetStop({ ...bus, race: 'inesistente' }), null);

  // --- ciclo 1 (nessuna vettura nota): campionamento completo come prima
  configs.forEach(c => { app.state.lineVisibility[c.code] = c.code === fixture.lineCode; });
  stopResponses = { [String(fixture.pattern[seenAt])]: [run(seenAt, busAt, 'V1')] };
  resetCycleState();
  await app.refreshData();
  const fullCount = new Set(requested).size;
  assert(app.state.lastEnrichedBuses.some(b => b.vehicle === 'V1' && b.targetStop === target));
  assert.equal(app.state.connection.consecutiveErrors, 0);

  // --- ciclo 2 (vettura nota con bersaglio): meno richieste, bersaglio incluso
  resetCycleState();
  await app.refreshData();
  const targetedCount = new Set(requested).size;
  assert(requested.includes(target), 'la fermata bersaglio va interrogata');
  assert(targetedCount < fullCount, `il ciclo mirato (${targetedCount}) deve chiedere meno del completo (${fullCount})`);

  // --- sonda: senza cambi si ferma alla spia, con un cambio chiama il giro completo
  assert.deepEqual(scheduled.pop(), { ms: CONFIG.REFRESH.PROBE_MS, probe: true });
  const spia = app._heartbeat.code;
  requested.length = 0;
  await app.probeTick();
  assert.deepEqual(requested, [spia], 'senza cambi si interroga solo la spia');
  assert.equal(scheduled.pop().probe, true);
  stopResponses = { [spia]: [run(seenAt, busAt + 1, 'V1')] };
  await app.probeTick();
  assert.deepEqual(scheduled.pop(), { ms: CONFIG.REFRESH.BATCH_SETTLE_MS, probe: false });
  app.expireStopCache(app._batchAt);
  assert(app.state.stopCache.entries[spia].expiresAt > Date.now(), 'la risposta che ha rivelato il blocco resta buona');

  // --- giro tagliato dal timeout: la ripresa aspetta la richiesta lenta, non la rifà
  const quickFetch = context.fetch;
  const slowStop = configs.find(c => c.code === fixture.lineCode).terminals.map(String).find(c => c !== spia);
  let release = null, slowSignal = null;
  context.fetch = (url, options) => (String(url).includes(`mrcruns?StopCode=${slowStop}&`)
    ? new Promise((resolve, reject) => {
      requested.push(slowStop);
      slowSignal = options.signal;
      slowSignal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      release = () => resolve({ ok: true, json: async () => [] });
    })
    : quickFetch(url, options));
  app.getRefreshIntervalMs = () => 0; // taglio dopo 3 s
  resetCycleState();
  await app.refreshData();
  assert(app._continuations === 1 && !slowSignal.aborted && app.state.lastEnrichedBuses.some(b => b.vehicle === 'V1'));
  setTimeout(() => release(), 50);
  await app.refreshData();
  assert.equal(requested.filter(c => c === slowStop).length, 1);
  assert.equal(app._continuations, 0);
  // finite le riprese la richiesta si annulla e libera la connessione
  resetCycleState();
  app._continuations = CONFIG.REFRESH.MAX_CONTINUATIONS;
  await app.refreshData();
  assert(app._continuations === 0 && slowSignal.aborted);
  // avvio con API lenta: nessuna risposta in tempo, ma le richieste restano vive
  const allSignals = [];
  context.fetch = (url, options) => {
    if (!String(url).includes('mrcruns')) return quickFetch(url, options);
    allSignals.push(options.signal);
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
  };
  resetCycleState();
  await app.refreshData();
  assert(app._continuations === 1 && allSignals.length && allSignals.every(s => !s.aborted));
  app.state.refreshControl.abortController.abort();
  app._continuations = 0;
  app.state.connection.consecutiveErrors = 0;
  delete app.getRefreshIntervalMs;
  context.fetch = quickFetch;
  // API che rifiuta: errore subito anche con la cache recente, poi una fermata sola
  resetCycleState();
  await app.refreshData();
  app._batchAt = Date.now() + 1;
  await new Promise(r => setTimeout(r, 5));
  tplDown = true;
  await app.refreshData();
  assert.equal(app.state.connection.consecutiveErrors, 1);
  assert.equal(scheduled.pop().probe, true);
  requested.length = 0;
  await app.probeTick();
  assert.equal(requested.length, 1);
  assert.equal(app.state.connection.consecutiveErrors, 2);
  tplDown = false;
  resetCycleState();
  await app.probeTick();
  assert(requested.length > 5, 'la fermata risponde: giro completo');
  assert.equal(app.state.connection.consecutiveErrors, 0);

  // --- fermate in disaccordo: vince la risposta più recente, in qualsiasi ordine
  const older = String(fixture.pattern[seenAt - 1]), newer = String(fixture.pattern[seenAt]);
  app.state.stopCache.entries[older] = { data: [], expiresAt: 0, okAt: Date.now() - 9000 };
  app.state.stopCache.entries[newer] = { data: [], expiresAt: 0, okAt: Date.now() };
  for (const order of [[older, newer], [newer, older]]) {
    const map = {};
    order.forEach(code => { map[code] = [run(code === newer ? seenAt : seenAt - 1, code === newer ? 8 : 6, 'V1')]; });
    const out = await app.renderCycle(map, app.state.refreshControl.requestSeq);
    assert.deepEqual(out.find(b => b.vehicle === 'V1').coords, [at(8).lat, at(8).lng]);
  }

  // --- Runs: riconosce la corsa senza matricola, ignora le altre
  const tracked = app.state.lastEnrichedBuses.find(b => b.vehicle === 'V1');
  const lastMinute = fixture.entry[3] + times[seenAt];
  const fastRun = { ...run(seenAt, 8, null), Race: '999', Latitude: at(8).lat + 0.0005 };
  assert.equal(app.matchRun([{ ...fastRun, Time: `2026-11-16T${hhmm(lastMinute + 12)}:00` }, { ...fastRun, IsStarted: false }], tracked, lastMinute), null);
  assert.equal(app.matchRun([{ ...fastRun, Latitude: at(8).lat + 0.05 }], tracked, lastMinute), null, 'troppo lontana');
  assert.equal(app.matchRun([fastRun], tracked, lastMinute), fastRun);
  // in ritardo: si chiede dove l'orario programmato non è ancora passato
  const RealDate = context.Date || vm.runInContext('Date', context);
  const late10 = new RealDate(); late10.setHours(0, fixture.entry[3] + times[12], 0, 0);
  vm.runInContext('globalThis.__D = Date', context);
  context.__now = late10.getTime();
  vm.runInContext('Date = class extends __D { constructor(...a) { a.length ? super(...a) : super(__now); } }', context);
  const query = app.getRunsQuery(tracked);
  vm.runInContext('Date = __D', context);
  assert(fixture.pattern.map(String).indexOf(query.code) > 12 && query.minute > fixture.entry[3] + times[12]);
  // e il giro mrcruns successivo, in ritardo, non la riporta indietro
  app.state.selectedVehicleKey = 'V1';
  const followed = app.getFastBus();
  resetCycleState();
  const followIndex = fixture.pattern.indexOf(followed.targetStop);
  const followStop = followed.targetStop;
  app.getRunsQuery = () => ({ code: followStop, minute: fixture.entry[3] + times[followIndex] });
  stopResponses = { [followStop]: [run(followIndex, 8, 'V1')] };
  runsResponses = { [followStop]: [{ ...run(followIndex, 9, null), Race: '999' }] };
  await app.refreshFastVehicle(new AbortController().signal);
  const fastCoords = app.getFastBus().coords;
  assert(app.haversineMeters(...fastCoords, at(9).lat, at(9).lng) < 1);
  assert.equal(app.getFastBus().race, fixture.race, 'la Race di Runs non va usata');
  const late = await app.renderCycle(stopResponses, app.state.refreshControl.requestSeq);
  assert.deepEqual(late.find(b => b.vehicle === 'V1').coords, fastCoords);
  app.state.selectedVehicleKey = null;
  // Oltre HOLD_MS resta solo se mrcruns è ancora indietro sul percorso
  const heldFix = app._fastFixes.get('V1');
  heldFix.at = Date.now() - CONFIG.RUNS.HOLD_MS - 1;
  const fromTpl = index => ({ ...followed, coords: [at(index).lat, at(index).lng] });
  assert.deepEqual(app.holdFastFix(fromTpl(8)).coords, fastCoords);
  assert.deepEqual(app.holdFastFix(fromTpl(10)).coords, fromTpl(10).coords);
  app._fastFixes.clear();

  // --- la risposta chiesta per un'altra vettura aggiorna anche questa
  app.applyPassingRuns([run(followIndex, 10, null)], followStop, { key: 'ALTRA' });
  const passing = app.state.lastEnrichedBuses.find(b => b.vehicle === 'V1');
  assert(app.haversineMeters(...passing.coords, at(10).lat, at(10).lng) < 1);
  app._fastFixes.clear();
  app._runsAskedAt.clear();

  // --- Runs per le vetture inquadrate: ognuna a turno, non a ogni giro
  assert.equal(app.pickFleetQuery().bus.vehicle, 'V1');
  assert.equal(app.pickFleetQuery(), null);
  app._runsAskedAt.clear();
  const onlyV1 = app.state.lastEnrichedBuses;
  const v1 = onlyV1.find(b => b.vehicle === 'V1');
  app.state.busMarkers.LONTANA = app.state.busMarkers.V1;
  app.state.lastEnrichedBuses = [{ ...v1, vehicle: 'LONTANA', key: 'LONTANA', coords: [45.5, 13.5] }, v1];
  app.state.map.getBounds = () => ({ pad() { return this; }, contains: c => c[0] > 45.55 });
  assert.equal(app.pickFleetQuery().bus.vehicle, 'V1', 'prima le vetture inquadrate');
  assert.equal(app.pickFleetQuery().bus.vehicle, 'LONTANA', 'poi le altre');
  app.state.map.getBounds = everywhere;
  app.state.lastEnrichedBuses = onlyV1;
  delete app.state.busMarkers.LONTANA;
  delete app.getRunsQuery;
  runsResponses = {};

  // --- cambio di fonte: il salto di ritardo non diventa velocità
  const track = Object.keys(app.state.routeLayers).find(k => app.getTrackGeometry(k) && app.getTrackGeometry(k).total > 2000);
  const lineGeom = app.getTrackGeometry(track);
  const onTrack = (s, fixEvery) => { const q = app.trackPointAt(lineGeom, s, 0);
    return { lineCode: track.split('_')[0], destination: track.slice(track.indexOf('_') + 1), coords: [q.lat, q.lng], fixEvery }; };
  app.feedAnimatorFix(onTrack(200), 'VEL', true);
  app.feedAnimatorFix(onTrack(400, CONFIG.RUNS.FIX_EVERY_S), 'VEL', true);
  assert.equal(app.state.anim.byKey.VEL.speed, null);
  app.state.anim.byKey.VEL.lastFixAt -= 10000;
  app.feedAnimatorFix(onTrack(450, CONFIG.RUNS.FIX_EVERY_S), 'VEL', true);
  assert(Math.abs(app.state.anim.byKey.VEL.speed - 5) < 1);
  // ...e un percorso sostituito sotto la vettura non la sposta
  const before = app.getAnimatedCoords('VEL');
  const speedBefore = app.state.anim.byKey.VEL.speed;
  const cut = lineGeom.pts.slice(Math.max(1, app.projectToTrack(lineGeom, ...before).segIdx - 2));
  const shorter = app._geomFromPts(cut);
  app.getAnimTrack = () => ({ geom: shorter, stopS: [] });
  app.feedAnimatorFix(onTrack(450, CONFIG.RUNS.FIX_EVERY_S), 'VEL', false);
  delete app.getAnimTrack;
  assert(app.haversineMeters(...before, ...app.getAnimatedCoords('VEL')) < 2);
  assert.equal(app.state.anim.byKey.VEL.speed, speedBefore);
  delete app.state.anim.byKey.VEL;

  // --- correzione grande: il marker parte da dov'era e scivola sul punto nuovo
  app.feedAnimatorFix(onTrack(300, 10), 'VEL', true);
  app.feedAnimatorFix(onTrack(900, 10), 'VEL', true);
  const jumped = app.state.anim.byKey.VEL;
  const from = onTrack(300, 10).coords;
  const drawnAt = app.getShownPoint(jumped);
  assert(Math.abs(jumped.s - 900) < 1 && app.haversineMeters(...from, drawnAt.lat, drawnAt.lng) < 1);
  app.state.anim.lastStepTs = 1;
  for (let i = 1; i <= 600; i++) app._busAnimStep(1 + i * 1000 / 60);
  assert.equal(jumped.shift, null);
  delete app.state.anim.byKey.VEL;

  // --- animazione: mai indietro, niente strappi, sosta alla fermata, poi ferma
  const straight = app._geomFromPts([{ lat: 45.6, lng: 13.8 }, { lat: 45.62, lng: 13.8 }]);
  const anim = { geom: straight, stopS: [150], s: 0, segIdx: 0, v: 0, speed: 6, heading: 0, fixEvery: 10, still: true, lastFixS: 60, lastFixAt: Date.now() };
  assert(app.predictTrackS(anim, 5) > 80);
  assert.equal(app.predictTrackS(anim, 18 + 8), 150, 'durante la sosta resta alla fermata');
  assert.equal(app.predictTrackS({ ...anim, speed: null }, 10), 60, 'senza velocità nota non si prevede');
  app.state.anim.byKey = { A: anim };
  let clock = Date.now();
  context.__D = vm.runInContext('Date', context);
  const realNow = context.__D.now;
  context.__D.now = () => clock;
  app.state.anim.lastStepTs = 1;
  let lastS = 0, lastV = 0;
  for (let i = 1; i <= 60 * 40; i++) {
    clock += 1000 / 60;
    app._busAnimStep(1 + i * 1000 / 60);
    assert(anim.s >= lastS, 'la vettura non va mai indietro');
    assert(anim.v - lastV <= CONFIG.ANIM.ACCEL_MPS2 / 60 + 1e-6 && lastV - anim.v <= CONFIG.ANIM.BRAKE_MPS2 / 60 + 1e-6);
    lastS = anim.s; lastV = anim.v;
  }
  context.__D.now = realNow;
  assert(anim.s >= 60 && anim.s <= 150 && anim.v < 0.1, `ferma entro la previsione: ${anim.s}`);
  app.state.anim.byKey = {};

  // --- andata e ritorno sulla stessa strada: la proiezione resta sul suo ramo
  const road = [];
  for (let i = 0; i <= 10; i++) road.push({ lat: 45.65, lng: 13.77 + i * 0.001 });
  const outAndBack = app._geomFromPts([...road, ...road.slice(0, -1).reverse()]);
  const total = outAndBack.cum[outAndBack.cum.length - 1];
  // ...anche alla prima osservazione, grazie a orario e ritardo
  const clockNow = new Date();
  const loopTrip = { tripKey: 'ANELLO', startMinute: clockNow.getHours() * 60 + clockNow.getMinutes() - 8, timePattern: [0, 5, 10] };
  app.getStaticTripMatch = () => loopTrip;
  app._tripProgress.set('ANELLO', { geom: outAndBack, stopS: [0, total / 2, total] });
  app.getTripProgress = () => app._tripProgress.get('ANELLO');
  app.computeDelayMinutes = () => 0;
  assert(app.getTripPosition({ vehicle: 'NUOVA', coords: [45.65, 13.773] }).s > total / 2);
  ['getStaticTripMatch', 'getTripProgress', 'computeDelayMinutes'].forEach(k => delete app[k]);
  const back = app.projectNear(outAndBack, 45.65, 13.772, total * 0.85, 500, 35);
  assert(Math.abs(back.s - total * 0.9) < 2, 'ritorno confuso con andata');
  assert(app.projectNear(outAndBack, 45.65, 13.772, null, 0, 35).s < total / 2);

  // --- linea spenta vista di passaggio: se sparisce non fa ripartire un giro
  const other = configs.find(c => c.code !== fixture.lineCode && /^\d+$/.test(c.code));
  stopResponses = { [String(fixture.pattern[seenAt])]: [run(seenAt, busAt, 'V1'), { ...run(seenAt, busAt, 'SPENTA'), LineCode: other.code }] };
  resetCycleState();
  await app.refreshData();
  assert(app.state.lastEnrichedBuses.some(b => b.vehicle === 'SPENTA'));
  stopResponses = { [String(fixture.pattern[seenAt])]: [run(seenAt, busAt, 'V1')] };
  resetCycleState();
  await app.refreshData();
  assert.equal(app._recoverLines.size, 0);

  // --- vettura sparita: la linea torna per un ciclo al campionamento completo
  stopResponses = {};
  resetCycleState();
  await app.refreshData();
  assert(app._recoverLines.has(fixture.lineCode));
  const carried = app.state.lastEnrichedBuses.find(b => b.vehicle === 'V1');
  assert(carried && carried.carried === true, 'la vettura sparita resta un ciclo alla posizione nota');
  resetCycleState();
  await app.refreshData();
  assert(new Set(requested).size >= fullCount, 'dopo una vettura persa il campione torna completo');
  assert(!app.state.lastEnrichedBuses.some(b => b.vehicle === 'V1'), 'la grazia dura un solo ciclo');

  // --- BusOne: parsing, bersaglio qualche fermata più avanti, vettura provvisoria
  const hintIndex = 3;
  const feedAt = seconds => ({
    entity: [
      { vehicle: { trip: { trip_id: `TPLFVG#1:T${fixture.lineCode.padStart(2, '0')}${fixture.direction}-00-${fixture.race}` },
        vehicle: { id: 'H1' }, position: { latitude: at(hintIndex).lat, longitude: at(hintIndex).lng },
        stop_id: String(fixture.pattern[hintIndex]), timestamp: seconds } },
      { vehicle: { trip: {}, vehicle: { id: 'SENZA_CORSA' }, position: { latitude: 45.65, longitude: 13.77 }, timestamp: seconds } },
      { vehicle: { trip: { trip_id: 'TPLFVG#1:G01A-00-1' }, vehicle: { id: 'GORIZIA' }, position: { latitude: 45.9, longitude: 13.6 }, timestamp: seconds } }
    ]
  });
  const hints = app.parseBusOneFeed(feedAt(Math.floor(Date.now() / 1000) - 60));
  assert.deepEqual([...hints.keys()], ['H1'], 'solo vetture con corsa di una linea configurata');
  const hint = hints.get('H1');
  assert.equal(hint.lineCode, fixture.lineCode);
  assert.equal(app.hintTargetStop(hint), String(fixture.pattern[hintIndex + CONFIG.BUSONE.STOPS_AHEAD]));
  assert.equal(app.hintDestination(hint), fixture.destination);

  busoneFeed = feedAt(Math.floor(Date.now() / 1000) - 60);
  app._busone.lastTryAt = 0;
  await app.fetchBusOneHints();
  resetCycleState();
  await app.refreshData();
  assert(requested.includes(app.hintTargetStop(hint)), 'la fermata indicata da BusOne va interrogata');
  const provisional = app.state.lastEnrichedBuses.find(b => b.vehicle === 'H1');
  assert(provisional && provisional.provisional === true, 'vettura nota solo a BusOne: provvisoria');
  assert.equal(provisional.destination, fixture.destination);
  assert(!app.state.anim.byKey.H1, 'una vettura provvisoria non va estrapolata');

  // --- l'API TPL vede la stessa vettura: il dato TPL vince
  stopResponses = { [app.hintTargetStop(hint)]: [run(hintIndex + CONFIG.BUSONE.STOPS_AHEAD, hintIndex + 2, 'H1')] };
  resetCycleState();
  await app.refreshData();
  const confirmed = app.state.lastEnrichedBuses.find(b => b.vehicle === 'H1');
  assert(confirmed && !confirmed.provisional, 'il dato TPL sostituisce quello BusOne');
  assert.deepEqual(confirmed.coords, [at(hintIndex + 2).lat, at(hintIndex + 2).lng]);

  // --- indizio troppo vecchio: ignorato
  busoneFeed = feedAt(Math.floor(Date.now() / 1000) - 600);
  app._busone.lastTryAt = 0;
  await app.fetchBusOneHints();
  assert.equal(app.getFreshHints().length, 0);

  // --- API TPL bloccata: errore segnalato, BusOne tiene viva la mappa
  app._tplSeenAt = {};
  busoneFeed = feedAt(Math.floor(Date.now() / 1000) - 30);
  app._busone.lastTryAt = 0;
  await app.fetchBusOneHints();
  tplDown = true;
  resetCycleState();
  await app.refreshData();
  assert.equal(app.state.connection.consecutiveErrors, 1, 'un ciclo senza risposte TPL resta un errore');
  assert(app.state.lastEnrichedBuses.some(b => b.vehicle === 'H1' && b.provisional));
  // con l'API in errore nemmeno la vettura seguita insiste
  let fastAsked = 0;
  app.getFastBus = () => ({});
  app.refreshFastVehicle = async () => { fastAsked++; };
  await app.fastTick();
  assert.equal(fastAsked, 0);
  app.state.connection.consecutiveErrors = 0;
  await app.fastTick();
  assert.equal(fastAsked, 1);
  app.state.connection.consecutiveErrors = 1;
  delete app.getFastBus;
  delete app.refreshFastVehicle;
  // e la prova su una fermata sola continua ad aggiornare le posizioni di riserva
  app.state.lastEnrichedBuses = [];
  await app.probeTick();
  assert.equal(app.state.connection.consecutiveErrors, 2);
  assert(app.state.lastEnrichedBuses.some(b => b.vehicle === 'H1' && b.provisional));

  // --- fine corsa: resta in sosta con la prossima partenza, non un guasto di rete
  tplDown = false;
  busoneFeed = { entity: [] };
  app._busone.hints = new Map();
  const endCode = String(fixture.pattern[seenAt]);
  const render = () => app.renderCycle({}, app.state.refreshControl.requestSeq);
  const arrive = async () => {
    app.state.lastEnrichedBuses = [];
    app._tripPos.clear();
    app.state.stopCache.entries[endCode] = { data: [], expiresAt: 0, okAt: Date.now() - 5000 };
    await app.renderCycle({ [endCode]: [run(seenAt, seenAt, 'V2')] }, app.state.refreshControl.requestSeq);
    return app.state.lastEnrichedBuses.find(b => b.vehicle === 'V2');
  };
  assert(await arrive());
  await render();
  let resting = app.state.lastEnrichedBuses.find(b => b.vehicle === 'V2');
  assert(resting.carried && !resting.layover, 'capolinea senza risposta nuova: non è un arrivo');
  app.state.stopCache.entries[endCode].okAt = Date.now();
  await render();
  resting = app.state.lastEnrichedBuses.find(b => b.vehicle === 'V2');
  assert(resting.layover && !resting.layover.nextAt && resting.targetStop === null);
  const startCode = resting.layover.startStops[0];
  const nextTrip = Object.entries(data.trips).find(([key, entry]) => key.startsWith(`${fixture.lineCode}|`)
    && String(data.stopPatterns[entry[1]][0]) === startCode);
  const inTenMinutes = Math.floor(Date.now() / 60000) * 60000 + 600000;
  const [, nextDir, nextRace] = nextTrip[0].split('|');
  app.state.stopCache.entries[startCode] = { okAt: Date.now(), expiresAt: 0, data: [{
    LineCode: fixture.lineCode, Direction: nextDir, Race: nextRace, IsStarted: false,
    Time: new Date(inTenMinutes).toISOString(), Destination: 'ALTROVE' }] };
  await render();
  resting = app.state.lastEnrichedBuses.find(b => b.vehicle === 'V2');
  assert.equal(resting.layover.nextAt, inTenMinutes);
  assert(/riparte probabilmente alle \d\d:\d\d per ALTROVE/.test(app.getLayoverText(resting)));
  assert.equal(app.getLineStrips(fixture.lineCode).strips.flatMap(s => s.resting).length, 1);
  resting.layover.at = Date.now() - CONFIG.LAYOVER.MAX_MS - 1;
  await render();
  assert(!app.state.lastEnrichedBuses.some(b => b.vehicle === 'V2'), 'la sosta scade');

  // --- vista linea: vetture al loro posto e minuti fra l'una e l'altra
  const place = (busIndex, vehicle) => ({ ...run(seenAt, busIndex, vehicle) });
  app._tripPos.clear();
  app.state.stopCache.entries[endCode] = { data: [], expiresAt: 0, okAt: Date.now() };
  await app.renderCycle({ [endCode]: [place(4, 'DIETRO'), place(12, 'DAVANTI')] }, app.state.refreshControl.requestSeq);
  const strip = app.getLineStrips(fixture.lineCode).strips.find(s => s.dir === fixture.direction);
  assert.deepEqual(strip.buses.map(x => x.bus.vehicle), ['DIETRO', 'DAVANTI']);
  assert(Math.abs(strip.buses[0].gap - (times[12] - times[4])) <= 1);
  assert(app.buildLineViewHtml(fixture.lineCode).includes('min dal bus davanti'));

  // --- a bordo: avviso quando ne mancano due, alla prossima, e fine
  const toasts = [];
  app.showToast = message => toasts.push(message);
  const ride = index => app.renderCycle({ [endCode]: [place(index, 'DIETRO')] }, app.state.refreshControl.requestSeq);
  app.startOnboard(app.state.lastEnrichedBuses.find(b => b.vehicle === 'DIETRO'), String(fixture.pattern[10]));
  assert.equal(toasts.length, 0);
  assert.equal(app.getFastBus().vehicle, 'DIETRO', 'a bordo la vettura usa Runs anche se non è selezionata');
  for (const index of [7, 9, 9, 10, 11, 12]) {
    app.state.anim.byKey = {}; // la posizione animata insegue: qui conta il fix
    await ride(index);
  }
  assert.equal(toasts.length, 3, toasts.join(' / '));
  assert(/^Preparati/.test(toasts[0]) && /^Scendi alla prossima/.test(toasts[1]) && /^Fermata raggiunta/.test(toasts[2]));
  assert.equal(app._onboard, null);

  // --- corsa scaduta: TPL blocca il GPS, la vettura va segnalata
  const wall = new Date();
  const savedStart = fixture.entry[3];
  fixture.entry[3] = wall.getHours() * 60 + wall.getMinutes() - 2 - Number(times[times.length - 1]);
  const stuckCycle = () => app.renderCycle({ [endCode]: [place(5, 'LENTA')] }, app.state.refreshControl.requestSeq);
  const slow = () => app.state.lastEnrichedBuses.find(b => b.vehicle === 'LENTA');
  const aged = ms => { app._tplMoves.get('LENTA').at = Date.now() - ms; };
  app._tripPos.clear();
  await stuckCycle();
  assert(!slow().frozen, 'appena vista, corsa finita da 2 minuti: può ancora muoversi');
  aged(70000);
  await stuckCycle();
  assert(slow().frozen);
  app.state.infoPanel.selectedBus = slow();
  app.state.updateStatus.lastErrorAt = 0;
  app.state.updateStatus.lastSuccessAt = Date.now();
  assert.equal(app.getAgeBadgeState().text, '70s fa', 'età della posizione, non della risposta');
  app.state.infoPanel.selectedBus = null;

  // --- a bordo: il telefono sostituisce la posizione bloccata
  app.startOnboard(slow(), String(fixture.pattern[14]));
  const phoneAt = index => app.notePhonePosition(at(index).lat, at(index).lng, 10);
  phoneAt(8);
  assert.equal(slow().coords[0], at(5).lat, 'telefono più avanti ma non in viaggio: ignorato');
  app.notePhonePosition(at(5).lat + 0.01, at(5).lng, 10);
  assert.equal(app._phone, null, 'telefono fuori percorso: ignorato');
  phoneAt(5);
  assert(app._phone.locked && !slow().frozen);
  app._phone.usedAt = 0;
  app.state.anim.byKey = {};
  phoneAt(8);
  assert.equal(slow().coords[0], at(8).lat);
  app.state.anim.byKey = {};
  app.updateOnboard();
  assert.equal(app._onboard.left, 6, 'fermate mancanti contate dal telefono');
  await stuckCycle();
  assert.equal(slow().coords[0], at(8).lat, 'la posizione bloccata non riporta indietro la vettura');
  await render();
  assert(slow() && !slow().carried, 'a bordo la vettura resta anche quando TPL la toglie');
  // app aperta con la vettura già bloccata più indietro (viaggio del 15/12)
  app._phone = null;
  app._fastFixes.clear();
  app.state.lastEnrichedBuses = [];
  app._tripPos.clear();
  await stuckCycle();
  aged(70000);
  phoneAt(7);
  assert(!app._phone.locked);
  const path = app.getTripPosition(slow());
  app._phone.at -= 1000 * (path.stopS[8] - path.stopS[7]) ; // a piedi (1 m/s)
  phoneAt(8);
  assert(!app._phone.locked, 'a piedi non aggancia');
  app._phone.at -= Math.max(10000, 1000 * (path.stopS[9] - path.stopS[8]) / 8); // in bus (8 m/s)
  phoneAt(9);
  assert(app._phone.locked);
  assert.equal(slow().coords[0], at(9).lat);
  app.endOnboard('');
  app._phone = null;
  fixture.entry[3] = savedStart;

  // --- direzione scelta: resta visibile anche quando nessuna vettura la percorre
  const dirs = app.state.directions;
  const code = fixture.lineCode;
  dirs.knownByLine = { [code]: { ALTRA: 'ALTRA', TERZA: 'TERZA' } };
  dirs.filterByLine[code] = vm.runInContext("new Set(['SCELTA'])", context);
  dirs.overrideModeByLine[code] = 'set';
  assert(app.isDirectionAllowed(code, 'SCELTA') && !app.isDirectionAllowed(code, 'ALTRA'));
  // spegnere la linea azzera la scelta, il filtro "Preferiti" no
  app.state.lineVisibility[code] = false;
  app.state.favorites.snapshot = { [code]: true };
  app.saveActiveLines();
  assert.equal(dirs.overrideModeByLine[code], 'set');
  app.state.favorites.snapshot = null;
  app.saveActiveLines();
  assert(!dirs.overrideModeByLine[code] && !dirs.filterByLine[code]);

  console.log(JSON.stringify({ fullCount, targetedCount, target, trip: fixture.key }));
})().catch(error => { console.error(error); process.exitCode = 1; });
