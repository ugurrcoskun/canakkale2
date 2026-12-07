import { istanbulClock, nextDepartures, searchKey } from "./durak-sefer-hesabi.mjs";
import { distanceMeters, nearestStops } from "./durak-yolculuk.mjs";

const WALK_METERS_PER_MIN = 75;
const BUS_METERS_PER_MIN = 330;
const TRANSFER_PENALTY_MIN = 16;

export const QUICK_PLACES = [
  { id: "preset:kampus", label: "Terzioğlu Kampüs", hint: "Mühendislik · ÖSEM", point: [40.1129, 26.4214] },
  { id: "preset:iskele", label: "İskele", hint: "Feribot · Meydan", point: [40.1502, 26.4030] },
  { id: "preset:17burda", label: "17 Burda AVM", hint: "Barbaros", point: [40.1236, 26.4101] },
  { id: "preset:cumapazari", label: "Cuma Pazarı", hint: "Atatürk Cad.", point: [40.1444, 26.4075] },
  { id: "preset:otogar", label: "Otogar", hint: "Şehirlerarası Terminal", point: [40.1501, 26.4575] },
  { id: "preset:hastane", label: "Devlet Hastanesi", hint: "Kepez · Mehmet Akif Ersoy", point: [40.0979, 26.4168] },
  { id: "preset:anafartalar", label: "Anafartalar Kampüsü", hint: "Eğitim Fakültesi", point: [40.1551, 26.4117] },
];

export function walkMinutes(meters) {
  if (meters <= 40) return 0;
  return Math.max(1, Math.ceil(meters / WALK_METERS_PER_MIN));
}

function polylineMeters(points) {
  let sum = 0;
  for (let index = 1; index < points.length; index += 1) {
    sum += distanceMeters(points[index - 1], points[index]);
  }
  return sum;
}

export function sliceDirectionShape(direction, startIndex, endIndex) {
  const subsetStops = direction.stops.slice(startIndex, endIndex + 1);
  const stopPoints = subsetStops.map(stop => stop.point).filter(Boolean);
  const shape = direction.shape;
  if (!Array.isArray(shape) || shape.length < 2 || stopPoints.length < 2) {
    return stopPoints;
  }

  // Match each stop from startIndex..endIndex monotonically onto shape vertices.
  let cursor = 0;
  const matchedIndices = [];
  for (const stop of subsetStops) {
    if (!stop.point) continue;
    let bestIndex = cursor;
    let bestDist = Infinity;
    for (let index = cursor; index < shape.length; index += 1) {
      const gap = distanceMeters(stop.point, shape[index]);
      if (gap < bestDist) {
        bestDist = gap;
        bestIndex = index;
      }
      if (bestDist <= 35 && gap > 250) break;
    }
    if (bestDist > 260) return stopPoints;
    matchedIndices.push(bestIndex);
    cursor = bestIndex;
  }

  if (matchedIndices.length < 2) return stopPoints;
  const firstVertex = matchedIndices[0];
  const lastVertex = matchedIndices.at(-1);
  if (lastVertex < firstVertex) return stopPoints;

  const sliced = shape.slice(firstVertex, lastVertex + 1);
  const startPoint = subsetStops[0].point;
  const endPoint = subsetStops.at(-1).point;
  if (distanceMeters(startPoint, sliced[0]) > 8) sliced.unshift(startPoint);
  if (distanceMeters(endPoint, sliced.at(-1)) > 8) sliced.push(endPoint);
  return sliced;
}

function estimateLegRideMinutes(route, direction, boardIndex, alightIndex, shapePoints, clock) {
  // Check timetable boards matching this direction for scheduled duration ratio.
  const matchingBoards = route.boards.filter(board => board.direction === direction.id && board.trips.length);
  const preferred = matchingBoards.find(board => board.weekdays.includes(clock.weekday)) || matchingBoards[0];
  if (preferred) {
    const sampleTrip = preferred.trips.find(trip =>
      preferred.columns.filter((col, idx) => col.index != null && trip.times[idx] != null).length >= 2
    );
    if (sampleTrip) {
      const timed = [];
      preferred.columns.forEach((col, idx) => {
        if (col.index != null && sampleTrip.times[idx] != null) {
          timed.push({ index: col.index, time: sampleTrip.times[idx] });
        }
      });
      if (timed.length >= 2) {
        const timeAtStopIndex = targetIndex => {
          for (let i = 0; i < timed.length; i += 1) {
            if (timed[i].index === targetIndex) return timed[i].time;
            if (timed[i].index > targetIndex) {
              if (i === 0) return null;
              const prev = timed[i - 1];
              const next = timed[i];
              if (next.index === prev.index || next.time < prev.time) return null;
              return prev.time + (next.time - prev.time) * (targetIndex - prev.index) / (next.index - prev.index);
            }
          }
          return null;
        };
        const tStart = timeAtStopIndex(boardIndex);
        const tEnd = timeAtStopIndex(alightIndex);
        if (tStart != null && tEnd != null && tEnd >= tStart) {
          return Math.max(1, Math.round(tEnd - tStart));
        }
      }
    }
  }
  const meters = polylineMeters(shapePoints);
  return Math.max(1, Math.round(meters / BUS_METERS_PER_MIN));
}

