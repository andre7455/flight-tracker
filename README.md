# Waypoint · Live flight tracker

A map-first flight tracker built with Leaflet and a small Node.js backend. Live aircraft are drawn over a geographic map—not a radar display. Runs as **two Docker containers**, with the frontend on **port 80** and a private API backend. No paid API key is required for anonymous live **flight** tracking. The sidebar **Flights / Boats** switch adds AIS boat tracking; Boats requires one free server-side AISStream API key. Existing flight tracking remains available without it.

## Run

Install and start Docker, then run:

```sh
docker compose up --build -d --remove-orphans
```

`--remove-orphans` also migrates the former single-service deployment by removing its old container, which otherwise still occupies port 80. It does not remove images or volumes.

Open **http://localhost**. The initial image build needs internet access. On startup or reload, the app reads the shared backend watch list and restores **Followed flights** and the selected watch when available (see below); otherwise it starts in **My flight**. Personal tracking automatically saves a backend watch—no separate Save click is required. Saved watches continue polling in the backend independently of the UI. **Explore all** explicitly enables the surrounding-traffic view.

```sh
docker compose logs -f             # Logs

docker compose down                # Stop

docker compose up --build -d        # Apply code/config changes
```

Port 80 must be available. `frontend` runs non-root Nginx on container port 8080, published as host port 80. `backend` runs the Node.js API on port 8080 **without any host port binding**. Both have read-only runtime filesystems except the backend's writable `/app/storage` mount for saved followed flights and boats, plus dropped capabilities, bounded logs, and their own local health checks. Nginx uses a 16 MB `/tmp` tmpfs; credentials exist only in the backend environment. Health checks do not contact external providers.

## Architecture, storage, and API usage

```mermaid
flowchart TD
    Browser[Browser] --> Frontend[Frontend: Nginx on port 80]
    Frontend -->|Same-origin /api requests| Backend[Backend: private Node.js API]
    Backend --> Cache[Shared bounded in-memory caches]
    Cache -->|Cache misses only| Providers[External data providers]
    Backend --> Followed[Saved followed-flight scheduler]
    Followed -->|Target polls through shared lookup service| Providers
    Followed --> Storage[JSON store: followed-data volume]
```

- Nginx serves the UI and local Leaflet assets, including native `.mjs` modules. It proxies `/api/*` without changing paths/query strings. It does **not** cache API responses or serve stale API data; source errors and retry headers pass through. Backend connection failures return explicit JSON `503` errors.
- The backend image contains API modules and reference/configuration data, not frontend files or Leaflet. `SERVE_STATIC=false` disables its static routes. Docker DNS is re-resolved so the frontend can recover when the backend container is recreated.
- One backend instance shares its provider caches and in-flight requests across browser clients. A fresh area snapshot can satisfy smaller fully contained views, and a focused aircraft lookup can reuse that snapshot when it actually contains the aircraft. A regional absence never pretends to establish worldwide absence.
- Filtered/cache-hit responses keep the original provider timestamp and original 15-second cache deadline. They never renew the life of old data. Aircraft freshness is still checked against the strict 30-second limit. Disjoint/partially overlapping views may still require new calls.
- There is **no background global-data poller**. Explore all live requests are driven by active visible clients. **Personal tracking automatically creates shared backend watches**, whose target poller runs independently of every frontend, including when all browsers are closed. Saved-watch list/detail reads touch only backend cached state: they start no target polls, history fetches, or per-browser provider requests. Reference/photo/history/weather lookups remain separately on demand with their own bounded caches, coalescing, and throttling. Health checks and airport catalog lookups consume no external API credits. Splitting containers alone does not reduce provider calls—the shared request/cache reuse does.
- **Unsaved Explore selection trails stay in browser RAM:** at most **80 observed points for the selected airborne aircraft only**, not trails for every aircraft in the area. A fresh `onGround` report immediately drops this preview trail; takeoff starts a new one. Deselecting, switching aircraft, losing coverage, or expired data also discards it. These unsaved paths never enter localStorage or a server/disk archive. Ordinary personal tracking and Explore's **Follow aircraft** instead use durable backend-owned watches and trails, described below. Old browser-only trails cannot be recovered or imported retroactively.
- Provider caches and cooldowns live in RAM and reset when the backend restarts; **persisted followed-flight watches and recordings are not caches** and survive restarts. The reference airport catalog and permitted-radio configuration are static read-only files, separate from recordings. Provider historical flight records are retrieved from the provider, not reconstructed from retained paths.
- Docker configures `FOLLOWED_DATA_PATH=/app/storage/followed.json` on the named volume **`followed-data`**, mounted at `/app/storage`. The backend atomically writes a bounded **20 MB JSON store**; the rest of its runtime filesystem remains read-only. Saved watches and trails survive container restarts and rebuilds. `docker compose down` retains the volume. **Warning: `docker compose down -v` deletes the volume and its recordings.**
- Run **one writer backend instance only**; do not run replicas sharing this JSON file. Separate replicas also have independent provider caches and can increase quota consumption. All frontends using the same backend see and can mutate the same saved watches; they are not private per-browser records.

To update only the frontend **without restarting the API or losing its cache**:

```sh
docker compose up --build -d --no-deps frontend
```

For backend/configuration changes, rebuild/recreate `backend`; the running frontend reconnects through the same API URLs. Check services independently:

```sh
docker compose ps
docker compose logs -f frontend backend
curl --fail http://localhost/healthz       # Frontend only
curl --fail http://localhost/api/health   # Proxied backend health
```

## Track one person's flight — no API key

1. Leave **My flight** selected. Choose **Flight number**, enter the operating airline's number (for example `BA123`), and click **Find flight**. Search runs only on submission, not each keystroke.
2. The backend looks up ADSBDB's **recorded route**, including the operating callsign and reference departure/destination when available. This is **not a confirmed itinerary, flight plan, schedule, or current destination**. It has no date-specific aircraft assignment; confirm flight/date/route with the airline. Codeshares and alphanumeric operational callsigns may not resolve.
3. The flight-number lookup remains **reference only** until you click **Track this flight**. That click automatically sends `POST /api/followed` for the operating callsign; the backend looks for it through the key-free ADSB.lol API. Only an exact match with a current position is displayed. No separate Save click is required.
4. Once found, tracking pins to the aircraft's **ICAO address**. It keeps watching that airframe even if its callsign changes or coverage temporarily disappears. It does not automatically switch to a replacement aircraft. Start a new lookup if the airline changes aircraft.
5. If you already know an aircraft's callsign, registration, or ICAO hex address, select that lookup type and click **Find flight** to automatically create the backend watch with `POST /api/followed`. This can show its preceding leg **if it is currently reporting**. Knowing a flight number alone does not reveal the aircraft assigned to a future departure. The app does **not** infer an inbound assignment, turnaround, expected delay, or arrival time from historical patterns.

My flight mode never falls back to a regional/global OpenSky scan. Panning/zooming does not fetch other aircraft. In the production configuration, shared followed flights are enabled: ordinary personal tracking is durable automatically, not a temporary page-memory preview. The backend owns target polling, aircraft pinning, and all saved-position collection; periodic frontend updates only read `GET /api/followed?trails=1` and the selected `GET /api/followed/:id`.

## Saved followed flights

Personal **Find flight** submissions for callsign, registration, or hex, and **Track this flight** after a flight-number route lookup, automatically create a backend recording. In **Explore all**, selecting an aircraft alone remains unsaved; clicking **Follow aircraft** automatically posts its known hex address and label and opens the saved watch. **No extra Save click is required.** Saving sends only `kind`, `value`, and `label`—never client-supplied positions, a path, or a trail. Once the backend matches an aircraft, it pins that hex address and does not switch airframes when the callsign changes. Duplicate saves reuse the shared watch rather than creating independent recordings.

On startup/reload, the frontend reads `GET /api/followed?trails=1` and the selected watch's `GET /api/followed/:id`, then automatically opens **Followed flights**. Selection prefers the last selected watch UUID, stored in localStorage **only as a pointer**; if that watch is unavailable, it chooses the newest active watch, then a retained landed watch. No coordinates or paths are stored in browser storage. All frontends connected to the same backend see the same watches and backend-recorded paths; restore reads do not fetch provider history or initiate new target polls.

