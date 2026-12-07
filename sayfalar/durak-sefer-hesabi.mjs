const DAY = 1440;
const ISTANBUL_CLOCK = new Intl.DateTimeFormat("en", {
  timeZone: "Europe/Istanbul", year: "numeric", month: "numeric", day: "numeric",
  hour: "numeric", minute: "numeric", hourCycle: "h23",
});

export function istanbulClock(date = new Date()) {
  const values = Object.fromEntries(ISTANBUL_CLOCK.formatToParts(date).map(({ type, value }) => [type, Number(value)]));
  const weekday = new Date(Date.UTC(values.year, values.month - 1, values.day)).getUTCDay() || 7;
  return { weekday, minute: values.hour * 60 + values.minute };
}

export function searchKey(value) {
  return value.toLocaleLowerCase("tr").replaceAll("ı", "i").normalize("NFD").replace(/\p{Mark}/gu, "");
}

export function timeLabel(minute) {
  const time = ((minute % DAY) + DAY) % DAY;
  return `${String(Math.floor(time / 60)).padStart(2, "0")}:${String(time % 60).padStart(2, "0")}`;
}

export function indexStops(routes) {
  const index = new Map();
  function add(id, name, hint, slug, code, point = null) {
    if (!index.has(id)) index.set(id, { id, name, hint, point, routes: new Map() });
    index.get(id).routes.set(slug, code);
  }

  for (const [slug, route] of Object.entries(routes)) {
    for (const direction of route.directions) {
      direction.stops.forEach((stop, i) => {
        const neighbor = direction.stops[i + 1] || direction.stops[i - 1];
        add(stop.id, stop.name, neighbor?.name || direction.name, slug, route.code, stop.point);
      });
    }
    for (const board of route.boards) {
      for (const column of board.columns) {
        if (!column.arrivalOnly && column.id.startsWith("t:")) {
          add(column.id, column.name, "Çizelge durağı", slug, route.code);
        }
      }
    }
  }

  const counts = new Map();
  for (const stop of index.values()) {
    const key = searchKey(stop.name);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  for (const stop of index.values()) {
    const physical = stop.id.startsWith("p:");
    const duplicate = counts.get(searchKey(stop.name)) > 1;
    const suffix = duplicate && physical ? ` · ${stop.hint} yönü · ${stop.id.slice(2)}` : physical ? "" : " · Çizelge durağı";
    stop.label = stop.name + suffix;
  }
  return index;
}

function distance(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

function pathProjector(points, stops) {
  const [latitude, longitude] = points[0];
  const longitudeScale = 111320 * Math.cos(latitude * Math.PI / 180);
  const vector = ([lat, lng]) => [(lng - longitude) * longitudeScale, (lat - latitude) * 111320];
  const line = points.map(vector);
  const segments = [];
  let length = 0;
  for (let index = 1; index < line.length; index += 1) {
    const a = line[index - 1];
    const b = line[index];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const size = distance(a, b);
    if (!size) continue;
    const heading = (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
    segments.push({ a, dx, dy, size, at: length, heading, p0: points[index - 1], p1: points[index] });
    length += size;
  }

  function pointAt(progress) {
    if (!segments.length) return points[0];
    const clamped = Math.max(0, Math.min(length, progress));
    const segment = segments.find(item => clamped <= item.at + item.size) || segments.at(-1);
    const t = segment.size ? Math.max(0, Math.min(1, (clamped - segment.at) / segment.size)) : 0;
    return [
      segment.p0[0] + t * (segment.p1[0] - segment.p0[0]),
      segment.p0[1] + t * (segment.p1[1] - segment.p0[1]),
    ];
  }

  function project(point, minProgress = 0, heading = null, vehicle = false) {
    const [x, y] = vector(point);
    const options = [];
    for (const { a, dx, dy, size, at, heading: segmentHeading } of segments) {
      const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / (size * size)));
      const progress = at + t * size;
      if (progress < minProgress - 5) continue;
      const error = distance([x, y], [a[0] + t * dx, a[1] + t * dy]);
      const turn = heading == null ? null : Math.abs(((segmentHeading - heading + 540) % 360) - 180);
      options.push({ progress, error, turn });
    }
    options.sort((a, b) => a.error - b.error || a.progress - b.progress);
    if (!options.length) return null;
    const aligned = heading == null ? null : options.find(option => option.turn <= 70 && option.error <= options[0].error + 30);
    const best = aligned || options[0];
    if (vehicle && options.some(option =>
      Math.abs(option.progress - best.progress) > 350 && option.error <= best.error + 12
      && (!aligned || option.turn <= 70)
    )) return null;
    return best;
  }

  const positions = [];
  for (const stop of stops) {
    const previous = positions.at(-1) || 0;
    const closest = project(stop.point, previous);
    if (!closest || closest.error > 180) return null;
    positions.push(Math.max(previous, closest.progress));
  }
  return { positions, project, pointAt, length };
}

const profiles = new WeakMap();

function routeProfile(direction) {
  if (!profiles.has(direction)) {
    const stops = direction.stops;
    profiles.set(direction, pathProjector(direction.shape, stops) || pathProjector(stops.map(stop => stop.point), stops));
  }
  return profiles.get(direction);
}

function serviceBoards(route, weekday) {
  const byDirection = new Map();
  for (const board of route.boards) {
    if (!board.weekdays.includes(weekday)) continue;
    const previous = byDirection.get(board.variant);
    if (!previous || board.weekdays.length < previous.weekdays.length
      || (board.weekdays.length === previous.weekdays.length && board.priority < previous.priority)) {
      byDirection.set(board.variant, board);
    }
  }
  return byDirection.values();
}

function timeAtProgress(board, trip, progress, profile) {
  let lower;
  for (let index = 0; index < board.columns.length; index += 1) {
    const column = board.columns[index];
    const time = trip.times[index];
    if (column.index == null || time == null) continue;
    const at = profile.positions[column.index];
    if (at >= progress) {
      if (at === progress) return time;
      if (!lower || at === lower.at || time < lower.time) return null;
      return lower.time + (time - lower.time) * (progress - lower.at) / (at - lower.at);
    }
    lower = { at, time };
  }
  return null;
}

function scheduledPassage(route, board, trip, stop) {
  if (stop.departureStopIds) {
    const first = board.columns[0];
    if (first && stop.departureStopIds.has(first.id) && trip.times[0] != null) {
      return { minute: trip.times[0], estimated: false };
    }
    return null;
  }
  const stopId = stop.id;
  let exact = false;
  for (let index = 0; index < board.columns.length; index += 1) {
    const column = board.columns[index];
    if (column.id === stopId) {
      exact = true;
      if (!column.arrivalOnly && trip.times[index] != null) return { minute: trip.times[index], estimated: false };
    }
  }
  if (exact) return null;

  const direction = route.directions.find(item => item.id === board.direction);
  if (!direction) return null;
  const index = direction.stops.findIndex(stop => stop.id === stopId);
  if (index < 0 || index === direction.stops.length - 1) return null;

  const profile = routeProfile(direction);
  if (!profile) return null;
  const minute = timeAtProgress(board, trip, profile.positions[index], profile);
  return minute == null ? null : { minute: Math.round(minute), estimated: true };
}

function scheduledRemainingStops(route, board, trip, stop, now, arrival) {
  if (stop.departureStopIds || (board.columns[0]?.id === stop.id && trip.times[0] != null)) return 0;

  const direction = route.directions.find(item => item.id === board.direction);
  if (!direction) return null;
  const target = direction.stops.findIndex(item => item.id === stop.id);
  if (target < 0) return null;

  const first = board.columns.findIndex((column, index) => column.index != null && trip.times[index] != null);
  if (first < 0 || board.columns[first].index > target) return null;
  const start = board.columns[first].index;
  if (now < trip.times[first]) return first === 0 ? target - start : null;
  if (now >= arrival) return 0;

  const profile = routeProfile(direction);
  if (!profile) return null;
  let count = 1; // The selected stop is still ahead.
  for (let index = start + 1; index < target; index += 1) {
    const time = timeAtProgress(board, trip, profile.positions[index], profile);
    if (time == null) return null;
    if (Math.round(time) > now) count += 1;
  }
  return count;
}

function shiftedDay(clock, shift) {
  return (clock.weekday - 1 + shift + 7) % 7 + 1;
}

export function nextDepartures(routes, stop, routeFilter, clock, limit = 8, directions = null) {
  const results = [];
  for (const [slug] of stop.routes) {
    if (routeFilter && slug !== routeFilter) continue;
    const route = routes[slug];
    for (const shift of [-1, 0, 1]) {
      for (const board of serviceBoards(route, shiftedDay(clock, shift))) {
        if (directions && !directions.get(slug)?.has(board.direction)) continue;
        for (const trip of board.trips) {
          const passage = scheduledPassage(route, board, trip, stop);
          if (!passage) continue;
          const arrival = passage.minute + shift * DAY;
          if (arrival < clock.minute) continue;
          const start = trip.times[0] == null ? null : trip.times[0] + shift * DAY;
          results.push({
            route, board, trip, shift,
            row: {
              slug, code: route.code, url: route.url, direction: board.destination, note: trip.note,
              start, arrival, remaining: arrival - clock.minute, estimated: passage.estimated,
              beforeDeparture: start != null && start > clock.minute,
              boarding: stop.departureStopIds ? board.columns[0].name.replace(/\s+(?:Kalkış|Hareket)$/i, "") : "",
            },
          });
        }
      }
    }
  }
  results.sort((a, b) => a.row.arrival - b.row.arrival || Number(a.row.estimated) - Number(b.row.estimated));
  const today = results.filter(({ row }) => row.arrival < DAY);
  return (today.length ? today : results).slice(0, limit).map(({ row, route, board, trip, shift }) => ({
    ...row,
    remainingStops: scheduledRemainingStops(route, board, trip, stop, clock.minute - shift * DAY, row.arrival - shift * DAY),
  }));
}

function inferTravelMinutes(route, direction, here, target, clock) {
  const profile = routeProfile(direction);
  let best = null;
  for (const shift of [-1, 0]) {
    for (const board of serviceBoards(route, shiftedDay(clock, shift))) {
      if (board.direction !== direction.id) continue;
      for (const trip of board.trips) {
        const from = timeAtProgress(board, trip, here, profile);
        const to = timeAtProgress(board, trip, target, profile);
        if (from == null || to == null || to < from) continue;
        const gap = Math.abs(from + shift * DAY - clock.minute);
        if (gap <= 90 && (!best || gap < best.gap)) best = { gap, minutes: Math.max(1, Math.round(to - from)) };
      }
    }
  }
  return best?.minutes ?? null;
}

export function vehicleStopIndex(route, direction, stop) {
  const index = direction.stops.findIndex(item => {
    if (!stop.departureStopIds) return item.id === stop.id;
    return stop.departureStopIds.has(item.id) && route.boards.some(board =>
      board.direction === direction.id && board.columns[0]?.id === item.id
    );
  });
  return index < direction.stops.length - 1 ? index : -1;
}

export function approachingVehicles(routes, stop, routeFilter, vehicles, clock, directions = null) {
  const results = [];
  for (const [slug] of stop.routes) {
    if (routeFilter && slug !== routeFilter) continue;
    const route = routes[slug];
    for (const vehicle of vehicles[slug] || []) {
      if (directions && !directions.get(slug)?.has(vehicle.direction)) continue;
      const direction = route.directions.find(item => item.id === vehicle.direction);
      if (!direction) continue;
      const index = vehicleStopIndex(route, direction, stop);
      if (index < 0) continue;
      const profile = routeProfile(direction);
      const bus = profile?.project([vehicle.lat, vehicle.lng], 0, vehicle.heading > 0 ? vehicle.heading : null, true);
      if (!bus || bus.error > 125) continue;
      const target = profile.positions[index];
      if (bus.progress > target + 45) continue;
      const atStop = Math.abs(target - bus.progress) <= 45 && bus.error <= 55;
      if (!atStop && bus.progress >= target) continue;
      const remainingStops = atStop ? 0 : Math.max(1, profile.positions.slice(0, index + 1)
        .filter(position => position > bus.progress + 15).length);
      results.push({
        slug, code: route.code, url: route.url, direction: direction.name.split("→").at(-1).trim(),
        point: [vehicle.lat, vehicle.lng],
        boarding: stop.departureStopIds ? direction.stops[index].name : "",
        remainingStops, minutes: atStop ? 0 : inferTravelMinutes(route, direction, bus.progress, target, clock),
        distance: Math.max(0, target - bus.progress),
      });
    }
  }
  return results.sort((a, b) => a.remainingStops - b.remainingStops || a.distance - b.distance);
}

function planarMeters([latA, lngA], [latB, lngB]) {
  const longitudeScale = 111320 * Math.cos(latA * Math.PI / 180);
  return Math.hypot((lngB - lngA) * longitudeScale, (latB - latA) * 111320);
}

function describeProgressOnDirection(route, direction, profile, progress, error, clock) {
  const { stops } = direction;
  const { positions } = profile;
  let closestIndex = 0;
  let closestGap = Infinity;
  for (let index = 0; index < positions.length; index += 1) {
    const gap = Math.abs(positions[index] - progress);
    if (gap < closestGap) {
      closestGap = gap;
      closestIndex = index;
    }
  }

  const nearStart = progress <= positions[0] + 15 && error <= 60;
  const nearEnd = progress >= positions.at(-1) - 15 && error <= 60;
  const rightAtStop = closestGap <= 45 && error <= 60;
  if (nearStart || nearEnd || rightAtStop) {
    const stopIndex = nearStart ? 0 : nearEnd ? stops.length - 1 : closestIndex;
    const stop = stops[stopIndex];
    return {
      atStop: true,
      offRoute: false,
      stopIndex,
      stopId: stop.id,
      stopName: stop.name,
      previousStopName: stopIndex > 0 ? stops[stopIndex - 1].name : "",
      stopOrder: stopIndex + 1,
      totalStops: stops.length,
      metersToStop: 0,
      minutesToStop: 0,
      progress,
    };
  }

  const foundNext = positions.findIndex(position => position > progress);
  const nextIndex = foundNext < 0 ? stops.length - 1 : Math.max(1, foundNext);
  const prevIndex = Math.max(0, nextIndex - 1);
  const nextStop = stops[nextIndex];
  return {
    atStop: false,
    offRoute: false,
    stopIndex: nextIndex,
    stopId: nextStop.id,
    stopName: nextStop.name,
    previousStopName: stops[prevIndex].name,
    stopOrder: nextIndex + 1,
    totalStops: stops.length,
    metersToStop: Math.max(10, Math.round(positions[nextIndex] - progress)),
    minutesToStop: clock ? inferTravelMinutes(route, direction, progress, positions[nextIndex], clock) : null,
    progress,
  };
}

function fallbackNearestStop(direction, point) {
  let bestIndex = 0;
  let bestDistance = Infinity;
  direction.stops.forEach((stop, index) => {
    if (!stop.point) return;
    const gap = planarMeters(point, stop.point);
    if (gap < bestDistance) {
      bestDistance = gap;
      bestIndex = index;
    }
  });
  const stop = direction.stops[bestIndex];
  const atStop = bestDistance <= 55;
  return {
    atStop,
    offRoute: !atStop,
    stopIndex: bestIndex,
    stopId: stop.id,
    stopName: stop.name,
    previousStopName: bestIndex > 0 ? direction.stops[bestIndex - 1].name : "",
    stopOrder: bestIndex + 1,
    totalStops: direction.stops.length,
    metersToStop: atStop ? 0 : Math.round(bestDistance),
    minutesToStop: null,
    progress: bestIndex,
  };
}

export function locateRouteVehicles(routes, routeFilter = "", directionFilter = "", vehicles = {}, clock = null) {
  const results = [];
  for (const [slug, route] of Object.entries(routes)) {
    if (routeFilter && slug !== routeFilter) continue;
    for (const vehicle of vehicles[slug] || []) {
      if (!Number.isFinite(vehicle.lat) || !Number.isFinite(vehicle.lng)) continue;
      if (directionFilter && String(vehicle.direction) !== directionFilter) continue;
      const direction = route.directions.find(item => item.id === String(vehicle.direction)) || route.directions[0];
      if (!direction || !direction.stops.length) continue;
      const point = [vehicle.lat, vehicle.lng];
      const heading = Number.isFinite(vehicle.heading) && vehicle.heading > 0 ? vehicle.heading : null;
      const profile = routeProfile(direction);
      const bus = profile?.project(point, 0, heading, true) || profile?.project(point, 0, heading, false);
      const located = bus && bus.error <= 200
        ? describeProgressOnDirection(route, direction, profile, bus.progress, bus.error, clock)
        : fallbackNearestStop(direction, point);
      results.push({
        ...located,
        slug,
        code: route.code,
        url: route.url,
        directionId: direction.id,
        directionName: direction.name,
        destination: direction.name.split("→").at(-1).trim(),
        point,
        heading,
        estimated: false,
      });
    }
  }
  return results.sort((a, b) =>
    a.code.localeCompare(b.code, "tr", { numeric: true })
    || a.directionId.localeCompare(b.directionId)
    || a.stopIndex - b.stopIndex
    || a.metersToStop - b.metersToStop
  );
}

export function scheduledRouteVehicles(routes, routeFilter = "", directionFilter = "", clock = istanbulClock()) {
  const results = [];
  for (const [slug, route] of Object.entries(routes)) {
    if (routeFilter && slug !== routeFilter) continue;
    for (const shift of [-1, 0]) {
      const localMinute = clock.minute - shift * DAY;
      for (const board of serviceBoards(route, shiftedDay(clock, shift))) {
        if (!board.direction || (directionFilter && board.direction !== directionFilter)) continue;
        const direction = route.directions.find(item => item.id === board.direction);
        if (!direction || !direction.stops.length) continue;
        const profile = routeProfile(direction);
        if (!profile) continue;
        for (const trip of board.trips) {
          const checkpoints = [];
          for (let colIndex = 0; colIndex < board.columns.length; colIndex += 1) {
            const column = board.columns[colIndex];
            const time = trip.times[colIndex];
            if (column.index == null || time == null) continue;
            checkpoints.push({ at: profile.positions[column.index], time });
          }
          if (checkpoints.length < 2) continue;
          const first = checkpoints[0];
          const last = checkpoints.at(-1);
          if (localMinute < first.time || localMinute > last.time) continue;
          const upperIndex = checkpoints.findIndex(item => item.time >= localMinute);
          let progress = first.at;
          if (upperIndex > 0) {
            const lower = checkpoints[upperIndex - 1];
            const upper = checkpoints[upperIndex];
            progress = upper.time <= lower.time
              ? upper.at
              : lower.at + (upper.at - lower.at) * (localMinute - lower.time) / (upper.time - lower.time);
          }
          const point = profile.pointAt(progress);
          const located = describeProgressOnDirection(route, direction, profile, progress, 0, clock);
          results.push({
            ...located,
            slug,
            code: route.code,
            url: route.url,
            directionId: direction.id,
            directionName: direction.name,
            destination: board.destination || direction.name.split("→").at(-1).trim(),
            point,
            heading: null,
            estimated: true,
            departureMinute: first.time + shift * DAY,
            arrivalMinute: last.time + shift * DAY,
            note: trip.note || "",
          });
        }
      }
    }
  }
  return results.sort((a, b) =>
    a.code.localeCompare(b.code, "tr", { numeric: true })
    || a.directionId.localeCompare(b.directionId)
    || a.stopIndex - b.stopIndex
    || a.metersToStop - b.metersToStop
  );
}

const transitCache = new Map();

export function loadTransitData(url = "../data/otobus-duraklar.json") {
  if (!transitCache.has(url)) {
    const task = fetch(url, { cache: "no-cache" }).then(async response => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const routes = (await response.json()).routes;
      const stops = indexStops(routes);
      if (!stops.size) throw new Error("Durak kaydı yok");
      return { routes, stops };
    }).catch(error => {
      transitCache.delete(url);
      throw error;
    });
    transitCache.set(url, task);
  }
  return transitCache.get(url);
}
