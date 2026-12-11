#!/usr/bin/env python3
"""Trim locally downloaded copies of the public datasets into test/fixtures/sources/live-capture/ (git-ignored).

Usage: python3 scripts/live-capture/trim.py <download-dir> [--city EMPORIA]

<download-dir> holds the files fetched from the official sites listed in scripts/live-capture/README.md, unzipped
where the publisher ships a ZIP, under their published file names. The output keeps each file's exact layout (header,
column order, encoding, line endings, malformed rows): it keeps the rows of one city plus a few out-of-state rows,
the way the 2026-10-06 smoke test did, so `test/integration/live-capture.test.ts` can import them offline.

The output is real published data and includes data about individuals (Form 990-N principal officers and their
addresses, IPEDS chief administrators). It stays on your machine: the directory is git-ignored, and nothing from it
may be committed (the committed fixtures in test/fixtures/sources/shapes/ are synthetic).
"""
import argparse, csv, pathlib, sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT = ROOT / "test" / "fixtures" / "sources" / "live-capture"

ap = argparse.ArgumentParser()
ap.add_argument("download_dir", type=pathlib.Path)
ap.add_argument("--city", default="EMPORIA")
ap.add_argument("--others", type=int, default=3, help="out-of-state rows to keep per file")
a = ap.parse_args()
CAP = a.download_dir.resolve()
STATE, CITY = "KS", a.city.upper()  # the IRS BMF file of the capture is eo_ks.csv
written = []


def put(rel, data: bytes):
    p = OUT / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data)
    written.append((rel, len(data)))


def lines(name):
    """Physical lines with their terminators (keeps CRLF / LF exactly)."""
    return (CAP / name).read_bytes().splitlines(keepends=True)


def keep_csv(name, rel, state_col, city_col, key_col, encoding="latin1"):
    """Header + the city's rows + a few rows of other states; returns the kept keys."""
    ls = lines(name)
    header = next(csv.reader([ls[0].decode(encoding).lstrip("\ufeff")]))
    out, keys, others = [ls[0]], set(), 0
    for raw in ls[1:]:
        r = dict(zip(header, next(csv.reader([raw.decode(encoding)]), [])))
        st, city = r.get(state_col, "").upper(), r.get(city_col, "").upper()
        if st == STATE and city == CITY:
            out.append(raw)
            keys.add(r.get(key_col, ""))
        elif st != STATE and others < a.others:
            out.append(raw)
            others += 1
            keys.add(r.get(key_col, ""))
    put(rel, b"".join(out))
    return keys


def keep_pipe(name, rel, keys):
    """Headerless pipe files: lines keyed by a kept id, plus the first line with a quoted literal pipe."""
    out, quoted = [], False
    for raw in lines(name):
        t = raw.decode("latin1")
        if t.split("|", 1)[0] in keys:
            out.append(raw)
        elif not quoted and '"' in t and " | " in t:
            out.append(raw)
            quoted = True
    put(rel, b"".join(out))


# NCES CCD directory (national) + EDGE geocodes + the listing API answer
sch = keep_csv("ccd_sch_029_2526_w_0a_050626.csv", "nces_ccd/ccd_sch_029_2526_w_0a_050626.csv", "LSTATE", "LCITY",
               "NCESSCH")
lea = keep_csv("ccd_lea_029_2526_w_0a_050626.csv", "nces_ccd/ccd_lea_029_2526_w_0a_050626.csv", "LSTATE", "LCITY",
               "LEAID")
keep_pipe("EDGE_GEOCODE_PUBLICSCH_2425.TXT", "nces_ccd/EDGE_GEOCODE_PUBLICSCH_2425.TXT", sch)
keep_pipe("EDGE_GEOCODE_PUBLICLEA_2425.TXT", "nces_ccd/EDGE_GEOCODE_PUBLICLEA_2425.TXT", lea)
put("nces_ccd/ccd-listing-40.json", (CAP / "ccd-listing-40.json").read_bytes())

# NCES PSS, IPEDS HD (national)
keep_csv("pss2324_pu.csv", "nces_pss/pss2324_pu.csv", "PSTABB", "PCITY", "PPIN")
keep_csv("hd2025.csv", "ipeds_hd/hd2025.csv", "STABBR", "CITY", "UNITID", encoding="utf-8")

# IRS EO BMF (one state) + Form 990-N (national): the city's EINs, every malformed row, a few plain rows
eins = keep_csv("eo_ks.csv", "irs_bmf/eo_ks.csv", "STATE", "CITY", "EIN", encoding="utf-8")
pc = lines("data-download-epostcard.txt")
keep = [l for l in pc[:2] if l.strip() == b""]
keep += [l for l in pc if l.split(b"|", 1)[0].decode("latin1") in eins]
keep += [l for l in pc if len(l.split(b"|")) in (27, 28)]
keep += [l for l in pc[2:] if len(l.split(b"|")) == 26][:20]
put("irs_990n/data-download-epostcard.txt", b"".join(dict.fromkeys(keep)))

for rel, n in written:
    print(f"{n:>9}  live-capture/{rel}")
sys.exit(0)
