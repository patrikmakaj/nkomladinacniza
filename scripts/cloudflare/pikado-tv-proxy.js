/**
 * Cloudflare Worker — posrednik za TV prikaz pikado turnira (/turnir/pikado/tv).
 *
 * Zašto: Challonge API v2.1 na preflight odgovori s CORS zaglavljima, ali na
 * sam GET ne pošalje `Access-Control-Allow-Origin`, pa preglednik ne smije
 * pročitati odgovor. Ovaj Worker dohvati podatke na serveru i vrati ih s CORS
 * zaglavljem. Tajne (client id/secret) ostaju u Workeru, ne na stranici.
 *
 * Postavljanje (Cloudflare dashboard → Workers & Pages → Create → Worker):
 *   1. zalijepi ovaj kod, Deploy
 *   2. Settings → Variables and Secrets:
 *        CHALLONGE_CLIENT_ID      (Secret)
 *        CHALLONGE_CLIENT_SECRET  (Secret)
 *        TOURNAMENT               (Text) npr. dsanizapikadoturnir2026,eafc2027dsanizabozic
 *   3. URL Workera (https://….workers.dev) upiši u src/config/pikado.json → "tvApi"
 *
 * Koji turnir: stranica šalje `?t=<turnir>`, ali Worker pušta samo turnire s
 * popisa u varijabli TOURNAMENT (više njih odvojeno zarezom, npr.
 * `dsanizapikadoturnir2026,eafc2027dsanizabozic`). Bez `?t=` ili s turnirom
 * koji nije na popisu vraća prvi s popisa — Worker se ne može koristiti za
 * čitanje tuđih turnira. Odgovor se drži 60 s u cacheu (5 min prije ždrijeba i
 * nakon kraja), pa ni TV i svi mobiteli zajedno ne troše više od ~60 zahtjeva
 * na sat (limit aplikacije: 500 mjesečno). Kad Challonge ne odgovori, vraća
 * se zadnja dobra kopija.
 */

let token = null;
let tokenExp = 0;

async function getToken(env) {
  if (token && Date.now() < tokenExp) return token;
  const res = await fetch("https://api.challonge.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: env.CHALLONGE_CLIENT_ID,
      client_secret: env.CHALLONGE_CLIENT_SECRET,
      scope: "me tournaments:read matches:read participants:read",
    }),
  });
  if (!res.ok) throw new Error(`OAuth ${res.status}`);
  const body = await res.json();
  token = body.access_token;
  tokenExp = Date.now() + Math.min(Number(body.expires_in) || 3600, 86_400) * 1000 - 60_000;
  return token;
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: CORS });

    const allowed = String(env.TOURNAMENT ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    const asked = new URL(request.url).searchParams.get("t");
    const slug = asked && allowed.includes(asked) ? asked : allowed[0];
    if (!slug) return new Response(JSON.stringify({ error: "TOURNAMENT nije postavljen" }), { status: 500, headers: { ...CORS, "Content-Type": "application/json" } });
    const cache = caches.default;
    const key = new Request(`https://pikado-tv.cache/${encodeURIComponent(slug)}`);
    const stale = new Request(`https://pikado-tv.cache/stale/${encodeURIComponent(slug)}`);
    const hit = await cache.match(key);
    if (hit) return new Response(hit.body, { headers: { ...CORS, "Content-Type": "application/json", "X-Cache": "hit" } });

    try {
      const t = await getToken(env);
      const res = await fetch(
        `https://api.challonge.com/v2.1/tournaments/${encodeURIComponent(slug)}.json?include=participants,matches`,
        {
          headers: {
            "Authorization-Type": "v2",
            Authorization: `Bearer ${t}`,
            "Content-Type": "application/vnd.api+json",
            Accept: "application/json",
          },
        },
      );
      if (res.status === 401) token = null;
      const body = await res.text();
      if (!res.ok) {
        const old = await cache.match(stale);
        if (old) return new Response(old.body, { headers: { ...CORS, "Content-Type": "application/json", "X-Cache": "stale" } });
        return new Response(body, { status: res.status, headers: { ...CORS, "Content-Type": "application/json" } });
      }
      // Dok turnir traje 60 s; prije ždrijeba i nakon kraja 5 min — tada se
      // ništa ne mijenja, a stranicu na mobitelu gleda više ljudi odjednom.
      let ttl = 60;
      try {
        const state = JSON.parse(body)?.data?.attributes?.state;
        if (state === "pending" || state === "complete") ttl = 300;
      } catch {}
      ctx.waitUntil(cache.put(key, new Response(body, { headers: { "Cache-Control": `max-age=${ttl}` } })));
      // Zadnja dobra kopija za slučaj da Challonge ne odgovara ili je limit potrošen.
      ctx.waitUntil(cache.put(stale, new Response(body, { headers: { "Cache-Control": "max-age=86400" } })));
      return new Response(body, { headers: { ...CORS, "Content-Type": "application/json", "X-Cache": "miss" } });
    } catch (err) {
      const old = await cache.match(stale);
      if (old) return new Response(old.body, { headers: { ...CORS, "Content-Type": "application/json", "X-Cache": "stale" } });
      return new Response(JSON.stringify({ error: String(err?.message ?? err) }), {
        status: 502,
        headers: { ...CORS, "Content-Type": "application/json" },
      });
    }
  },
};