**Followed flights** displays followed aircraft together, deduplicated by ICAO address. Fresh aircraft use normal colors; missed/expired updates retain the last genuine observed position as a **red, explicitly last-known marker** with its age. Opening the tab, clicking its already-active tab, selecting a recording, or using **Show all aircraft** restores a fleet overview with room for the details card. In overview, aircraft moving offscreen or behind the card trigger a refit even when fleet membership is unchanged. Wide/global fleets can zoom out below level 2 without the usual map bounds forcing markers behind the card; normal Explore/boat map limits return when leaving Followed flights. On mobile the scrollable details card is capped at 40% of the map height so the fleet stays visible above it. Manual pan/zoom suspends automatic movement-based refitting until the next overview action. Followed aircraft have full-size icons and persistent callsign badges in a dedicated layer above airport markers, so an airport cannot cover a followed plane. Aircraft and badge clicks take priority over an airport directly underneath; other airport markers remain usable. Nearby fleets can fit as close as zoom 12 instead of being held at zoom 7 with overlapping aircraft. All followed recordings’ historical paths are drawn simultaneously, each kept separate with its own coverage gaps and smooth altitude colors. Selecting an aircraft from the map, live list, or saved recordings changes only its details; it does not hide any other path. The overview fits both aircraft positions and full recorded paths, including retained landed recordings. **Show all aircraft** restores the fleet overview and disables camera centering. Never-observed waiting watches have no marker. Landed watches retain their recorded path but no aircraft marker. Expired observations are labeled historical, never live. One collection read with `?trails=1` supplies all recorded paths. No per-unselected-aircraft detail requests or extra provider calls are needed; this increases response size, not provider polling.

In saved mode, **Keep centered** / **Stop centering** control only the camera; centering is off by default. Closing details leaves all aircraft and recorded paths visible. Removing a watch or expiry of its landing-retention period removes only that watch’s path. Explicit single-aircraft centering survives ordinary data refreshes and coverage gaps. Returning to **Followed flights**, selecting a recording, or clicking **Show all aircraft** disables single-aircraft centering and restores the fleet overview. Toggling centering, closing the details card, changing modes, or closing the browser does **not** delete a watch or stop backend collection. **Remove** is the explicit action that stops and deletes the shared backend watch (apart from its normal landing lifecycle).

### Fullscreen followed-flight view

Click the **Enter fullscreen** corner icon in the **map toolbar beside GPS and airports**. It is available in aircraft mode without opening the sidebar, including on mobile; from My flight or Explore it opens Followed flights and enters fullscreen in one click. A compact card rail stays **beside** the map, with every followed aircraft and every recorded path visible. Cards show live/last-known/waiting/landed state, available live altitude/speed, observation age for last-known aircraft, and recorded-point counts. Fullscreen shows only compact cards and basic controls: the Departure & arrival details lookup, expanded selected-flight details, and long overview text are hidden. They return in the normal view when fullscreen is closed. The view supports dark mode and narrow mobile screens. Single-aircraft camera controls are hidden in this fleet-focused layout; **Show all aircraft** restores the full aircraft-and-history overview after a manual map gesture.

**Exit fullscreen**, Escape, native browser fullscreen exit, or switching away from Followed flights restores the ordinary layout without deleting recordings. Browsers that deny or lack the Fullscreen API still get a viewport-filling focus layout. Fullscreen is local to that browser, not a backend setting.

### Scraped flight origin and destination — no API key

In the **normal Followed flights view**, use the visible **Departure & arrival details** form above the saved-flight cards, or click **Look up departure & arrival** in the selected aircraft card to open and focus it. On mobile the shortcut opens the flight drawer too. Enter the airline’s public flight number (for example **BA117**) and its departure date, then click **Look up flight**. Selecting a followed aircraft prefills its reported callsign when available. ICAO operational callsigns are resolved to a public flight number through ADSBDB only when that mapping exists; if unresolved, enter the marketing/operating public number yourself. No flight number is guessed from a transponder address, registration, or arbitrary label.

The backend reads ordinary public **FlightStats** HTML and matches **both flight number and date** before displaying origin/destination airports, published status, and separate **scheduled / estimated / actual** departure and arrival times. Timezone abbreviations remain as published, without conversion; unknown actual times stay **Not reported**, never copied from estimates. The result shows the requested date, resolved public flight number, source link, and retrieval time. Public-page coverage is limited (the current page advertises a three-day past/future window), so some flights/dates are unavailable. Page layout changes, blocked requests, identity mismatches, and outages produce explicit errors rather than another flight’s or date’s route.

This is a **date-specific public reference**, not proof that the aircraft currently selected on the map is assigned to that flight. It never feeds scraped coordinates into the live tracker, changes backend follows, or alters observed trails. It is available in the normal view only; fullscreen keeps the rail card-only. Entering/exiting fullscreen preserves form values and results. Typing a different flight/date or changing the selected aircraft clears pending/old results; ordinary five-second tracking updates preserve manual form input and do not scrape again.

Only form submission triggers lookup. All frontends share a bounded **200-entry** backend cache (**five minutes** for results; **60 seconds** for unavailable entries), coalesced identical requests, one public request start per second, at most two active source requests, a **1 MiB** body limit, and an overall deadline. Source failures back off, and 403/429 pauses are at least **60 seconds**, honoring longer `Retry-After` values. No API key, paid service, authentication bypass, or new runtime dependency is involved. This is best-effort website parsing, not an uptime guarantee.

### Refresh cadence and provider limits

Visible Followed flights clients check the shared backend every **5 seconds** by default, or every **1 second** while any fresh airborne watch has a one-second backend polling interval, in both normal and fullscreen layouts. Normal collection reads already contain the selected watch and all paths, so they no longer make a redundant selected-detail GET. Unchanged trail geometry is reused. Hidden/offline clients stop polling, backend-read failures retain a **15-second** default retry delay, and longer `Retry-After` cooldowns still apply.

**Altitude-adaptive external polling:** faster polling requires the aircraft to be within **5 km of a known airport** as well as below the altitude threshold. The independent backend uses provider altitude in **metres**, not height above terrain:

| Reported altitude and airport proximity | Requested interval |
| --- | --- |
| Outside 5 km, or proximity cannot be established | 15 seconds |
| 1,000 m or above, or unknown | 15 seconds |
| Within 5 km and below 1,000 m (at least 500 m) | 10 seconds |
| Within 5 km and below 500 m (at least 100 m) | 5 seconds |
| Within 5 km and below 100 m | 1 second |

Proximity is horizontal great-circle distance from the aircraft to the airport's mapped reference coordinates (inclusive at 5,000 m), not distance to a runway boundary. The check uses all validated large and medium airports in the bundled OurAirports catalog, independent of map zoom, visible markers, or list limits. It makes no external API requests and needs no key. Missing/invalid position or unavailable airport data disables acceleration but does not hide otherwise valid flight data.

The interval is recalculated after each successful observation, on descent and climb, including when entering or leaving the airport radius. Thresholds are strict: exactly 100 m uses five seconds, exactly 500 m uses ten seconds, and exactly 1,000 m uses fifteen seconds. Waiting/ground/missing targets still use **60 seconds**, errors use **60 seconds or longer**, and confirmed landings stop polling. Unknown or stale altitude never enables faster polling.

Followed positions use **ADSB.lol**, not OpenSky. Local list/detail reads never trigger provider calls or spend OpenSky credits. Faster backend polling does increase ADSB.lol usage; the altitude-and-proximity-dependent target-cache TTL prevents the old 15-second cache from masking faster observations. All watches share sequential polling with at least **one second between provider request starts**; with several due watches, individual intervals can be longer. Provider cooldowns and `Retry-After` always take priority, and feed timestamps may update more slowly than requests. No position is fabricated or extrapolated. ADSB.lol's public documentation does not publish a numeric daily-credit budget or unlimited-service guarantee, so the app cannot promise it will never be throttled. Explore's separate OpenSky cadence and limits are unchanged.

One-second list reads increase browser-to-backend full-path traffic compared with the default five-second reads; that is distinct from upstream API usage. Backend storage and trail bounds still apply.

A failed save is clearly marked **UNCONFIRMED**, never silently replaced with temporary browser-only tracking. A save-retry button is shown only while saving is unconfirmed; do not assume a watch is durable until backend confirmation.

