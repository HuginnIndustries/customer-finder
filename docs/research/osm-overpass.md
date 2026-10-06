# Research note: OpenStreetMap / Overpass as a key-free prospect source for customer-finder

- **Author:** research subagent
- **Date / access date for every source:** 2026-10-06 (UTC). All live probes ran between 05:09 and 05:36 UTC on 2026-10-06.
- **Method:** I fetched primary sources (OSM wiki raw wikitext, OSMF licence wiki, Overpass manual, OSM Community posts, Geofabrik pages, npm registry) with `curl`. I ran 9 small Overpass queries against `overpass-api.de` and probed 2 other public instances. I pulled US tag statistics from the Geofabrik regional taginfo API, downloaded one Geofabrik state extract (Kansas), and ran a pure-JS PBF filter on it to get timings.
- **Legend:** `[n]` = cited source (list at the end). **[measured]** = I ran it here. **[estimate]** = extrapolation, not measured. `[unverified]` = could not confirm against a live source.

---

## 0. TL;DR

1. Overpass works, is key-free, and returns the tags we need (`website`, `phone`, `email`, `addr:*`, `operator`, `brand`). The public `overpass-api.de` instance is **overloaded and now polices apps aggressively**. Its operators name "business analysis tools" and "real estate websites" as the kind of traffic behind the overload [6]. They also say commercial use should move to self-hosted or paid servers [3][1]. customer-finder must therefore treat public Overpass as a **low-volume, user-configurable, cache-first** source, not a backend it relies on.
2. For anything bigger than a town-sized search, the sanctioned path is **offline**: download a Geofabrik `.osm.pbf` extract and filter it locally [1][3]. **[measured]** A pure-JS filter (`osm-pbf-parser-node`) processed the full Kansas extract (116 MB, 15.8 M nodes) in **19.3 s at 355 MB peak RSS** and found 29,727 named POIs [59][60].
3. Contact-tag fill rates are modest. In the US, ~39% of restaurants, ~22% of schools and ~11% of places of worship carry a `website` (taginfo [19]). In the Emporia, KS sample, 45% of named POIs had a website and 32% had a phone **[measured]** [8]. OSM is a **lead seed** that the website crawler then enriches. It is not a contact database.
4. US coverage is uneven. Schools and churches are broadly present, partly through a 2009 GNIS import that also brought in **tens of thousands of defunct schools and churches** [79]. Small local businesses are badly under-mapped: one field study found only **18.6%** of operating businesses in small US cities were in OSM [80].
5. Licence: ODbL. The app must show "© OpenStreetMap contributors" linked to openstreetmap.org/copyright [73][72]. A prospect list kept for the user's own business is **not Public Use**, so share-alike is not triggered [78]. Exporting or sharing lists, or merging OSM rows with other POI sources, can trigger share-alike [76][78].

---

## 1. Overpass API: public instances, policy, etiquette

### 1.1 Public instances (as listed on the OSM wiki, 2026-10-06)

| Instance | Endpoint | Stated policy (wording from wiki) | Live probe 2026-10-06 |
|---|---|---|---|
| Main instance (FOSSGIS) | `https://overpass-api.de/api/interpreter` | See §1.2 | `/api/status` OK; 4 of 9 queries got HTTP 504 "server is probably too busy" |
| VK Maps (Russia) | `https://maps.mail.ru/osm/tools/overpass/api/interpreter` | "Feel free to use our services in any project. There are currently no requests limitations…" | `/api/status` 200 with "Rate limit: 0"; one interpreter query → nginx **504 Gateway Time-out** after 1.8 s |
| private.coffee (formerly kumi.systems) | `https://overpass.private.coffee/api/interpreter` | "Feel free to use our service in any project, there is no rate limit in place. Please notify us in advance if you intend to use our service in a large scale project." | Root returned 404 in 1.6 s; `/api/status` and an interpreter query **timed out** (20 s / 90 s); DNS returned only an IPv6 address from this host |
| Paid / keyed (Geofabrik, FairwayMapper, Tracestrack, Overspan, NextGIS, Mapsource) | `…/YOUR_API_KEY/…` | Payment or sign-up required | not probed |

Sources: the instance table and policy wording come from [1]. Probes: overpass-api.de [7][8], VK Maps [13], private.coffee [14]. `overpass.kumi.systems` now returns 404 at the root, and the wiki says it was renamed to private.coffee [1].

The OSM wiki adds a general warning that "Free public servers are designed for small projects and can often become overloaded". It recommends your own server, a commercial provider, or regional dumps filtered with osmium [1].

### 1.2 Usage policy for overpass-api.de: exact wording

From the OSM wiki instance table [1]:

> "You can assume that you don't disturb other users when you do less than 10,000 queries per day **and** download less than 1 GB data per day **and** in sum your requests are processed in no more than 10 minutes … That limit is fine for a one-off use of Overpass. If you set something up that uses the Overpass API regularly, then divide those numbers by 100 (making less than 100 queries fetching less 10 MB of data per day fine). If you have an app or website, then the usage counts towards the sum of requests made by all your users."

> "Be sure to check that your app or website adds `User-Agent` or `Referer` headers to requests that uniquely identify your app. No parallel running of multiple scripts. Commercial use should use self-hosted or paid Overpass servers. Cache and rate-limit calls, use extracts if you need a lot of data … If you receive an HTTP error code such as 429 or 406, pause for 30 seconds before making a new request."

The same table adds: "Nowadays this server is overloaded - be mindful of that, do not overconsume resources and do not expect high reliability. Use alternatives if possible." [1]

The Overpass manual's "Commons" chapter [2] is the original source of the 10,000 requests/day and 1 GB/day guideline. It lists as problematic: "Setting up an app for more than just OSM mappers and relying on the public instances as backend", and notes "In the last cast, only running your own instance sustainably serves your mission." [2]

Operator statements in the OSM Community thread "Overpass API performance issues":

- Post 74 [3] sets the rules: "Scripts must set a custom HTTP user agent which identifies them well. No stock UAs, no UA faking, no UA rotation." Also: "No parallel running of scripts to 'speed up' processing. One user, one script." It adds "Keep calls to a minimum and make sure to rate-limit them", "If you need to use Overpass a lot, consider downloading and working with an extract instead", and "If you use the service in a commercial setting, please look for alternatives (self-installation or commercial providers)."
- Post 157 [4]: "Clients that repeatedly run into a 429 or 406 will be more quickly banned … make sure to wait **at least 30s** before sending the next query." The operator also says "I'm also going to ban apps that show a very high rate of 429 returns."
- Post 171 [5]: with ~1.5 M requests/day of capacity and ~30k users, "a fair share: 50 request per day or less", and "limits should always be counted towards an application".
- Post 182 [6]: "the usage per IP and per app is now metered and capped within a 24h window … I wouldn't count on much more than 10min per day" of CPU time. The operator adds that the growth "mostly comes from queries that are looking for a certain type of OSM data around a point or in an area. Looking at the user agents, there are a lot of speed camera detection apps, real estate websites, 'business analysis tools' and the like."

**Implication.** customer-finder's core query is "a certain type of OSM data around a point or in an area", which is exactly the traffic pattern the operator names [6]. Because the limits are counted per application [5][1], every installed copy draws on one shared budget, and that budget is ≈50 requests/day as a fair share [5]. Shipping overpass-api.de as an unconfigured, silent default is **therefore not acceptable** under the operators' stated rules [1][2][3]. Default to offline extracts. If a public endpoint is offered at all, the user should opt in explicitly, with a visible usage meter and conservative throttling. (This recommendation is my synthesis of [1]–[6].)

