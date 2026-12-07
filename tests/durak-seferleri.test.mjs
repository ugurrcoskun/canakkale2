import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approachingVehicles, indexStops, istanbulClock, locateRouteVehicles, nextDepartures, scheduledRouteVehicles,
} from "../sayfalar/durak-sefer-hesabi.mjs";
import { nearestStops, recommendStops, schoolDepartures } from "../sayfalar/durak-yolculuk.mjs";
import {
  describeMapPoint, groupSearchablePlaces, planTransitRoutes, sliceDirectionShape,
} from "../sayfalar/rota-planlayici.mjs";
import worker from "../canli-otobus/worker.mjs";

const direction = {
  id: "0", name: "Okul → İskele", shape: [[40, 26], [40.01, 26], [40.02, 26], [40.03, 26]],
  stops: [
    { id: "p:1", name: "Okul", point: [40, 26] },
    { id: "p:2", name: "Kampüs", point: [40.01, 26] },
    { id: "p:3", name: "Meydan", point: [40.02, 26] },
    { id: "p:4", name: "İskele", point: [40.03, 26] },
  ],
};
const board = {
  variant: "gidis", type: "hafta_ici", weekdays: [1, 2, 3, 4, 5], priority: 10,
  direction: "0", destination: "İskele",
  columns: [
    { id: "p:1", name: "Okul", index: 0, arrivalOnly: false },
    { id: "p:4", name: "İskele", index: 3, arrivalOnly: true },
  ],
  trips: [{ times: [600, 630], note: "" }, { times: [1430, 1460], note: "" }],
};
const routes = {
  c1: {
    code: "Ç1", url: "https://ulasim.canakkale.bel.tr/hatlar/c1", directions: [direction],
    boards: [board, { ...board, type: "cuma", weekdays: [5], trips: [{ times: [660, 690], note: "" }] }],
  },
};
const stops = indexStops(routes);

test("interpolates between published stops and labels the result as estimated", () => {
  const clock = { weekday: 1, minute: 605 };
  const [trip] = nextDepartures(routes, stops.get("p:2"), "", clock);
  assert.equal(trip.start, 600);
  assert.equal(trip.arrival, 610);
  assert.equal(trip.remaining, 5);
  assert.equal(trip.estimated, true);
  assert.equal(trip.remainingStops, 1);
  assert.equal(nextDepartures(routes, stops.get("p:4"), "", clock).length, 0);
});

test("planned stop count decreases as the trip passes timed or interpolated stops", () => {
  const stop = stops.get("p:3");
  const [before] = nextDepartures(routes, stop, "", { weekday: 1, minute: 590 });
  const [started] = nextDepartures(routes, stop, "", { weekday: 1, minute: 600 });
  const [approaching] = nextDepartures(routes, stop, "", { weekday: 1, minute: 615 });
  const [due] = nextDepartures(routes, stop, "", { weekday: 1, minute: 620 });
  assert.equal(before.beforeDeparture, true);
  assert.equal(before.remainingStops, 2);
  assert.equal(started.beforeDeparture, false);
  assert.equal(started.remainingStops, 2);
  assert.equal(approaching.remainingStops, 1);
  assert.equal(due.remainingStops, 0);
});

test("keeps published times without inferring a stop count for an unmapped stop", () => {
  const unmapped = {
    ...board, direction: null,
    columns: [{ id: "t:okul", name: "Okul" }, { id: "t:meydan", name: "Meydan" }],
  };
  const network = { c1: { ...routes.c1, boards: [unmapped] } };
  const [row] = nextDepartures(network, indexStops(network).get("t:meydan"), "", { weekday: 1, minute: 605 });
  assert.equal(row.remaining, 25);
  assert.equal(row.remainingStops, null);
});

test("the more specific Friday schedule overrides weekdays", () => {
  const [trip] = nextDepartures(routes, stops.get("p:1"), "", { weekday: 5, minute: 550 });
  assert.equal(trip.arrival, 660);
  assert.equal(trip.estimated, false);
});

