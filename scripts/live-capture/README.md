# Opt-in live capture of the public datasets

The repository ships **no** copies of the public datasets: the app downloads them from the publishers when you run
`datasets import` / `osm import`, and the tests use synthetic fixtures (`test/fixtures/sources/shapes/`). To check the
parsers against the real files, download them yourself, trim them locally, and run the opt-in test:

```bash
mkdir -p ~/cf-download && cd ~/cf-download
# NCES CCD directory 2025-26 (unzip each) and the file-listing API answer
curl -fsSLO https://nces.ed.gov/ccd/data/zip/ccd_sch_029_2526_w_0a_050626.zip
curl -fsSLO https://nces.ed.gov/ccd/data/zip/ccd_lea_029_2526_w_0a_050626.zip
curl -fsSL -o ccd-listing-40.json https://nces.ed.gov/ccd/datatables/api/File/0/0/40/0/0/0
# NCES EDGE geocodes 2024-25
curl -fsSLO https://nces.ed.gov/programs/edge/data/EDGE_GEOCODE_PUBLICSCH_2425.zip
curl -fsSLO https://nces.ed.gov/programs/edge/data/EDGE_GEOCODE_PUBLICLEA_2425.zip
# NCES PSS 2023-24, IPEDS HD2025
curl -fsSLO https://nces.ed.gov/surveys/pss/zip/pss2324_pu_csv.zip
curl -fsSLO https://nces.ed.gov/ipeds/complete-data-files/HD2025.zip
# IRS EO BMF (Kansas) and Form 990-N (national, ~93 MB zipped / ~285 MB unzipped)
curl -fsSLO https://www.irs.gov/pub/irs-soi/eo_ks.csv
curl -fsSLO https://apps.irs.gov/pub/epostcard/data-download-epostcard.zip
for z in *.zip; do unzip -o "$z"; done      # PSS / IPEDS: rename the inner CSV to pss2324_pu.csv / hd2025.csv if needed

cd <repo>
python3 scripts/live-capture/trim.py ~/cf-download --city EMPORIA
pnpm vitest run test/integration/live-capture.test.ts
```

The file names and vintages must match the ones pinned in `src/adapters/datasets/index.ts` (`CCD_PINNED`,
`EDGE_PINNED`, `PSS_URL`, `IPEDS_URL`); when a publisher releases a new vintage, update the pins first.

`trim.py` keeps one Kansas city's rows plus a few out-of-state rows, every malformed Form 990-N row and a few plain
ones, byte for byte, in `test/fixtures/sources/live-capture/`. That directory is **git-ignored**: it holds real data,
including data about individuals (Form 990-N principal officers, IPEDS chief administrators). Never commit it. The
test is skipped when the directory is absent, so CI never runs it.

Licences: the NCES, IPEDS and IRS files are U.S. federal public data. The OpenStreetMap services (Nominatim,
Overpass) are not captured here; their data is © OpenStreetMap contributors, ODbL-1.0.
