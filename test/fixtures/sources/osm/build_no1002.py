#!/usr/bin/env python3
"""Builds emporia-synthetic-no1002.osm.pbf (T-OSM-08 re-import fixture): the spec-sources probe's synthetic extract
without node 1002, written with the probe's own PBF encoder. Run from the repository root."""
src = open("test/fixtures/probes/spec-sources/build_fixtures.py").read()
ns = {"__file__": "test/fixtures/probes/spec-sources/build_fixtures.py", "__name__": "gen"}
exec(src[: src.index('pbf = (blob_and_header("OSMHeader"')], ns)
ns["NODES"] = [n for n in ns["NODES"] if n[0] != 1002]
b = ns["blob_and_header"]
pbf = (b("OSMHeader", ns["header_block"]()) + b("OSMData", ns["data_block_dense"]())
       + b("OSMData", ns["data_block_ways"]()) + b("OSMData", ns["data_block_relations"]()))
open("test/fixtures/sources/osm/emporia-synthetic-no1002.osm.pbf", "wb").write(pbf)
