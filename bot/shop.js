// Rotterdam VII-winkel: speler-ID met herstelcode, betalen met iDEAL (via Paddle), aankopen bewaren.
// Draait in dezelfde Cloudflare Worker als de Discord-bot.
//
// Betalen gaat via Paddle: Paddle is de verkoper (merchant of record), regelt iDEAL én de btw. Geen KvK nodig.
//
// Instellen in Cloudflare (Workers > rotterdam7 > Settings > Variables and Secrets):
//   PADDLE_API_KEY         (Secret) – Paddle > Developer tools > Authentication > API key
//   PADDLE_WEBHOOK_SECRET  (Secret) – Paddle > Developer tools > Notifications > (jouw webhook) > Secret key
//   SESSION_SECRET         (Secret, optioneel) – een lange willekeurige tekst, nooit delen
//   PADDLE_CLIENT_TOKEN    (tekst)  – Paddle > Developer tools > Authentication > Client-side token (mag openbaar)
//   PADDLE_ENV             (tekst, optioneel) – leeg/"sandbox" om te testen, "live" voor echt geld
// Zolang een geheim ontbreekt, geeft de winkel netjes "nog niet ingesteld" en blijft de bot gewoon werken.

import { DurableObject } from 'cloudflare:workers';

// Prijzen staan ALLEEN hier (op de server). Het spel toont ze, maar kan ze niet veranderen.
export const CATALOG = {
  car_vortex:    { type: 'car',      name: 'Vortex GT',             price: '2.99', desc: 'Supersnelle sportwagen met neonverlichting.' },
  car_maasraket: { type: 'car',      name: 'Maasraket V8',          price: '1.99', desc: 'Gespierde klassieker met brullende V8.' },
  car_havenbeest:{ type: 'car',      name: 'Havenbeest 4x4',        price: '1.99', desc: 'Onverwoestbare terreinwagen.' },
  wpn_goud:      { type: 'weapon',   name: 'Gouden pistool',        price: '1.99', desc: 'Harder, sneller en glimmend goud.' },
  wpn_storm:     { type: 'weapon',   name: 'Stormgeweer',           price: '1.99', desc: 'Volautomatisch geweer met groot magazijn.' },
  bld_villa:     { type: 'building', name: 'Droomvilla Strandwijk', price: '2.99', desc: 'De duurste villa van de stad, met zwembad.' },
  bld_toren:     { type: 'building', name: 'Kantoortoren aan de Maas', price: '2.49', desc: 'Levert elke speldag € 1.500 op.' },
};

const PADDLE = { live: 'https://api.paddle.com', sandbox: 'https://sandbox-api.paddle.com' };
const PAY_PAGE = 'https://rotterdamvii.nl/betalen.html';
const enc = new TextEncoder(), dec = new TextDecoder();

// ---------- opslag: één Durable Object per speler (sterk consistent, geen database nodig) ----------
export class ShopStore extends DurableObject {
  async get() { return (await this.ctx.storage.get('u')) || { owned: {} }; }
  async grant(item, pay, name) {
    const u = await this.get();
    if (name) u.name = name;
    if (!u.owned[item]) u.owned[item] = { at: Date.now(), pay };
    await this.ctx.storage.put('u', u);
    return u;
  }
  async revoke(item, pay) {
    const u = await this.get();
    if (u.owned[item] && u.owned[item].pay === pay) { delete u.owned[item]; await this.ctx.storage.put('u', u); }
    return u;
  }
}
const store = (env, uid) => env.SHOP.get(env.SHOP.idFromName('u:' + uid));

// ---------- hulpjes ----------
const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const key = s => crypto.subtle.importKey('raw', enc.encode(String(s)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type' };
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', ...CORS } });
const page = (title, msg) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>
<body style="margin:0;display:grid;place-items:center;min-height:100vh;background:#111;color:#fff;font:18px system-ui;text-align:center">
<div><h1 style="color:#ffd23a;font:900 34px system-ui">${title}</h1><p>${msg}</p></div>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });

async function makeToken(env, u) {
  const body = b64u(enc.encode(JSON.stringify({ u: u.id, n: u.name, e: Date.now() + 120 * 864e5 })));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await key(sessKey(env)), enc.encode(body)));
  return body + '.' + b64u(sig);
}
async function readToken(env, req) {
  const t = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const [body, sig] = t.split('.');
  if (!body || !sig) return null;
  try {
    if (!(await crypto.subtle.verify('HMAC', await key(sessKey(env)), unb64u(sig), enc.encode(body)))) return null;
    const p = JSON.parse(dec.decode(unb64u(body)));
    return p.e > Date.now() && /^p[0-9a-f]{24}$/.test(p.u) ? p : null;
  } catch (e) { return null; }
}
// SESSION_SECRET is optioneel: zonder eigen geheim wordt er een sleutel afgeleid van de geheime Paddle-sleutels.
const sessKey = env => env.SESSION_SECRET || ('r7sess:' + env.PADDLE_WEBHOOK_SECRET + ':' + env.PADDLE_API_KEY);
const ready = env => env.PADDLE_API_KEY && env.PADDLE_WEBHOOK_SECRET && env.SHOP;
const paddle = (env, path, init = {}) => fetch((env.PADDLE_BASE || PADDLE[env.PADDLE_ENV === 'live' ? 'live' : 'sandbox']) + path, { ...init, headers: { Authorization: 'Bearer ' + env.PADDLE_API_KEY, 'Content-Type': 'application/json', ...(init.headers || {}) } });
const cents = p => String(Math.round(parseFloat(p) * 100));
// Paddle ondertekent elke melding: Paddle-Signature: ts=...;h1=<hex HMAC-SHA256 van "ts:body">
async function paddleSigOk(env, req, body) {
  const h = req.headers.get('Paddle-Signature') || '', parts = Object.create(null), h1 = [];
  for (const kv of h.split(';')) { const [k, v] = kv.split('='); if (k === 'h1') h1.push(v); else parts[k] = v; }
  const ts = parseInt(parts.ts, 10);
  if (!ts || !h1.length || Math.abs(Date.now() / 1000 - ts) > 300) return false;
  const k = await key(env.PADDLE_WEBHOOK_SECRET);
  for (const sig of h1) {
    if (!/^[0-9a-f]{64}$/.test(sig || '')) continue;
    const bytes = new Uint8Array(sig.match(/.{2}/g).map(x => parseInt(x, 16)));
    if (await crypto.subtle.verify('HMAC', k, bytes, enc.encode(ts + ':' + body))) return true;
  }
  return false;
}
const ownedList = u => Object.keys(u.owned || {}).filter(k => CATALOG[k]);