function candidateAccessStops(stops, point, maxRadius = 850, fallbackCount = 6) {
  const ranked = nearestStops(stops, point);
  if (!ranked.length) return [];
  const adaptiveRadius = Math.min(1500, Math.max(maxRadius, ranked[0].distance + 320));
  const within = ranked.filter(item => item.distance <= adaptiveRadius);
  return (within.length ? within : ranked.slice(0, fallbackCount)).slice(0, 18);
}

function nextLegDepartures(routes, stops, slug, directionId, boardStopId, clock, limit = 2) {
  const stop = stops.get(boardStopId);
  if (!stop) return [];
  const allowed = new Map([[slug, new Set([directionId])]]);
  return nextDepartures(routes, stop, slug, clock, limit, allowed);
}

function routeRunsToday(route, weekday) {
  if (!route.boards.length) return true;
  return route.boards.some(board => board.weekdays.includes(weekday) && board.trips.length > 0);
}

function fallbackTerminalDeparture(route, direction, clock) {
  const startKey = searchKey(direction.stops[0]?.name || "");
  if (!startKey) return null;
  for (const shift of [0, 1]) {
    const weekday = (clock.weekday - 1 + shift + 7) % 7 + 1;
    for (const board of route.boards) {
      if (!board.weekdays.includes(weekday) || !board.columns.length) continue;
      if (board.direction && board.direction !== direction.id) continue;
      const colKey = searchKey(board.columns[0].name.replace(/\s+(?:Kalkış|Hareket)$/i, ""));
      if (!board.direction && colKey && !startKey.includes(colKey) && !colKey.includes(startKey)) continue;
      for (const trip of board.trips) {
        const first = trip.times[0];
        if (first == null) continue;
        const absolute = first + shift * 1440;
        if (absolute >= clock.minute) {
          return {
            terminalName: board.columns[0].name.replace(/\s+(?:Kalkış|Hareket)$/i, ""),
            minute: absolute,
            remaining: absolute - clock.minute,
          };
        }
      }
    }
  }
  return null;
}

function buildLeg(routes, stops, slug, direction, boardIndex, alightIndex, clock) {
  const route = routes[slug];
  const boardStop = direction.stops[boardIndex];
  const alightStop = direction.stops[alightIndex];
  const intermediateStops = direction.stops.slice(boardIndex + 1, alightIndex);
  const shape = sliceDirectionShape(direction, boardIndex, alightIndex);
  const rideMinutes = estimateLegRideMinutes(route, direction, boardIndex, alightIndex, shape, clock);
  const departures = nextLegDepartures(routes, stops, slug, direction.id, boardStop.id, clock, 3);
  const activeToday = routeRunsToday(route, clock.weekday);
  const terminalDeparture = !departures.length && activeToday
    ? fallbackTerminalDeparture(route, direction, clock)
    : null;

  return {
    slug,
    code: route.code,
    url: route.url,
    directionId: direction.id,
    directionName: direction.name,
    destination: direction.name.split("→").at(-1).trim(),
    boardStop,
    alightStop,
    boardIndex,
    alightIndex,
    stopCount: alightIndex - boardIndex,
    intermediateStops,
    shape,
    rideMinutes,
    departures,
    terminalDeparture,
    activeToday,
  };
}

