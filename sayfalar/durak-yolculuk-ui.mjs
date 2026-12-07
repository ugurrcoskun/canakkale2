import { commuteDirections, distanceMeters, nearestStops, recommendStops, schoolDepartures } from "./durak-yolculuk.mjs";
import { mapBusPinElement } from "./otobus-hat-renkleri.mjs";

const DEFAULT_MAP_POINT = [40.1467, 26.4104];
const TERZIOGLU = {
  point: [40.1129, 26.4214],
  radius: 1250,
  stops: ["p:474", "p:59", "p:304", "p:252", "p:298", "p:308", "p:391", "p:309", "p:450", "p:451", "p:449", "p:448"],
};
const STORAGE = {
  mode: "canakkale-yolculuk-yonu",
  home: "canakkale-ev-duragi",
};

function preference(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Works with in-memory choices when browser storage is off.
  }
  return null;
}

function distanceLabel(distance) {
  if (distance < 1000) return `${Math.max(10, Math.round(distance / 10) * 10)} m`;
  return `${(distance / 1000).toLocaleString("tr-TR", { maximumFractionDigits: 1 })} km`;
}

export function setupCommute(routes, stops, choose, savedStop) {
  const shell = document.getElementById("stop-commute");
  const status = document.getElementById("commute-status");
  const list = document.getElementById("commute-stops");
  const modeButtons = shell.querySelectorAll("[data-commute-mode]");
  const locationButton = document.getElementById("stop-use-location");
  const locationStatus = document.getElementById("stop-location-status");
  const toggleMapButton = document.getElementById("stop-toggle-map");
  const mapDrawer = document.getElementById("stop-map-drawer");
  const homeButton = document.getElementById("stop-home");
  const clearHome = document.getElementById("stop-home-clear");
  const cancelHome = document.getElementById("stop-home-cancel");
  const mapView = document.getElementById("stop-map");
  const mapHint = document.getElementById("stop-map-hint");
  const mapError = document.getElementById("stop-map-error");
  const mapChoose = document.getElementById("stop-map-choose");

  let mode = preference(STORAGE.mode) === "return" ? "return" : "go";
  let home = stops.get(preference(STORAGE.home));
  if (!home?.point) home = null;
  let map;
  let mapInitPromise;
  let selectedMarker;
  let locationMarker;
  let vehicleLayer;
  let liveVehicles = [];
  let selected = savedStop;
  let userPoint;
  let locationRequest;
  let editingHome = false;
  let suggestions = [];
  const points = {};
  const departures = schoolDepartures(routes, stops, TERZIOGLU.point, TERZIOGLU.radius);

  function origin() {
    return points[mode] || (mode === "go" ? home?.point : TERZIOGLU.point);
  }

  function tripOptions() {
    return {
      mode, origin: origin(), school: TERZIOGLU.point, home: home?.point,
      schoolRadius: TERZIOGLU.radius, schoolStopIds: TERZIOGLU.stops,
    };
  }

  function setStatus(text = "") {
    status.textContent = text;
    status.hidden = !text;
  }

  function markSelection(stop) {
    selected = stop;
    for (const button of list.querySelectorAll("button")) {
      button.setAttribute("aria-pressed", String(button.dataset.stop === stop?.id));
    }
    if (!map) return;
    if (stop?.point) {
      const label = document.createElement("span");
      label.textContent = stop.name || stop.label;
      selectedMarker.setTooltipContent(label).setLatLng(stop.point).addTo(map).bringToFront();
    } else selectedMarker.remove();
  }

  function selectSuggestion(item) {
    markSelection(item?.stop);
    choose(item);
  }

  function renderSuggestions(items) {
    list.replaceChildren();
    list.hidden = !items.length;
    for (const item of items) {
      const li = document.createElement("li");
      const button = document.createElement("button");
      button.className = "commute-option";
      button.type = "button";
      button.dataset.stop = item.stop.id;
      button.setAttribute("aria-pressed", String(item.stop.id === selected?.id));
      const label = document.createElement("span");
      label.textContent = item.stop.label;
      button.append(label);
      if (item.distance != null) {
        const distance = document.createElement("span");
        distance.textContent = distanceLabel(item.distance);
        button.append(distance);
      }
      button.addEventListener("click", () => {
        selectSuggestion(item);
        if (item.stop.point) map?.panTo(item.stop.point, { animate: false });
      });
      li.append(button);
      list.append(li);
    }
  }

  function update(preserveSelection = false) {
    for (const button of modeButtons) button.setAttribute("aria-pressed", String(button.dataset.commuteMode === mode));
    homeButton.textContent = home ? `Ev · ${home.name}` : "Ev kaydet";
    clearHome.hidden = !home;

    const point = origin();
    if (mode === "return" && departures.length && !points.return) {
      setStatus("");
      suggestions = departures;
    } else if (!point) {
      setStatus("");
      suggestions = [];
    } else {
      const { suggestions: nearbyStops, direct } = recommendStops(routes, stops, tripOptions());
      const closeTerminals = (mode === "return" ? departures : []).filter(item => item.stop.point)
        .map(item => ({ ...item, distance: distanceMeters(point, item.stop.point) }))
        .filter(item => item.distance <= 650);
      const regular = nearbyStops.filter(item => !closeTerminals.some(terminal => terminal.stop.relatedStops.includes(item.stop.id)));
      suggestions = [...closeTerminals, ...regular].sort((a, b) => a.distance - b.distance).slice(0, 3);
      const allDepartures = mode === "return" && departures.find(item => item.stop.id === "school:all");
      if (allDepartures) suggestions.push(allDepartures);
      setStatus(!closeTerminals.length && !direct ? "Doğrudan hat yok, en yakın duraklar:" : "");
    }
    renderSuggestions(suggestions);
    if (suggestions.length || !preserveSelection) selectSuggestion(suggestions[0]);
  }

  function cancelLocation() {
    locationRequest = null;
    locationButton.disabled = editingHome;
    locationButton.textContent = "Konumum";
    locationStatus.hidden = true;
  }

  function showLocationError(message) {
    locationStatus.textContent = message;
    locationStatus.hidden = false;
  }

  async function openMapDrawer(show = true) {
    if (!mapDrawer) return;
    mapDrawer.hidden = !show;
    toggleMapButton?.setAttribute("aria-expanded", String(show));
    toggleMapButton?.setAttribute("aria-pressed", String(show));
    if (show) {
      await ensureMap();
      requestAnimationFrame(() => map?.invalidateSize());
    }
  }

  function setHomeEditing(value) {
    editingHome = value;
    cancelLocation();
    cancelHome.hidden = !value;
    homeButton.disabled = value;
    clearHome.hidden = value || !home;
    mapHint.textContent = value ? "Evine yakın durağa dokun veya ortayı kaydet." : "";
    mapHint.hidden = !value;
    mapChoose.textContent = value ? "Ortadaki durağı ev yap" : "Ortadaki durakları bul";
    displayVehicles(liveVehicles);
  }

  function saveHome(stop) {
    home = stop;
    preference(STORAGE.home, stop.id);
    setHomeEditing(false);
    openMapDrawer(false);
    update();
  }

  function selectMapStop(stop) {
    cancelLocation();
    if (editingHome) {
      saveHome(stop);
      return;
    }
    const terminal = mode === "return" && departures.find(item => item.stop.point === stop.point);
    let item = terminal || suggestions.find(candidate => candidate.stop.id === stop.id);
    if (!item) {
      const directions = commuteDirections(routes, stops, tripOptions())(stop);
      item = { stop, directions: directions.size ? directions : null };
    }
    setStatus("");
    const listed = suggestions.some(candidate => candidate.stop.id === item.stop.id);
    renderSuggestions(listed ? suggestions : [item, ...suggestions]);
    selectSuggestion(item);
  }

  function displayUserLocation() {
    if (map && userPoint) locationMarker.setLatLng(userPoint).addTo(map).bringToFront();
  }

  function displayVehicles(vehicles) {
    liveVehicles = vehicles;
    if (!vehicleLayer) return;
    vehicleLayer.clearLayers();
    if (editingHome) return;
    const Leaflet = globalThis.leaflet;
    for (const vehicle of vehicles) {
      const pin = mapBusPinElement(vehicle.slug, vehicle.code, false);
      const icon = Leaflet.divIcon({ className: "live-bus-icon", html: pin, iconSize: null });
      Leaflet.marker(vehicle.point, { icon, interactive: false, keyboard: false }).addTo(vehicleLayer);
    }
  }

  async function initializeMap() {
    try {
      await import("../vendor/leaflet/leaflet.js");
      const Leaflet = globalThis.leaflet;
      map = Leaflet.map(mapView, { minZoom: 11, maxZoom: 19, preferCanvas: true, scrollWheelZoom: false, zoomControl: false });
      Leaflet.control.zoom({ zoomInTitle: "Yakınlaştır", zoomOutTitle: "Uzaklaştır" }).addTo(map);
      const tiles = Leaflet.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      });
      tiles.on("tileerror", () => {
        mapError.textContent = "Harita zemini yüklenemedi.";
        mapError.hidden = false;
      });
      tiles.on("loading", () => { mapError.hidden = true; });
      tiles.addTo(map);
      selectedMarker = Leaflet.circleMarker(DEFAULT_MAP_POINT, {
        radius: 12, weight: 3, color: "#202d8e", fill: false, interactive: false,
      }).bindTooltip("", { direction: "top", offset: [0, -12], permanent: true, className: "selected-stop-label" });
      locationMarker = Leaflet.circleMarker(DEFAULT_MAP_POINT, {
        radius: 7, weight: 3, color: "#fff", fillColor: "#0072c5", fillOpacity: 1, interactive: false,
      });
      for (const stop of stops.values()) {
        if (!stop.point) continue;
        const label = document.createElement("span");
        label.textContent = stop.label;
        Leaflet.circleMarker(stop.point, {
          radius: 6, weight: 2, color: "#17164c", fillColor: "#8d9cf4", fillOpacity: 1, bubblingMouseEvents: false,
        }).bindTooltip(label, { direction: "top" }).on("click", () => selectMapStop(stop)).addTo(map);
      }
      map.on("click", event => map.panTo(event.latlng, { animate: false }));
      map.setView(selected?.point || origin() || DEFAULT_MAP_POINT, 15);
      markSelection(selected);
      displayUserLocation();
      vehicleLayer = Leaflet.layerGroup().addTo(map);
      displayVehicles(liveVehicles);
      mapChoose.disabled = false;
      homeButton.disabled = false;
    } catch {
      mapHint.textContent = "Harita açılamadı.";
      mapHint.hidden = false;
    }
  }

  function ensureMap() {
    mapInitPromise ??= initializeMap();
    return mapInitPromise;
  }

  toggleMapButton?.addEventListener("click", () => {
    openMapDrawer(mapDrawer.hidden);
  });

  for (const button of modeButtons) {
    button.addEventListener("click", () => {
      const next = button.dataset.commuteMode;
      if (next === mode) return;
      if (editingHome) setHomeEditing(false);
      cancelLocation();
      mode = next;
      preference(STORAGE.mode, mode);
      update();
      map?.setView(origin() || DEFAULT_MAP_POINT, 15, { animate: false });
    });
  }

  locationButton.addEventListener("click", () => {
    if (!navigator.geolocation) {
      showLocationError("Konum desteklenmiyor.");
      return;
    }
    const request = Symbol();
    locationRequest = request;
    locationButton.disabled = true;
    locationStatus.hidden = true;
    locationButton.textContent = "Aranıyor…";
    navigator.geolocation.getCurrentPosition(position => {
      if (locationRequest !== request) return;
      cancelLocation();
      userPoint = [position.coords.latitude, position.coords.longitude];
      points[mode] = userPoint;
      update();
      if (map) {
        map.fitBounds([userPoint, selected?.point || userPoint], { padding: [30, 30], maxZoom: 16, animate: false });
        displayUserLocation();
      }
    }, () => {
      if (locationRequest !== request) return;
      cancelLocation();
      showLocationError("Konum alınamadı.");
    }, { timeout: 10000, maximumAge: 30000 });
  });

  homeButton.addEventListener("click", async () => {
    await openMapDrawer(true);
    setHomeEditing(true);
    map?.setView(home?.point || points.go || DEFAULT_MAP_POINT, 16, { animate: false });
  });

  cancelHome.addEventListener("click", () => {
    setHomeEditing(false);
    map?.setView(selected?.point || origin() || DEFAULT_MAP_POINT, 15, { animate: false });
  });

  clearHome.addEventListener("click", () => {
    home = null;
    preference(STORAGE.home, null);
    update();
  });

  mapChoose.addEventListener("click", () => {
    if (!map) return;
    const { lat, lng } = map.getCenter();
    const point = [lat, lng];
    if (editingHome) {
      const closest = nearestStops(stops, point)[0];
      if (closest && closest.distance <= 1200) saveHome(closest.stop);
      else {
        mapHint.textContent = "Yakında durak yok.";
        mapHint.hidden = false;
      }
      return;
    }
    cancelLocation();
    points[mode] = point;
    update();
  });

  window.addEventListener("canakkale:tab-shown", event => {
    if (event.detail?.tab === "durak-seferleri" && map && !mapDrawer?.hidden) {
      requestAnimationFrame(() => map.invalidateSize());
    }
  });

  shell.hidden = false;
  update(true);

  function markManualChoice(stop) {
    cancelLocation();
    renderSuggestions(suggestions);
    markSelection(stop);
    if (stop?.point) map?.panTo(stop.point, { animate: false });
  }

  async function focusVehicle(point) {
    await openMapDrawer(true);
    if (!map) return;
    if (editingHome) setHomeEditing(false);
    map.setView(point, Math.max(15, map.getZoom()), { animate: false });
  }

  return { markManualChoice, displayVehicles, focusVehicle };
}
