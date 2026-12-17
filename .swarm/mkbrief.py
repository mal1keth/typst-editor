#!/usr/bin/env python3
"""mkbrief.py <worktree> <leaf.json>  -- writes .swarm/specs/<id>.md, .swarm/briefs/<id>.md, appends plan.json.
leaf.json: {id,title,kind,tier,risk,owns:[..],reads:[..],decisions:[..],depends_on:[..],acceptance,spec}"""
import json, sys, os
wt, lf = sys.argv[1], sys.argv[2]
os.chdir(wt)
L = json.load(open(lf))
open(f".swarm/specs/{L['id']}.md", "w").write(L["spec"].rstrip() + "\n")
p = json.load(open(".swarm/plan.json"))
p["leaves"] = [x for x in p["leaves"] if x.get("id") != L["id"]]
p["leaves"].append({k: L[k] for k in ("id","title","kind","tier","risk","owns","reads","decisions","depends_on","acceptance")} | {"spec": f"See .swarm/specs/{L['id']}.md"})
json.dump(p, open(".swarm/plan.json", "w"), indent=1)
base = open(".swarm/briefs/YP-1.md").read()
rules = base[base.index("## Worker rules"):base.index("Integration branch:")]
d = open(".swarm/DESIGN.md").read()
def dec(k):
    i = d.find("## " + k)
    if i < 0:
        i = d.find("**" + k)
        if i < 0: return ""
        return d[i:].split("\n- **",1)[0] + "\n"
    return d[i:].split("\n## ", 1)[0] + "\n"
decs = "".join(dec(k) + "\n" for k in L["decisions"])
brief = f"""# Brief for leaf {L['id']}: {L['title']}

{rules}Integration branch: test/feat-phase-r-rust-660236
Your branch: swarm/R-{L['id']}-a1 (see SETUP in your prompt)
Kind: {L['kind']}

## You own (may write; nothing else)
""" + "\n".join("- " + o for o in L["owns"]) + "\n\n## Read first (and nothing more than the task needs)\n" + "\n".join("- " + r for r in L["reads"]) + f"""

## Acceptance (from your worktree root; run with bash; must exit 0)
```
{L['acceptance']}
```

## Spec
{L['spec'].rstrip()}

""" + (f"## Binding decisions (do not reinterpret)\n{decs}" if decs.strip() else "") + "## Field guide\n" + open(".swarm/FIELD_GUIDE.md").read()
open(f".swarm/briefs/{L['id']}.md", "w").write(brief)
print("brief", L["id"], len(brief.splitlines()), "lines")
