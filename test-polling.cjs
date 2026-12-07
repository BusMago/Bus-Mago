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
  const ref = run(seenAt, 8, 'V1');
  const fastRun = { ...ref, Vehicle: null, Race: '999', Latitude: at(8).lat + 0.0005 };
  assert.equal(app.matchRun([{ ...fastRun, Time: '2026-11-16T00:00:00' }, { ...fastRun, IsStarted: false }], ref, [at(8).lat, at(8).lng]), null);
  assert.equal(app.matchRun([{ ...fastRun, Latitude: at(8).lat + 0.05 }], ref, [at(8).lat, at(8).lng]), null, 'troppo lontana');
  assert.equal(app.matchRun([fastRun], ref, [at(8).lat, at(8).lng]), fastRun);
  // e il giro mrcruns successivo, in ritardo, non la riporta indietro
  app.state.selectedVehicleKey = 'V1';
  const followed = app.getFastBus();
  resetCycleState();
  const followStop = followed.targetStop;
  const followIndex = fixture.pattern.indexOf(followStop);
  stopResponses = { [followStop]: [run(followIndex, 8, 'V1')] };
  runsResponses = { [followStop]: [{ ...run(followIndex, 9, null), Race: '999' }] };
  await app.refreshFastVehicle(new AbortController().signal);
  const fastCoords = app.getFastBus().coords;
  assert(app.haversineMeters(...fastCoords, at(9).lat, at(9).lng) < 1);
  assert.equal(app.getFastBus().race, fixture.race, 'la Race di Runs non va usata');
  const late = await app.renderCycle(stopResponses, app.state.refreshControl.requestSeq);
  assert.deepEqual(late.find(b => b.vehicle === 'V1').coords, fastCoords);
  app.state.selectedVehicleKey = null;
  app._fastFix = null;
  runsResponses = {};

  // --- andata e ritorno sulla stessa strada: la proiezione resta sul suo ramo
  const road = [];
  for (let i = 0; i <= 10; i++) road.push({ lat: 45.65, lng: 13.77 + i * 0.001 });
  const outAndBack = app._geomFromPts([...road, ...road.slice(0, -1).reverse()]);
  const total = outAndBack.cum[outAndBack.cum.length - 1];
  const back = app.projectNear(outAndBack, 45.65, 13.772, total * 0.85, 500, 35);
  assert(Math.abs(back.s - total * 0.9) < 2, 'ritorno confuso con andata');
  assert(app.projectNear(outAndBack, 45.65, 13.772, null, 0, 35).s < total / 2);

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

  console.log(JSON.stringify({ fullCount, targetedCount, target, trip: fixture.key }));
})().catch(error => { console.error(error); process.exitCode = 1; });
