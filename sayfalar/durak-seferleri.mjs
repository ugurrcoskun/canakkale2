import {
  approachingVehicles, istanbulClock, loadTransitData, nextDepartures, searchKey, timeLabel, vehicleStopIndex,
} from "./durak-sefer-hesabi.mjs";
import { setupCommute } from "./durak-yolculuk-ui.mjs";
import { busIconElement, lineColor } from "./otobus-hat-renkleri.mjs";

const panel = document.getElementById("durak-seferleri");
const search = document.getElementById("stop-search");
const picker = document.getElementById("stop-picker");
const manual = document.getElementById("stop-manual");
const linePicker = document.getElementById("stop-route");
const lineField = document.getElementById("stop-route-field");
const status = document.getElementById("stop-status");
const results = document.getElementById("stop-results");
const liveSection = document.getElementById("stop-live-section");
const liveStatus = document.getElementById("stop-live-status");
const liveList = document.getElementById("stop-vehicles");
const timetableStatus = document.getElementById("stop-timetable-status");
const timetableList = document.getElementById("stop-departures");
const localServer = ["127.0.0.1", "localhost"].includes(location.hostname) && location.port === "8767";
const endpoint = panel.dataset.liveEndpoint || (localServer ? "/api/canli-otobus" : "");
const savedStopKey = "canakkale-durak";
const liveClock = new Intl.DateTimeFormat("tr-TR", { timeZone: "Europe/Istanbul", timeStyle: "short" });

let routes;
let stops;
let activeStop;
let activeDirections = null;
let request;
let commute;

function textElement(tag, content, className = "") {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.textContent = content;
  return element;
}

function setStatus(text = "") {
  status.textContent = text;
  status.hidden = !text;
}

function tripCard(trip, details, remaining, stopCount) {
  const card = document.createElement("li");
  card.style.setProperty("--line-color", lineColor(trip.slug));
  const heading = textElement("div", "", "stop-trip-heading");
  if (trip.point) heading.append(busIconElement(trip.slug, 20));
  const link = textElement("a", trip.code, "stop-line-badge");
  link.href = trip.url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  heading.append(link, textElement("strong", `${trip.direction} yönü`));
  const countdown = textElement("span", "", "stop-trip-countdown");
  if (remaining) countdown.append(textElement("span", remaining, "stop-trip-remaining"));
  if (stopCount) countdown.append(textElement("span", stopCount, "stop-trip-stop-count"));
  if (countdown.children.length) heading.append(countdown);
  if (trip.point) {
    const mapButton = textElement("button", "Harita", "stop-trip-map");
    mapButton.type = "button";
    mapButton.addEventListener("click", () => commute?.focusVehicle(trip.point));
    heading.append(mapButton);
  }
  card.append(heading);
  if (details.length) {
    const info = textElement("p", "", "stop-trip-times");
    info.append(...details.map(detail => textElement("span", detail)));
    card.append(info);
  }
  if (trip.note) card.append(textElement("p", trip.note, "stop-trip-note"));
  return card;
}

function scheduledStopLabel(trip) {
  if (trip.boarding || (trip.start === trip.arrival && trip.remainingStops === 0)) return "Kalkış";
  if (trip.remainingStops == null) return "";
  if (trip.beforeDeparture) return `${trip.remainingStops} durak`;
  return `≈ ${trip.remainingStops} durak`;
}

function refreshTimetable() {
  if (!activeStop) return;
  const rows = nextDepartures(routes, activeStop, linePicker.value, istanbulClock(), 8, activeDirections);
  timetableList.replaceChildren(...rows.map(trip => {
    const nextDay = trip.arrival >= 1440 ? "Yarın " : "";
    const remaining = trip.remaining ? `${trip.remaining} dk` : "Şimdi";
    const stopCount = scheduledStopLabel(trip);
    if (trip.boarding) {
      return tripCard(trip, [trip.boarding, `${nextDay}${timeLabel(trip.arrival)}`], remaining, stopCount);
    }
    const details = [`${nextDay}${timeLabel(trip.arrival)}`];
    if (trip.start != null && trip.start !== trip.arrival) {
      const day = trip.start < 0 ? "dün " : trip.start >= 1440 ? "yarın " : "";
      details.push(`Kalkış ${day}${timeLabel(trip.start)}`);
    }
    return tripCard(trip, details, remaining, stopCount);
  }));
  timetableStatus.textContent = rows.length ? "" : "Yaklaşan sefer yok.";
  timetableStatus.hidden = Boolean(rows.length);
}

