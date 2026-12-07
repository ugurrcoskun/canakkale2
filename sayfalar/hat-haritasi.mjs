import {
  istanbulClock, loadTransitData, locateRouteVehicles, scheduledRouteVehicles, timeLabel,
} from "./durak-sefer-hesabi.mjs";
import { busIconElement, lineColor, mapBusPinElement } from "./otobus-hat-renkleri.mjs";

const DEFAULT_CENTER = [40.1467, 26.4104];
const SAVED_ROUTE_KEY = "canakkale-harita-hat";
const panel = document.getElementById("hat-haritasi");

if (panel) {
  const stopPanel = document.getElementById("durak-seferleri");
  const localServer = ["127.0.0.1", "localhost"].includes(location.hostname) && location.port === "8767";
  const endpoint = panel.dataset.liveEndpoint
    || stopPanel?.dataset.liveEndpoint
    || (localServer ? "/api/canli-otobus" : "");
  const liveClock = new Intl.DateTimeFormat("tr-TR", { timeZone: "Europe/Istanbul", timeStyle: "short" });

  const sourceButtons = panel.querySelectorAll("[data-route-source]");
  const refreshButton = document.getElementById("route-refresh");
  const chipsContainer = document.getElementById("route-chips");
  const directionsWrap = document.getElementById("route-directions-wrap");
  const directionsContainer = document.getElementById("route-directions");
  const mapElement = document.getElementById("route-map");
  const mapError = document.getElementById("route-map-error");
  const vehiclesStatus = document.getElementById("route-vehicles-status");
  const vehiclesList = document.getElementById("route-vehicles");
  const stopsSection = document.getElementById("route-stops-section");
  const stopsTabs = document.getElementById("route-stops-tabs");
  const stopsList = document.getElementById("route-stops-list");

  let routes = {};
  let mappedSlugs = [];
  let activeRoute = "";
  let activeDirection = "";
  let stopListDirection = "";
  let focusedStopId = "";
  let sourceMode = endpoint ? "live" : "schedule";
  let liveCache = { vehicles: {}, unavailable: [], stamp: null, failed: false };
  let activeVehicles = [];
  let request = null;

  let map;
  let networkLayer;
  let routeLayer;
  let stopLayer;
  let busLayer;
  let focusRing;
  let mapReady;

  function textElement(tag, content, className = "") {
    const element = document.createElement(tag);
    if (className) element.className = className;
    element.textContent = content;
    return element;
  }

  function preference(key, value) {
    try {
      if (value === undefined) return localStorage.getItem(key);
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      // Storage may be disabled.
    }
    return null;
  }

  function vehicleHeadline(bus) {
    const order = `${bus.stopOrder}/${bus.totalStops}`;
    if (bus.atStop) return `${bus.stopName} durağında (${order})`;
    if (bus.offRoute) return `${bus.stopName} yakınında (≈ ${bus.metersToStop} m)`;
    return `${bus.previousStopName} → ${bus.stopName} (${order})`;
  }

  function vehicleBadgeText(bus) {
    if (bus.atStop) return "Durakta";
    if (bus.offRoute) return `≈ ${bus.metersToStop} m`;
    if (bus.minutesToStop != null && bus.minutesToStop > 0) return `≈ ${bus.minutesToStop} dk`;
    return `≈ ${bus.metersToStop} m`;
  }

  function countsByRoute(vehicles) {
    const counts = new Map();
    for (const bus of vehicles) {
      counts.set(bus.slug, (counts.get(bus.slug) || 0) + 1);
    }
    return counts;
  }

  function currentVehiclesForAllRoutes() {
    const clock = istanbulClock();
    if (sourceMode === "live") {
      return endpoint && !liveCache.failed
        ? locateRouteVehicles(routes, "", "", liveCache.vehicles, clock)
        : [];
    }
    return scheduledRouteVehicles(routes, "", "", clock);
  }

  function computeDisplayedVehicles() {
    const clock = istanbulClock();
    if (sourceMode === "live") {
      if (!endpoint || liveCache.failed) return [];
      return locateRouteVehicles(routes, activeRoute, activeDirection, liveCache.vehicles, clock);
    }
    return scheduledRouteVehicles(routes, activeRoute, activeDirection, clock);
  }

  function effectiveStopDirection(route) {
    if (!route?.directions.length) return null;
    if (activeDirection) {
      return route.directions.find(item => item.id === activeDirection) || route.directions[0];
    }
    if (stopListDirection) {
      const match = route.directions.find(item => item.id === stopListDirection);
      if (match) return match;
    }
    const withBus = route.directions.find(direction =>
      activeVehicles.some(bus => bus.directionId === direction.id)
    );
    return withBus || route.directions[0];
  }

  function updateSourceControls() {
    for (const button of sourceButtons) {
      button.setAttribute("aria-pressed", String(button.dataset.routeSource === sourceMode));
    }
    refreshButton.hidden = sourceMode !== "live" || !endpoint;
  }

  function renderChips(allVehicles) {
    const counts = countsByRoute(allVehicles);
    chipsContainer.replaceChildren();

    const allButton = textElement("button", "", "route-chip");
    allButton.type = "button";
    allButton.setAttribute("aria-pressed", String(activeRoute === ""));
    allButton.append(textElement("span", "Tümü"));
    if (allVehicles.length) {
      allButton.append(textElement("span", String(allVehicles.length), "route-chip-count"));
    }
    allButton.addEventListener("click", () => selectRoute("", ""));
    chipsContainer.append(allButton);

    for (const slug of mappedSlugs) {
      const route = routes[slug];
      const chip = textElement("button", "", "route-chip");
      chip.type = "button";
      chip.style.setProperty("--line-color", lineColor(slug));
      chip.setAttribute("aria-pressed", String(activeRoute === slug));
      chip.append(textElement("span", route.code));
      const count = counts.get(slug) || 0;
      if (count) {
        chip.append(textElement("span", String(count), "route-chip-count"));
      }
      chip.addEventListener("click", () => selectRoute(slug, ""));
      chipsContainer.append(chip);
    }
  }

  function renderDirectionButtons() {
    const route = routes[activeRoute];
    if (!route || !route.directions.length) {
      directionsWrap.hidden = true;
      directionsContainer.replaceChildren();
      return;
    }
    directionsWrap.hidden = false;
    directionsContainer.replaceChildren();

    const options = route.directions.length > 1
      ? [{ id: "", label: "İki yön" }, ...route.directions.map(dir => ({ id: dir.id, label: dir.name }))]
      : route.directions.map(dir => ({ id: dir.id, label: dir.name }));

    for (const option of options) {
      const button = textElement("button", option.label, "commute-button route-dir-btn");
      button.type = "button";
      button.setAttribute("aria-pressed", String(activeDirection === option.id));
      button.addEventListener("click", () => {
        activeDirection = option.id;
        if (option.id) stopListDirection = option.id;
        focusedStopId = "";
        renderAll(true);
      });
      directionsContainer.append(button);
    }
  }

  function renderVehiclesList() {
    vehiclesList.replaceChildren();

    if (sourceMode === "live" && !endpoint) {
      const switchBtn = textElement("button", "Tarife tahminini göster", "stop-trip-map route-inline-btn");
      switchBtn.type = "button";
      switchBtn.addEventListener("click", () => setSourceMode("schedule"));
      vehiclesStatus.replaceChildren(document.createTextNode("Canlı GPS bağlı değil · "), switchBtn);
      return;
    }

    if (sourceMode === "live" && request && !liveCache.stamp) {
      vehiclesStatus.textContent = "Yükleniyor…";
      return;
    }

    if (sourceMode === "live" && liveCache.failed) {
      const switchBtn = textElement("button", "Tarifeye geç", "stop-trip-map route-inline-btn");
      switchBtn.type = "button";
      switchBtn.addEventListener("click", () => setSourceMode("schedule"));
      vehiclesStatus.replaceChildren(document.createTextNode("Canlı veri alınamadı · "), switchBtn);
      return;
    }

    for (const bus of activeVehicles) {
      const item = document.createElement("li");
      item.style.setProperty("--line-color", lineColor(bus.slug));

      const heading = textElement("div", "", "stop-trip-heading");
      heading.append(busIconElement(bus.slug, 20));
      const badge = textElement("a", bus.code, "stop-line-badge");
      badge.href = bus.url;
      badge.target = "_blank";
      badge.rel = "noopener noreferrer";
      heading.append(badge, textElement("strong", bus.destination));

      const tags = textElement("span", "", "stop-trip-countdown");
      const stateClass = bus.atStop ? "stop-trip-remaining route-tag-at" : "stop-trip-remaining";
      tags.append(textElement("span", vehicleBadgeText(bus), stateClass));
      heading.append(tags);

      const mapBtn = textElement("button", "Harita", "stop-trip-map");
      mapBtn.type = "button";
      mapBtn.addEventListener("click", () => focusMapPoint(bus.point, bus.stopId, bus.slug, bus.directionId));
      heading.append(mapBtn);
      item.append(heading);

      item.append(textElement("p", vehicleHeadline(bus), "route-vehicle-stop"));

      if (bus.estimated && bus.departureMinute != null) {
        item.append(textElement("p", `${timeLabel(bus.departureMinute)} → ${timeLabel(bus.arrivalMinute)}`, "stop-trip-times"));
      }
      vehiclesList.append(item);
    }

    if (sourceMode === "live") {
      const timePart = liveCache.stamp ? ` · ${liveClock.format(liveCache.stamp)}` : "";
      vehiclesStatus.textContent = activeVehicles.length
        ? `${activeVehicles.length} canlı araç${timePart}`
        : `Aktif araç yok${timePart}`;
    } else {
      vehiclesStatus.textContent = activeVehicles.length
        ? `${activeVehicles.length} aktif sefer (tarife)`
        : "Bu saatte aktif sefer yok.";
    }
  }

  function renderStopRail() {
    const route = routes[activeRoute];
    if (!route || !route.directions.length) {
      stopsSection.hidden = true;
      stopsTabs.hidden = true;
      stopsTabs.replaceChildren();
      stopsList.replaceChildren();
      return;
    }

    stopsSection.hidden = false;
    stopsSection.style.setProperty("--line-color", lineColor(activeRoute));
    const chosenDirection = effectiveStopDirection(route);
    stopListDirection = chosenDirection.id;

    if (!activeDirection && route.directions.length > 1) {
      stopsTabs.hidden = false;
      stopsTabs.replaceChildren(...route.directions.map(dir => {
        const count = activeVehicles.filter(bus => bus.directionId === dir.id).length;
        const label = count ? `${dir.name} (${count})` : dir.name;
        const btn = textElement("button", label, "commute-button route-dir-btn");
        btn.type = "button";
        btn.setAttribute("aria-pressed", String(dir.id === chosenDirection.id));
        btn.addEventListener("click", () => {
          stopListDirection = dir.id;
          renderStopRail();
          drawMap(false);
        });
        return btn;
      }));
    } else {
      stopsTabs.hidden = true;
      stopsTabs.replaceChildren();
    }

    const vehiclesInDirection = activeVehicles.filter(bus => bus.directionId === chosenDirection.id);
    const byStopIndex = new Map();
    for (const bus of vehiclesInDirection) {
      if (!byStopIndex.has(bus.stopIndex)) byStopIndex.set(bus.stopIndex, []);
      byStopIndex.get(bus.stopIndex).push(bus);
    }

    stopsList.replaceChildren();
    chosenDirection.stops.forEach((stop, index) => {
      const busesHere = byStopIndex.get(index) || [];
      const row = document.createElement("li");
      row.className = "route-stop-row";
      if (busesHere.length) row.classList.add("has-bus");
      if (focusedStopId === stop.id) row.classList.add("is-focused");
      row.dataset.stopId = stop.id;

      const main = document.createElement("div");
      main.className = "route-stop-main";

      const stopBtn = document.createElement("button");
      stopBtn.type = "button";
      stopBtn.className = "route-stop-focus";
      stopBtn.append(
        textElement("span", String(index + 1), "route-stop-index"),
        textElement("span", stop.name),
      );
      if (index === 0) stopBtn.append(textElement("span", "Kalkış", "route-stop-terminal"));
      else if (index === chosenDirection.stops.length - 1) {
        stopBtn.append(textElement("span", "Son", "route-stop-terminal"));
      }
      stopBtn.addEventListener("click", () => focusMapPoint(stop.point, stop.id));
      main.append(stopBtn);

      const jumpBtn = textElement("button", "Saatler", "route-stop-jump");
      jumpBtn.type = "button";
      jumpBtn.addEventListener("click", () => {
        window.dispatchEvent(new CustomEvent("canakkale:select-stop", { detail: { stopId: stop.id } }));
      });
      main.append(jumpBtn);
      row.append(main);

      if (busesHere.length) {
        const flags = textElement("div", "", "route-stop-buses");
        for (const bus of busesHere) {
          const text = bus.atStop
            ? `${bus.code} durakta`
            : `${bus.code} yaklaşıyor (${bus.metersToStop} m)`;
          const pill = textElement("button", "", `route-bus-flag${bus.atStop ? " is-at-stop" : ""}`);
          pill.type = "button";
          pill.append(busIconElement(bus.slug, 16), textElement("span", text));
          pill.addEventListener("click", () => focusMapPoint(bus.point, stop.id));
          flags.append(pill);
        }
        row.append(flags);
      }

      stopsList.append(row);
    });
  }

  function drawMap(fitToSelection = false) {
    if (!map) return;
    const Leaflet = globalThis.leaflet;
    networkLayer.clearLayers();
    routeLayer.clearLayers();
    stopLayer.clearLayers();
    busLayer.clearLayers();

    const boundsPoints = [];

    if (!activeRoute) {
      for (const slug of mappedSlugs) {
        const route = routes[slug];
        const color = lineColor(slug);
        const primary = route.directions[0];
        if (!primary?.shape?.length) continue;
        Leaflet.polyline(primary.shape, {
          color: "#17164c", weight: 4, opacity: 0.35, interactive: false,
        }).addTo(networkLayer);
        Leaflet.polyline(primary.shape, {
          color, weight: 2.5, opacity: 0.85,
        }).bindTooltip(route.code, { sticky: true })
          .on("click", () => selectRoute(slug, ""))
          .addTo(networkLayer);
      }
      for (const bus of activeVehicles) boundsPoints.push(bus.point);
    } else {
      const route = routes[activeRoute];
      const color = lineColor(activeRoute);
      const directions = activeDirection
        ? route.directions.filter(dir => dir.id === activeDirection)
        : route.directions;
      const primaryStopDir = effectiveStopDirection(route);

      for (const direction of directions) {
        const emphasized = !primaryStopDir || direction.id === primaryStopDir.id || Boolean(activeDirection);
        const shape = direction.shape?.length >= 2 ? direction.shape : direction.stops.map(stop => stop.point);
        for (const point of shape) boundsPoints.push(point);
        Leaflet.polyline(shape, {
          color: "#17164c",
          weight: emphasized ? 8 : 5,
          opacity: emphasized ? 0.92 : 0.4,
          interactive: false,
        }).addTo(routeLayer);
        Leaflet.polyline(shape, {
          color,
          weight: emphasized ? 5 : 2.5,
          opacity: emphasized ? 1 : 0.55,
          dashArray: emphasized ? null : "6 6",
          interactive: false,
        }).addTo(routeLayer);
      }

      const stopsToDraw = activeDirection
        ? directions
        : (primaryStopDir ? [primaryStopDir] : directions);
      for (const direction of stopsToDraw) {
        const busIndices = new Set(
          activeVehicles.filter(bus => bus.directionId === direction.id).map(bus => bus.stopIndex)
        );
        direction.stops.forEach((stop, index) => {
          if (!stop.point) return;
          const hasBus = busIndices.has(index);
          const isTerminal = index === 0 || index === direction.stops.length - 1;
          const tooltip = document.createElement("span");
          tooltip.textContent = `${index + 1}. ${stop.name}`;
          Leaflet.circleMarker(stop.point, {
            radius: hasBus ? 8.5 : isTerminal ? 7.5 : 5.5,
            weight: hasBus ? 3 : 2,
            color: "#111",
            fillColor: hasBus ? "#ffde59" : isTerminal ? color : "#ffffff",
            fillOpacity: 1,
            bubblingMouseEvents: false,
          }).bindTooltip(tooltip, { direction: "top" })
            .on("click", () => highlightStopInRail(stop.id, stop.point))
            .addTo(stopLayer);
        });
      }
    }

    for (const bus of activeVehicles) {
      const pin = mapBusPinElement(bus.slug, bus.code, bus.estimated);
      const tooltip = document.createElement("span");
      tooltip.textContent = `${bus.code} (${bus.destination}) — ${vehicleHeadline(bus)}`;

      const icon = Leaflet.divIcon({ className: "live-bus-icon route-bus-marker", html: pin, iconSize: null });
      Leaflet.marker(bus.point, { icon })
        .bindTooltip(tooltip, { direction: "top", offset: [0, -14] })
        .on("click", () => {
          if (!activeRoute) selectRoute(bus.slug, bus.directionId, false);
          highlightStopInRail(bus.stopId, bus.point);
        })
        .addTo(busLayer);
    }

    if (focusedStopId && activeRoute) {
      const dir = effectiveStopDirection(routes[activeRoute]);
      const found = dir?.stops.find(stop => stop.id === focusedStopId);
      if (found?.point) focusRing.setLatLng(found.point).addTo(map).bringToFront();
      else focusRing.remove();
    } else {
      focusRing.remove();
    }

    if (fitToSelection) {
      if (boundsPoints.length >= 2) {
        map.fitBounds(boundsPoints, { padding: [26, 26], maxZoom: 16, animate: false });
      } else if (boundsPoints.length === 1) {
        map.setView(boundsPoints[0], 15, { animate: false });
      } else {
        map.setView(DEFAULT_CENTER, 13, { animate: false });
      }
    }
  }

  function highlightStopInRail(stopId, point) {
    focusedStopId = stopId;
    for (const row of stopsList.querySelectorAll(".route-stop-row")) {
      row.classList.toggle("is-focused", row.dataset.stopId === stopId);
    }
    const targetRow = stopsList.querySelector(`[data-stop-id="${CSS.escape(stopId)}"]`);
    targetRow?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    if (map && point) {
      focusRing.setLatLng(point).addTo(map).bringToFront();
    }
  }

  async function focusMapPoint(point, stopId = "", slug = "", directionId = "") {
    if (slug && activeRoute !== slug) {
      activeRoute = slug;
      activeDirection = directionId;
      stopListDirection = directionId;
      preference(SAVED_ROUTE_KEY, slug);
      renderAll(false);
    }
    await mapReady;
    if (!map || !point) return;
    map.setView(point, Math.max(15, map.getZoom()), { animate: false });
    if (stopId) highlightStopInRail(stopId, point);
    mapElement.focus();
  }

  function renderAll(fitToSelection = false) {
    updateSourceControls();
    const allVehicles = currentVehiclesForAllRoutes();
    activeVehicles = computeDisplayedVehicles();
    renderChips(allVehicles);
    renderDirectionButtons();
    renderVehiclesList();
    renderStopRail();
    drawMap(fitToSelection);
  }

  function selectRoute(slug, directionId = "", fit = true) {
    activeRoute = slug && routes[slug] ? slug : "";
    activeDirection = directionId;
    stopListDirection = directionId;
    focusedStopId = "";
    preference(SAVED_ROUTE_KEY, activeRoute || null);
    renderAll(fit);
    if (sourceMode === "live" && endpoint) fetchLivePositions();
  }

  function setSourceMode(nextMode) {
    if (nextMode !== "live" && nextMode !== "schedule") return;
    sourceMode = nextMode;
    renderAll(false);
    if (sourceMode === "live" && endpoint) fetchLivePositions();
  }

  async function fetchLivePositions() {
    if (!endpoint || sourceMode !== "live" || request || document.hidden || !mappedSlugs.length) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    request = controller;
    if (!liveCache.stamp) renderVehiclesList();

    try {
      const url = new URL(endpoint, location.href);
      url.searchParams.set("routes", mappedSlugs.join(","));
      const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      const stamp = new Date(data.updatedAt).getTime();
      if (!Number.isFinite(stamp) || Date.now() - stamp > 90000) throw new Error("Eski veri");
      if (request !== controller) return;
      liveCache = {
        vehicles: data.vehicles || {},
        unavailable: data.unavailable || [],
        stamp,
        failed: false,
      };
    } catch {
      if (request !== controller) return;
      liveCache = { vehicles: {}, unavailable: [], stamp: null, failed: true };
    } finally {
      clearTimeout(timeout);
      if (request === controller) request = null;
      renderAll(false);
    }
  }

  async function initializeRouteMap() {
    try {
      await import("../vendor/leaflet/leaflet.js");
      const Leaflet = globalThis.leaflet;
      map = Leaflet.map(mapElement, {
        minZoom: 11, maxZoom: 19, preferCanvas: true, scrollWheelZoom: false, zoomControl: false,
      });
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

      networkLayer = Leaflet.layerGroup().addTo(map);
      routeLayer = Leaflet.layerGroup().addTo(map);
      stopLayer = Leaflet.layerGroup().addTo(map);
      busLayer = Leaflet.layerGroup().addTo(map);
      focusRing = Leaflet.circleMarker(DEFAULT_CENTER, {
        radius: 13, weight: 3, color: "#202d8e", fill: false, interactive: false,
      });

      map.setView(DEFAULT_CENTER, 13);
      drawMap(true);
    } catch {
      vehiclesStatus.textContent = "Harita açılamadı.";
    }
  }

  async function initialize() {
    try {
      const data = await loadTransitData();
      routes = data.routes;
      mappedSlugs = Object.keys(routes)
        .filter(slug => routes[slug].directions?.length > 0)
        .sort((a, b) => routes[a].code.localeCompare(routes[b].code, "tr", { numeric: true }));
      if (!mappedSlugs.length) throw new Error("Hat yok");

      const queryRoute = new URLSearchParams(location.search).get("hat");
      const saved = queryRoute && routes[queryRoute]?.directions?.length
        ? queryRoute
        : preference(SAVED_ROUTE_KEY);
      if (saved && routes[saved]?.directions?.length) activeRoute = saved;

      for (const button of sourceButtons) {
        button.addEventListener("click", () => setSourceMode(button.dataset.routeSource));
      }
      refreshButton.addEventListener("click", () => {
        request?.abort();
        request = null;
        fetchLivePositions();
      });

      mapReady = initializeRouteMap();
      renderAll(true);
      if (sourceMode === "live" && endpoint) fetchLivePositions();

      setInterval(() => {
        if (!document.hidden && !panel.hidden) {
          if (sourceMode === "live" && endpoint) fetchLivePositions();
          else renderAll(false);
        }
      }, 25000);

      document.addEventListener("visibilitychange", () => {
        if (!document.hidden && !panel.hidden) {
          if (sourceMode === "live" && endpoint) fetchLivePositions();
          else renderAll(false);
        }
      });
    } catch {
      vehiclesStatus.textContent = "Hat verileri yüklenemedi.";
    }
  }

  let initPromise;
  function ensureInitialized() {
    initPromise ??= initialize();
    return initPromise;
  }

  window.addEventListener("canakkale:select-route", async event => {
    globalThis.activateTransitTab?.("hat-haritasi");
    await ensureInitialized();
    await mapReady;
    requestAnimationFrame(() => {
      map?.invalidateSize();
      const slug = event.detail?.slug || "";
      const directionId = event.detail?.directionId || "";
      if (!slug || routes[slug]?.directions?.length) {
        selectRoute(slug, directionId, true);
      }
    });
  });

  window.addEventListener("canakkale:tab-shown", event => {
    if (event.detail?.tab === "hat-haritasi") {
      ensureInitialized().then(async () => {
        await mapReady;
        requestAnimationFrame(() => {
          map?.invalidateSize();
          drawMap(true);
        });
        if (sourceMode === "live" && endpoint) fetchLivePositions();
      });
    }
  });

  if (!panel.hidden) {
    ensureInitialized();
  }
}
