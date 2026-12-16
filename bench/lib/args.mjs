// Command-line flags for bench/run.mjs.
import { ALL_KINDS, ALL_SIZES } from "./fixtures.mjs";

export const ALL_SCENARIOS = ["load", "cold", "edit", "scroll", "zoom", "memory", "probe", "native"];
// Opt-in scenarios: pass/fail checks, not part of the default set.
export const CHECK_SCENARIOS = ["verify", "drift"];

export const HELP = `Usage: pnpm bench [flags]        (node bench/run.mjs)

  --runs N              runs per fixture (default by size: <=100 pages 5, 300 3, 1000 2, templates 5)
  --sizes 10,100,...    fixture sizes (default ${ALL_SIZES.join(",")})
  --kinds prose,...     fixture kinds (default ${ALL_KINDS.join(",")})
  --only a,b            exact fixture names (overrides --sizes/--kinds), e.g. prose-300,template-mutual-nda
  --scenarios list      subset of ${ALL_SCENARIOS.join(",")} (default all);
                        opt-in checks: ${CHECK_SCENARIOS.join(",")} (verify, drift: exit code 3 on failure)
  --headed              show the browser (default headless)
  --trace a,b           record CDP traces of run 1's load and scroll for these fixtures
  --skip-build          do not run the web build (apps/web/dist must exist)
  --out DIR             results directory (default bench/results/<timestamp>)
  --quick               smoke test: 10-page fixtures (no templates), 2 runs, cold on prose-10
  --cold-runs N         fresh contexts per cold fixture (default 3; --quick 2)
  --cold-fixtures a,b   cold-scenario fixtures (default template-employee-handbook,prose-100,prose-1000)
  --native-runs N       runs per fixture for the native baseline (default 5; --quick 2)
  --scroll-speed PX     wheel scroll target speed in CSS px/s (default 3000)
  --drift-edits N       edits of the drift scenario (default 50)
  --drift-every N       compare with the reference every N edits (default 10)
  --fixtures-dir DIR    where fixtures live / are generated (default bench/.fixtures)
  --help
`;

function list(v) {
  return String(v).split(",").map((s) => s.trim()).filter(Boolean);
}

export function parseArgs(argv) {
  const a = {
    runs: null,
    sizes: null,
    kinds: null,
    only: null,
    scenarios: [...ALL_SCENARIOS],
    headed: false,
    trace: [],
    skipBuild: false,
    out: null,
    quick: false,
    coldRuns: null,
    coldFixtures: null,
    nativeRuns: null,
    scrollSpeed: 3000,
    fixturesDir: null,
    driftEdits: 50,
    driftEvery: 10,
    help: false,
  };
  const need = (i, flag) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new Error(`${flag} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    let flag = argv[i];
    let inline = null;
    if (flag.includes("=")) [flag, inline] = [flag.slice(0, flag.indexOf("=")), flag.slice(flag.indexOf("=") + 1)];
    const val = () => (inline !== null ? inline : need(i++, flag));
    switch (flag) {
      case "--runs": a.runs = positiveInt(val(), flag); break;
      case "--sizes": a.sizes = list(val()).map((s) => positiveInt(s, flag)); break;
      case "--kinds": a.kinds = list(val()); break;
      case "--only": a.only = list(val()); break;
      case "--scenarios": a.scenarios = list(val()); break;
      case "--headed": a.headed = true; break;
      case "--trace": a.trace = list(val()); break;
      case "--skip-build": a.skipBuild = true; break;
      case "--out": a.out = val(); break;
      case "--quick": a.quick = true; break;
      case "--cold-runs": a.coldRuns = positiveInt(val(), flag); break;
      case "--cold-fixtures": a.coldFixtures = list(val()); break;
      case "--native-runs": a.nativeRuns = positiveInt(val(), flag); break;
      case "--scroll-speed": a.scrollSpeed = positiveInt(val(), flag); break;
      case "--drift-edits": a.driftEdits = positiveInt(val(), flag); break;
      case "--drift-every": a.driftEvery = positiveInt(val(), flag); break;
      case "--fixtures-dir": a.fixturesDir = val(); break;
      case "--help": case "-h": a.help = true; break;
      default: throw new Error(`unknown flag ${flag} (see --help)`);
    }
  }
  for (const s of a.scenarios) if (!ALL_SCENARIOS.includes(s) && !CHECK_SCENARIOS.includes(s)) throw new Error(`unknown scenario "${s}" (known: ${[...ALL_SCENARIOS, ...CHECK_SCENARIOS].join(", ")})`);
  for (const k of a.kinds || []) if (!ALL_KINDS.includes(k)) throw new Error(`unknown kind "${k}" (known: ${ALL_KINDS.join(", ")})`);

  if (a.quick) {
    a.sizes ??= [10];
    a.kinds ??= ALL_KINDS.filter((k) => k !== "template");
    a.runs ??= 2;
    a.coldRuns ??= 2;
    a.coldFixtures ??= ["prose-10"];
    a.nativeRuns ??= 2;
  }
  a.sizes ??= [...ALL_SIZES];
  a.kinds ??= [...ALL_KINDS];
  a.coldRuns ??= 3;
  a.coldFixtures ??= ["template-employee-handbook", "prose-100", "prose-1000"];
  a.nativeRuns ??= 5;
  return a;
}

function positiveInt(v, flag) {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag}: expected a positive integer, got "${v}"`);
  return n;
}
