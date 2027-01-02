import { readFileSync } from "node:fs";
import { compare } from "./compare.mjs";
import { androidPss } from "./probe.mjs";
import { diagnostics, summarizeSoak } from "./soak.mjs";

const escape = text => String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const number = n => Number(n.toPrecision(6)).toString();
const signed = n => (n > 0 ? "+" : "") + number(n);

function table(title, result) {
  return `<table><caption>${title} · ${result.rows.length} pairs</caption>
    <thead><tr><th>Pair</th><th>Order</th><th>A</th><th>B</th><th>B − A</th></tr></thead>
    <tbody>${result.rows.map(row => `<tr><th>${row.iteration}</th><td>${row.order}</td><td>${row.a}</td><td>${row.b}</td><td>${signed(row.delta)}</td></tr>`).join("")}</tbody>
    <tfoot><tr><th colspan="2">Median</th><td>${number(result.a)}</td><td>${number(result.b)}</td><td>${signed(result.delta)}</td></tr></tfoot>
  </table>`;
}

function images(paths, arms) {
  const files = paths.map(path => readFileSync(path));
  if (files.some(file => file.length < 24 || file.toString("hex", 0, 8) !== "89504e470d0a1a0a" ||
      !file.subarray(16, 24).equals(files[0].subarray(16, 24)))) throw Error("Expected matched PNG dimensions");
  return files.map((file, i) => {
    const label = i ? "After · B" : "Before · A";
    const arm = arms[i];
    const anchor = arm.samples[0].raw?.anchor;
    const caption = [label, arm.journey, anchor].filter(Boolean).join(" · ");
    return `<figure><figcaption>${label}</figcaption><img alt="${escape(caption).replaceAll('"', "&quot;")}" src="data:image/png;base64,${file.toString("base64")}"></figure>`;
  }).join("");
}

function render([control, repeat, before, after], paths) {
  const { profile, aa, ab, noise, warnings } = compare(control, repeat, before, after);
  const { journey, phase, probe, unit, metric, device, platform, os, buildKind, runtime } = profile;
  const identity = arm => escape(arm.appSha.slice(0, 10) + " / " + arm.build.slice(0, 12));
  const verdict = warnings.length ? "Inconclusive" : ab.delta > 0 ? "Higher observed cost" : "Lower observed cost";
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(journey)} · Mobile comparison</title>
<style>
body{max-width:940px;margin:auto;padding:3%;background:#f4f6f7;color:#142c39;font:16px/1.5 system-ui;font-variant-numeric:tabular-nums}
header{background:#113443;color:white;padding:22px;border-radius:12px}
h1,h2,p{margin:6px 0}h1{font-size:clamp(20px,4vw,32px)}b{color:#97efd6}
section{display:flex;flex-wrap:wrap;gap:16px;margin:18px 0}
figure,table{box-sizing:border-box;flex:1 1 270px;margin:0;text-align:center;background:white;border-radius:10px;padding:12px}
caption,figcaption,tfoot{font-weight:bold;padding:10px}img{width:100%;max-height:560px;object-fit:contain}
td,th{padding:5px;border-bottom:1px solid #d5dfe6}pre{white-space:pre-wrap}body,pre{overflow-wrap:anywhere}
</style><header>SYNTHETIC · ${escape([platform, os, device, runtime, buildKind].join(" · "))}
<h1>${escape(journey)} / ${escape(phase)}</h1>${escape(metric)} · ${escape(probe)}
<h2>${number(ab.a)} → ${number(ab.b)} ${unit === "count" ? "events" : unit} · <b>${signed(ab.delta)} median Δ</b></h2>
A/A max |Δ| ${number(noise)} · A/B range ${signed(ab.min)} to ${signed(ab.max)} · AB / BA median Δ ${ab.orders.map(signed).join(" / ")}</header>
<p>A · ${identity(before)} &nbsp; B · ${identity(after)} &nbsp; Fixture · ${profile.fixture.digest.slice(0, 12)}</p>
<h2>${verdict}</h2><p>${warnings.join(" · ")}</p>
<p>Descriptive only. Lower costs favor B. No production speed or CI verdict. Other signals, including frame presentation and jank, are unmeasured.</p>
<section>${images(paths, [before, after])}</section><section>${table("A/A control", aa)}${table("Before / after", ab)}</section>
<details><summary>Inputs and raw samples</summary><pre>${escape(JSON.stringify({ control, repeat, before, after }, null, 2))}</pre></details></html>`;
}

function read(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

const args = process.argv.slice(2);
if (args.length === 2 && args[0] === "pss") {
  console.log(androidPss(readFileSync(0, "utf8"), args[1]));
} else if (args.length === 2 && args[0] === "diagnostics") {
  const rows = readFileSync(args[1], "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
  console.log(JSON.stringify(diagnostics(rows), null, 2));
} else if (args.length === 2 && args[0] === "soak") {
  console.log(JSON.stringify(summarizeSoak(read(args[1])), null, 2));
} else if ([4, 6].includes(args.length)) {
  console.log(render(args.slice(0, 4).map(read), args.slice(4)));
} else {
  throw Error("Expected control.json repeat.json before.json after.json [before.png after.png], pss PID, diagnostics rows.jsonl or soak file.json");
}