### 1.3 Timeouts, memory, rate-limit mechanics, `/api/status`

From the Overpass manual [2]:

- Default `[timeout:…]` is **180 s** and default `[maxsize:…]` is **512 MiB**. A request is admitted only if it asks for at most half of the remaining server resources. Smaller declared timeouts and maxsizes are therefore admitted more readily.
- Each user (the IPv4 address, or the upper 64 bits of an IPv6 address) gets N **slots**. A slot is held for the query's run time plus a **cool-down** that grows with server load. Requests wait in a queue for up to **15 s** for a slot. A rate-limit rejection returns **HTTP 429**, and a resource-mismatch rejection returns **HTTP 504**.
- `overpass-api.de` is DNS round-robin over `gall.openstreetmap.de` and `lambert.openstreetmap.de`, which "both maintain their rate limiting independently".

**[measured]** `GET /api/status` [7] returns plain text like this:

```
Connected as: 1079486426
Current time: 2026-10-06T05:14:59Z
Announced endpoint: gall.openstreetmap.de/
Rate limit: 2
2 slots available now.
Currently running queries (pid, space limit, time limit, start time):
```

A probe a minute earlier hit `lambert`, which reported `Rate limit: 4`. Slot counts therefore differ per backend server [7]. The app can parse `Rate limit:` [7] and `N slots available now.` / `Slot available after: …` before it sends a query. The latter line format comes from the manual's description of line 6 onwards [2].

### 1.4 User-Agent / etiquette checklist (derived from the sources cited per bullet)

- Send `User-Agent: customer-finder/<version> (+<project URL or contact>)`. Never send a stock library UA [3]. Nominatim's policy says the same thing: "stock User-Agents as set by http libraries will not do" [11].
- One request in flight per app instance, with no parallel fan-out across endpoints [3].
- On 429, 406 or 504, wait at least 30 s, then back off exponentially. Never retry tight loops [4][1].
- Cache results locally and reuse them [1][3].
- Always declare a small `[timeout:25]` and keep result sets small [2].

---

## 2. Query design (Overpass QL)

### 2.1 Building blocks (from the Overpass QL reference [9])

- `nwr` is shorthand for "nodes, ways or relations" [9].
- `out center;` "adds only the centre of the above mentioned bounding box to ways and relations". It is a bbox centre, and "The center point is not guaranteed to lie inside the polygon" [9]. `out center tags;` returns tags plus a centre and no geometry, which is the cheapest useful output for POIs. An optional count limits output, e.g. `out center tags 5;` **[measured, worked]**.
- `(around:radius,lat,lon)` selects within a radius in metres. The wiki notes the bbox filter is faster than `around` when either would do [9].
- **Area IDs:** "Area ids are derived from an existing OSM relation by adding 3600000000" [9]. `map_to_area` does this mapping in-query [9]. Areas are a derived dataset that Overpass rebuilds periodically, and the `timestamp_areas_base` field in each response shows how fresh they are. In my responses it was `2026-10-04T21:27:58Z`, about 1.3 days behind `timestamp_osm_base` **[measured]** [8].
- `{{geocodeArea:Name}}` is **an overpass-turbo feature, not Overpass QL**. Turbo replaces it with "the Overpass-Area-ID of the first result of a geographical search (e.g. via Nominatim)" before sending the query [10]. A raw client must do that resolution itself (§2.2).

### 2.2 Resolving "an area by name"

**Option A: Nominatim → relation id → area id** (what turbo does) [10][11].

**[measured]** `GET https://nominatim.openstreetmap.org/search?q=Emporia,+Kansas&format=jsonv2&limit=2` returned `relation 129669 Emporia, Lyon County, Kansas, 66801, United States`, `addresstype: town`, bbox `[38.3179320, 38.4407080, -96.2420610, -96.1405250]`, in 0.37 s [12]. The area id is 3600000000 + 129669 = **3600129669** [9].
Nominatim policy limits: "an absolute maximum of 1 request per second", a UA or Referer identifying the application, results "must be cached", and no client-side autocomplete [11]. The policy also says "periodic requests from apps are considered bulk geocoding and as such are strongly discouraged" [11]. customer-finder should therefore geocode only on explicit user action, cache the result permanently, and show the user the candidate list to pick from.

**Option B: pure Overpass, name lookup scoped by a parent area.** A bare `area["name"="Emporia"]["boundary"="administrative"]` is ambiguous. **[measured]** It returned two areas: `3600129669 Emporia` (admin_level 8, Kansas) and `3600207036 Emporia` (admin_level 6, Virginia) [8]. Scoping to the state disambiguates. **[measured]** This query ran in 3.9 s and returned a count of 39 places of worship (12 nodes, 26 ways, 1 relation) [8]:

```overpassql
[out:json][timeout:25];
area["ISO3166-2"="US-KS"]["admin_level"="4"]->.state;
rel(area.state)["boundary"="administrative"]["name"="Emporia"];
map_to_area->.town;
nwr["amenity"="place_of_worship"](area.town);
out count;
```

### 2.3 Tested query 1: radius around a point **[measured]**

```overpassql
[out:json][timeout:25];
nwr["amenity"="school"](around:8000,38.4040054,-96.1816230);
out center tags 5;
```

HTTP 200, **1.25 s** total, 1,328 bytes [8]. Trimmed response:

```json
{
  "generator": "Overpass API 0.7.62.11 87bfad18",
  "osm3s": { "timestamp_osm_base": "2026-10-06T05:13:20Z",
    "copyright": "The data included in this document is from www.openstreetmap.org. The data is made available under ODbL." },
  "elements": [
    { "type": "node", "id": 358631408, "lat": 38.4300135, "lon": -96.2083300,
      "tags": { "amenity": "school", "ele": "347", "gnis:feature_id": "477498", "name": "Lyndon Valley School" } },
    { "type": "node", "id": 358631410, "lat": 38.4333468, "lon": -96.1519396,
      "tags": { "amenity": "school", "ele": "335", "gnis:feature_id": "477499", "name": "Rinker School" } }
  ]
}
```

These first hits are bare GNIS-imported nodes [8]. They carry `gnis:feature_id` and `ele` but no address or contact data, and some may be long-closed schools (see §7) [79].

### 2.4 Tested query 2: inside an area by id **[measured]**

```overpassql
[out:json][timeout:25];
area(id:3600129669)->.town;
nwr["amenity"~"^(school|kindergarten|college|university|childcare)$"](area.town);
out center tags;
```

The first attempt got HTTP 504 after 6.4 s with the body `Dispatcher_Client::request_read_and_idx::timeout. The server is probably too busy to handle your request.` The retry 60 s later returned HTTP 200 in **1.32 s** with 8,766 bytes and **27 elements**: 22 schools, 3 colleges, 1 kindergarten, 1 university; 17 ways and 10 nodes [8]. Trimmed way-with-center example:

```json
{ "type": "way", "id": 759911119, "center": { "lat": 38.4218837, "lon": -96.2238306 },
  "tags": { "addr:city": "Emporia", "addr:housenumber": "3302", "addr:postcode": "66801",
            "addr:state": "KS", "addr:street": "West 18th Avenue", "amenity": "school",
            "name": "Emporia High School", "operator": "Emporia Public Schools",
            "operator:type": "public", "website": "https://ehs.usd253.org/" } }
```

