export function startProbe() {
  const start = performance.now();
  let count = 0;
  let done = false;
  return {
    tick() {
      if (!done) count++;
    },
    finish(verified) {
      if (done) throw Error("Probe already finished");
      const end = performance.now();
      done = true;
      if (verified !== true) return { verified: false, value: null, unavailable: "Destination unverified" };
      return { verified, work: count, elapsedMs: end - start, raw: { start, end } };
    },
  };
}

export function androidPss(text, pid) {
  const processes = [...text.matchAll(/\*\* MEMINFO in pid (\d+) \[/g)];
  const totals = [...text.matchAll(/\bTOTAL PSS:[ \t]*(\d+)(?=\s|$)/g)];
  if (processes.length !== 1 || processes[0][1] !== pid || totals.length !== 1 ||
      !Number.isSafeInteger(Number(totals[0][1])) || Number(totals[0][1]) <= 0) {
    throw Error("Expected one process matching the PID and one positive TOTAL PSS");
  }
  return Number(totals[0][1]);
}
