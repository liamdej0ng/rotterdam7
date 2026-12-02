# Winkel instellen (betaalde auto's, wapens en gebouwen)

Spelers kopen items in de **Winkel-app** op hun telefoon in het spel. Ze hebben geen account nodig: de launcher maakt een speler-ID met een herstelcode (voor een andere pc). Ze betalen in hun browser met iDEAL, via **Paddle**.
Paddle is de officiële verkoper (merchant of record): Paddle regelt de betaling, de btw en terugbetalingen. Je hebt geen KvK nodig.
Aankopen worden op de server bewaard (Cloudflare Worker `rotterdam7`, in een Durable Object), dus ze werken op elke pc.

## Eenmalig instellen

1. **Paddle (eerst sandbox, om te testen)**: maak een account op sandbox-vendors.paddle.com.
   - *Checkout > Checkout settings*: zet **iDEAL** aan, en zet de *Default payment link* op `https://rotterdamvii.nl/betalen.html`.
   - *Developer tools > Authentication*: maak een **API key** en een **Client-side token**.
   - *Developer tools > Notifications*: maak een notificatie naar `https://rotterdam7.liamdejong47.workers.dev/shop/webhook` met de events
     `transaction.completed`, `adjustment.created` en `adjustment.updated`. Kopieer de **Secret key**.
2. **Cloudflare**: Workers > `rotterdam7` > *Settings* > *Variables and Secrets*:
   - Secrets: `PADDLE_API_KEY`, `PADDLE_WEBHOOK_SECRET`, `SESSION_SECRET` (een lange willekeurige tekst, minstens 40 tekens).
   - Tekst: `PADDLE_CLIENT_TOKEN` (de client-side token) en `PADDLE_ENV` = `sandbox`.
3. Zet het worker-adres in `update.json` bij `"shop"`.

**Echt geld (live):** maak een gewoon Paddle-account aan (vendors.paddle.com) en laat het goedkeuren. Paddle controleert je identiteit en de website rotterdamvii.nl (met de prijzen en de pagina voorwaarden.html).
Herhaal daarna stap 1 in het live-account, vervang de sleutels in Cloudflare en zet `PADDLE_ENV` op `live`.

Zolang een sleutel ontbreekt, laat de winkel "nog niet ingesteld" zien. De Discord-bot blijft gewoon werken.

## Prijzen en items
- Prijzen staan **alleen** in `bot/shop.js` (`CATALOG`). Pas ze ook aan in `voorwaarden.html`.
- Hoe de items eruitzien en werken staat in het spel (`v171.js`).
- Paddle rekent ongeveer 5% + $0,50 per aankoop. Items onder de € 1,99 leveren daardoor weinig op.

## Hoe een aankoop loopt
1. De speler kiest een item, vinkt "meteen leveren / geen bedenktijd" aan en klikt op *Betalen met iDEAL*.
2. De server maakt een transactie bij Paddle aan. De browser opent betalen.html, waar het betaalscherm van Paddle verschijnt.
3. Paddle stuurt een ondertekende melding naar `/shop/webhook`. De server controleert de handtekening, haalt de betaling zelf op bij Paddle en zet het item op het account.
4. Het spel ziet het item binnen een paar seconden. Bij een goedgekeurde terugbetaling of terugboeking verdwijnt het item weer.