test("returns a trip that left yesterday and reaches the stop after midnight", () => {
  const clock = istanbulClock(new Date("2026-12-07T21:05:00Z"));
  assert.deepEqual(clock, { weekday: 2, minute: 5 });
  const [trip] = nextDepartures(routes, stops.get("p:3"), "", clock);
  assert.equal(trip.start, -10);
  assert.equal(trip.arrival, 10);
  assert.equal(trip.remaining, 5);
  assert.equal(trip.remainingStops, 1);
});

test("counts stops ahead only for vehicles approaching in the selected direction", () => {
  const vehicles = { c1: [
    { direction: "0", lat: 40.006, lng: 26, heading: 0 },
    { direction: "0", lat: 40.026, lng: 26, heading: 0 },
    { direction: "1", lat: 40.006, lng: 26, heading: 0 },
    { direction: "0", lat: 40.006, lng: 26.02, heading: 0 },
  ] };
  const rows = approachingVehicles(routes, stops.get("p:3"), "c1", vehicles, { weekday: 1, minute: 606 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].remainingStops, 2);
  assert.equal(rows[0].minutes, 14);
});

test("shows live vehicles at a mapped school departure in the published direction", () => {
  const otherDirection = { ...direction, id: "1" };
  const network = { c1: { ...routes.c1, directions: [direction, otherDirection] } };
  const stop = { routes: new Map([["c1", "Ç1"]]), departureStopIds: new Set(["p:1", "t:okul"]) };
  const vehicles = { c1: [
    { direction: "0", lat: 40, lng: 26, heading: 0 },
    { direction: "1", lat: 40, lng: 26, heading: 0 },
  ] };
  const rows = approachingVehicles(network, stop, "", vehicles, { weekday: 1, minute: 600 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].boarding, "Okul");
  assert.equal(rows[0].remainingStops, 0);
});

test("commute suggestions use the side of the road serving the selected destination", () => {
  const reverse = {
    id: "1", name: "İskele → Okul", shape: [...direction.shape].reverse(),
    stops: [
      direction.stops[3], direction.stops[2],
      { id: "p:5", name: "Kampüs dönüş", point: [40.01, 26.0002] },
      direction.stops[0],
    ],
  };
  const network = { c1: { ...routes.c1, directions: [direction, reverse] } };
  const index = indexStops(network);
  const origin = [40.01, 26.0002];
  const school = [40.03, 26];
  const home = [40, 26];
  assert.equal(nearestStops(index, origin)[0].stop.id, "p:5");
  const go = recommendStops(network, index, { origin, school, home, mode: "go" });
  assert.equal(go.suggestions[0].stop.id, "p:2");
  assert.deepEqual([...go.suggestions[0].directions.get("c1")], ["0"]);
  const back = recommendStops(network, index, { origin, school, home, mode: "return" });
  assert.equal(back.suggestions[0].stop.id, "p:5");
  assert.deepEqual([...back.suggestions[0].directions.get("c1")], ["1"]);
  const fallback = recommendStops(network, index, { origin, school: [41, 26], home, mode: "go" });
  assert.equal(fallback.direct, false);
  assert.equal(fallback.suggestions[0].stop.id, "p:5");
});

test("commute direction filters scheduled and live trips together", () => {
  const excluded = new Map([["c1", new Set(["1"])]]);
  const clock = { weekday: 1, minute: 606 };
  const stop = stops.get("p:3");
  assert.equal(nextDepartures(routes, stop, "", clock, 8, excluded).length, 0);
  const vehicles = { c1: [{ direction: "0", lat: 40.006, lng: 26, heading: 0 }] };
  assert.equal(approachingVehicles(routes, stop, "", vehicles, clock, excluded).length, 0);
});

