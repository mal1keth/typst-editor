// Machine description and load snapshots (taken before and after every run).
import os from "node:os";
import { run } from "./util.mjs";

export function machineInfo() {
  const cpus = os.cpus();
  return {
    platform: process.platform,
    release: os.release(),
    arch: process.arch,
    cpuModel: cpus[0]?.model ?? null,
    cpus: cpus.length,
    totalMemMB: Math.round(os.totalmem() / 2 ** 20),
    node: process.version,
    hostname: null, // deliberately not recorded
  };
}

function parseVmStat(text) {
  const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1] ?? 16384);
  const get = (label) => {
    const m = new RegExp(`^${label}:\\s+(\\d+)`, "m").exec(text);
    return m ? Number(m[1]) : null;
  };
  const toMB = (pages) => (pages == null ? null : Math.round((pages * pageSize) / 2 ** 20));
  return {
    pageSize,
    freeMB: toMB(get("Pages free")),
    inactiveMB: toMB(get("Pages inactive")),
    compressedMB: toMB(get("Pages occupied by compressor")),
    wiredMB: toMB(get("Pages wired down")),
    swapins: get("Swapins"),
    swapouts: get("Swapouts"),
    pageins: get("Pageins"),
    pageouts: get("Pageouts"),
  };
}

/** Load, free memory, memory pressure and swap. Never throws; macOS-only fields are null elsewhere. */
export async function machineLoad() {
  const snap = {
    at: new Date().toISOString(),
    loadavg: os.loadavg().map((x) => Math.round(x * 100) / 100),
    freememMB: Math.round(os.freemem() / 2 ** 20),
    memoryFreePercent: null,
    vm: null,
    swap: null,
  };
  if (process.platform !== "darwin") return snap;
  const [mp, vm, sw] = await Promise.all([
    run("memory_pressure", ["-Q"], { timeout: 5000 }),
    run("vm_stat", [], { timeout: 5000 }),
    run("sysctl", ["vm.swapusage"], { timeout: 5000 }),
  ]);
  if (mp.ok) {
    const m = /free percentage:\s*(\d+)%/i.exec(mp.stdout);
    snap.memoryFreePercent = m ? Number(m[1]) : null;
  }
  if (vm.ok) snap.vm = parseVmStat(vm.stdout);
  if (sw.ok) {
    const num = (k) => {
      const m = new RegExp(`${k} = ([\\d.]+)M`).exec(sw.stdout);
      return m ? Number(m[1]) : null;
    };
    snap.swap = { totalMB: num("total"), usedMB: num("used"), freeMB: num("free") };
  }
  return snap;
}