### 2.5 Tested query 3: broad POI sample for fill rates **[measured]**

```overpassql
[out:json][timeout:60];
area(id:3600129669)->.town;
( nwr["name"]["amenity"](area.town);  nwr["name"]["shop"](area.town);
  nwr["name"]["office"](area.town);   nwr["name"]["craft"](area.town);
  nwr["name"]["leisure"](area.town);  nwr["name"]["healthcare"](area.town);
  nwr["name"]["club"](area.town);     nwr["name"]["tourism"](area.town); );
out center tags;
```

HTTP 200, **2.41 s**, 116,777 bytes, **333 elements** (219 nodes, 109 ways, 5 relations) [8].

**Reliability observed:** 4 of 9 interpreter calls to overpass-api.de returned HTTP 504 "too busy" [8]. The VK and private.coffee instances also failed (§1.1). Every successful query finished in 1.2–3.9 s [8]. **The client must treat 504 and timeouts as normal events and handle them gracefully.**

### 2.6 Bbox variant (recommended over `around` for speed per [9])

```overpassql
[out:json][timeout:25][bbox:38.3179,-96.2421,38.4407,-96.1405];
nwr["amenity"="place_of_worship"];
out center tags;
```

The global `[bbox:south,west,north,east]` setting is documented in [9]. This exact query was not run here, so it is **[untested]**.

---

## 3. Which tags carry contact data

| Purpose | Primary key(s) | Notes |
|---|---|---|
| Website | `website`, `contact:website`, (`url`) | `website` "Specifies the link to the official website for a feature" [16]. The OSM wiki says the shorter non-`contact:` keys are "used more frequently", that both schemes "still exist in parallel", and that attempts to deprecate either side ended with "no consensus" [15]. Read both. |
| Phone | `phone`, `contact:phone`, `contact:mobile` | Recommended format `+CC …` [17]. US data observed as `+1-620-342-1277` **[measured]** [8]. Normalise to E.164. |
| Email | `email`, `contact:email` | [54][15]. Rare. |
| Social | `contact:facebook` (+ `contact:instagram` etc.) | [15]. Very rare in the sample (4 of 333) [8]. |
| Address | `addr:housenumber`, `addr:street`, `addr:city`, `addr:postcode`, `addr:state` | Present on 37% of the Emporia sample (`addr:street`) **[measured]** [8]. |
| Organisation | `operator`, `operator:type` | `operator` = "Сompany, corporation, person or any other entity who is directly in charge of the current operation of a map object" [51]. Useful for schools (district) and churches (diocese). |
| Chain / identity | `brand`, `brand:wikidata`, `wikidata` | `brand` = "The identity of a specific product, service, or business" [50]; `wikidata` = "The ID of the Wikidata item about the feature" [52]. Chains are usually tagged from the Name Suggestion Index presets [53]. Useful to **filter out** national chains (poor prospects for a local supplier) or to dedupe. |
| Provenance flag | `gnis:feature_id` | Marks 2009 GNIS import data. Treat it as a "verify still exists" signal [79]. |

### 3.1 Fill rates **[measured]**: Emporia, KS sample (333 named POIs, query 3)

| Group | n | website/contact:website/url | phone/contact:phone | email | contact:facebook | addr:street | any of website/phone/email/fb |
|---|---|---|---|---|---|---|---|
| ALL | 333 | 149 (45%) | 105 (32%) | 27 (8%) | 4 (1%) | 124 (37%) | 167 (50%) |
| amenity=* | 169 | 71 (42%) | 38 (22%) | 6 (4%) | 3 (2%) | 79 (47%) | 80 (47%) |
| shop=* | 79 | 46 (58%) | 41 (52%) | 10 (13%) | 0 | 26 (33%) | 51 (65%) |
| leisure=* | 41 | 9 (22%) | 1 (2%) | 1 (2%) | 1 (2%) | 6 (15%) | 9 (22%) |
| office=* | 24 | 14 (58%) | 16 (67%) | 9 (38%) | 0 | 6 (25%) | 16 (67%) |
| tourism=* | 17 | 6 (35%) | 7 (41%) | 0 | 0 | 6 (35%) | 8 (47%) |

Data: query 3 response [8]. The first key found decides each element's group, checked in the order amenity, shop, office, craft, healthcare, club, leisure, tourism. Within the sample, 20 named schools had 7 websites (35%), 0 phones and 17 GNIS ids. The 32 named places of worship had 12 websites (38%), 1 phone and 22 GNIS ids. 22 of the 41 `leisure` hits were `leisure=park` (not prospects). With parks and parking removed: 307 POIs, 145 with a website (47%), 105 with a phone (34%) **[measured]** [8].

### 3.2 Fill rates, United States: taginfo **[measured from API]**

Geofabrik's US-only taginfo (`data_until` 2026-10-05T20:21Z) [19]. The "website" and "phone" columns add the share for the plain key and the `contact:` key, so they can slightly over-count objects that carry both. For the rarer tags taginfo returned no combination data (`n/a`).

