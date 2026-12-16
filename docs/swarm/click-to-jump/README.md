# Click-to-jump swarm records

Planning records of the swarm run that built the patched typst.ts compiler used for click-to-jump
(Dec 2026). The code lives in `wasm/typst-ts-compiler/`; this folder explains why it looks the way it does.

- `DESIGN.md`: the binding decisions (D-001 to D-015), including the jump API contract (D-003, D-009,
  D-012), Typst's span behaviour for displayed values (D-005) and the release/fetch design (D-013).
- `plan.json` and `specs/`: every leaf as it was handed to a worker; `specs/W-plan.md` is the draft plan
  for wiring the jump into the app once the preview performance work has merged.
- `ledger.jsonl`: one line per worker attempt and review pass (model, tokens, outcome).
- `FIELD_GUIDE.md`: lessons passed between workers.

Paths inside these files still say `.swarm/`, where they lived during the run.