test("groups separate Ardes and Elbi departures without assigning one default terminal", () => {
  const scope = [40.1129, 26.4214];
  const physical = [
    { id: "p:450", name: "Ardes Yurdu", point: [40.1132, 26.4238] },
    { id: "p:449", name: "Elbi KYK", point: [40.1112, 26.4310] },
  ];
  const timetable = (id, name, minute) => ({
    ...board, columns: [{ id, name, index: null }],
    trips: [{ times: [minute], note: "" }],
  });
  const network = {
    c1: { ...routes.c1, directions: [{ ...direction, stops: physical }],
      boards: [timetable("p:449", "Hüseyin Elbi Yurt Kalkış", 615)] },
    c10: { ...routes.c1, code: "Ç10", directions: [],
      boards: [timetable("t:ardesyurdu", "Ardes Yurdu Kalkış", 610)] },
  };
  const index = indexStops(network);
  const [all, ardes, elbi] = schoolDepartures(network, index, scope, 1250);
  assert.deepEqual([all.stop.label, ardes.stop.label, elbi.stop.label], ["Tüm okul kalkışları", "Ardes Yurdu", "Hüseyin Elbi Yurdu"]);
  const clock = { weekday: 1, minute: 600 };
  assert.deepEqual(nextDepartures(network, all.stop, "", clock).slice(0, 2).map(trip => trip.boarding),
    ["Ardes Yurdu", "Hüseyin Elbi Yurt"]);
  assert.equal(nextDepartures(network, all.stop, "", clock)[0].remainingStops, 0);
  assert.ok(nextDepartures(network, ardes.stop, "", clock).every(trip => trip.code === "Ç10"));
});

test("worker exposes only public positions and handles a route failure independently", async t => {
  t.mock.method(globalThis, "fetch", async url => {
    if (url.endsWith("/c3/araclar")) return new Response(null, { status: 502 });
    assert.equal(url, "https://ulasim.canakkale.bel.tr/api/hatlar/c1/araclar");
    return Response.json({ araclar: [{ id: "ignored", yon: 0, lat: 40.01, lng: 26, aci: 10 }] });
  });
  const headers = { Origin: "https://ugurrcoskun.github.io" };
  const response = await worker.fetch(new Request("https://worker.example/?routes=c1,c3", { headers }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), headers.Origin);
  const data = await response.json();
  assert.deepEqual(data.vehicles, { c1: [{ direction: "0", lat: 40.01, lng: 26, heading: 10 }] });
  assert.deepEqual(data.unavailable, ["c3"]);
  assert.equal((await worker.fetch(new Request("https://worker.example/?routes=../admin", { headers }))).status, 400);
});

test("locateRouteVehicles identifies whether a live bus is at a stop or approaching the next stop", () => {
  const vehicles = {
    c1: [
      { direction: "0", lat: 40.01, lng: 26, heading: 0 },
      { direction: "0", lat: 40.015, lng: 26, heading: 0 },
    ],
  };
  const located = locateRouteVehicles(routes, "c1", "0", vehicles, { weekday: 1, minute: 612 });
  assert.equal(located.length, 2);

  assert.equal(located[0].atStop, true);
  assert.equal(located[0].stopId, "p:2");
  assert.equal(located[0].stopName, "Kampüs");
  assert.equal(located[0].stopOrder, 2);
  assert.equal(located[0].totalStops, 4);

  assert.equal(located[1].atStop, false);
  assert.equal(located[1].previousStopName, "Kampüs");
  assert.equal(located[1].stopId, "p:3");
  assert.equal(located[1].stopName, "Meydan");
  assert.equal(located[1].stopOrder, 3);
  assert.ok(located[1].metersToStop > 500 && located[1].metersToStop < 600);
  assert.equal(located[1].minutesToStop, 5);
});

test("scheduledRouteVehicles interpolates currently active trips onto route stops and coordinates", () => {
  const active = scheduledRouteVehicles(routes, "c1", "", { weekday: 1, minute: 615 });
  assert.equal(active.length, 1);
  assert.equal(active[0].estimated, true);
  assert.equal(active[0].atStop, false);
  assert.equal(active[0].previousStopName, "Kampüs");
  assert.equal(active[0].stopName, "Meydan");
  assert.ok(Math.abs(active[0].point[0] - 40.015) < 0.0005);
  assert.equal(scheduledRouteVehicles(routes, "c1", "", { weekday: 1, minute: 700 }).length, 0);
});

