# 0078. Trial: where the browser gets the road map

Issue #503, step 1. Builds on design 0077 and D-114.

**Status: decided.** On 2026-12-29 Kirill chose option (a), Overture Maps (D-115). #503 names Overpass, which does not fit.
Step 2 adds a trial page (section 7); no distance changes.

## 1. Answer in short

- **Overpass does not fit.** A browser can read it, but the roads of the area are about 140 to 235 MB of text (an estimate from three
  tiles), and the limit the app keeps for Overpass is 10 MB a day (docs/ARCHITECTURE.md): two to over three weeks.
- **Overture Maps can be read straight from a browser.** It is the source of the trial in design 0077, built from OpenStreetMap.
  The parts that hold the area are 86 to 159 MB. All 159 MB arrived in 41 s in desktop Chromium on a server's connection.
- **Nothing was measured on a phone yet** (step 2). It needs a trial page in the app, and that page needs the source to be chosen.

## 2. Area

0.1 degree tiles that hold a stop or a Timeline point of a 2026 drive the camera did not record at all (7,353 drives).

| Tiles kept | Tiles | Drives wholly inside | Overpass, about | Overture |
| --- | ---: | ---: | ---: | ---: |
| all | 88 | 100% | 235 MB | 159 MB |
| used by 10 drives or more | 30 | 99.4% | 142 MB | 86 MB |

Drives outside the map keep today's distance, as #503 says. A tile's neighbors were not added; a fastest route can
leave the tiles its points are in, so the real map needs a margin.

## 3. Overpass

- overpass-api.de and its two servers (z, lz4) close every connection from the session, so **the host the app uses is still not
  tested**. The figures come from overpass.private.coffee, another public server of the same software.
- It answers a browser (`Access-Control-Allow-Origin: *`). Four road tiles were read, one in Chromium and three with curl: 3 to 14 MB each,
  5 to 28 s. 6 of the 10 road requests were refused with HTTP 504, "too busy". The answers came uncompressed.
- The three curl tiles hold 762 bytes a road and 13% fewer roads than Overture, which probably splits some of them. The totals in section 2 are
  that, applied to Overture's count of roads open to cars (about 353,000 in all 88 tiles, 213,000 in the 30).
- One dense tile (14 MB) is over the 4 MiB the shared client accepts (NET-04), so tiles would have to be smaller, about 100 requests or more.
- The policy pages could not be opened from the session. Search extracts of
  the OpenStreetMap wiki say that the limits count for a whole application, not for one user, that apps which only read data are
  discouraged on the main server, and that large amounts should come from extracts. **To be read in the original before any use.**

## 4. Overture Maps

- Public files on Amazon S3 (`overturemaps-us-west-2`), release 2026-12-16. The bucket allows any website and byte ranges, checked with a
  real request from Chromium.
- The files are Parquet: 128 for the world's roads, 3 of them with the area. Only whole blocks can be read, about 20,000 roads each,
  so about half of the rows are not roads of the area. The columns a route needs were counted, without names and sources.
- Finding the 3 files by reading the index of all 128 costs 258 MB. Overture's catalog (stac.overturemaps.org) names the current release and
  each file's box in about 130 small requests, and allows any website.
- The shared client took text only, no `Range` header, 4 MiB an answer, one request at a time. It now also reads parts of files (NET-06).
  The 41 s was measured outside the client, with 16 requests at once (42 s with 6).
- Kept on the device it is about 6 MB (design 0077, section 7).
- Terms, read in the source of Overture's documentation (GitHub, OvertureMaps/docs) on 2026-12-29: the files are meant to be read in place,
  no limit on reading is named; the credit is "© OpenStreetMap contributors, Overture Maps Foundation" (ODbL); **a release stays online
  60 days at most**, so an old map cannot be downloaded again and must be kept on the device to explain a distance later.
- **Not known:** time and memory to unpack it on a phone, and the reader (a new dependency, D-08).

### What the server learns, with either source

No drive and no point is sent. But tiles or blocks chosen by where the drives went show roughly which parts of the region were visited,
next to the user's IP address. #503 allows only rounded bounds of the area. Asking for one rounded rectangle tells less and downloads more;
how much more was not measured.

## 5. What stays true whichever way Kirill picks

The route method and its settings (design 0077), the map kept on the device with its version, today's distance for drives outside the map,
partly covered drives as now, and the phone test before any distance changes.

## 6. Options for Kirill

- **(a) Overture, downloaded once by a button. Recommended.** The page says the size first (about 90 to 160 MB, on Wi-Fi). It is refreshed only
  when the user asks. It could work for any user, with no server of our own.
  If the phone test fails, the choice comes back to Kirill; (b) helps only when the download or the unpacking is the problem.
- (b) A ready map file. An agent prepares it in the private repository, about 4 MB, and Kirill opens it in the app like his other files.
  The download is small and no service is asked; OpenStreetMap is still credited. Routing time on the phone is not measured here either. A new area or a newer map needs an agent, and other users would have no map.
- (c) Overpass in small parts, over two weeks or more. Not recommended: it may be against the main server's policy, and distances would
  change bit by bit meanwhile.
- (d) No map; today's distances stay about 10% short (design 0077).

## 7. The trial page (step 2)

`#map-trial`; no link leads there, Kirill gets the address. It says the size first, then downloads, builds the map, tries the user's own drives for
up to a minute and shows the times. Nothing is saved. It goes away when the map itself is built.

- **Kept for the real thing:** `src/core/roadMap.ts` (the map and design 0077's second method), `src/services/overture.ts` (the catalog),
  the client's parts (NET-06), and `src/worker/roadMap.worker.ts`'s reading of the files. The worker has no network: it asks the page for each part.
- **Area:** the 0.1 degree tiles that 10 drives or more touch, each 0.02 degrees wider.
- **Dependencies** (D-08): `hyparquet` 1.35.3 reads Parquet, `fzstd` 0.1.1 unpacks it; both MIT, without dependencies of their own.
- **Check against design 0077**, every 8th of the 2026 drives on the full area: +9.1% miles (0077: about 9%), 51% of the drives keep the plain fastest
  route (54%). 4.4 ms a drive instead of 75, because the search heads for the goal.
- **The whole page** in Chromium on a server, full real dataset: 86 MB downloaded and unpacked in 10 s, the map built in 0.2 s and at least 37 MB in
  memory (the index's table is not counted), 11,146 drives of all years in 52 s, 4 without a route, +9.3% miles.
- **Before the map measures miles:** a check that the built map worker holds no network call. The test of the network ban reads `src` only, and
  `hyparquet` has a `fetch` helper that the build leaves out today.
- **On Kirill's phone, 2026-12-29: passed.** 86 MB downloaded and unpacked in 15 s, the map built in 0.4 s, 7.1 ms a drive (the slow ones 33 ms),
  so about 80 s for all 11,174 drives; 8,442 of them were tried in the minute the page allows, 4 had no route, +9.3% miles. The condition of D-114 is met.
- **To settle in the design of step 3:** turning back at the next junction costs nothing extra, only at the point itself (30 s); a speed limit or an
  opening meant for some vehicles or one direction is read as if for all; the route may come out shorter than the straight line between the stops,
  which 0077's first method did not allow. How often real roads or drives have these is not counted yet.
- **What would send the choice back to Kirill:** the page fails for lack of memory, or the drives would take more than a few minutes. Each drive is
  computed once, as long as its points and the map stay the same.