- **Independent polling:** the backend polls up to **10 watches**, sequentially, with at least **one second between provider requests**. Airborne targets use the **15/10/5/1-second altitude bands** above; waiting, ground, missing, or error states use **60 seconds**, or a longer provider cooldown. List/detail reads make **zero upstream calls**. Frontend visibility, offline status, closing a browser, closing a card, mode changes, and camera controls do not stop saved recordings.
- **Landing and removal:** the backend must first observe the aircraft airborne. Only a subsequent **fresh provider-reported ground state** marks it landed and stops polling. It never infers landing from low altitude, speed, or coverage gaps. The record and trail remain for **one hour from detected landing**, then are deleted. Watches that never receive data or never take off require manual **Remove** and may otherwise run indefinitely. **Remove** deletes the shared saved watch and its recording for every frontend; it is not the same as stopping camera centering or closing the card.
- **Observed history, not a reconstructed route:** recording begins with the backend's **first observed position after automatic watch creation**. It does not import an unsaved Explore trail or retroactively fetch earlier positions. Earlier browser-only trails that were never recorded by the backend cannot be recovered. Historical observed paths remain through coverage gaps and landing, with line breaks across gaps **greater than 30 seconds** or the dateline. No extrapolation bridges missing observations. Trails are capped at **10,000 points**, downsampled with endpoints preserved, and marked **sampled** when reduced.
- **Flight-phase badges:** every followed-aircraft card, including fullscreen, shows **Landed**, **Lost**, **Cruising**, **Climbing**, or **Descending** when supported by observations. The backend fits an altitude/time trend to the last **three distinct airborne position reports**: above +0.5 m/s is Climbing, below −0.5 m/s is Descending, and the inclusive ±0.5 m/s band is Cruising (near-level observed flight, not a confirmed operational cruise phase). This accounts for variable polling intervals and ignores the provider's vertical-rate field. Three samples are retained separately from the downsampled path and persist across restarts, without extra API calls. Cached reports with the same position timestamp do not count again. Ground samples, missing/error updates, unknown altitudes, or gaps over 30 seconds prevent an unsupported trend; cards show **Collecting data** until three usable airborne observations are available. Landed requires the existing confirmed ground-after-flight state, while unavailable/stale telemetry shows Lost and preserves the separate not-live label. Lost means lost telemetry, not an inferred landing. Older recordings start collecting new samples without reconstructing pings from historical trails.
- **Altitude-colored paths:** observed trail points now retain their provider-reported altitude in meters. The solid historical path smoothly transitions from **green at 0 km**, through **yellow at 5 km** and **red at 10 km**, to **black at 15 km and above** (about 49,200 ft). Typical airliner cruise is around 10–12 km; 15 km is the top of the color scale, not a universal cruising limit. A pale halo keeps high-altitude black segments readable on dark maps. Canvas gradients blend the altitude colors between observed endpoints, including intermediate scale colors; only the visual color is interpolated, not flight data. An unknown endpoint produces a neutral gray segment. Older recordings remain compatible but their missing historical altitudes stay unknown—nothing is backfilled from the aircraft's current altitude. Coverage gaps and dateline crossings remain broken. Flight telemetry keeps feet and knots and also shows altitude in kilometers (rounded to 0.01 km) and speed in km/h (rounded to the nearest whole km/h), including normal/fullscreen cards and live lists. Missing readings remain unknown; stale readings are not presented as current. No additional provider calls are required.
- **Live marker versus last known:** live data still requires snapshot, position, and contact timestamps all strictly **under 30 seconds old**, allowing at most **five seconds of future clock skew**. **Only in Followed flights**, expiry, missed/provider-error updates, failed backend reads, hidden tabs, and offline status keep the last observed marker **red**, labeled **LAST KNOWN · NOT LIVE** with its observation time and age. Current altitude/speed/airborne claims are withheld. Coordinates are not extrapolated, path samples are not added without observations, and fresh recovery restores normal colors. Camera centering can stay on the retained coordinates. Last-known observations are stored separately in the backend and survive reload/restart; summaries carry `lastKnown: { flight, time }` or `null`, while the existing `flight`/`time` fields remain fresh-only. Failed reads retain already-observed client data as historical, never silently live. Removal, normal expiry of a landed recording, or a confirmed landed state removes its marker. Explore and legacy unsaved personal tracking still clear expired/failed positions; boats retain their existing freshness rules.

Saved watches are shared and unauthenticated by default. Use non-sensitive labels: do not put passenger names or other personal information in them. Add authentication and TLS before exposing this shared service publicly.

Routes use a bounded 15-minute reference cache (60 seconds for no result). Target snapshots use a bounded cache with an altitude-and-proximity-dependent **15/10/5/1-second TTL** for airborne aircraft (15 seconds outside the airport radius, when proximity is unavailable, or for missing/ground targets), with freshness checked on every serve and no sliding expiry. Concurrent identical requests share one upstream call. Each new lookup service admits at most one uncached request per second and two concurrent requests, has deadlines, pauses at least 15 seconds after failures, and honors `429 Retry-After` with a minimum 60-second cooldown. These safeguards reduce load but **do not guarantee unlimited availability or implement a daily credit budget**. Caches and cooldowns reset on backend restart; do not run multiple replicas to bypass limits.