test("planTransitRoutes picks direct bus on the correct side of the street and slices shape", () => {
  const reverse = {
    id: "1", name: "İskele → Okul", shape: [...direction.shape].reverse(),
    stops: [
      { id: "p:4b", name: "İskele", point: [40.03, 26.0002] },
      { id: "p:3b", name: "Meydan", point: [40.02, 26.0002] },
      { id: "p:2b", name: "Kampüs", point: [40.01, 26.0002] },
      { id: "p:1b", name: "Okul", point: [40, 26.0002] },
    ],
  };
  const network = { c1: { ...routes.c1, directions: [direction, reverse] } };
  const index = indexStops(network);
  const clusters = groupSearchablePlaces(index);
  assert.equal(clusters.length, 4);

  const plan = planTransitRoutes(network, index, [40.01, 26.0002], [40.03, 26], { weekday: 1, minute: 605 });
  assert.equal(plan.options[0].type, "direct");
  assert.equal(plan.options[0].legs[0].boardStop.id, "p:2");
  assert.equal(plan.options[0].legs[0].alightStop.id, "p:4");
  assert.equal(plan.options[0].legs[0].stopCount, 2);

  const sliced = sliceDirectionShape(direction, 1, 3);
  assert.deepEqual(sliced[0], [40.01, 26]);
  assert.deepEqual(sliced.at(-1), [40.03, 26]);
});

test("planTransitRoutes finds 1-transfer connection across nearby hub stops and names map points meaningfully", () => {
  const feeder = {
    id: "0", name: "Dardanos → Meydan",
    shape: [[39.98, 25.98], [40.02, 25.9995]],
    stops: [
      { id: "p:10", name: "Dardanos", point: [39.98, 25.98] },
      { id: "p:11", name: "Meydan Karşı", point: [40.02, 25.9995] },
    ],
  };
  const network = {
    ...routes,
    c11k: { code: "Ç11K", url: "https://ulasim.canakkale.bel.tr/hatlar/c11k", directions: [feeder], boards: [] },
  };
  const index = indexStops(network);
  const described = describeMapPoint(index, [39.9809, 25.98]);
  assert.match(described.label, /Dardanos yakını/);

  const plan = planTransitRoutes(network, index, [39.98, 25.98], [40.03, 26], { weekday: 1, minute: 595 });
  assert.equal(plan.options.length, 1);
  assert.equal(plan.options[0].type, "transfer");
  assert.deepEqual(plan.options[0].legs.map(leg => leg.slug), ["c11k", "c1"]);
  assert.equal(plan.options[0].legs[0].alightStop.id, "p:11");
  assert.equal(plan.options[0].legs[1].boardStop.id, "p:3");
});

test("planTransitRoutes orders routes chronologically by soonest catchable bus arrival", () => {
  const expressBoard = {
    ...board,
    trips: [{ times: [480, 492], note: "" }], // Finished earlier today; next trip is tomorrow 08:00
  };
  const soonBoard = {
    ...board,
    trips: [{ times: [1430, 1465], note: "" }], // Arrives in 5 min (23:50), even though ride is 35 min
  };
  const laterBoard = {
    ...board,
    trips: [{ times: [1440, 1468], note: "" }], // Arrives in 15 min (00:00)
  };
  const network = {
    c4: { code: "Ç4 Ekspres", url: "https://ulasim.canakkale.bel.tr/hatlar/c4", directions: [direction], boards: [expressBoard] },
    c8: { code: "Ç8", url: "https://ulasim.canakkale.bel.tr/hatlar/c8", directions: [direction], boards: [soonBoard] },
    c1: { code: "Ç1", url: "https://ulasim.canakkale.bel.tr/hatlar/c1", directions: [direction], boards: [laterBoard] },
  };
  const index = indexStops(network);
  const plan = planTransitRoutes(network, index, [40, 26], [40.03, 26], { weekday: 1, minute: 1425 });
  assert.deepEqual(plan.options.map(opt => opt.legs[0].code), ["Ç8", "Ç1", "Ç4 Ekspres"]);
  assert.deepEqual(plan.options.map(opt => opt.waitMinutes), [5, 15, 495]);
});
