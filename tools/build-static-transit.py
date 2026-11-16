#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Genera stops.js e trips.json per il fallback GTFS verificabile di Bus-Mago."""

import csv
import datetime as dt
import io
import json
import math
import os
import re
import unicodedata
import zipfile

import requests


HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
LINES = os.path.join(REPO, "lines.js")
STOPS_OUT = os.path.join(REPO, "stops.js")
TRIPS_OUT = os.path.join(REPO, "trips.json")
GTFS_URL = "https://proxy.busone.app/TPLFVG/gtfs.zip"
OFFICIAL_STOPS_URL = "https://tplfvg.it/services/geojson/points/?lang=it"
SIMPLIFY_METERS = 7.0
# BusOne chiede ai client automatici di dichiararsi (nessuna chiave API).
BUSONE_HEADERS = {
    "X-BusOne-Client": "Bus-Mago; https://github.com/BusMago/Bus-Mago",
    "X-BusOne-Use": "personal",
}
# Senza novità nel feed il pacchetto viene comunque rinfrescato dopo questi
# giorni: il client lo scarta a 45 giorni da "generated".
REFRESH_AFTER_DAYS = 21


def read_csv(archive, name):
    with archive.open(name) as raw:
        yield from csv.DictReader(io.TextIOWrapper(raw, encoding="utf-8-sig", newline=""))


def load_lines():
    source = open(LINES, encoding="utf-8").read()
    match = re.search(r"window\.linesConfig\s*=\s*(\[[\s\S]*\])\s*;?\s*$", source.strip())
    if not match:
        raise RuntimeError("Impossibile leggere lines.js")
    return json.loads(re.sub(r"//[^\n]*", "", match.group(1)))


def normalize(value):
    value = unicodedata.normalize("NFD", str(value or ""))
    value = "".join(ch for ch in value if unicodedata.category(ch) != "Mn")
    return re.sub(r"[^A-Z0-9]+", " ", value.upper()).strip()


def clean_headsign(value):
    value = re.sub(r"\s*,\s*(Trieste|Muggia|Duino-Aurisina|Sgonico|Monrupino)\s*$", "", str(value or ""), flags=re.I)
    return normalize(value)


def parse_time(value):
    match = re.match(r"^(\d+):(\d{2}):\d{2}$", str(value or ""))
    return int(match.group(1)) * 60 + int(match.group(2)) if match else None


def perpendicular_distance(point, start, end):
    lat0 = math.radians((start[1] + end[1]) / 2)
    scale_x = 111320.0 * math.cos(lat0)
    scale_y = 110540.0
    px, py = (point[0] - start[0]) * scale_x, (point[1] - start[1]) * scale_y
    ex, ey = (end[0] - start[0]) * scale_x, (end[1] - start[1]) * scale_y
    length2 = ex * ex + ey * ey
    if length2 == 0:
        return math.hypot(px, py)
    t = max(0.0, min(1.0, (px * ex + py * ey) / length2))
    return math.hypot(px - t * ex, py - t * ey)


def simplify(points, tolerance):
    if len(points) <= 2:
        return points
    keep = {0, len(points) - 1}
    stack = [(0, len(points) - 1)]
    while stack:
        first, last = stack.pop()
        farthest, distance = None, -1.0
        for index in range(first + 1, last):
            current = perpendicular_distance(points[index], points[first], points[last])
            if current > distance:
                farthest, distance = index, current
        if farthest is not None and distance > tolerance:
            keep.add(farthest)
            stack.extend(((first, farthest), (farthest, last)))
    return [points[index] for index in sorted(keep)]


def encode_polyline(points, precision=5):
    factor = 10 ** precision
    previous_lat = previous_lon = 0
    encoded = []
    for lon, lat in points:
        lat_i, lon_i = round(lat * factor), round(lon * factor)
        for delta in (lat_i - previous_lat, lon_i - previous_lon):
            value = ~(delta << 1) if delta < 0 else delta << 1
            while value >= 0x20:
                encoded.append(chr((0x20 | (value & 0x1F)) + 63))
                value >>= 5
            encoded.append(chr(value + 63))
        previous_lat, previous_lon = lat_i, lon_i
    return "".join(encoded)