| tag | US objects | name | website | phone | email | addr:street | gnis:feature_id | brand:wikidata |
|---|---|---|---|---|---|---|---|---|
| amenity=school | 143,547 | 92% | 22% | 12% | 1% | 31% | 58% | 0% |
| amenity=kindergarten | 7,007 | 90% | 26% | 23% | 0% | 45% | 19% | 18% |
| amenity=childcare | 6,794 | 84% | 22% | 21% | 4% | 56% | 0% | 0% |
| amenity=college | 4,396 | 96% | 42% | 19% | 0% | 49% | 20% | 0% |
| amenity=university | 4,272 | 91% | 41% | 14% | 0% | 44% | 20% | 0% |
| amenity=place_of_worship | 272,630 | 91% | 11% | 9% | 2% | 30% | 59% | 0% |
| leisure=sports_centre | 26,641 | 65% | 16% | 9% | 2% | 30% | 3% | 5% |
| leisure=pitch | 669,833 | 5% | 0% | 0% | 0% | 0% | 0% | 0% |
| leisure=fitness_centre | 23,060 | 94% | 36% | 32% | 6% | 58% | 0% | 32% |
| sport=yoga | 2,110 | 96% | 42% | 30% | 0% | 62% | 0% | 0% |
| leisure=dance | 2,326 | 95% | 30% | 25% | 0% | 58% | 0% | 0% |
| office=association | 3,589 | 99% | 44% | 28% | 7% | 69% | 0% | 0% |
| amenity=social_facility | 20,214 | 88% | 33% | 26% | 3% | 62% | 4% | 5% |
| amenity=townhall | 13,533 | 95% | 12% | 10% | 0% | 54% | 28% | 0% |
| amenity=fire_station | 35,465 | 89% | 9% | 8% | 1% | 46% | 33% | 0% |
| amenity=police | 14,147 | 93% | 12% | 11% | 0% | 44% | 31% | 0% |
| office=government | 21,892 | 91% | 24% | 19% | 2% | 61% | 3% | 0% |
| amenity=community_centre | 14,389 | 80% | 21% | 12% | 3% | 50% | 4% | 0% |
| amenity=library | 19,238 | 97% | 48% | 35% | 6% | 65% | 31% | 0% |
| amenity=doctors | 16,750 | 92% | 32% | 33% | 3% | 63% | 6% | 0% |
| amenity=dentist | 25,682 | 92% | 33% | 33% | 5% | 62% | 0% | 4% |
| amenity=clinic | 24,528 | 93% | 33% | 30% | 2% | 65% | 2% | 3% |
| amenity=hospital | 7,668 | 94% | 86% | 79% | 0% | 89% | 39% | 0% |
| amenity=pharmacy | 20,546 | 97% | 42% | 25% | 0% | 54% | 0% | 66% |
| amenity=veterinary | 10,259 | 92% | 33% | 32% | 6% | 64% | 0% | 5% |
| shop=hairdresser | 42,056 | 95% | 20% | 30% | 3% | 58% | 0% | 13% |
| shop=beauty | 36,065 | 96% | 21% | 30% | 4% | 56% | 0% | 5% |
| amenity=restaurant | 227,559 | 97% | 39% | 38% | 3% | 64% | 0% | 13% |
| amenity=cafe | 52,457 | 98% | 49% | 43% | 4% | 68% | 0% | 31% |
| amenity=bar | 27,674 | 96% | 26% | 24% | 4% | 61% | 0% | 0% |
| amenity=pub | 11,152 | 98% | 38% | 30% | 5% | 64% | 0% | 0% |
| amenity=fast_food | 163,025 | 98% | 68% | 61% | 1% | 75% | 0% | 78% |
| office=estate_agent | 12,113 | 95% | 31% | 32% | 5% | 60% | 0% | 15% |
| office=property_management | 3,356 | 68% | 34% | 33% | 0% | 62% | 0% | 0% |
| office=lawyer | 13,001 | 92% | 40% | 42% | 8% | 68% | 0% | 0% |
| office=accountant | 3,067 | 95% | 29% | 35% | 0% | 63% | 0% | 0% |
| office=insurance | 16,656 | 97% | 26% | 30% | 3% | 56% | 0% | 47% |
| office=financial | 3,097 | 98% | 29% | 28% | 0% | 58% | 0% | 0% |
| office=company | 21,414 | 96% | 35% | 27% | 6% | 64% | 0% | 0% |
| shop=car_repair | 48,393 | 90% | 21% | 28% | 3% | 58% | 0% | 20% |
| shop=car | 27,486 | 86% | 23% | 23% | 1% | 52% | 0% | 32% |
| shop=car_parts | 17,347 | 98% | 57% | 25% | 0% | 54% | 0% | 76% |
| amenity=car_wash | 21,859 | 57% | 9% | 8% | 0% | 34% | 0% | 12% |
| tourism=hotel | 46,090 | 95% | 53% | 48% | 6% | 75% | 0% | 59% |
| tourism=motel | 16,733 | 86% | 23% | 26% | 2% | 55% | 0% | 26% |
| man_made=works | 15,816 | 60% | 10% | 6% | 1% | 23% | 0% | 0% |
| landuse=industrial | 248,045 | 13% | 1% | 1% | 0% | 3% | 0% | 0% |
| place=farm | 2,002 | 37% | 0% | 0% | 0% | 0% | 0% | 0% |
| landuse=farmyard | 134,198 | 2% | 0% | 0% | 0% | 0% | 0% | 0% |
| shop=farm | 2,705 | 87% | 30% | 27% | 0% | 54% | 0% | 0% |
| amenity=events_venue | 6,147 | 94% | 40% | 21% | 7% | 61% | 0% | 0% |
| craft=plumber | 2,106 | 98% | 43% | 49% | 11% | 69% | 0% | 0% |
| craft=hvac | 2,884 | 91% | 44% | 45% | 8% | 67% | 0% | 0% |
| craft=brewery | 3,773 | 97% | 49% | 33% | 5% | 71% | 0% | 0% |
| craft=winery | 2,205 | 95% | 44% | 27% | 0% | 67% | 0% | 0% |
| club=sport | 1,490 | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| amenity=dancing_school | 901 | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| office=ngo | 1,441 | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| office=charity | 439 | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| club=scout | 117 | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| club=social | 343 | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| amenity=coworking_space | 153 | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| office=coworking | 818 | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| amenity=conference_centre | 701 | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| office=contractor | 36 | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| craft=electrician / carpenter / roofer | 1,444 / 843 / 1,671 | n/a | n/a | n/a | n/a | n/a | n/a | n/a |

US key totals [19]: `website` 1,040,091 vs `contact:website` 26,794; `phone` 760,266 vs `contact:phone` 22,039; `email` 71,350 vs `contact:email` 11,308. The plain keys dominate by roughly 40:1 for website and 35:1 for phone in the US.

**Takeaway.** Even in well-tagged categories only 20–50% of POIs carry a website. customer-finder's "find the website" step (search or crawl) will do most of the contact discovery. OSM supplies the **name, category, location, address and (sometimes) the website seed**.

---

## 4. Category → OSM tag mapping

Reliability grades are my assessment. They combine US counts and name/contact fill rates from §3.2 [19] with the tag definitions on the wiki pages cited per row:
**R** = reliable (well-defined, widely used, mostly named). **M** = medium (usable but incomplete or ambiguous). **N** = noisy (many non-prospects or unnamed objects; needs extra filters). General reference: Map features [18], `shop=*` [38], `office=*` [37], `craft=*` [36], `healthcare=*` [35], `club=*` [24].