ADSB.lol data is licensed under [ODbL 1.0](https://www.adsb.lol/docs/open-data/api/); the UI attributes the position source separately from ADSBDB route reference data. Coverage and availability vary. No key is needed for these new lookups. Optional OpenSky history still requires eligible credentials and is overnight historical data, not an inbound aircraft-assignment feed. Airport-pair schedule search is not supported by these sources; use the flight number, radio callsign, registration, or ICAO address.

## Boats — live AIS tracking and saved follows

Use the sidebar **Flights / Boats** switch to enter Boat mode. Flights retains its existing My flight, Explore all, airport, and followed-flight functionality; boat tracking has its own UI, provider, freshness rules, and saved records. With a configured key, Boat mode defaults to **live area browsing** for the current map viewport.

### Public voyage details — no API key

For **destination, estimated arrival, last reported port, and published departure/arrival times**, enter a nine-digit MMSI and click **Voyage details · no API key**. The same button is available in a selected vessel’s card. This works without AISStream credentials and is independent of live tracking.

The backend reads the ordinary public [VesselFinder](https://www.vesselfinder.com/) vessel page, verifies its MMSI, and returns only voyage reference text. It **does not scrape or ingest live coordinates**, open an AIS subscription, create a follow, or infer an arrival. Last port is labeled **not a confirmed voyage origin**; ETA is **estimated**, not actual arrival. Source display dates are retained verbatim—missing years/time zones are never guessed. Unknown fields stay unavailable. The card shows the public source link, retrieval time, and the source’s associated AIS-report age when published; a newly retrieved page may contain old reports.

Only explicit lookup clicks fetch voyage details. All frontends share a bounded **200-entry** backend cache: **15 minutes** for results and **60 seconds** for no result. Identical in-flight requests coalesce; uncached starts are paced at **one per second**, with at most **two concurrent** requests. Responses are capped at **512 KiB**, requests have deadlines, and redirects are limited to verified VesselFinder vessel pages. Blocked/rate-limited pages back off for at least 60 seconds and honor `Retry-After`; no challenge bypass or login is attempted. Layout changes or identity mismatches return an explicit error rather than unrelated data. This is best-effort website parsing, not a guaranteed schedule API; live AIS and saved recordings are unaffected by its availability.

### Free AISStream setup

1. Open the official [AISStream site](https://aisstream.io/), sign in with GitHub, and generate a free API key.
2. Add this line to your local `.env`, replacing the placeholder with your key (do not commit it):

   ```dotenv
   AISSTREAM_API_KEY=your_aisstream_key
   ```

3. Compose passes `AISSTREAM_API_KEY` **only to the backend environment**. Recreate that container to apply the key:

   ```sh
   docker compose up -d --force-recreate backend
   ```

The key never belongs in frontend code, browser requests, or a public configuration response. No key is bundled. Without configuration, the live boat API returns **503 `AIS_NOT_CONFIGURED`**, and the UI explains that AISStream needs a server key; it never substitutes fake vessels. Saving an MMSI and reading saved history still work without live coverage. No real key was available for implementation validation: fixture and mocked-provider checks are not proof of live account access or geographic coverage.

### Finding and following boats

- **Area browsing:** pan or zoom to receive fresh AIS reports for the viewport. Search filters already received **name, MMSI, callsign, and destination** locally; it is not a worldwide vessel directory.
- **Exact MMSI:** enter a **nine-digit MMSI** for a global target preview, coverage permitting. An empty result means no fresh report was received, not that the vessel does not exist or has arrived.
- **Details and camera:** selecting a vessel opens its reported speed (knots), course, heading, position/time, navigation status, callsign, IMO, ship type, draught, destination, and ETA where available. **Follow vessel** keeps it centered through fresh movement and zoom; stopping the local camera does not remove a saved backend watch.
- **Reference, not itinerary:** destination and ETA are self-reported AIS static data, not verified routes, port schedules, or preassigned vessels. AIS ETA provides **month/day and UTC time, no year**. Unknown fields remain unavailable.
- **Strict current positions:** only position reports with provider **`MetaData.time_utc` strictly under 180 seconds old**, and at most **five seconds in the future**, qualify as live. Flights keep their separate **30-second** rule. Static-report coordinates never create or refresh a position. There is no extrapolation or stale-live fallback; connection/request failures, expiry, hidden tabs, and offline status clear live vessels while saved historical points remain historical. Ships report more slowly than aircraft, especially when moored, so a real vessel may disappear from the live display between reports.

### Shared streams, limits, and storage

A single backend uses **up to two shared AISStream WebSockets**: one subscribes to the union of active viewers' viewport boxes, and one uses global bounds with the unique MMSIs from saved watches and unsaved exact-target previews. Browser snapshots read the backend about every **10 seconds** while visible; extra viewers do not create extra upstream sockets or per-viewer provider polling. AIS messages drive saved recordings through backend data events. Unsaved viewer leases expire after **45 seconds** without renewal and are explicitly dropped on hide, page exit, or mode switch. Saved watches continue with **all browsers closed**.

The only new runtime dependency is **`ws` 8.22.1**, needed for the backend WebSocket client with **per-message deflate compression**. This is not a browser WebSocket or an extra provider SDK. The official [AISStream documentation](https://aisstream.io/documentation) specifies at most **three open connections per IP/account**, subscription updates **no more than once per second**, and at most **200 unique nine-digit MMSI filters** per subscription. The implementation spaces updates by at least 1.1 seconds and shares a 200-target budget across active saved and preview MMSIs. There is **no arbitrary 10-boat watch cap** and no published daily request-credit allowance to promise. Separate backend instances share neither sockets nor limits; do not use replicas to evade provider restrictions. Compression negotiation failure is reported because uncompressed bandwidth limits can drop messages.

Live and static-reference caches are each bounded to **20,000 vessels**. These resource bounds, shared sockets, and filtering reduce load; they do **not** guarantee unlimited coverage, delivery, or availability.

Enter an MMSI and choose **Save to followed boats**, even before receiving a position. **Followed boats** is shared across all frontends on the backend; duplicate saves reuse the same MMSI record. The backend accepts only the MMSI and an optional non-sensitive label, never browser-supplied trails.

- **Persistence:** Docker sets `BOAT_DATA_PATH=/app/storage/boats.json` on the existing **`followed-data`** volume, alongside (not replacing) `followed.json`. The CLI defaults to **`.runtime/boats.json`**; override `BOAT_DATA_PATH` with another writable path if needed. Atomic JSON writes have a **25 MB** bound, **10,000 points per watch**, and **100,000 points globally**. Up to **200 unique active saved/preview MMSIs** share the provider's target-filter budget; retained arrivals no longer consume that budget. Downsampling is marked `sampled`, preserves endpoints, and retains gap breaks. Use one writer backend only. Restarts/rebuilds retain the volume; **`docker compose down -v` deletes both boat and flight recordings**.
- **Observed history only:** recording starts with backend observations **after saving**, not the preview's earlier points or retroactively retrieved voyages. Gaps over 180 seconds and dateline crossings break the path; missing movement is never invented.
- **Arrival/removal:** only a fresh AIS **navigation status 5 (Moored)** after the backend has observed **0 (under way using engine)** or **8 (under way sailing)** marks arrival. The saved watch then stops contributing its MMSI to the target filter, retains its record/trail for **one hour**, and is deleted. Another active preview may still request that MMSI. Anchoring, low speed, and disappearance are **not arrival**. Class B reports with unknown navigation status, watches never observed underway, and never-seen targets require manual **Remove**. Removing deletes the shared record for everyone.

Core boat support covers area tracking, exact-MMSI preview, selected details, follow-camera behavior, persistent observed paths, and a separate key-free public voyage-reference lookup. There is currently **no source for boat photographs, port arrival/departure boards, marine weather, marine radio, or prior voyages**. Boat mode does not claim full aviation-data parity. Do not use AIS observations for navigation or safety-critical decisions.

## Features

- Geographic map with aircraft positions and headings, city labels, and region shortcuts.
- Selectable airport markers, a layer toggle, and worldwide airport search by ICAO/IATA code, name, or city. Includes 5,032 genuine large/medium airports from the bundled public-domain OurAirports snapshot; no key or external runtime lookup needed.
- Airport **Arrivals** / **Departures** tabs for a selected completed UTC day, clearly labeled as historical OpenSky observations—not live schedules or airport boards.
- Airport **Weather** tab with key-free NOAA METAR observations: temperature, dew point, wind/gusts, visibility, pressure, reported flight category, cloud layers, ceiling when reported, UTC observation time, and raw report.
- Canvas-rendered aircraft for dense airspaces, with hover labels and click-to-select details.
- Reference aircraft photographs on selection, matched by ICAO address through Airport-Data.com, with visible photographer credit and original-photo links. No stock-image fallback.
- Airport **ATC radio** tab with an airport-specific LiveATC directory link, plus a native player for explicitly permission-confirmed, locally configured public feeds. No autoplay, guessed stream URLs, or claims of verified coverage.
- **Follow aircraft** in Explore automatically saves the selected aircraft's known hex and label to the backend and opens its saved watch. **Keep centered** / **Stop centering** then control map centering through fresh movement, zoom, and resizing without removing the watch. Camera choice survives refreshes and data gaps; clicking the active Followed flights tab or selecting a recording restores the fleet overview; expired followed positions turn red and are labeled last known while the watch and recorded path remain. No movement is predicted.
- Search by callsign, ICAO transponder address, or registration country within the current map area.
- Airborne/ground filters and callsign, altitude, and speed sorting.
- Altitude, ground speed, heading, vertical speed, squawk, coordinates, and last-contact age.
- Unsaved Explore selections keep a RAM-only trail of up to 80 positions observed while the selected aircraft is airborne. Cleared on a reported landing, deselection, loss of coverage, or expiry; takeoff begins a new path. These previews have no disk storage, extrapolated positions, or invented routes.
- Personal tracking and Explore's **Follow aircraft** automatically create shared backend watches and observed-path recordings; the **Followed flights** tab shows live markers separately from retained historical observations and restores the selected backend watch on reload. Saved watches continue without an open frontend and use persistent storage in Docker.
- Optional recent aircraft flight history, including reported departure/arrival ICAO airport codes and UTC times.
- **Aircraft info** tab: key-free aircraft registration, model, ICAO type, manufacturer, registered owner, and callsign-operator lookup from ADSBDB, joined in the backend by aircraft ICAO address and an exact ICAO airline prefix. Unknown fields stay unavailable. Reference metadata is explicitly separate from live position data; a metadata-provider outage does not clear working live telemetry.
- Mobile flight drawer, keyboard search shortcut (`/`), and optional browser location access.
- Dark/light mode toggle in the header. Follows your system theme until you choose a mode, then remembers your preference locally. Dark map styling uses the same key-free OpenStreetMap tiles; no extra service or API key.
- Automatic Explore live updates every 15 seconds while the tab is visible. Saved followed flights poll independently in the backend; their frontend checks backend state every 5 seconds, or every second for fresh very-low-altitude watches, without extra provider requests. In **Explore all**, map changes request the new area after a short debounce; **My flight** never requests surrounding traffic.
- Server-side caching, request coalescing, timeouts, bounded cache sizes, and shared upstream throttling.
- Strict distinction between live and historical: failed Explore updates clear its map, list, details, and unsaved trails. Followed flights alone retains red, clearly labeled last-known aircraft on missed updates. Live snapshots and aircraft position/contact timestamps must be strictly under 30 seconds old (up to five seconds of future clock skew allowed). **No demo mode, fake aircraft, extrapolation, or historical observations presented as live.**

## Optional OpenSky credentials and history

Anonymous live tracking works without configuration, subject to OpenSky IP-based quotas and availability. For authenticated access:

1. Create a free account at [OpenSky Network](https://opensky-network.org/).
2. In your account, create an **API client** and get its client ID and secret. Your normal account password is not an API credential.
3. Copy `.env.example` to `.env`:

   ```sh
   cp .env.example .env
   ```

4. Set the two values in `.env`:

   ```dotenv
   OPENSKY_CLIENT_ID=your-client-id
   OPENSKY_CLIENT_SECRET=your-client-secret
   ```

5. Recreate the service:

   ```sh
   docker compose up -d --force-recreate backend
   ```

OAuth tokens are obtained and refreshed server-side. Secrets are not sent to the browser or included in the Docker build context. Do not commit `.env`.

Select an aircraft and choose **Recent flights** to request its previous **48 hours** of provider-reported flight history. History is cached for ten minutes. OpenSky processes these records **overnight**, so today's flights generally do not appear. Records can have unknown airports and are not a complete aircraft logbook. Callsigns can change; history is matched by the aircraft's ICAO address instead.

The app requires credentials to enable history. Configuring credentials does **not** guarantee that your account has permission to retrieve historical records. Access denial and no-data results are displayed separately. Live tracking continues independently when history is unavailable.

## Airports and arrival/departure records

Click a blue airport marker or use **Airport explorer** in the sidebar to search for an airport worldwide. Airport search is separate from the aircraft search. Use the airport button on the map to toggle markers. Large airports appear at regional zoom levels; medium airports appear from zoom level 6. Up to 250 are displayed for the viewport; zoom in if the layer reports more matches. Small airfields, heliports, and closed-airport records are not included in this catalog.

The airport panel shows the airport name, ICAO/IATA codes, location, and **Arrivals** / **Departures** tabs. These tabs use the same optional OpenSky API client configured for aircraft history. Without eligible credentials, locations/search continue to work, but the panel explicitly says flight records are unavailable. No scheduled or historical records are invented to fill the board.

Select a date from the **previous 30 completed UTC days**; the default is yesterday. Today and future dates are deliberately excluded because OpenSky processes completed flights overnight. Results are provider-reported historical observations and may be delayed or incomplete. Displayed times are **first/last observed**, not confirmed takeoff, touchdown, gate, delay, or cancellation information. Reported counterpart airports are estimates and can be unknown. An empty result does not prove the airport had no traffic.

Historical results have a separate bounded ten-minute cache with coalescing, using the existing OpenSky token, concurrency limits, throttling, and rate-limit cooldown. A failed airport query clears previous rows instead of falling back to stale data. Airport reference locations and historical records are independent of the strict 30-second live-aircraft freshness policy; they are always labeled by their actual meaning. Selecting an airport stops following an aircraft, and selecting an aircraft closes the airport panel.

### Updating the airport catalog

The committed `data/airports.json` is a genuine snapshot downloaded from [OurAirports](https://ourairports.com/data/), whose data is public domain and has no accuracy guarantee. Its displayed date is the snapshot retrieval date, not proof that every airport record was recently verified. The container needs no write access or network calls to load it.

To download a newer catalog and rebuild:

```sh
npm run airports:update
npm test
docker compose up --build -d
```

The updater validates CSV fields, ICAO/GPS codes, coordinates, worldwide coverage, and duplicate codes, and atomically replaces the snapshot only on success. It never substitutes synthetic airports if downloading fails. The runtime API also reports a clear error if the catalog is missing or malformed.

## Airport weather — no API key

Select an airport and open **Weather**. The backend retrieves the latest METAR report for that exact airport station from the [NOAA Aviation Weather Center](https://aviationweather.gov/data/api/). No weather API key or OpenSky credentials are required, and OpenSky outages or exhausted flight credits do not prevent weather lookups.

The tab displays reported values only:

- Temperature and dew point in **°C**.
- Wind direction in degrees true (or variable), speed and gusts in **knots**, preserving calm readings.
- Visibility in **statute miles**, preserving the provider's `+` lower-bound notation.
- Altimeter pressure in **hPa**.
- Flight category as supplied by the provider: VFR, MVFR, IFR, or LIFR. The app does not calculate or infer a missing category.
- Cloud layers and the lowest known broken/overcast/vertical-visibility base as a ceiling, in feet above ground. Missing bases and ceilings stay unknown rather than being labeled unlimited.
- Station ICAO code, the **observation timestamp** in UTC, report age, and the raw METAR/SPECI.

These are **periodic observations**, usually issued every 30–60 minutes, not instantaneous conditions, a forecast, or airport operational guidance. They are independent of the date selected for historical arrivals/departures. The 30-second aircraft-position freshness limit does not apply to METARs; observations **90 minutes old or older**, more than five minutes in the future, or from a different station are not displayed. Some airports have no reporting station. In that case weather is explicitly unavailable—no nearby station, modeled weather, forecast, or fake observation is substituted.

Weather is requested only when opening the Weather tab and automatically refreshed every **five minutes** while that tab is active and the browser tab is visible. Manual refresh is available. Closing/switching airports or leaving Weather stops polling; background/offline events clear weather readings. A browser watchdog removes an observation when it expires even if a new request has not completed. Failed refreshes clear readings instead of keeping stale values.

The weather backend has an independent bounded cache (200 stations, five minutes for successful reports and one minute for no-report results), request coalescing, deadlines, and global throttling/cooldowns. Every cache hit revalidates the observation timestamp. It uses an identifying user agent and limits uncached requests to at most one per second, below NOAA's documented 100-requests-per-minute limit. Multiple app instances share their public IP's provider limits; contact/review the service before high-traffic deployments. Cached values never conceal a failed refresh after cache expiry.

**Not for navigation, dispatch, flight planning, or safety-critical decisions.** Use official operational weather briefings for those purposes.

## Aircraft photographs

Selecting a currently reported aircraft requests a reference thumbnail through the backend from the official key-free [Airport-Data.com photo API](https://airport-data.com/api/doc/). The lookup uses the aircraft's ICAO/Mode-S address, not a generic aircraft type or airline logo. The UI shows the photographer's credit and an obvious link to the original photo page. A photograph is **reference imagery**, not a live camera, proof of current livery, or an independently verified identity match. ICAO assignments and provider directories can change.

Photo metadata has independent throttling, coalescing, deadlines, and a bounded 15-minute cache (one minute for no-photo results). Missing/blocked images and provider errors show an explicit unavailable state; there are no generic replacement photos. Photographs are removed when the aircraft selection closes or its live data disappears. Photo failures do not affect live telemetry, weather, or metadata.

The server returns the provider's image/page URLs unchanged. Image binaries are loaded directly by the browser from Airport-Data.com, not downloaded, stored, resized, or relayed by this backend. Respect the photographer's copyright and the provider's [terms](https://airport-data.com/terms), especially before public/commercial deployment.

## Airport ATC radio

Select an airport and choose **ATC radio**. By default the tab provides **Check [ICAO] feeds on LiveATC**, opening that airport's public directory search on the provider's site. Choose a listed feed there if one is available. This is a directory link, **not confirmation that an airport has coverage, that a particular feed is online, or that its audio is current**. Some airports/countries prohibit public broadcasting or listening. Check local law and the source's terms.

LiveATC is not scraped, embedded, proxied, or re-broadcast. Its site may present access checks that the app does not bypass. Publicly reachable audio does not automatically grant permission to embed/re-broadcast it. No in-app feed URLs ship with the app; `data/atc-feeds.json` intentionally contains an empty `feeds` list rather than invented or unapproved streams.

### Optional permitted in-app streams

To enable the built-in player, add feeds to the `feeds` array in `data/atc-feeds.json` **only after obtaining/confirming permission from the source owner**. Each entry has:

| Field | Required value |
| --- | --- |
| `airport` | Known uppercase four-letter ICAO code |
| `id` | Unique per-airport ID: 1–64 lowercase letters, numbers, `_`, or `-` |
| `label` | Display label, for example the channel role supplied by the owner |
| `streamUrl` | Owner-approved direct public HTTPS audio URL, unchanged |
| `provider` | Source/owner name for attribution |
| `providerUrl` | Public HTTPS source page/terms URL |
| `permissionConfirmed` | Must be the boolean `true`; confirmation is your responsibility |
| `frequency` | Optional source-supplied frequency label |
| `mimeType` | Optional `audio/mpeg`, `audio/ogg`, `audio/aac`, or `audio/mp4`; actual codec support depends on the browser |

Do not put secrets in feed URLs: these URLs must be sent to the browser and are visible to anyone with access to the app. Credential-bearing URLs, IP literals, local/internal hostnames, non-HTTPS URLs, and custom ports are rejected. The app validates configuration syntax; it does not independently verify permission, DNS destinations, stream contents, timing, or live availability. A malformed file is an error, not an empty-list fallback.

After editing, rebuild/recreate the container:

```sh
docker compose up --build -d
```

The file is read once per backend process. Alternatively mount your edited file read-only at `/app/data/atc-feeds.json` on the **backend** service and restart that service after changes; the Docker read-only filesystem remains compatible. The frontend does not receive the feed configuration file or API credentials.

The native player connects directly to the configured source **only after pressing Play radio**, then provides native volume/pause controls, source selection, and **Disconnect radio**. There is no autoplay, automatic source switching, guessed fallback, sample audio, recording, or server audio relay. Changing airports/tabs, selecting an aircraft, closing the panel, hiding the browser tab, or going offline disconnects in-app playback. Returning does not resume automatically. Provider failures/unsupported formats are explicit. Audio may be delayed, buffered, silent, or interrupted; a playing stream is not proof of live ATC or operational clearance. Browser/provider buffering is outside the app's control. Not for flight operations or safety-critical use.

## Combined backend data sources

Flight, aircraft, photo metadata, airport, and weather API requests go through the backend. Thumbnail image binaries and explicitly permitted audio are fetched directly by the browser from their sources; LiveATC directory navigation opens the provider's site. The backend combines independent integrations while preserving their meaning:

| Source | Used for | Credentials |
| --- | --- | --- |
| OpenSky Network | Current positions and focused aircraft tracking | None for anonymous access |
| AISStream | Live boat AIS positions and self-reported static vessel reference data | One free backend-only `AISSTREAM_API_KEY`; GitHub login at the official site |
| OpenSky Network | Previous 48 hours of completed flights | Optional API client; account permissions apply |
| ADSBDB | Aircraft identity and callsign-operator reference data | None |
| Airport-Data.com | ICAO-matched reference photo metadata | None; browser loads the attributed thumbnail directly |
| LiveATC | External public-feed directory search | No app API key; coverage/access/listening terms vary |
| Local permitted-feed configuration | Optional direct in-app ATC playback | Source-owner permission required; no default streams |
| OurAirports (bundled snapshot) | Airport coordinates, names, ICAO/IATA codes and directory search | None |
| NOAA Aviation Weather Center | Latest available METAR airport observations | None |
| OpenSky Network | Dated airport arrival/departure observations | Same optional API client; historical, not a live board |

Select an aircraft and open **Aircraft info** to load the reference data on demand. Aircraft identity is matched by the six-character ICAO transponder address, and the provider's returned address must match. The callsign operator is matched by an exact three-letter ICAO prefix, not guessed from country, owner, or an ambiguous two-letter code. This does not identify the marketing carrier on codeshares or establish a current itinerary.

Reference lookups have a bounded 15-minute cache, request coalescing, deadlines, provider cooldowns, and no stale-error fallback. They are not live observations and can be incomplete or outdated; the UI says so explicitly. The lookup retrieval time is **not** the date the provider last updated its directory. Reference photo metadata is handled by the separate photo integration; photo binaries and route-database records are not ingested.

**Current destination:** OpenSky does not provide it. Key-free ADSBDB callsign routes and ADSB.lol's standing-data/plausibility route matching do not confirm a current flight's planned destination. They are deliberately not merged into live status. The app says **Unavailable — no verified current-flight source** rather than inventing an itinerary or mislabeling an old mapping. Historical departure/arrival records remain in the separate history tab. See the [ADSBDB documentation](https://github.com/mrjackwills/adsbdb#readme) and [ADSB.lol API documentation](https://api.adsb.lol/docs) for these sources' actual capabilities and terms.

## Free-feed limitations

This is **near-real-time**, not a guaranteed uninterrupted real-time service. OpenSky is a receiver network, so coverage and freshness vary geographically. It does not supply scheduled routes, passenger information, or a complete commercial-flight database. The registration country is not a destination. Airport estimates in historical records may be incomplete.

[OpenSky's current API documentation](https://openskynetwork.github.io/opensky-api/rest.html) lists daily quotas of **400 credits for anonymous users**, **4,000 for standard users**, and **8,000 for qualifying active feeders**. Quotas and access policies can change. Large-area state queries cost up to four credits each: at a 15-second interval, anonymous broad-area tracking can exhaust its daily allowance in approximately **25 minutes**, not a full day. Zooming into a small area reduces credit cost. Other users sharing your public IP can consume the same anonymous allowance. History has its own quota bucket and can use substantially more credits per query.

The app respects OpenSky's `X-Rate-Limit-Retry-After-Seconds` response header (and standard `Retry-After`) and backs off automatically. In Explore and legacy unsaved personal mode, failed updates, offline status, or an expired snapshot clear aircraft instead of showing last-known positions. A browser freshness watchdog checks every second: expired followed aircraft turn red with an explicit last-known label, while expired Explore aircraft disappear. Frontend polling stops in background tabs; returning requests current data. Saved followed-flight backend polling continues regardless of frontend visibility or connectivity, and its historical trail is retained. The 15-second server cache is used only while the underlying timestamps remain fresh, never as a fallback on failure. Server caches are in memory; they reset on restart and are not shared between replicas. Historical flight records and observed trails are explicitly historical, never presented as current positions. Fresh timestamps establish recency, not an independent guarantee of provider accuracy.

Do not use this application for navigation or safety-critical decisions. Review OpenSky's current terms before public or commercial deployment.

## Data sources and privacy

- **Boat AIS:** [AISStream](https://aisstream.io/) through backend-only shared WebSockets. The provider sees the server IP, API-key identity, subscribed viewport areas, and target MMSIs. The key is never sent to the browser. Coverage and provider terms apply.
- **Aircraft photos:** [Airport-Data.com](https://airport-data.com/api/doc/), with visible photographer credit and original-page links; backend metadata, direct browser thumbnails.
- **ATC listening:** [LiveATC](https://www.liveatc.net/) external directory links and any explicitly permitted sources configured by the operator. No built-in stream scraping or re-broadcasting.
- **Airport weather:** [NOAA Aviation Weather Center](https://aviationweather.gov/data/api/), requested through the backend only. No API key; weather-provider rate limits are separate from OpenSky's.
- **Positions and history:** [OpenSky Network](https://opensky-network.org/), requested through the backend.
- **Airport directory:** [OurAirports](https://ourairports.com/data/), public-domain snapshot bundled locally; the browser only queries the backend for airport locations and search.
- **Aircraft/operator directory:** [ADSBDB](https://www.adsbdb.com/), requested through the backend on demand, with explicit reference-data attribution. No API key is required.
- **Geographic map:** [OpenStreetMap](https://www.openstreetmap.org/copyright) data and standard tiles, with visible attribution and no API key. These community tile servers are best-effort, not an unlimited commercial CDN. Follow the [tile usage policy](https://operations.osmfoundation.org/policies/tiles/) and configure an appropriate tile provider before high-traffic deployment; do not bulk-download or prefetch tiles.
- **Fonts:** Google Fonts, with local system-font fallbacks.
- **Map library:** Leaflet 1.9.4, installed at build time and served locally.

The browser contacts OpenStreetMap for map tiles and Google Fonts for typography; those services receive normal request metadata, including IP address. OpenSky sees the server IP and any configured API identity; airport history also sends the selected ICAO airport, direction, and historical UTC date window. ADSBDB sees the server IP, the selected aircraft's ICAO address, and (when applicable) its three-letter callsign-operator prefix. NOAA sees the server IP and the selected airport's ICAO station code when weather is requested. Airport-Data.com sees the server IP and queried aircraft ICAO address for photo metadata; its image servers see normal browser request metadata when thumbnails load. LiveATC receives browser request metadata when its directory link is opened. Configured audio sources receive the browser IP and request metadata only after Play radio. OpenSky credentials are never sent to ADSBDB, NOAA, photo providers, LiveATC, or audio sources. No analytics are included. Location is requested only when you click the location control; it is used to center the map. The resulting viewport bounding box is sent to OpenSky through the backend. Browsers require HTTPS or localhost for location access. The app is otherwise usable over HTTP on port 80.

This is a personal/local deployment by default, not an authenticated multi-tenant service. Saved followed flights **and boats** are shared across all frontends on the same backend: anyone with access can list, add, or remove them without authentication. Boat viewer IDs are expiring subscription identifiers, not authentication tokens. Do not store passenger personal information in labels. If exposing it publicly, add TLS, authentication, and ingress rate limits to protect shared recordings and prevent others exhausting your shared API quota. Port 80 is published on all host interfaces by Docker Compose.

## Local development

Requires Node.js 22+:

```sh
npm ci
npm start
```

Open http://127.0.0.1:3000. For convenient local development, `npm start` still serves both UI and API in one process by default; Docker uses the split deployment. Set `SERVE_STATIC=false` to run an API-only Node process. To use a different port:

```sh
PORT=8080 HOST=0.0.0.0 npm start
```

`npm start` does not automatically read `.env`; Docker Compose does. For a local process with optional credentials:

```sh
node --env-file=.env backend/server.mjs
```

Local `npm start` persists saved followed flights to `.runtime/followed.json` by default, so they survive process restarts. Set `FOLLOWED_DATA_PATH` to choose another writable location:

```sh
FOLLOWED_DATA_PATH=/absolute/path/to/followed.json npm start
```

The default `.runtime/` directory is excluded from Git and the Docker build context so recordings are neither committed nor baked into images. Keep any custom storage location out of source control and build contexts too. Use a single backend writer for this file, just as in Docker.

No compilation or frontend bundling step is needed.

## Code layout

The app uses native JavaScript modules without a frontend build framework. Runtime dependencies are Leaflet and `ws` 8.22.1; `ws` is the only added dependency for compressed backend AIS WebSockets:

```text
backend/
  server.mjs       # HTTP entry point
  lib/             # Shared backend utilities
  providers/       # External APIs and reference-data lookups
  tracking/        # Saved flight/boat watches and persistence
public/
  js/              # Browser modules
  css/             # Styles
  assets/          # Images and icons
  index.html
tests/
  backend/         # Backend unit and API tests
  frontend/        # Browser-module unit tests
  e2e/             # Playwright browser tests
scripts/           # Syntax checks and airport catalog updates
data/              # Bundled airport and ATC reference data
docker/            # Nginx configuration
.artifacts/        # Generated test output (ignored)
```

Only project-level entry/configuration files remain at the root. Local recordings stay in `.runtime/`; Docker recordings stay in the existing persistent volume, not in the source directories.

| Module | Responsibility |
| --- | --- |
| `backend/server.mjs` | HTTP routing, request validation, static serving, and provider wiring |
| `backend/providers/opensky.mjs` | OpenSky OAuth, live/history queries, bounded caches, coalescing, freshness, and cooldowns |
| `backend/lib/api-error.mjs` | Shared safe API error contract and reusable provider error base |
| `backend/lib/recording-store.mjs` | Shared bounded JSON reads and atomic, synced recording writes; flight/boat services retain their own validation and limits |
| `backend/providers/ais.mjs` | Server-only shared compressed AISStream sockets, subscriptions, normalization, strict provider-time freshness, and bounded live/static caches |
| `backend/tracking/boats.mjs` | Viewer leases, shared MMSI watches, event-driven observed paths, moored-after-underway retention, and atomic boat JSON storage |
| `public/js/boats.js` | Boat area/MMSI browsing, local search, selected details, follow camera, shared saved-watch UI, and visibility cleanup |
| `backend/tracking/followed.mjs` | `createFollowedFlights` service: shared saved watches, independent polling, observed trails, landing retention, and atomic JSON persistence |
| `backend/providers/` | Flight itineraries, boat voyages, trip searches, metadata, weather, photos, ATC, airports, and provider-specific validation |
| `public/js/app.js` | Tracking state, polling, `setTransport` Flights/Boats sidebar transitions, and UI coordination |
| `public/js/aircraft-map.js` | Leaflet/canvas rendering, hit testing, trails, and follow-camera behavior; no API calls |
| `public/js/flight-details.js` | Aircraft detail views and bounded reference/history lookup caches |
| `public/js/trip.js`, `public/js/airports.js` | Personal-flight finder and airport explorer |
| `public/js/followed-flights.js` | Shared followed-flight list/detail UI, saving/removal, and live-marker versus historical-trail display |
| `public/css/styles.css` | Readable, ordered theme/layout rules; Docker compresses static text assets in transit |
| `public/index.html`, `public/assets/favicon.svg` | Frontend entry page and static image assets |

Provider caches remain server-instance-local. Map rendering does not initiate flight queries. Mode changes, hidden tabs, and offline events use a common cancellation path to invalidate old frontend live requests; they do not cancel saved backend watches. Saved-mode camera controls do not change watch persistence. Keep strict freshness checks, no-stale fallbacks, target identity matching, and provider retry deadlines intact when changing these boundaries.

## Code quality and tests

```sh
npm run check       # Syntax + Airbnb lint + JavaScript type checking
npm run lint        # Zero errors and zero warnings required
npm run lint:fix    # Apply safe ESLint autofixes, then report remaining issues
npm run check:types # TypeScript checkJs; never emits or compiles files
npm run check:syntax
```

ESLint extends the official `eslint-config-airbnb-base` rules for this non-React app. The configuration declares Node/browser environments, requires explicit local ESM file extensions, and allows development dependencies only in tests and tooling. No Airbnb rules are disabled. Inline ESLint configuration is forbidden, and TypeScript suppression comments are lint errors: fix the source instead of silencing a finding. Only dependencies, reference data, recordings, and generated artifacts are outside lint discovery.

Airbnb's published config supports ESLint 8, so the development toolchain uses ESLint 8.57.1 rather than forcing an incompatible newer major. ESLint 8 is end-of-life; npm currently reports moderate development-only advisories through its legacy dependency chain. Do not apply `npm audit fix --force` blindly: the suggested downgrades do not preserve this setup. Production installs omit development dependencies.

This project does not use Svelte, so `svelte-check` is not applicable. Its equivalent here is TypeScript's `checkJs` with `noEmit`, configured in `jsconfig.json`. It checks backend modules, browser modules, scripts, and Playwright configuration using inferred types and JSDoc contracts, including DOM and Leaflet declarations in `types/browser.d.ts`. Tests are linted and executed separately, not included in application type checking. This is JavaScript static checking, not a complete strict-TypeScript migration; provider responses still need runtime validation and test coverage.

Run the tests separately:

```sh
npm run check
npm test
npx playwright install chromium
npm run test:e2e
```

`npm run check:syntax` discovers JavaScript files in the source/test directories and syntax-checks them, including newly added modules. `npm run check` also runs ESLint and JavaScript type checking. `npm test` discovers `tests/backend/` and `tests/frontend/` unit-test files rather than maintaining a manual filename list. Playwright discovers browser specs in `tests/e2e/` and writes generated output to `.artifacts/test-results/`. No tests need live provider calls.

Unit/backend tests use mocked upstream requests and cover normalization, validation, static-file traversal protection, OAuth, caches, coalescing, rate limits, strict freshness rejection, timeouts, and historical access. Browser tests cover the geographic map/canvas, selection, follow centering across movement and zoom, search/filtering, history, aircraft metadata, isolated provider failures, error states, escaping, themes, and mobile layout, plus airport catalog parsing, search, map markers, historical arrival/departure dates, empty/failed boards, weather observation units/age/station validation, raw-report escaping, periodic refresh, offline clearing, and request-race handling, bounded selected-only trails, landing cleanup, API-only mode, and fresh cross-client area/aircraft cache reuse. Photo tests cover original URLs, credit, image/provider failures, escaping, and selection races. ATC tests cover permission/URL validation, no autoplay or pre-Play source requests, explicit playback, source changes, disconnection/teardown, failures, and directory-only defaults. Synthetic images and silent audio exist **only in tests**, never in the production app.

Startup-restore coverage includes a real-HTTP integration scenario with three backend-recorded points, multiple browser clients, and a server restart, checking restoration of the shared watch and path rather than reconstruction from browser storage. Providers remain mocked; this does not establish live-feed coverage. The test uses temporary recording storage and does not modify Docker's saved watches.

Boat validation uses provider normalization fixtures, mocked WebSockets, temporary-storage tests, and API tests in `tests/backend/` (`ais.test.mjs`, `boats.test.mjs`, `boats-api.test.mjs`). Browser scenarios live in `tests/e2e/boats.spec.mjs`. These tests require no real AIS key and do not establish live-provider coverage. No test pass counts or live-feed validation are claimed here.

## Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /api/health` | Local service health; does not contact external providers |
| `GET /api/boats?viewer=browser_123&lamin=45&lamax=55&lomin=0&lomax=15` | Register/renew a 45-second viewer lease and read fresh boats in the box; optional `q` filters received data |
| `GET /api/boats?viewer=browser_123&mmsi=123456789` | Exact global MMSI preview, coverage permitting; cannot combine with a box |
| `DELETE /api/boats/viewers/:id` | Drop an unsaved viewer lease; does not remove saved watches |
| `GET /api/boat-follows` | List shared saved boat watches; reads backend state, no provider poll |
| `POST /api/boat-follows` | Save `{ "mmsi": "123456789", "label": "Boat to follow" }`; label optional, no current position required |
| `GET /api/boat-follows/:id` | Read saved boat details and historical observed trail; `id` is the nine-digit MMSI |
| `DELETE /api/boat-follows/:id` | Delete the shared boat watch and recording; `id` is the nine-digit MMSI |
| `GET /api/config` | Public refresh interval and credential/history configuration flags; no secrets |
| `GET /api/flight-itinerary?flight=BA117&date=2026-11-04` | Key-free scraped FlightStats itinerary matched to flight/date; origin, destination, and separately reported times; no live coordinates |
| `GET /api/route?flight=BA123` | Key-free recorded route reference lookup; not a verified itinerary or aircraft assignment |
| `GET /api/target?kind=callsign&value=BAW123` | Key-free exact personal-target positions from ADSB.lol; also supports `kind=registration` or `kind=hex`; no regional fallback |
| `GET /api/boat-voyage?mmsi=636026627` | Key-free, cached public VesselFinder voyage reference; no live coordinates or AIS subscription |
| `GET /api/followed` | List shared saved watch summaries; optional `?trails=1` includes all recorded paths, without upstream calls |
| `POST /api/followed` | Automatically save a shared backend watch from personal tracking or Explore Follow aircraft using `kind`, `value`, and `label`; duplicates reuse the shared watch |
| `GET /api/followed/:id` | Read a saved watch and its observed trail; no upstream calls |
| `DELETE /api/followed/:id` | Remove the shared watch and recording, stopping its backend polling |
| `GET /api/flights?lamin=45&lamax=55&lomin=0&lomax=15` | Normalized aircraft in a bounding box; 15-second cache |
| `GET /api/flights?icao24=3c675a` | Focused live aircraft query for follow mode; cannot be combined with bounding-box parameters |
| `GET /api/aircraft?icao24=3c675a&callsign=DLH123` | Aircraft/operator reference metadata from ADSBDB; callsign optional; no API key; 15-minute cache |
| `GET /api/photos?icao24=3c675a` | Key-free attributed reference-photo metadata from Airport-Data.com; no image binary proxy |
| `GET /api/atc?airport=EGLL` | Local permission-confirmed sources and an unverified LiveATC directory link; no upstream calls or audio relay |
| `GET /api/weather?airport=EGLL` | Latest exact-station METAR, no credentials; airport must be in the catalog; unavailable/expired reports never replaced with estimated data |
| `GET /api/airports?lamin=45&lamax=55&lomin=0&lomax=15&zoom=6` | Local OurAirports reference catalog; optional `q` search; up to 250 matching airports |
| `GET /api/airport-flights?airport=EGLL&direction=arrivals&date=2026-10-30` | Dated historical airport observations; direction `arrivals` or `departures`; date optional (yesterday); credentials required |
| `GET /api/history?icao24=3c675a` | Previous 48 hours of aircraft flights; credentials required; 10-minute cache |

`POST /api/followed` accepts a JSON object with `kind` (`"callsign"`, `"registration"`, or `"hex"`), `value` (the target identifier), and `label` (a non-sensitive display label). For example:

```json
{"kind":"hex","value":"3c675a","label":"Flight to follow"}
```

Personal tracking sends the submitted callsign, registration, or hex; Explore **Follow aircraft** sends the selected aircraft's known `hex` and label. The backend owns matching and pinning. No client positions, path, or trail are accepted; positions are observed by the backend after watch creation. Periodic saved-mode updates and startup restore use only list/detail GETs, reading backend cached state without target polling, history fetches, or per-browser provider calls. These endpoints share one backend's watch collection, not per-client storage.

Boat live requests require a safe `viewer` ID (8–80 letters, digits, underscores, or hyphens) and **exactly one** complete bounding box or nine-digit `mmsi`; there is no default boat area. Saved-boat and viewer-item routes accept no query parameters. MMSIs are strings, preserving leading zeros. Live boat errors include `503 AIS_NOT_CONFIGURED` or `AIS_CONNECTING`; unavailable positions are never replaced with fake/stale vessels. Saved boat list/detail reads can still return history with a null live vessel.

For `GET /api/flights`, omitting all bounding-box parameters uses a Europe default. Supplying a partial or invalid box is rejected. Boxes cannot cross the antimeridian; the map constrains longitude to a single world copy. Live responses never include expired snapshots or aircraft, and upstream failures return errors without a flights payload. Errors use `code`, `message`, and optional `retryAfter` (seconds).

## Troubleshooting

- **Cannot connect to the Docker daemon:** Start Docker Desktop and retry.
- **Port is already allocated:** Stop the other service using port 80, or change the host mapping in `compose.yaml`.
- **No boats / AIS unavailable:** With no server key, `503 AIS_NOT_CONFIGURED` is expected. Get a free key at [aisstream.io](https://aisstream.io/), add `AISSTREAM_API_KEY` to `.env`, and run `docker compose up -d --force-recreate backend`. With a key, allow time for fresh reports and check provider messages, coverage, connection limits, and server connectivity. No stale or demo vessels are shown. This does not affect flight tracking.
- **No aircraft / unavailable:** Check the on-screen provider message and container logs. Some areas have sparse coverage. Quota exhaustion requires waiting for the provider's reset or configuring an eligible API client.
- **History / airport records unavailable:** Confirm both client credentials and account permissions. Today's flights are not available immediately. Airport markers and search require no credentials; airport flight records do.
- **Photo unavailable:** The provider may lack a reference photograph, or thumbnail requests may be blocked. The app does not substitute a generic aircraft image. Use Retry photograph when available; verify connectivity to `airport-data.com`.
- **ATC only shows a directory link:** This is the intentional default, not a broken player. Check LiveATC for public coverage or configure a source you have explicit embedding permission to use. A configured source can still be offline, delayed, or unsupported.
- **Weather unavailable:** Not every airport has a recent METAR station report. Weather needs no credentials; check the provider message and `aviationweather.gov` connectivity. Reports 90 minutes old or older are rejected, not retained as current. A failed weather lookup does not stop live flight tracking.
- **Airport markers missing:** Enable the airport layer, zoom in, or search by name/code. The catalog deliberately includes only large/medium airports with usable ICAO coordinates. If the layer reports a catalog error, check that `data/airports.json` is present and rebuild the container.
- **Blank map:** Allow requests to `tile.openstreetmap.org` and check connectivity. The list remains usable when map tiles cannot load.
