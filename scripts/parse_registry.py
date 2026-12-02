"""Extract partner (Pxxx) and enterprise (Exxx) registries from pdftotext -layout output."""
import csv, re, sys
txt = open(sys.argv[1], encoding="utf-8").read().splitlines()
rows, cur = [], None
pat = re.compile(r"^\s*([PE]\d{3}) / (P?\d)\s{2,}(.+?)\s{2,}(.+?)(?:\s{2,}(\S.*))?$")
for line in txt:
    m = pat.match(line)
    if m:
        cur = {"id": m[1], "priority": ("" if m[2].startswith("P") else "E") + m[2],
               "company": m[3].strip(), "signal": m[4].strip(), "link": (m[5] or "").strip()}
        rows.append(cur)
    elif cur and line.startswith(" " * 30) and line.strip() and "Версія" not in line:
        parts = re.split(r"\s{2,}", line.strip())
        cur["signal"] += " " + parts[0]
    elif not line.strip():
        pass
    else:
        cur = None
seen = {}
for r in rows:
    seen.setdefault(r["id"], r)
for kind in "PE":
    out = [r for r in seen.values() if r["id"][0] == kind]
    with open(f"{sys.argv[2]}/{'partners' if kind=='P' else 'enterprise'}.csv", "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=["id","priority","company","signal","link","status","owner","next_step","notes"])
        w.writeheader()
        for r in sorted(out, key=lambda r: r["id"]):
            w.writerow({**r, "status": "new"})
    print(kind, len(out))