def main():
    lines = load_lines()
    configured_lines = {str(line["code"]) for line in lines}
    configured_stops = {str(code) for line in lines for code in line.get("stops", [])}
    # Destinazione ricavata dall'ultima fermata della corsa (terminals e
    # directions di lines.js sono 1:1): trip_headsign nel feed non è affidabile,
    # in alcune versioni contiene il capolinea di partenza.
    terminal_names = {
        (str(line["code"]), str(code)): normalize(name)
        for line in lines
        for code, name in zip(line.get("terminals", []), line.get("directions", []))
    }

    response = requests.get(GTFS_URL, timeout=90, headers=BUSONE_HEADERS)
    response.raise_for_status()
    archive = zipfile.ZipFile(io.BytesIO(response.content))
    feed_info = next(read_csv(archive, "feed_info.txt"), {})

    stop_rows = {}
    for row in read_csv(archive, "stops.txt"):
        code = str(row.get("stop_id", ""))
        if code not in configured_stops:
            continue
        try:
            stop_rows[code] = [code, str(row.get("stop_name") or code), round(float(row["stop_lat"]), 6), round(float(row["stop_lon"]), 6)]
        except (KeyError, TypeError, ValueError):
            continue

    missing_stops = configured_stops - set(stop_rows)
    if missing_stops:
        official = requests.get(OFFICIAL_STOPS_URL, timeout=90)
        official.raise_for_status()
        for feature in official.json().get("features", []):
            props = feature.get("properties") or {}
            code = str(props.get("code") or "")
            coords = (feature.get("geometry") or {}).get("coordinates") or []
            if code in missing_stops and len(coords) >= 2:
                stop_rows[code] = [code, str(props.get("name") or code), round(float(coords[1]), 6), round(float(coords[0]), 6)]
    missing_stops = sorted(configured_stops - set(stop_rows))
    if missing_stops:
        raise RuntimeError(f"Fermate statiche mancanti: {missing_stops}")

    route_info = {}
    for row in read_csv(archive, "routes.txt"):
        line = str(row.get("route_short_name", "")).strip()
        route_id = str(row.get("route_id", ""))
        if line not in configured_lines or not route_id.startswith("TPLFVG#1:T"):
            continue
        suffix = route_id.rsplit(":", 1)[-1]
        direction = suffix[-1].upper() if suffix[-1:].upper() in ("A", "R") else ""
        route_info[route_id] = (line, direction)

    trips = {}
    wanted_shapes = set()
    for row in read_csv(archive, "trips.txt"):
        route = route_info.get(row.get("route_id", ""))
        if not route:
            continue
        # Il feed ha usato sia "..._00_<corsa>" sia "...-00-<corsa>".
        match = re.search(r"[-_]00[-_]([^-_]+)$", str(row.get("trip_id", "")))
        if not match:
            continue
        line, route_direction = route
        direction = route_direction or ("A" if str(row.get("direction_id")) == "0" else "R")
        trip_id = str(row["trip_id"])
        trips[trip_id] = {
            "key": f"{line}|{direction}|{match.group(1)}",
            "destination": clean_headsign(row.get("trip_headsign", "")),
            "shape": str(row.get("shape_id", "")),
            "stops": [],
        }
        if row.get("shape_id"):
            wanted_shapes.add(str(row["shape_id"]))

    for row in read_csv(archive, "stop_times.txt"):
        trip = trips.get(row.get("trip_id", ""))
        minute = parse_time(row.get("departure_time") or row.get("arrival_time"))
        if trip is not None and row.get("stop_id") and minute is not None:
            trip["stops"].append((int(row.get("stop_sequence") or 0), str(row["stop_id"]), minute))

    shape_points = {shape: [] for shape in wanted_shapes}
    for row in read_csv(archive, "shapes.txt"):
        shape = str(row.get("shape_id", ""))
        if shape in shape_points:
            shape_points[shape].append((int(row.get("shape_pt_sequence") or 0), float(row["shape_pt_lon"]), float(row["shape_pt_lat"])))

    shapes = []
    shape_indexes = {}
    for shape in sorted(wanted_shapes):
        points = [[lon, lat] for _, lon, lat in sorted(shape_points[shape])]
        points = [point for index, point in enumerate(points) if index == 0 or point != points[index - 1]]
        reduced = simplify(points, SIMPLIFY_METERS)
        if len(reduced) < 2:
            continue
        shape_indexes[shape] = len(shapes)
        shapes.append(encode_polyline(reduced))

    stop_patterns, stop_pattern_indexes = [], {}
    time_patterns, time_pattern_indexes = [], {}
    candidates = {}
    for trip in trips.values():
        ordered = sorted(trip["stops"])
        if len(ordered) < 2 or trip["shape"] not in shape_indexes:
            continue
        codes = tuple(code for _, code, _ in ordered)
        start = ordered[0][2]
        offsets = tuple(minute - start for _, _, minute in ordered)
        if codes not in stop_pattern_indexes:
            stop_pattern_indexes[codes] = len(stop_patterns)
            stop_patterns.append(list(codes))
        if offsets not in time_pattern_indexes:
            time_pattern_indexes[offsets] = len(time_patterns)
            time_patterns.append(list(offsets))
        destination = terminal_names.get((trip["key"].split("|", 1)[0], codes[-1]), trip["destination"])
        entry = [shape_indexes[trip["shape"]], stop_pattern_indexes[codes], time_pattern_indexes[offsets], start, destination]
        candidates.setdefault(trip["key"], []).append(entry)

    trip_index = {}
    ambiguous = []
    for key, entries in candidates.items():
        unique = {json.dumps(entry, separators=(",", ":")): entry for entry in entries}
        if len(unique) == 1:
            trip_index[key] = next(iter(unique.values()))
        else:
            ambiguous.append(key)

    # Un cambio di formato del feed non deve pubblicare un pacchetto vuoto.
    if len(trip_index) < 1000 or not shapes:
        raise RuntimeError(f"Pacchetto GTFS sospetto: {len(trip_index)} corse, {len(shapes)} shape")

    stops_list = [stop_rows[code] for code in sorted(configured_stops)]
    with open(STOPS_OUT, "w", encoding="utf-8", newline="\n") as handle:
        handle.write("// Generato da build-static-transit.py: fermate statiche GTFS/TPL FVG.\n")
        handle.write("window.staticStops = ")
        json.dump(stops_list, handle, ensure_ascii=False, separators=(",", ":"))
        handle.write(";\n")

    payload = {
        "version": str(feed_info.get("feed_version", "")),
        "generated": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "shapes": shapes,
        "stopPatterns": stop_patterns,
        "timePatterns": time_patterns,
        "trips": trip_index,
    }
    # Contenuto identico e pacchetto ancora giovane: niente riscrittura, così
    # l'esecuzione settimanale non produce un commit da ~800 KB a vuoto.
    try:
        with open(TRIPS_OUT, encoding="utf-8") as handle:
            previous = json.load(handle)
        age = dt.datetime.now(dt.timezone.utc) - dt.datetime.fromisoformat(previous.get("generated", ""))
        same = all(previous.get(key) == payload[key] for key in ("shapes", "stopPatterns", "timePatterns", "trips"))
        if same and age < dt.timedelta(days=REFRESH_AFTER_DAYS):
            print(f"Dati invariati (pacchetto di {age.days} giorni): trips.json non riscritto")
            return
    except (OSError, ValueError, TypeError):
        pass

    with open(TRIPS_OUT, "w", encoding="utf-8", newline="\n") as handle:
        json.dump(payload, handle, ensure_ascii=False, separators=(",", ":"))
        handle.write("\n")

    print(f"Fermate: {len(stops_list)}/{len(configured_stops)}")
    print(f"Shape: {len(shapes)}; pattern fermate: {len(stop_patterns)}; pattern tempi: {len(time_patterns)}")
    print(f"Corse indicizzate: {len(trip_index)}/{len(trips)}; ambigue escluse: {len(ambiguous)}")
    print(f"Versione feed: {payload['version']}")
    print(f"Scritti: {STOPS_OUT}, {TRIPS_OUT}")


if __name__ == "__main__":
    main()
