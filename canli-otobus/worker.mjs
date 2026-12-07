const MUNICIPAL_ORIGIN = "https://ulasim.canakkale.bel.tr";
const ALLOWED_ORIGINS = new Set([
  "https://ugurrcoskun.github.io",
  "http://localhost:8767",
  "http://127.0.0.1:8767",
]);

async function vehicleLocations(slug) {
  const response = await fetch(`${MUNICIPAL_ORIGIN}/api/hatlar/${slug}/araclar`, {
    signal: AbortSignal.timeout(7000),
    redirect: "error",
    cf: { cacheEverything: true, cacheTtlByStatus: { "200": 10, "400-599": 0 } },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { araclar } = await response.json();
  if (!Array.isArray(araclar)) throw new Error("Araç listesi yok");
  return araclar
    .filter(bus => bus.yon != null && Number.isFinite(bus.lat) && Number.isFinite(bus.lng))
    .map(bus => ({
      direction: String(bus.yon),
      lat: bus.lat,
      lng: bus.lng,
      heading: Number.isFinite(bus.aci) ? bus.aci : null,
    }));
}

export default {
  async fetch(request) {
    const origin = request.headers.get("Origin");
    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return Response.json({ error: "Bu site için erişim açık değil." }, { status: 403 });
    }

    const headers = {
      "Cache-Control": "no-store",
      Vary: "Origin",
      ...(origin ? { "Access-Control-Allow-Origin": origin } : {}),
    };
    const url = new URL(request.url);
    if (request.method !== "GET" || url.pathname !== "/") {
      return Response.json({ error: "Bu uç yalnızca GET / isteklerini kabul eder." }, { status: 404, headers });
    }

    const slugs = [...new Set((url.searchParams.get("routes") || "").split(","))];
    if (slugs.length > 20 || slugs.some(slug => !/^[a-z0-9-]{1,40}$/.test(slug))) {
      return Response.json({ error: "Geçerli hat kodları gerekli." }, { status: 400, headers });
    }

    const vehicles = {};
    const unavailable = [];
    for (let start = 0; start < slugs.length; start += 5) {
      const batch = slugs.slice(start, start + 5);
      const replies = await Promise.allSettled(batch.map(vehicleLocations));
      replies.forEach((reply, i) => {
        if (reply.status === "fulfilled") vehicles[batch[i]] = reply.value;
        else unavailable.push(batch[i]);
      });
    }
    const status = unavailable.length === slugs.length ? 502 : 200;
    return Response.json({ vehicles, unavailable, updatedAt: new Date().toISOString() }, { status, headers });
  },
};