| Prospect category | OSM selector(s) | Grade | Why / caveats |
|---|---|---|---|
| K-12 schools | `amenity=school` | R (presence) / N (currency) | 143k US objects, 92% named, but 58% carry `gnis:feature_id`. Many GNIS school records were stale when imported [79]. Prefer objects with `addr:*`/`website`/way geometry; flag bare GNIS nodes "verify". |
| Pre-school | `amenity=kindergarten` | M | "A place for looking after preschool children and (typically) giving early education" [21]. US usage overlaps with childcare. |
| Childcare / daycare | `amenity=childcare` | M | "A place where children are looked after which is not a kindergarten" [20]. Only 6.8k US objects, so under-mapped. |
| Colleges / universities | `amenity=college`, `amenity=university` | R | ~41–42% have a website [19]. Campus ways can be big; use `out center`. |
| Places of worship | `amenity=place_of_worship` (+ `religion`, `denomination`) | R (presence) / N (currency) | "A place where religious services are conducted" [22]. 272k US objects, 59% GNIS-sourced [19]. GNIS "Church" records "were never well maintained" [79]. |
| Sports clubs / teams | `club=sport` (+ `sport=*`) | M (rare) | "A club for the purpose of playing or supporting one or more sports" [23], but only 1,490 in the US [19]. Youth leagues are rarely mapped as clubs. |
| Sports centres | `leisure=sports_centre` | M | 26.6k US, 65% named [19]. Many are school or municipal facilities. |
| Pitches / fields | `leisure=pitch` + `name` | N | "An area designed for practising sport" [25]. 670k US objects but only 5% named [19]. Use only as a hint for nearby leagues (`sport=*`), never as a prospect row. |
| Fitness / gyms | `leisure=fitness_centre` | R | 23k US, 94% named, 36% website, 32% brand:wikidata (chains) [19]. |
| Yoga studios | `leisure=fitness_centre` + `sport=yoga` | M | The yoga page says yoga "is mostly practiced in yoga studios or fitness centres" and points to `leisure=fitness_centre` [26]. |
| Dance studios | `amenity=dancing_school`; `leisure=dance` | M | `leisure=dance` is "A dance venue or dance hall", and the page points to `amenity=dancing_school` for "A dancing school or dance studio" [27]. Query both. |
| Nonprofits / NGOs | `office=ngo`, `office=association`, `office=charity`, `amenity=social_facility` | M (sparse) | ngo: "non-profit, non-governmental organisation" (status *in use*) [28]. association: "non-profit organisation, society" [29]. charity: "office of a charitable organization" [30]. US counts are small (1.4k / 3.6k / 439) [19]. |
| Civic clubs | `club=scout`, `club=social`; Rotary/Lions/Kiwanis via `name~"Rotary|Lions|Kiwanis|Elks|VFW|American Legion"` | N | `club=scout` = "Meeting place of a local scout group" [31] (117 in US). `club=social` = "A social club" [32] (343 in US) [19]. Name regex is noisy (it matches roads and parks too), so combine it with a POI key (`amenity`/`club`/`office`/`building`). |
| Government | `amenity=townhall`, `office=government`, `amenity=fire_station`, `amenity=police`, `amenity=community_centre`, `amenity=library` | R | townhall "serves as a community administrative center or meeting place" [34]. `office=government` = "An office of a (supra)national, regional or local government agency or department" [33]. All ≥80% named in the US [19]. |
| Healthcare | `amenity=doctors|dentist|clinic|hospital|pharmacy|veterinary`, `healthcare=*` | R | `healthcare=*` "Specifies the type of a healthcare facility" (approved) [35]. Many objects carry both keys, so dedupe by OSM id. Pharmacies are 66% chain-branded [19]. |
| Salons / beauty | `shop=hairdresser`, `shop=beauty` | R | 42k / 36k in the US, ~95% named [19]. |
| Restaurants / cafes / bars | `amenity=restaurant|cafe|bar|pub|fast_food` | R | Large and well named. fast_food is 78% chain (brand:wikidata), so filter chains out if the user wants independents [19]. |
| Trades / contractors | `craft=*` (e.g. `plumber`, `hvac`, `electrician`, `roofer`, `carpenter`), `office=company`, `office=contractor` | M (sparse) | `craft` = "A place producing or processing customized goods" [36]. Trade counts are low (plumber 2.1k, electrician 1.4k US) [19]. Home-based contractors are typically absent [unverified]. |
| Real estate / property mgmt | `office=estate_agent`, `office=property_management` | R / M | estate_agent "A place where you can rent or buy a house" [39]. property_management "Office of a property rental company…" [40]. |
| Professional services | `office=lawyer|accountant|insurance|financial|tax_advisor` | R | 92–98% named. insurance is 47% chain-branded [19]. |
| Auto | `shop=car_repair|car|car_parts|tyres`, `amenity=car_wash` | R / N (car_wash) | car_wash is only 57% named [19]. |
| Hotels / lodging | `tourism=hotel|motel|guest_house` | R | hotel is 59% chain-branded [19]. |
| Manufacturers | `man_made=works`; `industrial=*`; `craft=*` | N | works = "A factory or industrial production plant" [41], 60% named in the US. `landuse=industrial` is a land-use polygon (13% named), not an organisation. `industrial=*` describes the "Type of industry or type of industrial object" [42]. |
| Farms | `shop=farm`; `place=farm`; `landuse=farmyard` | M / N / N | `shop=farm` = "A shop at a farm, selling farm produce" [45] (87% named). `place=farm` = "An individually named farm" [43] (2k US, 37% named). `landuse=farmyard` = area with farm buildings [44] (134k, 2% named), so it is not usable as a prospect list. |
| Retail generally | `shop=*` (exclude `vacant`) | R | `shop` = "A place selling retail products or offering services" [38]. 821k US objects with the key [19]. |
| Coworking | `amenity=coworking_space`, `office=coworking` | M (sparse) | Both pages use the same definition, "A place where people can go to work (typically requires a fee); not limited to a single employer" [46][47]. Two competing tags, so query both. US: 153 + 818 [19]. |
| Event venues | `amenity=events_venue`, `amenity=conference_centre` | M | events_venue "provides facilities for events such as banquets, weddings etc." [48]. conference_centre "a large building used to hold a convention" [49]. |

**General noise rules** (my synthesis of [18][19][79]):
- Require `name`.
- Drop `disused:*`/`abandoned:*` lifecycle-prefixed objects. They do not match plain `amenity=*` selectors anyway [25].
- Flag `gnis:feature_id` with no `addr:*`/`website`/`phone`/`opening_hours` as "unverified, possibly closed".
- Optionally exclude `brand:wikidata` (national chains).

---

## 5. Offline option: regional extracts

### 5.1 Geofabrik download server **[measured on 2026-10-06]**

| Extract | `.osm.pbf` size | Data up to |
|---|---|---|
| Kansas | 111 MB (downloaded file: 116,470,419 bytes, 168 s) | 2026-10-04T20:20:21Z |
| Texas | 689 MB | 2026-10-04T20:20:21Z |
| United States (whole) | 11.3 GB | 2026-10-04T20:20:21Z |

Sources: Kansas [56][59], Texas [55], US [57].
- **Cadence:** "Once a day, around 21:00 CET, we update a locally held version of the planet file" [58]. Each region page also links a `*-updates` Osmosis replication directory for diffs [55][56][57].
- **Licence:** Geofabrik pages state "License: ODbL 1.0" [55].
- **Metadata stripped:** the public files "do not contain the user names, user IDs and changeset IDs" [55].
- **Reliability:** the Geofabrik server timed out (60 s) several times from this host before succeeding [56][57]. Downloads need resume and retry.

### 5.2 Filtering in Node without native compilers: npm options (`npm view`, 2026-10-06)

| Package | Version | Last publish (npm search `date`) | Deps | Native? | Assessment |
|---|---|---|---|---|---|
| `osm-pbf-parser-node` | 1.1.4 | 2024-06-04 | `pbf ^3.2.1` | No (pure JS, ESM) | **Recommended.** Streams header, nodes, ways and relations. Has `withTags`/`withInfo` options and TypeScript typings [60]. Benchmarked below. |
| `@osmix/pbf` | 0.0.10 | 2026-07-14 | `pbf ^5.1.0` | No | "A low level, modern, runtime agnostic OSM PBF parser and writer written in TypeScript" [65]. Actively developed but 0.0.x, so the API is likely unstable. Watch it as a successor. Not benchmarked. |
| `osmix` | 0.3.0 | 2026-07-14 | many `@osmix/*` | No | Full toolkit [66]. Heavier than needed. |
| `osm-pbf-parser` | 2.3.0 | 2015-12-15 | `protocol-buffers`, `readable-stream@2`, … | No | Unmaintained, uses old stream APIs, licence "MIT and LGPL" [61]. Avoid. |
| `tiny-osmpbf` | 1.0.0-beta.1 | 2016-12-04 | `pbf`, `tiny-inflate` | No | Loads the whole file into memory (browser-oriented) and has had no releases since 2016 [62] [the in-memory design is unverified]. Avoid for state extracts. |
| `osm-read` | 0.7.0 | 2019-10-08 | `protobufjs 6.8.8`, `zlibjs`, … | No | Stale and pins old deps [63]. |
| `osmium` (node-osmium) | 0.5.7 | (registry modified 2022) | `nan`, `node-pre-gyp` | **Yes (C++ addon)** | Violates the no-native-compiler constraint [64]. |
| `@osmcode/osmium` | n/a | n/a | n/a | n/a | **Does not exist** on npm (404) [68]. |
| `pbf2json` | 7.3.0 | 2026-10-05 | n/a | Ships a **Go binary** wrapper; `engines.node >=22` | No compiler needed, but it is a platform-specific prebuilt executable [67]. Possible alternative. Not evaluated. |

