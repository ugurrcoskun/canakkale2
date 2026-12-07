import {
  approachingVehicles, istanbulClock, loadTransitData, searchKey, timeLabel,
} from "./durak-sefer-hesabi.mjs";
import { distanceMeters } from "./durak-yolculuk.mjs";
import { busIconElement, lineColor, mapBusPinElement } from "./otobus-hat-renkleri.mjs";
import {
  compareRouteOptionsByTime, describeMapPoint, groupSearchablePlaces, planTransitRoutes, QUICK_PLACES,
} from "./rota-planlayici.mjs";

const DEFAULT_CENTER = [40.1467, 26.4104];
const HOME_STOP_KEY = "canakkale-ev-duragi";
const RECENTS_KEY = "canakkale-son-rotalar";

const root = document.getElementById("rota");

if (root) {
  const stopPanel = document.getElementById("durak-seferleri");
  const localServer = ["127.0.0.1", "localhost"].includes(location.hostname) && location.port === "8767";
  const endpoint = root.dataset.liveEndpoint
    || stopPanel?.dataset.liveEndpoint
    || (localServer ? "/api/canli-otobus" : "");

  const rowOrigin = document.getElementById("row-origin");
  const rowDest = document.getElementById("row-dest");
  const inputOrigin = document.getElementById("input-origin");
  const inputDest = document.getElementById("input-dest");
  const clearOrigin = document.getElementById("clear-origin");
  const clearDest = document.getElementById("clear-dest");
  const swapButton = document.getElementById("swap-points");
  const suggestionsList = document.getElementById("search-suggestions");
  const quickChips = document.getElementById("quick-chips");
  const locationButton = document.getElementById("btn-my-location");
  const homeButton = document.getElementById("btn-my-home");
  const locationFeedback = document.getElementById("location-feedback");
  const recentBox = document.getElementById("recent-box");
  const recentList = document.getElementById("recent-list");
  const clearRecentsButton = document.getElementById("clear-recents");
  const routesStatus = document.getElementById("routes-status");
  const walkNotice = document.getElementById("walk-notice");
  const routeOptionsList = document.getElementById("route-options");
  const pickButtons = root.querySelectorAll("[data-pick-slot]");
  const mapElement = document.getElementById("planner-map");
  const mapCrosshair = document.getElementById("map-crosshair");
  const mapConfirmButton = document.getElementById("map-confirm-center");

  let routes = {};
  let stops = new Map();
  let searchablePlaces = [];
  let activeSlot = "origin";
  let mapPickMode = true;
  let points = { origin: null, dest: null };
  let currentPlan = null;
  let selectedOptionIndex = 0;
  let liveVehicles = {};
  let liveRequest = null;

  let map;
  let mapReady;
  let allStopsLayer;
  let journeyLineLayer;
  let journeyStopLayer;
  let abMarkerLayer;
  let liveBusLayer;

  function textElement(tag, content, className = "") {
    const element = document.createElement(tag);
    if (className) element.className = className;
    element.textContent = content;
    return element;
  }

  function setStatus(text = "") {
    routesStatus.textContent = text;
    routesStatus.hidden = !text;
  }

  function readStorageJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function writeStorageJson(key, value) {
    try {
      if (value == null) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Storage may be disabled.
    }
  }

  function distanceText(meters) {
    if (meters < 1000) return `${Math.max(10, Math.round(meters / 10) * 10)} m`;
    return `${(meters / 1000).toLocaleString("tr-TR", { maximumFractionDigits: 1 })} km`;
  }

  function setActiveSlot(slot, enableMapPick = false) {
    activeSlot = slot === "dest" ? "dest" : "origin";
    if (enableMapPick || !points.origin || !points.dest) {
      mapPickMode = true;
    }
    rowOrigin.classList.toggle("is-active", activeSlot === "origin");
    rowDest.classList.toggle("is-active", activeSlot === "dest");

    for (const btn of pickButtons) {
      btn.setAttribute("aria-pressed", String(mapPickMode && btn.dataset.pickSlot === activeSlot));
    }
    mapCrosshair.hidden = !mapPickMode;
    mapConfirmButton.hidden = !mapPickMode;
    mapConfirmButton.textContent = activeSlot === "origin"
      ? "Ortayı Başlangıç (A) seç"
      : "Ortayı Varış (B) seç";
    updateAllStopsVisibility();
  }

  function syncInputs() {
    if (points.origin) inputOrigin.value = points.origin.label;
    if (points.dest) inputDest.value = points.dest.label;
    clearOrigin.hidden = !points.origin && !inputOrigin.value;
    clearDest.hidden = !points.dest && !inputDest.value;
  }

  function assignPoint(slot, place, panMap = true) {
    points[slot] = { label: place.label, point: [...place.point] };
    suggestionsList.hidden = true;
    suggestionsList.replaceChildren();
    locationFeedback.hidden = true;
    syncInputs();

    if (slot === "origin" && !points.dest) {
      setActiveSlot("dest", true);
    } else if (slot === "dest" && !points.origin) {
      setActiveSlot("origin", true);
    } else if (points.origin && points.dest) {
      mapPickMode = false;
      setActiveSlot(slot, false);
    }

    if (panMap && map && (!points.origin || !points.dest)) {
      map.setView(place.point, Math.max(15, map.getZoom()), { animate: false });
    }
    recomputeRoutes(true);
  }

  function saveRecentSearch(origin, dest) {
    if (!origin || !dest) return;
    const list = readStorageJson(RECENTS_KEY, []);
    const pairKey = `${searchKey(origin.label)}=>${searchKey(dest.label)}`;
    const filtered = list.filter(item =>
      `${searchKey(item.origin.label)}=>${searchKey(item.dest.label)}` !== pairKey
    );
    filtered.unshift({ origin, dest });
    writeStorageJson(RECENTS_KEY, filtered.slice(0, 4));
  }

  function renderRecents() {
    const list = readStorageJson(RECENTS_KEY, []);
    if (!list.length || (points.origin && points.dest)) {
      recentBox.hidden = true;
      recentList.replaceChildren();
      return;
    }
    recentBox.hidden = false;
    recentList.replaceChildren(...list.map(entry => {
      const li = document.createElement("li");
      const btn = textElement("button", `${entry.origin.label} → ${entry.dest.label}`, "recent-item-btn");
      btn.type = "button";
      btn.addEventListener("click", () => {
        points.origin = entry.origin;
        points.dest = entry.dest;
        mapPickMode = false;
        syncInputs();
        setActiveSlot("dest", false);
        recomputeRoutes(false);
      });
      li.append(btn);
      return li;
    }));
  }

  function renderSuggestions(query, slot) {
    const clean = searchKey(query).trim();
    if (!clean) {
      suggestionsList.hidden = true;
      suggestionsList.replaceChildren();
      return;
    }
    const terms = clean.split(/\s+/);
    const presetMatches = QUICK_PLACES
      .filter(place => terms.every(term => searchKey(`${place.label} ${place.hint}`).includes(term)))
      .map(place => ({ label: place.label, sublabel: place.hint, point: place.point }));

    const stopMatches = searchablePlaces
      .filter(cluster => terms.every(term => cluster.searchText.includes(term)))
      .slice(0, 6);

    const combined = [...presetMatches, ...stopMatches].slice(0, 6);
    if (!combined.length) {
      suggestionsList.hidden = true;
      suggestionsList.replaceChildren();
      return;
    }

    suggestionsList.hidden = false;
    suggestionsList.replaceChildren(...combined.map(item => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "suggestion-btn";
      btn.append(textElement("span", item.label));
      if (item.sublabel) btn.append(textElement("span", item.sublabel, "suggestion-sub"));
      btn.addEventListener("click", () => assignPoint(slot, item));
      li.append(btn);
      return li;
    }));
  }

  function liveApproachingForLeg(leg) {
    const stop = stops.get(leg.boardStop.id);
    if (!stop || !liveVehicles[leg.slug]?.length) return null;
    const allowed = new Map([[leg.slug, new Set([leg.directionId])]]);
    return approachingVehicles(routes, stop, leg.slug, liveVehicles, istanbulClock(), allowed)[0] || null;
  }

  function liveWaitForOption(option) {
    const liveBus = liveApproachingForLeg(option.legs[0]);
    if (!liveBus) return null;
    return liveBus.minutes != null ? liveBus.minutes : liveBus.remainingStops * 2;
  }

  function sortCurrentOptionsByTime(preserveSelectedId = "") {
    if (!currentPlan?.options?.length) return;
    currentPlan.options.sort((a, b) =>
      compareRouteOptionsByTime(a, b, liveWaitForOption(a), liveWaitForOption(b))
    );
    if (preserveSelectedId) {
      const found = currentPlan.options.findIndex(opt => opt.id === preserveSelectedId);
      selectedOptionIndex = found >= 0 ? found : 0;
    } else {
      selectedOptionIndex = 0;
    }
  }

  function primaryWaitBadgeText(leg, liveBus) {
    if (liveBus) {
      if (liveBus.remainingStops === 0 || liveBus.minutes === 0) return "Canlı · Şimdi";
      if (liveBus.minutes != null) return `Canlı · ≈ ${liveBus.minutes} dk`;
      return `Canlı · ${liveBus.remainingStops} durak`;
    }
    if (!leg.activeToday) return "Sefer yok";
    const next = leg.nextDeparture || leg.departures[0];
    if (next) {
      if (next.remaining === 0) return "Şimdi";
      if (next.arrival >= 1440 || next.remaining >= 180) {
        return `${next.arrival >= 1440 ? "Yarın " : ""}${timeLabel(next.arrival)}`;
      }
      return `${next.remaining} dk sonra`;
    }
    if (leg.terminalDeparture) {
      const t = leg.terminalDeparture;
      return `${t.minute >= 1440 ? "Yarın " : ""}${timeLabel(t.minute)}`;
    }
    return `≈ ${leg.rideMinutes} dk`;
  }

  function departureSummaryText(leg) {
    if (!leg.activeToday) return "Bugün sefer yok";
    const next = leg.nextDeparture || leg.departures[0];
    if (next) {
      const dayPrefix = next.arrival >= 1440 ? "Yarın " : "";
      const wait = next.remaining === 0 ? "Şimdi" : `${next.remaining} dk sonra`;
      return `${wait} (${dayPrefix}${timeLabel(next.arrival)})`;
    }
    if (leg.terminalDeparture) {
      const t = leg.terminalDeparture;
      const dayPrefix = t.minute >= 1440 ? "yarın " : "";
      return `Kalkış: ${dayPrefix}${timeLabel(t.minute)}`;
    }
    return "";
  }

  function buildJourneyDetails(option) {
    const wrap = document.createElement("div");
    wrap.className = "journey-steps";

    const firstBoard = option.legs[0].boardStop;
    if (option.originWalkMeters > 25) {
      const walk1 = document.createElement("div");
      walk1.className = "journey-step";
      walk1.append(
        textElement("div", `${firstBoard.name} durağına yürü (${distanceText(option.originWalkMeters)})`, "journey-step-head"),
      );
      wrap.append(walk1);
    }

    option.legs.forEach((leg, index) => {
      if (index > 0) {
        const prevAlight = option.legs[index - 1].alightStop;
        const transfer = document.createElement("div");
        transfer.className = "journey-step";
        const transferTitle = option.transferWalkMeters <= 25
          ? `Aktarma: ${leg.boardStop.name}`
          : `Aktarma: ${prevAlight.name} → ${leg.boardStop.name} (${distanceText(option.transferWalkMeters)})`;
        transfer.append(textElement("div", transferTitle, "journey-step-head"));
        wrap.append(transfer);
      }

      const step = document.createElement("div");
      step.className = "journey-step";

      const head = document.createElement("div");
      head.className = "journey-step-head";
      const badge = textElement("span", leg.code, "stop-line-badge");
      badge.style.setProperty("--line-color", lineColor(leg.slug));
      head.append(
        busIconElement(leg.slug, 18),
        badge,
        textElement("span", `${leg.boardStop.name} → ${leg.alightStop.name}`),
      );
      step.append(head);

      const liveBus = liveApproachingForLeg(leg);
      const timing = liveBus
        ? (liveBus.remainingStops === 0 ? "Canlı araç durakta" : `Canlı araç ${liveBus.remainingStops} durak uzakta`)
        : departureSummaryText(leg);
      const subParts = [`${leg.stopCount} durak · ≈ ${leg.rideMinutes} dk`];
      if (timing) subParts.push(timing);
      step.append(textElement("div", subParts.join(" · "), "journey-sub"));

      if (leg.intermediateStops.length) {
        const details = document.createElement("details");
        details.className = "journey-mid-stops";
        details.append(textElement("summary", `${leg.intermediateStops.length} ara durak`));
        const ol = document.createElement("ol");
        for (const midStop of leg.intermediateStops) {
          ol.append(textElement("li", midStop.name));
        }
        details.append(ol);
        step.append(details);
      }

      const links = document.createElement("div");
      links.className = "journey-links";
      const stopBtn = textElement("button", "Durak saatleri →");
      stopBtn.type = "button";
      stopBtn.addEventListener("click", () => {
        window.dispatchEvent(new CustomEvent("canakkale:select-stop", { detail: { stopId: leg.boardStop.id } }));
      });
      const mapBtn = textElement("button", `${leg.code} haritası →`);
      mapBtn.type = "button";
      mapBtn.addEventListener("click", () => {
        window.dispatchEvent(new CustomEvent("canakkale:select-route", {
          detail: { slug: leg.slug, directionId: leg.directionId },
        }));
      });
      links.append(stopBtn, mapBtn);
      step.append(links);

      wrap.append(step);
    });

    const lastAlight = option.legs.at(-1).alightStop;
    if (option.destWalkMeters > 25) {
      const walkEnd = document.createElement("div");
      walkEnd.className = "journey-step";
      walkEnd.append(
        textElement("div", `${lastAlight.name} → ${points.dest.label} yürü (${distanceText(option.destWalkMeters)})`, "journey-step-head"),
      );
      wrap.append(walkEnd);
    }

    return wrap;
  }

  function renderRouteOptions() {
    routeOptionsList.replaceChildren();
    walkNotice.hidden = true;

    if (!points.origin || !points.dest) {
      setStatus("");
      renderRecents();
      drawMap(false);
      return;
    }

    renderRecents();

    if (distanceMeters(points.origin.point, points.dest.point) < 60) {
      setStatus("Başlangıç ve varış aynı noktada.");
      drawMap(true);
      return;
    }

    if (currentPlan?.walkOnly) {
      walkNotice.hidden = false;
      walkNotice.textContent = `Yürüyerek ≈ ${distanceText(currentPlan.walkOnly.meters)} (${Math.max(1, currentPlan.walkOnly.minutes)} dk)`;
    }

    const options = currentPlan?.options || [];
    if (!options.length) {
      setStatus("Uygun otobüs bağlantısı bulunamadı.");
      drawMap(true);
      return;
    }

    setStatus("");

    options.forEach((option, index) => {
      const selected = index === selectedOptionIndex;
      const card = document.createElement("li");
      card.className = `route-option-card${selected ? " is-selected" : ""}`;

      const button = document.createElement("button");
      button.type = "button";
      button.className = "route-option-select";
      button.setAttribute("aria-expanded", String(selected));

      const top = document.createElement("div");
      top.className = "route-option-top";
      option.legs.forEach((leg, legIndex) => {
        if (legIndex > 0) top.append(textElement("span", "→", "transfer-arrow"));
        top.append(busIconElement(leg.slug, 18));
        const badge = textElement("span", leg.code, "stop-line-badge");
        badge.style.setProperty("--line-color", lineColor(leg.slug));
        top.append(badge);
      });

      const firstLeg = option.legs[0];
      const liveBus = liveApproachingForLeg(firstLeg);
      const kindTag = textElement(
        "span",
        option.type === "direct" ? "Direkt" : "1 Aktarma",
        `route-kind-tag ${option.type === "direct" ? "is-direct" : "is-transfer"}`,
      );
      const waitBadgeClass = liveBus ? "route-total-time live-pill" : "route-total-time";
      top.append(kindTag, textElement("span", primaryWaitBadgeText(firstLeg, liveBus), waitBadgeClass));
      button.append(top);

      const stopSummary = option.type === "direct"
        ? `${firstLeg.boardStop.name} → ${firstLeg.alightStop.name}`
        : `${firstLeg.boardStop.name} → ${firstLeg.alightStop.name} → ${option.legs[1].alightStop.name}`;
      button.append(textElement("div", stopSummary, "route-option-stops"));

      const meta = document.createElement("div");
      meta.className = "route-option-meta";
      const totalStops = option.legs.reduce((sum, leg) => sum + leg.stopCount, 0);
      const next = firstLeg.nextDeparture || firstLeg.departures[0];
      if (next && next.remaining < 180 && next.arrival < 1440) {
        meta.append(textElement("span", `Durak saati ${timeLabel(next.arrival)}`));
      }
      meta.append(
        textElement("span", `Yolculuk ≈ ${option.totalMinutes} dk`),
        textElement("span", `${totalStops} durak`),
        textElement("span", `${distanceText(option.totalWalkMeters)} yürüme`),
      );
      button.append(meta);

      button.addEventListener("click", () => {
        selectedOptionIndex = index;
        mapPickMode = false;
        setActiveSlot(activeSlot, false);
        renderRouteOptions();
        drawMap(true);
      });

      card.append(button);
      if (selected) {
        card.append(buildJourneyDetails(option));
      }
      routeOptionsList.append(card);
    });
  }

  function recomputeRoutes(recordRecent = false) {
    if (!points.origin || !points.dest) {
      currentPlan = null;
      selectedOptionIndex = 0;
      renderRouteOptions();
      return;
    }

    currentPlan = planTransitRoutes(routes, stops, points.origin.point, points.dest.point, istanbulClock());
    sortCurrentOptionsByTime();
    if (recordRecent && currentPlan.options.length) {
      saveRecentSearch(points.origin, points.dest);
    }
    renderRouteOptions();
    drawMap(true);
    refreshLiveForOptions();
  }

  async function refreshLiveForOptions() {
    if (!endpoint || !currentPlan?.options.length || document.hidden) return;
    const wanted = [...new Set(currentPlan.options.flatMap(opt => opt.legs.map(leg => leg.slug)))].slice(0, 15);
    if (!wanted.length) return;

    liveRequest?.abort();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    liveRequest = controller;

    try {
      const url = new URL(endpoint, location.href);
      url.searchParams.set("routes", wanted.join(","));
      const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      const stamp = new Date(data.updatedAt).getTime();
      if (!Number.isFinite(stamp) || Date.now() - stamp > 90000) throw new Error("Eski veri");
      if (liveRequest !== controller) return;
      const keepId = selectedOptionIndex > 0 ? currentPlan.options[selectedOptionIndex]?.id : "";
      liveVehicles = data.vehicles || {};
      sortCurrentOptionsByTime(keepId);
      renderRouteOptions();
      drawMap(false);
    } catch {
      if (liveRequest !== controller) return;
      liveVehicles = {};
    } finally {
      clearTimeout(timeout);
      if (liveRequest === controller) liveRequest = null;
    }
  }

  function makeEndpointMarker(Leaflet, letter, point, labelText) {
    const badge = document.createElement("span");
    badge.className = `ab-map-badge ${letter === "A" ? "is-a" : "is-b"}`;
    badge.textContent = letter;
    const tooltip = document.createElement("span");
    tooltip.textContent = `${letter}: ${labelText}`;
    const icon = Leaflet.divIcon({ className: "ab-map-marker", html: badge, iconSize: null });
    return Leaflet.marker(point, { icon, interactive: false }).bindTooltip(tooltip, { direction: "top" });
  }

  function updateAllStopsVisibility() {
    if (!map || !allStopsLayer) return;
    if (mapPickMode || !currentPlan?.options.length) {
      if (!map.hasLayer(allStopsLayer)) allStopsLayer.addTo(map);
    } else if (map.hasLayer(allStopsLayer)) {
      allStopsLayer.remove();
    }
  }

  function drawMap(fitBounds = false) {
    if (!map) return;
    const Leaflet = globalThis.leaflet;
    journeyLineLayer.clearLayers();
    journeyStopLayer.clearLayers();
    abMarkerLayer.clearLayers();
    liveBusLayer.clearLayers();
    updateAllStopsVisibility();

    const bounds = [];

    if (points.origin) {
      makeEndpointMarker(Leaflet, "A", points.origin.point, points.origin.label).addTo(abMarkerLayer);
      bounds.push(points.origin.point);
    }
    if (points.dest) {
      makeEndpointMarker(Leaflet, "B", points.dest.point, points.dest.label).addTo(abMarkerLayer);
      bounds.push(points.dest.point);
    }

    const selectedOption = currentPlan?.options?.[selectedOptionIndex];
    if (points.origin && points.dest && selectedOption) {
      const firstBoard = selectedOption.legs[0].boardStop;
      const lastAlight = selectedOption.legs.at(-1).alightStop;

      if (firstBoard.point) {
        Leaflet.polyline([points.origin.point, firstBoard.point], {
          color: "#111", weight: 3.5, dashArray: "6 7", opacity: 0.8, interactive: false,
        }).addTo(journeyLineLayer);
      }

      selectedOption.legs.forEach((leg, legIndex) => {
        const color = lineColor(leg.slug);
        if (legIndex > 0) {
          const prevAlight = selectedOption.legs[legIndex - 1].alightStop;
          if (prevAlight.point && leg.boardStop.point) {
            Leaflet.polyline([prevAlight.point, leg.boardStop.point], {
              color: "#111", weight: 3.5, dashArray: "5 6", opacity: 0.85, interactive: false,
            }).addTo(journeyLineLayer);
          }
        }

        if (leg.shape.length >= 2) {
          for (const pt of leg.shape) bounds.push(pt);
          Leaflet.polyline(leg.shape, {
            color: "#17164c", weight: 8, opacity: 0.92, interactive: false,
          }).addTo(journeyLineLayer);
          Leaflet.polyline(leg.shape, {
            color, weight: 5, opacity: 1, interactive: false,
          }).addTo(journeyLineLayer);
        }

        for (const midStop of leg.intermediateStops) {
          if (!midStop.point) continue;
          const tip = document.createElement("span");
          tip.textContent = midStop.name;
          Leaflet.circleMarker(midStop.point, {
            radius: 4.5, weight: 1.8, color: "#111", fillColor: "#fff", fillOpacity: 1,
          }).bindTooltip(tip, { direction: "top" }).addTo(journeyStopLayer);
        }

        for (const [keyStop, highlight] of [
          [leg.boardStop, legIndex > 0 ? "#ffde59" : "#7be09b"],
          [leg.alightStop, legIndex < selectedOption.legs.length - 1 ? "#ffde59" : "#ff9494"],
        ]) {
          if (!keyStop.point) continue;
          const tip = document.createElement("span");
          tip.textContent = `${keyStop.name} (${leg.code})`;
          Leaflet.circleMarker(keyStop.point, {
            radius: 7.5, weight: 2.5, color: "#111", fillColor: highlight, fillOpacity: 1,
          }).bindTooltip(tip, { direction: "top" }).addTo(journeyStopLayer);
        }

        const liveBus = liveApproachingForLeg(leg);
        if (liveBus?.point) {
          const pin = mapBusPinElement(leg.slug, leg.code, false);
          const icon = Leaflet.divIcon({ className: "live-bus-icon", html: pin, iconSize: null });
          Leaflet.marker(liveBus.point, { icon, interactive: false }).addTo(liveBusLayer);
          bounds.push(liveBus.point);
        }
      });

      if (lastAlight.point) {
        Leaflet.polyline([lastAlight.point, points.dest.point], {
          color: "#111", weight: 3.5, dashArray: "6 7", opacity: 0.8, interactive: false,
        }).addTo(journeyLineLayer);
      }
    }

    if (fitBounds && bounds.length >= 2) {
      map.fitBounds(bounds, { padding: [28, 28], maxZoom: 16, animate: false });
    } else if (fitBounds && bounds.length === 1) {
      map.setView(bounds[0], 15, { animate: false });
    }
  }

  async function initializeMap() {
    try {
      await import("../vendor/leaflet/leaflet.js");
      const Leaflet = globalThis.leaflet;
      map = Leaflet.map(mapElement, {
        minZoom: 11, maxZoom: 19, preferCanvas: true, scrollWheelZoom: false, zoomControl: false,
      });
      Leaflet.control.zoom({ zoomInTitle: "Yakınlaştır", zoomOutTitle: "Uzaklaştır" }).addTo(map);
      Leaflet.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      }).addTo(map);

      allStopsLayer = Leaflet.layerGroup().addTo(map);
      journeyLineLayer = Leaflet.layerGroup().addTo(map);
      journeyStopLayer = Leaflet.layerGroup().addTo(map);
      abMarkerLayer = Leaflet.layerGroup().addTo(map);
      liveBusLayer = Leaflet.layerGroup().addTo(map);

      for (const cluster of searchablePlaces) {
        const tip = document.createElement("span");
        tip.textContent = cluster.label;
        Leaflet.circleMarker(cluster.point, {
          radius: 5, weight: 1.6, color: "#17164c", fillColor: "#8d9cf4", fillOpacity: 0.9, bubblingMouseEvents: false,
        }).bindTooltip(tip, { direction: "top" })
          .on("click", () => {
            const targetSlot = mapPickMode ? activeSlot : "dest";
            assignPoint(targetSlot, { label: cluster.label, point: cluster.point });
          })
          .addTo(allStopsLayer);
      }

      map.setView(DEFAULT_CENTER, 14);
      drawMap(true);
    } catch {
      mapConfirmButton.hidden = true;
      mapCrosshair.hidden = true;
    }
  }

  function refreshHomeChip() {
    let savedHomeId = "";
    try { savedHomeId = localStorage.getItem(HOME_STOP_KEY) || ""; } catch { /* ignore */ }
    const homeStop = stops.get(savedHomeId);
    if (homeStop?.point) {
      homeButton.hidden = false;
      homeButton.textContent = `Ev · ${homeStop.name}`;
      homeButton.onclick = () => assignPoint(activeSlot, { label: homeStop.name, point: homeStop.point });
    } else {
      homeButton.hidden = true;
    }
  }

  function setupQuickChips() {
    refreshHomeChip();
    const shortLabels = new Map([
      ["Terzioğlu Kampüs", "Kampüs"],
      ["17 Burda AVM", "17 Burda"],
      ["Devlet Hastanesi", "Hastane"],
      ["Anafartalar Kampüsü", "Anafartalar"],
    ]);
    for (const preset of QUICK_PLACES) {
      const btn = textElement("button", shortLabels.get(preset.label) || preset.label, "chip-btn");
      btn.type = "button";
      btn.addEventListener("click", () => assignPoint(activeSlot, preset));
      quickChips.append(btn);
    }
  }

  function setupEvents() {
    inputOrigin.addEventListener("focus", () => {
      setActiveSlot("origin");
      if (inputOrigin.value && (!points.origin || inputOrigin.value !== points.origin.label)) {
        renderSuggestions(inputOrigin.value, "origin");
      }
    });

    inputDest.addEventListener("focus", () => {
      setActiveSlot("dest");
      if (inputDest.value && (!points.dest || inputDest.value !== points.dest.label)) {
        renderSuggestions(inputDest.value, "dest");
      }
    });

    inputOrigin.addEventListener("input", () => {
      setActiveSlot("origin");
      points.origin = null;
      clearOrigin.hidden = !inputOrigin.value;
      renderSuggestions(inputOrigin.value, "origin");
    });

    inputDest.addEventListener("input", () => {
      setActiveSlot("dest");
      points.dest = null;
      clearDest.hidden = !inputDest.value;
      renderSuggestions(inputDest.value, "dest");
    });

    clearOrigin.addEventListener("click", () => {
      points.origin = null;
      inputOrigin.value = "";
      clearOrigin.hidden = true;
      suggestionsList.hidden = true;
      setActiveSlot("origin", true);
      recomputeRoutes(false);
      inputOrigin.focus();
    });

    clearDest.addEventListener("click", () => {
      points.dest = null;
      inputDest.value = "";
      clearDest.hidden = true;
      suggestionsList.hidden = true;
      setActiveSlot("dest", true);
      recomputeRoutes(false);
      inputDest.focus();
    });

    swapButton.addEventListener("click", () => {
      const temp = points.origin;
      points.origin = points.dest;
      points.dest = temp;
      const tempText = inputOrigin.value;
      inputOrigin.value = inputDest.value;
      inputDest.value = tempText;
      syncInputs();
      recomputeRoutes(true);
    });

    locationButton.addEventListener("click", () => {
      if (!navigator.geolocation) {
        locationFeedback.textContent = "Konum desteklenmiyor.";
        locationFeedback.hidden = false;
        return;
      }
      const targetSlot = activeSlot;
      locationButton.disabled = true;
      locationButton.textContent = "Aranıyor…";
      locationFeedback.hidden = true;

      navigator.geolocation.getCurrentPosition(pos => {
        locationButton.disabled = false;
        locationButton.textContent = "Konumum";
        const coords = [pos.coords.latitude, pos.coords.longitude];
        const described = describeMapPoint(stops, coords);
        const label = described.nearStop && described.distance <= 900
          ? described.nearStop.name
          : "Konumum";
        assignPoint(targetSlot, { label, point: coords });
      }, () => {
        locationButton.disabled = false;
        locationButton.textContent = "Konumum";
        locationFeedback.textContent = "Konum alınamadı.";
        locationFeedback.hidden = false;
      }, { timeout: 10000, maximumAge: 30000 });
    });

    for (const btn of pickButtons) {
      btn.addEventListener("click", () => {
        mapPickMode = true;
        setActiveSlot(btn.dataset.pickSlot, true);
      });
    }

    mapConfirmButton.addEventListener("click", () => {
      if (!map) return;
      const center = map.getCenter();
      const coords = [center.lat, center.lng];
      const described = describeMapPoint(stops, coords);
      assignPoint(activeSlot, { label: described.label, point: coords }, false);
    });

    clearRecentsButton.addEventListener("click", () => {
      writeStorageJson(RECENTS_KEY, null);
      renderRecents();
    });

    setInterval(() => {
      if (!document.hidden && !root.hidden && points.origin && points.dest) {
        refreshLiveForOptions();
      }
    }, 25000);
  }

  async function initialize() {
    try {
      const data = await loadTransitData();
      routes = data.routes;
      stops = data.stops;
      searchablePlaces = groupSearchablePlaces(stops);

      setupQuickChips();
      setupEvents();
      setActiveSlot("origin", true);
      renderRecents();
      mapReady = initializeMap();
      await mapReady;
    } catch {
      setStatus("Veriler yüklenemedi.");
    }
  }

  let initPromise;
  function ensureInitialized() {
    initPromise ??= initialize();
    return initPromise;
  }

  window.addEventListener("canakkale:tab-shown", event => {
    if (event.detail?.tab === "rota") {
      ensureInitialized().then(async () => {
        refreshHomeChip();
        await mapReady;
        requestAnimationFrame(() => {
          map?.invalidateSize();
          drawMap(Boolean(points.origin && points.dest));
        });
      });
    }
  });

  if (!root.hidden) {
    ensureInitialized();
  }
}