// ---------- routes ----------
export async function shop(req, env) {
  const url = new URL(req.url), p = url.pathname, origin = url.origin;
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });

  if (p === '/shop/catalog') return json({ items: CATALOG, ready: !!ready(env), ontbreekt: ['PADDLE_API_KEY', 'PADDLE_WEBHOOK_SECRET', 'PADDLE_CLIENT_TOKEN'].filter(k => !env[k]) });
  if (!ready(env)) return p.startsWith('/shop/') ? json({ error: 'De winkel is nog niet ingesteld.' }, 503) : page('Nog niet klaar', 'De winkel van Rotterdam VII is nog niet ingesteld.');

  // 1) Speler-ID. Geen account nodig: de herstelcode IS de sleutel (80 bits willekeur), het ID is er een hash van.
  //    De launcher maakt bij de eerste keer een code aan en bewaart die. Op een nieuwe pc vul je dezelfde code in.
  if ((p === '/shop/register' || p === '/shop/restore') && req.method === 'POST') {
    let code = '';
    if (p === '/shop/restore') { let b = {}; try { b = await req.json(); } catch (e) {} code = String(b.code || '').toUpperCase().replace(/[^A-Z2-9]/g, ''); if (code.length !== 16) return json({ error: 'Deze code klopt niet.' }, 400); }
    else { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', r = crypto.getRandomValues(new Uint8Array(16)); code = [...r].map(x => A[x % 32]).join(''); }
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode('r7:' + code)));
    const id = 'p' + [...h.slice(0, 12)].map(x => x.toString(16).padStart(2, '0')).join('');
    const token = await makeToken(env, { id, name: 'Speler' });
    return json({ token, code: code.match(/.{4}/g).join('-') });
  }

  // 2) Wat heb ik gekocht?
  if (p === '/shop/me') {
    const t = await readToken(env, req);
    if (!t) return json({ error: 'Niet ingelogd' }, 401);
    const u = await store(env, t.u).get();
    return json({ id: t.u, name: t.n, owned: ownedList(u) });
  }

  // 3) Kopen: maak een iDEAL-betaling aan en geef de betaallink terug.
  if (p === '/shop/buy' && req.method === 'POST') {
    const t = await readToken(env, req);
    if (!t) return json({ error: 'Niet ingelogd' }, 401);
    let b = {}; try { b = await req.json(); } catch (e) {}
    const it = CATALOG[b.item];
    if (!it) return json({ error: 'Onbekend item' }, 400);
    if (!b.akkoord) return json({ error: 'Je moet akkoord gaan met direct leveren.' }, 400);
    const u = await store(env, t.u).get();
    if (u.owned[b.item]) return json({ error: 'Heb je al!' }, 409);
    const r = await paddle(env, '/transactions', {
      method: 'POST',
      body: JSON.stringify({
        items: [{ quantity: 1, price: {
          name: it.name, description: it.name, tax_mode: 'internal',               // prijs is inclusief btw
          unit_price: { amount: cents(it.price), currency_code: 'EUR' },
          product: { name: 'Rotterdam VII – ' + it.name, description: it.desc, tax_category: 'standard' },
        } }],
        currency_code: 'EUR',
        custom_data: { uid: t.u, item: b.item, name: t.n },
      }),
    });
    if (!r.ok) return json({ error: 'Betaling starten lukte niet. Probeer het later opnieuw.' }, 502);
    const tx = (await r.json()).data || {};
    const url = (tx.checkout && tx.checkout.url) || (env.PAY_PAGE || PAY_PAGE) + '?_ptxn=' + encodeURIComponent(tx.id);
    return json({ url, id: tx.id });
  }

  // Instellingen voor de betaalpagina op de website (geen geheimen).
  if (p === '/shop/config') return json({ token: env.PADDLE_CLIENT_TOKEN || '', env: env.PADDLE_ENV === 'live' ? 'production' : 'sandbox', klaar: origin + '/shop/klaar' });

  // 4) Paddle meldt een betaling of terugbetaling. Handtekening controleren, en de betaling zelf nog eens ophalen bij Paddle.
  if (p === '/shop/webhook' && req.method === 'POST') {
    const body = await req.text();
    if (!(await paddleSigOk(env, req, body))) return new Response('ongeldig', { status: 401 });
    let ev = {}; try { ev = JSON.parse(body); } catch (e) { return new Response('ok'); }
    const d = ev.data || {};
    if (ev.event_type === 'transaction.completed' || ev.event_type === 'transaction.paid') {
      if (!/^txn_[A-Za-z0-9]+$/.test(d.id || '')) return new Response('ok');
      const r = await paddle(env, '/transactions/' + d.id);
      if (!r.ok) return new Response('later', { status: 500 }); // Paddle probeert het dan opnieuw
      const tx = (await r.json()).data || {}, m = tx.custom_data || {}, it = CATALOG[m.item];
      const pr = tx.items && tx.items[0] && tx.items[0].price && tx.items[0].price.unit_price;
      if (it && /^p[0-9a-f]{24}$/.test(String(m.uid)) && (tx.status === 'completed' || tx.status === 'paid') && pr && pr.currency_code === 'EUR' && pr.amount === cents(it.price))
        await store(env, String(m.uid)).grant(m.item, tx.id, m.name);
    }
    if ((ev.event_type === 'adjustment.created' || ev.event_type === 'adjustment.updated') && d.status === 'approved' && (d.action === 'refund' || d.action === 'chargeback')) {
      const r = await paddle(env, '/transactions/' + d.transaction_id);
      if (r.ok) { const tx = (await r.json()).data || {}, m = tx.custom_data || {}; if (CATALOG[m.item] && /^p[0-9a-f]{24}$/.test(String(m.uid))) await store(env, String(m.uid)).revoke(m.item, tx.id); }
    }
    return new Response('ok');
  }
  if (p === '/shop/klaar') return page('Bedankt! 🎉', 'Je betaling wordt verwerkt. Ga terug naar Rotterdam VII: je aankoop verschijnt binnen een paar seconden in de Winkel-app op je telefoon.');

  return null; // geen winkel-route
}