**osmium-tool as an optional external accelerator.** `osmium tags-filter` gets "objects matching at least one of the specified expressions". Without `-R`, referenced way nodes are included, and the input "will possibly be read up to three times" [69]. Packages exist for "Debian/Ubuntu … Fedora … macOS (Homebrew)" and Windows, and the tool is GPL-3.0 [70]. On this Fedora 44 host, `dnf info osmium-tool` reports version 1.19.1 (not installed) — observed locally, no URL. customer-finder can detect `osmium` on PATH and use it to pre-shrink a big extract, e.g. `osmium tags-filter in.osm.pbf nwr/amenity,shop,office,craft,healthcare,club,tourism,leisure -o pois.osm.pbf`. It should then run the same JS parser on the small output. This command is **[untested]**; the syntax follows [69].

### 5.3 Benchmark **[measured]**: pure-JS two-pass POI filter on Kansas

Script (scratch, not committed). Pass 1 streams the extract and keeps named nodes/ways with any of `amenity, shop, office, craft, healthcare, club, tourism, leisure`; it records the way-node ids those ways need. Pass 2 re-streams nodes only, resolves those ids, and computes a bbox centre (same semantics as Overpass `out center` [9]). POI relations (525) were counted but skipped.

Host: 16 cores, 31 GB RAM, Node v22.22.3, `osm-pbf-parser-node@1.1.4` [60], file [59].

```
nodes 15,823,941   ways 1,656,223   relations 22,104
POI nodes 13,582   POI ways 16,145   POI relations (skipped) 525
way-node ids resolved 200,256
pass1 8.4 s   pass2 10.9 s   total 19.3 s   (user CPU 25.5 s)   max RSS 355 MB
POIs with website/contact:website/url: 8,751   with phone/contact:phone: 7,212
```

**[estimate]** (extrapolated from the Kansas run [59][60] and the Texas/US file sizes [55][57]) Run time scales roughly with file size and memory roughly with the number of POI ways and their node refs. On that basis, Texas (689 MB, ~6× Kansas) would take **~2 min and ~0.8–1.5 GB RSS**, and the whole US (11.3 GB) would take **~30–40 min**. Memory for the US could exceed several GB unless pass 1 writes way refs to SQLite or a typed array instead of a JS `Set`. The app should therefore offer **state-level** extracts, not the US file.

---

## 6. Licence obligations (ODbL)

- **Attribution text.** "Attribution must be to 'OpenStreetMap'." It must also make clear the data is under ODbL, e.g. by linking "OpenStreetMap" to `openstreetmap.org/copyright`. "The historical forms of attribution '© OpenStreetMap contributors' or '© OpenStreetMap' are acceptable." [73] The copyright page summary reads: "You are free to copy, distribute, transmit and adapt our data, as long as you credit OpenStreetMap and its contributors. If you alter or build upon our data, you may distribute the result only under the same license." [72] Overpass also embeds the ODbL notice in every response (`osm3s.copyright`) [8].
- **When attribution is legally required.** "attribution is only necessary when a Produced Work is used Publicly". The guideline "does not concern internal uses" [73]. For databases that are shared, the attribution and ODbL text or link must be "part of the database", e.g. a readme or metadata [73].
- **Public Use vs internal.** "If you only use OSM data and any Derivative Databases privately for yourself or within your school, organisation or company then it is not public use." [78] "If you do not make Public Use of the data, then you do not have to share anything with anybody." [78] A local prospect list used by one small business for its own sales is internal use.
- **Produced Work vs Derivative Database.** "If the published result of your project is intended for the extraction of the original data, then it is a database and not a Produced Work." [74] A CSV/XLSX export of OSM POIs (names, coordinates, tags) is therefore a **(derivative) database**, not a produced work. If it is shared outside the organisation, it must be offered under ODbL with attribution [74][78].
- **Substantial.** The OSMF treats as insubstantial: "Less than 100 Features", or "an area of up to 1,000 inhabitants", or non-systematic qualitative selections. "The systematic extraction of all eating places within an area … would be considered to be systematic", and "we regard repeated small extractions as one big extraction!" [75] Category sweeps of a town are therefore usually **Substantial**.
- **Mixing OSM with other data (key for customer-finder).** The Collective Database guideline [76] keeps a combination "independent" (no share-alike) when "the non-OSM and OSM datasets do not reference each other". It also does so when a non-OSM database "replaces or adds a property of a primary feature, and uses either all OSM data or no OSM data for that property". Its own example: phone numbers you collected and linked to OSM restaurants "are not subject to share-alike" when "the restaurant phone numbers include no OSM data" [76]. Counter-example: complementing "a proprietary list of restaurants" with OSM data "removing any duplicate objects" "would not be covered by this guideline", so the proprietary data "may be subject to the ODbL share-alike terms" if publicly used [76].
  - *Applied:* contacts crawled from websites and stored as a **separate property layer keyed by OSM id** are probably collective, provided that property layer contains no OSM values. If OSM-derived prospects are **deduped/merged into one list with other POI sources** and that list is **shared publicly**, share-alike may extend to the merged data. This is my reading, not legal advice.
- **Licence of OSM-derived map images.** The Horizontal Map Layers guideline applies feature-type separation to visual layers [77]. That matters only if the app renders maps.

**What the UI must show (recommendation):**
1. A persistent "Data © OpenStreetMap contributors (ODbL)" credit linking to `https://www.openstreetmap.org/copyright`. Show it on the results view and any map, without requiring interaction [73].
2. A per-row source badge (`OSM node/way/relation <id>`) with a link to `https://www.openstreetmap.org/<type>/<id>`.
3. On export (CSV/JSON), include an attribution and ODbL header or a readme with the export date and `timestamp_osm_base` [73][8]. Warn the user: "Sharing this file outside your organisation makes it an ODbL database: keep the licence notice and share alike" [78][74].

---

## 7. Coverage caveat (US)

- **Schools and churches: present but stale.** "Portions of GNIS US data were bulk-imported in 2009 into OSM". GNIS records for administrative and man-made features "were imported into OSM without regard as to whether or not those features still exist, so there are tens of thousands of churches, schools, etc., that have long since disappeared" [79]. In the US, 58% of `amenity=school` and 59% of `amenity=place_of_worship` objects still carry `gnis:feature_id` [19]. In Emporia, 17 of 20 named schools and 22 of 32 named places of worship did **[measured]** [8]. The first two radius hits ("Lyndon Valley School", "Rinker School") were bare GNIS nodes. I did not check whether they still operate [unverified].
- **Small businesses: badly under-mapped in small US cities.** Quinn & Condon (2022) inventoried 614 operating businesses in four Inland Northwest cities. Google Maps showed 67.1%, Apple 53.1%, Bing 38.6% and **OSM 18.6%**. For Latino-oriented local businesses OSM showed 8.3% [80]. A mapper on the OSM Community forum says OSM has "pretty great POI coverage of public places like schools and parks". The same mapper notes that adding businesses is much easier where address coverage is good [81].
- **Local variance is large.** Emporia's 333 named POIs and 45% website rate came from a town with at least one active local mapper. One law-office node is tagged `source: "knowledge & gmaps for cords"` **[measured]** [8], so rates elsewhere can be far lower. The national taginfo fill rates in §3.2 are the better prior [19].

