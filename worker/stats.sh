#!/bin/bash
# E:LAB Pro funnel stats. Usage: ./stats.sh [days]   (default 14)
DAYS=${1:-14}
KEY=$(tr -d '\n' < "$(dirname "$0")/../.devkey")
curl -s -H "X-Dev-Key: $KEY" "https://vault-tidy.elab-studio.com/v1/stats?days=$DAYS" | python3 -c '
import json, sys
d = json.load(sys.stdin)
if "error" in d: sys.exit("error: " + d["error"])
L = {"pro_clicks": "Pro link clicks (plugin/place)", "checkout_opens": "Checkout opened (src/plan)",
     "trial_uses": "Trial uses (plugin/kind)", "trial_exhausted": "Trial used up -> upgrade dialog (plugin/reason)",
     "trial_busy": "Trial busy (global cap hit)", "trial_installs": "Installs that used the trial (plugin/kind)"}
print("E:LAB Pro stats %s .. %s (UTC days)" % (d["since"], d["until"]))
print("\nTOTALS")
for k, label in L.items():
    v = d["totals"].get(k)
    if v: print("  %s: %d  (%s)" % (label, sum(v.values()), ", ".join("%s %d" % x for x in sorted(v.items(), key=lambda x: -x[1]))))
if not d["totals"]: print("  nothing yet")
print("\nBY DAY")
for day in d["days"]:
    parts = []
    for k in L:
        if k in day: parts.append("%s %d" % (k, sum(day[k].values())))
    print("  %s  %s" % (day["day"], " | ".join(parts)))
t = d["trialConfig"]
print("\nTrial limits per install/day:", ", ".join("%s %s" % (p, v) for p, v in t["limits"].items()), "| global cap", t["globalCalls"], "calls/day")
'