export function groupSearchablePlaces(stops) {
  const clusters = [];
  const physical = [...stops.values()].filter(stop => stop.point?.every(Number.isFinite));

  for (const stop of physical) {
    const key = searchKey(stop.name);
    const existing = clusters.find(cluster =>
      cluster.key === key && distanceMeters(cluster.point, stop.point) <= 160
    );
    if (existing) {
      existing.stops.push(stop);
      for (const [slug, code] of stop.routes) existing.routes.set(slug, code);
      const count = existing.stops.length;
      existing.point = [
        (existing.point[0] * (count - 1) + stop.point[0]) / count,
        (existing.point[1] * (count - 1) + stop.point[1]) / count,
      ];
    } else {
      clusters.push({
        id: stop.id,
        key,
        label: stop.name,
        point: [...stop.point],
        routes: new Map(stop.routes),
        stops: [stop],
      });
    }
  }

  // Disambiguate clusters that share a name far apart in different neighborhoods.
  const nameCounts = new Map();
  for (const cluster of clusters) {
    nameCounts.set(cluster.key, (nameCounts.get(cluster.key) || 0) + 1);
  }
  for (const cluster of clusters) {
    const codes = [...cluster.routes.values()].sort((a, b) => a.localeCompare(b, "tr", { numeric: true }));
    const duplicate = nameCounts.get(cluster.key) > 1;
    const hint = duplicate && cluster.stops[0].hint ? `${cluster.stops[0].hint} çevresi` : "";
    cluster.sublabel = [hint, codes.slice(0, 5).join(", ") + (codes.length > 5 ? "…" : "")]
      .filter(Boolean)
      .join(" · ");
    cluster.searchText = searchKey(`${cluster.label} ${cluster.sublabel} ${codes.join(" ")}`);
  }

  clusters.sort((a, b) => a.label.localeCompare(b.label, "tr", { numeric: true }));
  return clusters;
}

export function describeMapPoint(stops, point) {
  const closest = nearestStops(stops, point)[0];
  if (!closest) {
    return { label: `${point[0].toFixed(4)}, ${point[1].toFixed(4)}`, nearStop: null, distance: null };
  }
  if (closest.distance <= 65) {
    return { label: closest.stop.name, nearStop: closest.stop, distance: Math.round(closest.distance) };
  }
  if (closest.distance <= 900) {
    const rounded = Math.round(closest.distance / 10) * 10;
    return {
      label: `${closest.stop.name} yakını (${rounded} m)`,
      nearStop: closest.stop,
      distance: closest.distance,
    };
  }
  return {
    label: `Seçilen nokta (${point[0].toFixed(4)}, ${point[1].toFixed(4)})`,
    nearStop: closest.stop,
    distance: closest.distance,
  };
}