async function refreshLive() {
  if (!activeStop || !endpoint || request || document.hidden) return;
  const line = linePicker.value;
  const wanted = [...activeStop.routes.keys()].filter(slug => {
    if (line && line !== slug) return false;
    const route = routes[slug];
    return route.directions.some(direction =>
      (!activeDirections || activeDirections.get(slug)?.has(direction.id)) && vehicleStopIndex(route, direction, activeStop) >= 0
    );
  });
  if (!wanted.length) {
    liveSection.hidden = true;
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  request = controller;
  try {
    const url = new URL(endpoint, location.href);
    url.searchParams.set("routes", wanted.join(","));
    const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const stamp = new Date(data.updatedAt).getTime();
    if (!Number.isFinite(stamp) || Date.now() - stamp > 90000) throw new Error("Eski veri");
    if (request !== controller) return;
    const rows = approachingVehicles(routes, activeStop, line, data.vehicles, istanbulClock(), activeDirections).slice(0, 8);
    commute?.displayVehicles(rows);
    liveList.replaceChildren(...rows.map(trip => tripCard(trip, trip.boarding ? [trip.boarding] : [],
      trip.minutes == null ? "" : trip.minutes === 0 ? "Şimdi" : `≈ ${trip.minutes} dk`,
      trip.remainingStops ? `${trip.remainingStops} durak` : "Durakta")));
    liveSection.hidden = !rows.length;
    liveStatus.textContent = rows.length ? `Son veri ${liveClock.format(stamp)}` : "";
    liveStatus.hidden = !rows.length;
  } catch {
    if (request !== controller) return;
    liveList.replaceChildren();
    commute?.displayVehicles([]);
    liveSection.hidden = true;
  } finally {
    clearTimeout(timeout);
    if (request === controller) request = null;
  }
}

function refresh() {
  request?.abort();
  request = null;
  liveList.replaceChildren();
  commute?.displayVehicles([]);
  if (!activeStop) return;
  if (!endpoint) liveSection.hidden = true;
  refreshTimetable();
  refreshLive();
}

function setActive(id, save = false, directions = null, groupedStop = null) {
  activeStop = groupedStop || stops.get(id);
  activeDirections = directions;
  results.hidden = !activeStop;
  lineField.hidden = !activeStop;
  const options = activeStop ? [...activeStop.routes]
    .filter(([slug]) => !directions || directions.has(slug))
    .sort((a, b) => a[1].localeCompare(b[1], "tr", { numeric: true })) : [];
  linePicker.replaceChildren(new Option("Tüm hatlar", ""), ...options.map(([slug, code]) => new Option(code, slug)));
  if (save && activeStop) {
    try { localStorage.setItem(savedStopKey, id); } catch { /* ignore */ }
  }
  setStatus(activeStop ? activeStop.label : "");
  refresh();
}

function renderOptions() {
  const terms = searchKey(search.value).trim().split(/\s+/);
  const matching = [...stops.values()].filter(stop => {
    const text = searchKey(`${stop.label} ${[...stop.routes.values()].join(" ")}`);
    return terms.every(term => text.includes(term));
  });
  matching.sort((a, b) => a.label.localeCompare(b.label, "tr", { numeric: true }));
  const id = activeStop?.id || "";
  picker.replaceChildren(new Option(matching.length ? "Durak seç…" : "Sonuç yok", ""), ...matching.map(stop => new Option(stop.label, stop.id)));
  if (matching.some(stop => stop.id === id)) {
    picker.value = id;
  } else if (!activeStop?.departureStopIds || search.value) {
    setActive("");
    setStatus(manual.open && !matching.length ? "Sonuç yok." : "");
  }
}

async function initialize() {
  try {
    const data = await loadTransitData();
    routes = data.routes;
    stops = data.stops;
    let saved = new URLSearchParams(location.search).get("durak") || "";
    if (!stops.has(saved)) {
      try { saved = localStorage.getItem(savedStopKey) || ""; } catch { /* ignore */ }
    }
    setActive(saved);
    renderOptions();
    search.disabled = false;
    picker.disabled = false;
    commute = setupCommute(routes, stops, item => {
      if (search.value) {
        search.value = "";
        renderOptions();
      }
      picker.value = stops.has(item?.stop.id) ? item.stop.id : "";
      setActive(item?.stop.id, false, item?.directions || null, item?.stop.departureStopIds ? item.stop : null);
      setStatus("");
    }, activeStop);
    search.addEventListener("input", () => {
      renderOptions();
      if (!activeStop) commute.markManualChoice();
    });
    manual.addEventListener("toggle", renderOptions);
    picker.addEventListener("change", () => {
      setActive(picker.value, true);
      commute.markManualChoice(activeStop);
    });
    linePicker.addEventListener("change", refresh);
    document.getElementById("stop-open-route-map")?.addEventListener("click", () => {
      const targetSlug = linePicker.value || (activeStop?.routes.size === 1 ? [...activeStop.routes.keys()][0] : "");
      globalThis.activateTransitTab?.("hat-haritasi");
      window.dispatchEvent(new CustomEvent("canakkale:select-route", { detail: { slug: targetSlug } }));
    });
    setInterval(() => {
      if (!document.hidden && !panel.hidden) {
        refreshTimetable();
        refreshLive();
      }
    }, 30000);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && !panel.hidden) {
        refreshTimetable();
        refreshLive();
      }
    });
  } catch {
    setStatus("Duraklar yüklenemedi.");
  }
}

let initPromise;
function ensureInitialized() {
  initPromise ??= initialize();
  return initPromise;
}

window.addEventListener("canakkale:select-stop", async event => {
  globalThis.activateTransitTab?.("durak-seferleri");
  await ensureInitialized();
  const stopId = event.detail?.stopId || "";
  if (!stops?.has(stopId)) return;
  if (search.value) {
    search.value = "";
    renderOptions();
  }
  picker.value = stopId;
  setActive(stopId, true);
  commute?.markManualChoice(activeStop);
});

window.addEventListener("canakkale:tab-shown", event => {
  if (event.detail?.tab === "durak-seferleri") {
    ensureInitialized().then(() => {
      refreshTimetable();
      refreshLive();
    });
  }
});

if (!panel.hidden) {
  ensureInitialized();
}