**How the app should communicate gaps:**
- Label OSM results as "mapped by volunteers; may be incomplete or outdated".
- Show per-category counts with a confidence hint, e.g. "Schools: usually complete (verify closures). Contractors: typically sparse in OSM."
- Badge `gnis:feature_id`-only rows as "unverified (2009 import)".
- Encourage a second source for business categories.
- Optionally link "Missing a place? Add it on openstreetmap.org" (consistent with [81]).

---

## Recommendations for the spec

1. **Endpoint configuration**
   - `osm.overpassEndpoint` is user-configurable, with **no silent default**. First-run choices:
     - (a) Offline extract (default).
     - (b) Public overpass-api.de: explicit opt-in, shown with the operator's ≈50 req/day fair-share guidance [5] and the "commercial → self-host/paid" note [3].
     - (c) Custom URL, for self-hosted or paid instances (key in URL path or `Authorization: Bearer`, per [1]).
   - Also list `maps.mail.ru` and `overpass.private.coffee` as alternatives, flagged "availability unverified (failed probes 2026-10-06)" [13][14].
   - Fixed UA: `customer-finder/<semver> (+<repo URL>)` [3].
2. **Rate limiting and errors**
   - One in-flight Overpass request per app and at most 1 req/s to Nominatim [3][11].
   - Before a batch, read `/api/status` [7][2].
   - On 429, 406, 504 or timeout: wait ≥30 s, back off exponentially up to a cap, and stop after N failures with a user-visible message [4].
   - Count daily requests and bytes per endpoint, and block above a configurable cap. Suggested defaults: 50 req/day and 10 MB/day for public overpass-api.de [1][5].
3. **Query templates** (per category, from §4)
   - Build `[out:json][timeout:25];` + `area(id:{areaId})->.a;` or `[bbox:s,w,n,e]` + a union of `nwr[<k>=<v>]["name"](area.a);` lines + `out center tags;` [9].
   - One combined union query per search, not one query per category, to minimise request count [1].
   - Area resolution: Nominatim on explicit user action (show candidates), area id = 3600000000 + relation id [9][11]. Alternatively, the state-scoped pure-Overpass pattern in §2.2. Cache permanently.
4. **Caching**
   - Persist raw elements in SQLite keyed by `(osm_type, osm_id)`, with `timestamp_osm_base`, `fetched_at`, `query_hash` and `source` (`overpass:<endpoint>` | `extract:<file>@<date>`) [8].
   - TTL for refreshing: ≥7 days, since OSM POIs change slowly and operators say these apps don't need "the very latest OSM data" [6].
   - Serve cached results for repeat searches of the same area and category.
5. **Offline mode (default path for anything beyond a small town)**
   - Download a Geofabrik state `.osm.pbf` with resume and retry [55][56][58].
   - Filter with the pure-JS `osm-pbf-parser-node` two-pass approach (§5.3). Measured: 19 s / 355 MB on Kansas.
   - Use `osmium tags-filter` automatically if it is on PATH [69][70].
   - Store POIs in SQLite with an R-tree or a geohash for radius/bbox search. Answer area-by-name with polygons from the same extract, or from a cached Nominatim bbox (not specified here; needs design).
   - Offer refresh, since the data is updated daily upstream [58].
6. **Dedupe keys**
   - Primary key `osm_type + ':' + osm_id` (e.g. `way:759911119`).
   - Secondary keys for merging (POI mapped twice as node and building way, or `amenity` + `healthcare` on separate objects): normalised `website` host, E.164 `phone`, and `name` + `addr:street` + `addr:housenumber`.
   - Keep `brand:wikidata` to group or exclude chains [50][52].
7. **Field mapping**
   - website ← `website` ?? `contact:website` ?? `url`.
   - phone ← `phone` ?? `contact:phone` ?? `contact:mobile`.
   - email ← `email` ?? `contact:email`.
   - Also: `addr:*`, `operator`, `brand`, `opening_hours`, `gnis:feature_id` (staleness flag) [15][16][79].