export function planTransitRoutes(routes, stops, originPoint, destPoint, clock = istanbulClock()) {
  const crowMeters = distanceMeters(originPoint, destPoint);
  const walkOnly = crowMeters <= 600
    ? { meters: Math.round(crowMeters), minutes: walkMinutes(crowMeters) }
    : null;

  const originCandidates = candidateAccessStops(stops, originPoint);
  const destCandidates = candidateAccessStops(stops, destPoint);
  if (!originCandidates.length || !destCandidates.length) {
    return { crowMeters, walkOnly, options: [] };
  }

  const originWalkById = new Map(originCandidates.map(item => [item.stop.id, item.distance]));
  const destWalkById = new Map(destCandidates.map(item => [item.stop.id, item.distance]));

  // 1) Direct single-bus options
  const directBySlug = new Map();
  for (const [slug, route] of Object.entries(routes)) {
    for (const direction of route.directions) {
      let bestForDir = null;
      const originIndices = [];
      const destIndices = [];
      direction.stops.forEach((stop, index) => {
        if (originWalkById.has(stop.id)) originIndices.push(index);
        if (destWalkById.has(stop.id)) destIndices.push(index);
      });
      if (!originIndices.length || !destIndices.length) continue;

      for (const bIdx of originIndices) {
        const wOrigin = originWalkById.get(direction.stops[bIdx].id);
        for (const aIdx of destIndices) {
          if (aIdx <= bIdx) continue;
          const wDest = destWalkById.get(direction.stops[aIdx].id);
          const approxRide = (aIdx - bIdx) * 1.35;
          const quickScore = walkMinutes(wOrigin) * 1.65 + approxRide + walkMinutes(wDest) * 1.65;
          if (!bestForDir || quickScore < bestForDir.quickScore) {
            bestForDir = { bIdx, aIdx, wOrigin, wDest, quickScore };
          }
        }
      }

      if (!bestForDir) continue;
      const leg = buildLeg(routes, stops, slug, direction, bestForDir.bIdx, bestForDir.aIdx, clock);
      const originWalkMin = walkMinutes(bestForDir.wOrigin);
      const destWalkMin = walkMinutes(bestForDir.wDest);
      const totalWalkMeters = Math.round(bestForDir.wOrigin + bestForDir.wDest);
      const totalMinutes = originWalkMin + leg.rideMinutes + destWalkMin;
      const noServicePenalty = leg.activeToday ? (leg.departures.length ? 0 : 1.5) : 45;
      const score = originWalkMin * 1.9 + leg.rideMinutes + destWalkMin * 1.9 + noServicePenalty;

      const option = {
        type: "direct",
        id: `direct:${slug}:${direction.id}:${leg.boardStop.id}:${leg.alightStop.id}`,
        legs: [leg],
        originWalkMeters: Math.round(bestForDir.wOrigin),
        originWalkMinutes: originWalkMin,
        transferWalkMeters: 0,
        transferWalkMinutes: 0,
        destWalkMeters: Math.round(bestForDir.wDest),
        destWalkMinutes: destWalkMin,
        totalWalkMeters,
        totalMinutes,
        score,
      };
      const existing = directBySlug.get(slug);
      if (!existing || option.score < existing.score) {
        directBySlug.set(slug, option);
      }
    }
  }

  const directOptions = [...directBySlug.values()].sort((a, b) => a.score - b.score);

  // 2) 1-Transfer options
  const goodDirectSlugs = new Set(
    directOptions.filter(opt => opt.totalWalkMeters <= 650).map(opt => opt.legs[0].slug)
  );

  // Precompute Leg 1 reachability from originCandidates
  const leg1States = [];
  for (const [slug, route] of Object.entries(routes)) {
    if (goodDirectSlugs.has(slug)) continue;
    for (const direction of route.directions) {
      let bestBoard = null;
      direction.stops.forEach((stop, idx) => {
        if (!originWalkById.has(stop.id)) return;
        const dist = originWalkById.get(stop.id);
        const cost = walkMinutes(dist) * 1.65 - idx * 0.4;
        if (!bestBoard || cost < bestBoard.cost) bestBoard = { idx, dist, cost };
      });
      if (!bestBoard || bestBoard.idx >= direction.stops.length - 1) continue;
      leg1States.push({ slug, direction, boardIndex: bestBoard.idx, originWalk: bestBoard.dist });
    }
  }

  // Precompute Leg 2 reachability into destCandidates, indexed by potential transfer boarding stops
  const leg2ByStopId = new Map();
  const leg2TransferStops = new Map();
  for (const [slug, route] of Object.entries(routes)) {
    if (goodDirectSlugs.has(slug)) continue;
    for (const direction of route.directions) {
      let bestAlight = null;
      direction.stops.forEach((stop, idx) => {
        if (!destWalkById.has(stop.id)) return;
        const dist = destWalkById.get(stop.id);
        const cost = walkMinutes(dist) * 1.65 + idx * 0.4;
        if (!bestAlight || cost < bestAlight.cost) bestAlight = { idx, dist, cost };
      });
      if (!bestAlight || bestAlight.idx <= 0) continue;
      for (let midIdx = 0; midIdx < bestAlight.idx; midIdx += 1) {
        const midStop = direction.stops[midIdx];
        if (!leg2ByStopId.has(midStop.id)) {
          leg2ByStopId.set(midStop.id, []);
          leg2TransferStops.set(midStop.id, midStop);
        }
        leg2ByStopId.get(midStop.id).push({
          slug, direction, boardIndex: midIdx, alightIndex: bestAlight.idx, destWalk: bestAlight.dist,
        });
      }
    }
  }

  // Pair transfer stops within 200m of each other so cross-street transfers work naturally.
  const nearbyTransferMap = new Map();
  const allLeg2Stops = [...leg2TransferStops.values()];
  function matchingLeg2Stops(stop) {
    if (!nearbyTransferMap.has(stop.id)) {
      const matches = [];
      for (const candidate of allLeg2Stops) {
        const gap = candidate.id === stop.id ? 0 : distanceMeters(stop.point, candidate.point);
        if (gap <= 200) matches.push({ stopId: candidate.id, gap });
      }
      nearbyTransferMap.set(stop.id, matches);
    }
    return nearbyTransferMap.get(stop.id);
  }

  const transferByPair = new Map();
  for (const state1 of leg1States) {
    const { slug: slug1, direction: dir1, boardIndex: b1, originWalk } = state1;
    for (let mid1Idx = b1 + 1; mid1Idx < dir1.stops.length; mid1Idx += 1) {
      const midStop1 = dir1.stops[mid1Idx];
      for (const { stopId: mid2Id, gap: transferGap } of matchingLeg2Stops(midStop1)) {
        for (const state2 of leg2ByStopId.get(mid2Id) || []) {
          if (state2.slug === slug1) continue;
          const ride1Approx = (mid1Idx - b1) * 1.35;
          const ride2Approx = (state2.alightIndex - state2.boardIndex) * 1.35;
          const w1 = walkMinutes(originWalk);
          const wT = walkMinutes(transferGap);
          const w2 = walkMinutes(state2.destWalk);
          const quickScore = (w1 + wT + w2) * 1.9 + ride1Approx + ride2Approx + TRANSFER_PENALTY_MIN;
          const pairKey = `${slug1}>${state2.slug}`;
          const prev = transferByPair.get(pairKey);
          if (!prev || quickScore < prev.quickScore) {
            transferByPair.set(pairKey, {
              quickScore, state1, mid1Idx, state2, transferGap,
            });
          }
        }
      }
    }
  }

  const topTransferCandidates = [...transferByPair.values()]
    .sort((a, b) => a.quickScore - b.quickScore)
    .slice(0, 4);

  const transferOptions = topTransferCandidates.map(({ state1, mid1Idx, state2, transferGap }) => {
    const leg1 = buildLeg(routes, stops, state1.slug, state1.direction, state1.boardIndex, mid1Idx, clock);
    const leg2 = buildLeg(routes, stops, state2.slug, state2.direction, state2.boardIndex, state2.alightIndex, clock);
    const originWalkMin = walkMinutes(state1.originWalk);
    const transferWalkMin = walkMinutes(transferGap);
    const destWalkMin = walkMinutes(state2.destWalk);
    const totalWalkMeters = Math.round(state1.originWalk + transferGap + state2.destWalk);
    const waitBuffer = 5;
    const totalMinutes = originWalkMin + leg1.rideMinutes + transferWalkMin + waitBuffer + leg2.rideMinutes + destWalkMin;
    const noServicePenalty = (leg1.activeToday ? 0 : 35) + (leg2.activeToday ? 0 : 35);
    const score = (originWalkMin + transferWalkMin + destWalkMin) * 1.9
      + leg1.rideMinutes + leg2.rideMinutes + TRANSFER_PENALTY_MIN + noServicePenalty;

    return {
      type: "transfer",
      id: `transfer:${leg1.slug}>${leg2.slug}:${leg1.alightStop.id}:${leg2.boardStop.id}`,
      legs: [leg1, leg2],
      originWalkMeters: Math.round(state1.originWalk),
      originWalkMinutes: originWalkMin,
      transferWalkMeters: Math.round(transferGap),
      transferWalkMinutes: transferWalkMin,
      destWalkMeters: Math.round(state2.destWalk),
      destWalkMinutes: destWalkMin,
      totalWalkMeters,
      totalMinutes,
      score,
    };
  });

  // Combine direct + helpful 1-transfer options; direct low-walk buses lead when available.
  const convenientDirectCount = directOptions.filter(opt => opt.totalWalkMeters <= 550 && opt.legs[0].activeToday).length;
  const bestDirectScore = directOptions[0]?.score ?? Infinity;
  const filteredTransfers = transferOptions.filter(opt =>
    convenientDirectCount < 2
    || opt.score <= bestDirectScore + 6
    || opt.totalWalkMeters + 300 < directOptions[0].totalWalkMeters
  );

  const combined = [...directOptions.slice(0, 5), ...filteredTransfers.slice(0, 3)]
    .sort((a, b) => {
      const aConvenientDirect = a.type === "direct" && a.totalWalkMeters <= 550 && a.legs[0].activeToday;
      const bConvenientDirect = b.type === "direct" && b.totalWalkMeters <= 550 && b.legs[0].activeToday;
      if (aConvenientDirect !== bConvenientDirect && a.score <= b.score + 18 && b.score <= a.score + 18) {
        return aConvenientDirect ? -1 : 1;
      }
      return a.score - b.score;
    })
    .slice(0, 6);

  return { crowMeters, walkOnly, options: combined };
}
