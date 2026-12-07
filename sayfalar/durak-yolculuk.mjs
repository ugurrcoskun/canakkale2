const radians = value => value * Math.PI / 180;

export function distanceMeters([lat, lon], [otherLat, otherLon]) {
  const latGap = radians(otherLat - lat);
  const lonGap = radians(otherLon - lon);
  const value = Math.sin(latGap / 2) ** 2
    + Math.cos(radians(lat)) * Math.cos(radians(otherLat)) * Math.sin(lonGap / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, value)));
}

export function nearestStops(stops, point) {
  return [...stops.values()]
    .filter(stop => stop.point?.every(Number.isFinite))
    .map(stop => ({ stop, distance: distanceMeters(point, stop.point) }))
    .sort((a, b) => a.distance - b.distance);
}

function matchingDirections(routes, stop, reaches) {
  const matches = new Map();
  for (const [slug] of stop.routes) {
    const directions = routes[slug].directions.filter(direction => {
      const start = direction.stops.findIndex(item => item.id === stop.id);
      return start >= 0 && direction.stops.slice(start + 1).some(reaches);
    });
    if (directions.length) matches.set(slug, new Set(directions.map(direction => direction.id)));
  }
  return matches;
}

export function commuteDirections(routes, stops, { school, home, mode, schoolRadius = 320, schoolStopIds }) {
  const target = mode === "go" ? school : home;
  const targetStops = mode === "go" && schoolStopIds
    ? new Set(schoolStopIds)
    : target ? new Set(nearestStops(stops, target)
      .filter(item => item.distance <= 320)
      .map(item => item.stop.id)) : null;
  const reaches = targetStops
    ? stop => targetStops.has(stop.id)
    : stop => distanceMeters(school, stop.point) >= Math.max(950, schoolRadius + 100);
  return stop => matchingDirections(routes, stop, reaches);
}

export function recommendStops(routes, stops, options) {
  const nearby = nearestStops(stops, options.origin);
  if (!nearby.length) return { suggestions: [], direct: false };
  const directionsFor = commuteDirections(routes, stops, options);

  const direct = nearby
    .filter(item => item.distance <= Math.min(1200, Math.max(600, nearby[0].distance + 350)))
    .map(item => ({ ...item, directions: directionsFor(item.stop) }))
    .filter(item => item.directions.size);
  return direct.length
    ? { suggestions: direct.slice(0, 3), direct: true }
    : { suggestions: nearby.slice(0, 3).map(item => ({ ...item, directions: null })), direct: false };
}

const CAMPUS_TERMINALS = [
  { id: "ardes", label: "Ardes Yurdu", stops: ["p:450", "p:451", "t:ardesyurdu"] },
  { id: "elbi", label: "Hüseyin Elbi Yurdu", stops: ["p:449", "p:448", "t:elbikyk"] },
];

export function schoolDepartures(routes, stops, point, radius) {
  const groups = new Map();
  const all = { id: "school:all", label: "Tüm okul kalkışları", routes: new Map(), departureStopIds: new Set() };
  for (const [slug, route] of Object.entries(routes)) {
    for (const board of route.boards) {
      const start = board.columns[0];
      if (!start || !board.trips.some(trip => trip.times[0] != null)) continue;
      const terminal = CAMPUS_TERMINALS.find(group => group.stops.includes(start.id));
      const station = stops.get(start.id)?.point
        || terminal?.stops.map(id => stops.get(id)?.point).find(Boolean);
      if (!station || distanceMeters(point, station) > radius) continue;
      const id = `school:${terminal?.id || start.id}`;
      const label = terminal?.label || start.name.replace(/\s+(?:Kalkış|Hareket)$/i, "");
      if (!groups.has(id)) {
        groups.set(id, {
          id, label, point: station, relatedStops: terminal?.stops || [start.id],
          routes: new Map(), departureStopIds: new Set(),
        });
      }
      for (const group of [all, groups.get(id)]) {
        group.routes.set(slug, route.code);
        group.departureStopIds.add(start.id);
      }
    }
  }
  const terminals = [...groups.values()].sort((a, b) => a.label.localeCompare(b.label, "tr"));
  return (terminals.length > 1 ? [all, ...terminals] : terminals)
    .map(stop => ({ stop, directions: null, distance: null }));
}