8. **Attribution and licence UX** (§6)
   - Persistent "© OpenStreetMap contributors" credit linked to /copyright [73][72].
   - Per-row OSM link.
   - ODbL notice embedded in exports, with a share-alike warning on export [74][78].
   - Store crawled contacts as a separate property layer keyed by OSM id (don't overwrite OSM tags) to stay within the Collective Database guideline [76].
9. **Gap messaging** (§7)
   - Per-category completeness hints.
   - "Unverified (GNIS 2009)" badge [79].
   - Explicit note that small-business coverage in small US towns can be below 20% [80].
10. **Not chosen / unverified**
    - `@osmix/pbf` (watch it), `pbf2json` (prebuilt Go binary), and the osmium pre-filter command line were not benchmarked here [65][67][69].
    - Bbox-header query syntax in §2.6 was not executed.

All URLs below were accessed on 2026-10-06 (UTC).

## Sources

[1] https://wiki.openstreetmap.org/wiki/Overpass_API — OSM wiki: Overpass API (public instances & usage policy)
[2] https://dev.overpass-api.de/overpass-doc/en/preface/commons.html — Overpass API User's Manual: Commons (quotas, rate limit)
[3] https://community.openstreetmap.org/t/overpass-api-performance-issues/140598/74 — OSM Community: Overpass API performance issues, post 74 (operator rules)
[4] https://community.openstreetmap.org/t/overpass-api-performance-issues/140598/157 — OSM Community: Overpass API performance issues, post 157 (429 backoff)
[5] https://community.openstreetmap.org/t/overpass-api-performance-issues/140598/171 — OSM Community: Overpass API performance issues, post 171 (fair share per app)
[6] https://community.openstreetmap.org/t/overpass-api-performance-issues/140598/182 — OSM Community: Overpass API performance issues, post 182 (CPU quota, business-analysis tools)
[7] https://overpass-api.de/api/status — overpass-api.de /api/status (live probe)
[8] https://overpass-api.de/api/interpreter — overpass-api.de /api/interpreter (live test queries)
[9] https://wiki.openstreetmap.org/wiki/Overpass_API/Overpass_QL — OSM wiki: Overpass QL
[10] https://wiki.openstreetmap.org/wiki/Overpass_turbo/Extended_Overpass_Turbo_Queries — OSM wiki: Extended Overpass Turbo Queries (geocodeArea)
[11] https://operations.osmfoundation.org/policies/nominatim — OSMF Nominatim usage policy
[12] https://nominatim.openstreetmap.org/search?q=Emporia,+Kansas&format=jsonv2&limit=2 — Nominatim search (live probe: Emporia, Kansas)
[13] https://maps.mail.ru/osm/tools/overpass/api/status — VK Maps Overpass /api/status (live probe)
[14] https://overpass.private.coffee/api/status — private.coffee Overpass /api/status (live probe)
[15] https://wiki.openstreetmap.org/wiki/Key:contact:* — OSM wiki: Key:contact:*
[16] https://wiki.openstreetmap.org/wiki/Key:website — OSM wiki: Key:website
[17] https://wiki.openstreetmap.org/wiki/Key:phone — OSM wiki: Key:phone
[18] https://wiki.openstreetmap.org/wiki/Map_features — OSM wiki: Map features
[19] https://taginfo.geofabrik.de/north-america:us — Geofabrik taginfo — United States (API v4, data until 2026-10-05)
[20] https://wiki.openstreetmap.org/wiki/Tag:amenity=childcare — OSM wiki: amenity=childcare
[21] https://wiki.openstreetmap.org/wiki/Tag:amenity=kindergarten — OSM wiki: amenity=kindergarten
[22] https://wiki.openstreetmap.org/wiki/Tag:amenity=place_of_worship — OSM wiki: amenity=place_of_worship
[23] https://wiki.openstreetmap.org/wiki/Tag:club=sport — OSM wiki: club=sport
[24] https://wiki.openstreetmap.org/wiki/Key:club — OSM wiki: Key:club
[25] https://wiki.openstreetmap.org/wiki/Tag:leisure=pitch — OSM wiki: leisure=pitch
[26] https://wiki.openstreetmap.org/wiki/Tag:sport=yoga — OSM wiki: sport=yoga
[27] https://wiki.openstreetmap.org/wiki/Tag:leisure=dance — OSM wiki: leisure=dance
[28] https://wiki.openstreetmap.org/wiki/Tag:office=ngo — OSM wiki: office=ngo
[29] https://wiki.openstreetmap.org/wiki/Tag:office=association — OSM wiki: office=association
[30] https://wiki.openstreetmap.org/wiki/Tag:office=charity — OSM wiki: office=charity
[31] https://wiki.openstreetmap.org/wiki/Tag:club=scout — OSM wiki: club=scout
[32] https://wiki.openstreetmap.org/wiki/Tag:club=social — OSM wiki: club=social
[33] https://wiki.openstreetmap.org/wiki/Tag:office=government — OSM wiki: office=government
[34] https://wiki.openstreetmap.org/wiki/Tag:amenity=townhall — OSM wiki: amenity=townhall
[35] https://wiki.openstreetmap.org/wiki/Key:healthcare — OSM wiki: Key:healthcare
[36] https://wiki.openstreetmap.org/wiki/Key:craft — OSM wiki: Key:craft
[37] https://wiki.openstreetmap.org/wiki/Key:office — OSM wiki: Key:office
[38] https://wiki.openstreetmap.org/wiki/Key:shop — OSM wiki: Key:shop
[39] https://wiki.openstreetmap.org/wiki/Tag:office=estate_agent — OSM wiki: office=estate_agent
[40] https://wiki.openstreetmap.org/wiki/Tag:office=property_management — OSM wiki: office=property_management
[41] https://wiki.openstreetmap.org/wiki/Tag:man_made=works — OSM wiki: man_made=works
[42] https://wiki.openstreetmap.org/wiki/Key:industrial — OSM wiki: Key:industrial
[43] https://wiki.openstreetmap.org/wiki/Tag:place=farm — OSM wiki: place=farm
[44] https://wiki.openstreetmap.org/wiki/Tag:landuse=farmyard — OSM wiki: landuse=farmyard
[45] https://wiki.openstreetmap.org/wiki/Tag:shop=farm — OSM wiki: shop=farm
[46] https://wiki.openstreetmap.org/wiki/Tag:amenity=coworking_space — OSM wiki: amenity=coworking_space
[47] https://wiki.openstreetmap.org/wiki/Tag:office=coworking — OSM wiki: office=coworking
[48] https://wiki.openstreetmap.org/wiki/Tag:amenity=events_venue — OSM wiki: amenity=events_venue
[49] https://wiki.openstreetmap.org/wiki/Tag:amenity=conference_centre — OSM wiki: amenity=conference_centre
[50] https://wiki.openstreetmap.org/wiki/Key:brand — OSM wiki: Key:brand
[51] https://wiki.openstreetmap.org/wiki/Key:operator — OSM wiki: Key:operator
[52] https://wiki.openstreetmap.org/wiki/Key:wikidata — OSM wiki: Key:wikidata
[53] https://wiki.openstreetmap.org/wiki/Name_Suggestion_Index — OSM wiki: Name Suggestion Index
[54] https://wiki.openstreetmap.org/wiki/Key:email — OSM wiki: Key:email
[55] https://download.geofabrik.de/north-america/us/texas.html — Geofabrik: Texas extract
[56] https://download.geofabrik.de/north-america/us/kansas.html — Geofabrik: Kansas extract
[57] https://download.geofabrik.de/north-america/us.html — Geofabrik: United States extracts
[58] https://download.geofabrik.de/technical.html — Geofabrik: technical information (update cadence)
[59] https://download.geofabrik.de/north-america/us/kansas-latest.osm.pbf — Geofabrik: kansas-latest.osm.pbf (downloaded 116,470,419 bytes)
[60] https://registry.npmjs.org/osm-pbf-parser-node — npm registry: osm-pbf-parser-node
[61] https://registry.npmjs.org/osm-pbf-parser — npm registry: osm-pbf-parser
[62] https://registry.npmjs.org/tiny-osmpbf — npm registry: tiny-osmpbf
[63] https://registry.npmjs.org/osm-read — npm registry: osm-read
[64] https://registry.npmjs.org/osmium — npm registry: osmium (node-osmium bindings)
[65] https://registry.npmjs.org/@osmix/pbf — npm registry: @osmix/pbf
[66] https://registry.npmjs.org/osmix — npm registry: osmix
[67] https://registry.npmjs.org/pbf2json — npm registry: pbf2json
[68] https://registry.npmjs.org/@osmcode/osmium — npm registry: @osmcode/osmium (404)
[69] https://docs.osmcode.org/osmium/latest/osmium-tags-filter.html — osmium-tags-filter manual
[70] https://osmcode.org/osmium-tool — Osmium Tool homepage
[72] https://www.openstreetmap.org/copyright — OpenStreetMap copyright and licence
[73] https://osmfoundation.org/wiki/Licence/Attribution_Guidelines — OSMF Attribution Guidelines
[74] https://osmfoundation.org/wiki/Licence/Community_Guidelines/Produced_Work_-_Guideline — OSMF Produced Work Guideline
[75] https://osmfoundation.org/wiki/Licence/Community_Guidelines/Substantial_-_Guideline — OSMF Substantial Guideline
[76] https://osmfoundation.org/wiki/Licence/Community_Guidelines/Collective_Database_Guideline_Guideline — OSMF Collective Database Guideline
[77] https://osmfoundation.org/wiki/Licence/Community_Guidelines/Horizontal_Map_Layers_-_Guideline — OSMF Horizontal Map Layers Guideline
[78] https://osmfoundation.org/wiki/Licence/Licence_and_Legal_FAQ — OSMF Licence and Legal FAQ
[79] https://wiki.openstreetmap.org/wiki/USGS_GNIS — OSM wiki: USGS GNIS
[80] https://openjournals.uwaterloo.ca/index.php/JoCI/article/view/5056 — Quinn & Condon (2022) Inclusion of Latino-oriented local businesses in popular online maps, J. Community Informatics 18(2)
[81] https://community.openstreetmap.org/t/poi-quality-and-usage-any-corporates-contributing/107488 — OSM Community: POI quality and usage thread
