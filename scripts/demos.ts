import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DEMOS, demoById, type Beat, type Demo, type DemoId } from '@lumen/shared';
import { arg, ensureServer, launch, waitQuiet } from './lib/browser';

// pnpm demos: plays each demo from its address bar form at 1920 x 1080, records a webm of it to .cache/demos, and judges it as a film
// a person shot. The head: peak rates, eased starts, no snap, no bounce. The looks: every read reached its level and was held. The wander: never
// parked between looks. The near field: nothing close in the frame, from the sim's own geometry, and a level head at a door. And every
// beat landed, the gaze within 0.5 s of its time and a pinch, reply, go or choice with its effect within 0.5 s; the length within 2 s
// of the plan; no console errors; no world pane moving more than 6 px against the world from one sim step to the next, a pane changing
// size judged at the corner it grows from and a pane a head scan froze being the one exception (design-system 4, Steady); each film's moments
// happened; and it ends on the title screen. A contact sheet of a frame a second goes to .cache/demos/<id>-sheet.jpg. --only look, --base, --keep to skip waiting.
const base = arg('base', 'http://localhost:5199/')!;
const only = arg('only');
const OUT = '.cache/demos';
const BEAT_S = 0.5;
// The human head takes 1.8 s over 90 degrees, and the look lands on the 10 Hz tick after it.
const GAZE_S = 2;
const LENGTH_S = 2;
const STEP_PX = 6;
const NEAR_PANE_PX = 300;
const RAD = 180 / Math.PI;
const HFOV2 = Math.atan(Math.tan((28 * Math.PI) / 180) * (16 / 9));
const CENTER_TAN = Math.tan(HFOV2) / 3;
const PEAK_DEG = 110;
const SCAN_PEAK_DEG = 220;

const recorder = `(() => {
  const rec = { first: null, last: null, steps: 0, pairs: 0, worst: 0, fails: [], dim: [], scans: 0, walk: null, far: 0, farFails: [], head: [], near: [], closest: 9, rows: [] };
  window.__demoRec = rec;
  let installed = false;
  const cx = innerWidth / 2; const cy = innerHeight / 2;
  const prev = new Map();
  const REACH = { tree: [0.3, 8], lamp: [0.15, 8], signal: [0.18, 5], bollard: [0.12, 0.9], hydrant: [0.2, 0.8], trash: [0.3, 1], mailbox: [0.3, 1.3], 'taxi-sign': [0.06, 3], 'no-standing': [0.06, 3], bench: [0.4, 0.9] };
  let still = null;
  let centerRun = { what: null, since: 0 };
  const nearField = (walk) => {
    const sim = walk.sim;
    still ??= sim.layout.props.map((p) => {
      const r = REACH[p.kind];
      const turned = Math.abs(Math.sin(p.rot)) > 0.7;
      const sx = p.size ? (turned ? p.size.z : p.size.x) / 2 : r ? r[0] : 0.4;
      const sz = p.size ? (turned ? p.size.x : p.size.z) / 2 : r ? r[0] : 0.4;
      return { what: p.kind, x: p.pos.x, z: p.pos.z, rx: sx, rz: sz, top: p.size ? p.size.y : r ? r[1] : 2 };
    }).concat([{ what: 'scaffold', x: (sim.layout.scaffold.x0 + sim.layout.scaffold.x1) / 2, z: -(sim.layout.scaffold.n0 + sim.layout.scaffold.n1) / 2, rx: (sim.layout.scaffold.x1 - sim.layout.scaffold.x0) / 2, rz: (sim.layout.scaffold.n1 - sim.layout.scaffold.n0) / 2, top: 4.2 }]);
    const eye = sim.wearer.pos;
    const yaw = sim.head.yaw;
    const pitch = sim.head.pitch;
    const list = still.slice();
    for (const p of sim.people.people) if (p.alive && p.spawnAt <= sim.t) list.push({ what: 'person ' + p.id, person: true, x: p.pos.x, z: p.pos.z, rx: 0.3, rz: 0.3, top: 1.8 });
    for (const v of sim.traffic.vehicles) {
      const b = sim.traffic.bounds(v);
      list.push({ what: 'vehicle ' + v.id, x: (b.min.x + b.max.x) / 2, z: (b.min.z + b.max.z) / 2, rx: (b.max.x - b.min.x) / 2, rz: (b.max.z - b.min.z) / 2, top: b.max.y });
    }
    let center = null;
    for (const o of list) {
      const dx = Math.max(Math.abs(eye.x - o.x) - o.rx, 0);
      const dz = Math.max(Math.abs(eye.z - o.z) - o.rz, 0);
      const d = Math.hypot(dx, dz);
      if (d > 1.7 && !(o.person && d < 1.3)) continue;
      const qx = Math.max(o.x - o.rx, Math.min(eye.x, o.x + o.rx));
      const qz = Math.max(o.z - o.rz, Math.min(eye.z, o.z + o.rz));
      let th = Math.atan2(-(qx - eye.x), -(qz - eye.z)) - yaw;
      while (th > Math.PI) th -= Math.PI * 2;
      while (th < -Math.PI) th += Math.PI * 2;
      const seen = Math.abs(th) < ${HFOV2} && Math.atan2(o.top - eye.y, Math.max(d, 0.05)) > pitch - ${28 * Math.PI / 180};
      if (!seen) continue;
      rec.closest = Math.min(rec.closest, d);
      if (d < 0.6) rec.near.push(walk.t.toFixed(1) + ' ' + o.what + ' ' + d.toFixed(2) + ' m anywhere');
      if (o.person && d < 1.2) rec.near.push(walk.t.toFixed(1) + ' ' + o.what + ' ' + d.toFixed(2) + ' m');
      if (d < 1.6 && Math.abs(Math.tan(th)) < ${CENTER_TAN}) center = o.what;
    }
    if (center === null) centerRun = { what: null, since: 0 };
    else if (centerRun.what === null) centerRun = { what: center, since: walk.t };
    else if (walk.t - centerRun.since > 0.4) rec.near.push(walk.t.toFixed(1) + ' ' + center + ' in the center third for over 0.4 s');
    const w = sim.wearer;
    if (w.arrivedAt !== null && w.route.target !== 'start' && Math.abs(pitch) > 0.15) rec.near.push(walk.t.toFixed(1) + ' pitch ' + pitch.toFixed(2) + ' at the door');
  };
  const sample = (walk) => {
    const o = walk.overlay;
    if (!o) return;
    const seen = new Map();
    for (const q of o.items.values()) {
      const c = q.cur;
      if (q.kind !== 'world' || q.dying || !c || !c.rect || c.level === 'none' || !q.placedPr) continue;
      const pz = q.placed || {};
      const fx = pz.fx !== undefined ? pz.fx : pz.align === 'left' ? 1 : pz.align === 'right' ? 0 : 0.5;
      const fy = pz.fy !== undefined ? pz.fy : pz.vertical === 'middle' ? 0.85 : pz.vertical === 'below' ? 0 : 1;
      const frozen = Boolean(q.frozen) || Boolean(q.yieldS && q.yieldS.on);
      const s = { x: c.rect.x, y: c.rect.y, w: c.rect.w, h: c.rect.h, lx: q.placedPr.x, ly: q.placedPr.y, o: c.opacity, lv: c.level, frozen, anchor: q.placedPr.anchor };
      seen.set(q.id, s);
      if (frozen) rec.scans++;
      const a = prev.get(q.id);
      if (q.d.gaze && c.opacity < 0.6 && walk.sim.gaze.target === q.id) rec.dim.push(walk.t.toFixed(1) + ' ' + q.id);
      if (!a || a.o < 0.05 || c.opacity < 0.05 || frozen || a.frozen || a.anchor !== s.anchor) continue;
      const dx = s.x + s.w * fx - s.lx - (a.x + a.w * fx - a.lx);
      const dy = s.y + s.h * fy - s.ly - (a.y + a.h * fy - a.ly);
      const d = Math.hypot(dx, dy);
      rec.pairs++;
      rec.worst = Math.max(rec.worst, d);
      const near = Math.hypot(Math.max(s.x - cx, 0, cx - (s.x + s.w)), Math.max(s.y - cy, 0, cy - (s.y + s.h))) <= ${NEAR_PANE_PX};
      if (!near) { rec.far = Math.max(rec.far, d); if (d > ${STEP_PX}) rec.farFails.push(q.id + ' ' + d.toFixed(1) + ' at ' + walk.t.toFixed(2) + ' x ' + s.x.toFixed(0) + ' ' + (pz.moved || '') + ' ' + (pz.why || '')); continue; }
      if (d > ${STEP_PX}) rec.fails.push(q.id + ' ' + d.toFixed(1) + ' px at ' + walk.t.toFixed(2) + ' ' + q.d.level + '/' + c.level + ' ' + (q.hold ? 'held' : q.ride ? 'ride' : pz.mode || '-') + ' op ' + c.opacity.toFixed(2) + ' glass ' + (s.x - a.x).toFixed(1) + ',' + (s.y - a.y).toFixed(1) + ' light ' + (s.lx - a.lx).toFixed(1) + ',' + (s.ly - a.ly).toFixed(1) + ' at x ' + s.x.toFixed(0) + ' w ' + s.w.toFixed(0) + (pz.moved ? ' moved:' + pz.moved : '') + (pz.why ? ' why:' + pz.why : ''));
    }
    prev.clear();
    for (const [k, v] of seen) prev.set(k, v);
  };
  const install = (walk) => {
    if (installed || !walk) return;
    installed = true;
    rec.walk = walk;
    const step = walk.step.bind(walk);
    walk.step = () => {
      const now = performance.timeOrigin + performance.now();
      rec.first ??= now;
      step();
      rec.steps++;
      if (!walk.ended) rec.last = now;
      sample(walk);
      nearField(walk);
      const row = document.querySelector('li[data-lift]')?.dataset.row;
      if (row && rec.rows[rec.rows.length - 1] !== row) rec.rows.push(row);
      const dh = walk.sim.demoHead;
      rec.head.push([+walk.t.toFixed(3), +walk.sim.head.yaw.toFixed(5), +walk.sim.head.pitch.toFixed(5), dh && dh.job ? dh.job.kind : '-', +walk.sim.wearer.speed.toFixed(2)]);
    };
  };
  let app;
  Object.defineProperty(window, '__app', { configurable: true, get: () => app, set: (v) => { app = v; install(v.walk); } });
})()`;

// One line per beat that did not land, judged from the walk's own log after the film has ended.
const judge = `(beats, moments) => {
  const w = window.__demoRec.walk;
  const out = [];
  const frames = w.frames;
  const snaps = w.snapshots;
  const within = (t, fn, span) => {
    for (let k = 0; k < snaps.length; k++) {
      const s = snaps[k]; const f = frames[k];
      if (!s || !f || s.t < t - 0.02 || s.t > t + span + 0.02) continue;
      if (fn(s, f)) return s.t;
    }
    return null;
  };
  for (const b of beats) {
    let at = null;
    const name = b.kind + ' ' + (b.id ?? b.sequence?.join(' ') ?? '') + ' at ' + b.t;
    if (b.kind === 'gaze' && b.id) at = within(b.t, (s) => s.wearer.gaze.target === b.id, ${GAZE_S});
    else if (b.kind === 'gaze') at = within(b.t, (s) => !s.wearer.gaze.target, ${GAZE_S});
    else if (b.kind === 'pinch') at = within(b.t, (s, f) => f.events.some((d) => d.action === 'save' && d.id === b.id), ${BEAT_S});
    else if (b.kind === 'reply') at = within(b.t, (s) => s.inbox.find((n) => n.id === b.id)?.thread?.some((l) => l.me), ${BEAT_S});
    else if (b.kind === 'go') at = within(b.t, (s, f) => f.goal.destination !== undefined, ${BEAT_S});
    else if (b.kind === 'choose') at = within(b.t, (s, f) => f.events.some((d) => d.id === b.id && d.cause === 'choice'), ${BEAT_S});
    else if (b.kind === 'headScan') at = within(b.t, (s) => s.wearer.curbDistance < 8 && Math.abs(s.wearer.gaze.yawRate) > 0.8, ${BEAT_S});
    else continue;
    if (b.kind === 'gaze' && b.id && at === null) out.push({ name, at: null, ok: false, late: within(b.t, (s) => s.wearer.gaze.target === b.id, 4) });
    else out.push({ name, at, ok: at !== null });
  }
  const e = (id, action, level, cause) => frames.some((f) => f && f.events.some((d) => d.id === id && d.action === action && (!level || d.level === level) && (!cause || d.cause === cause)));
  const seen = eval('(' + moments + ')');
  const reads = (w.sim.demoHead?.reads ?? []).map((r) => {
    const up = frames.find((f) => f && f.t >= r.from && f.items.some((d) => d.id === r.id && (d.level === r.level || (r.level === 'card' && d.level === 'expanded'))));
    const lost = snaps.find((s) => s && up && s.t > up.t && s.wearer.gaze.target !== r.id);
    return { ...r, levelAt: up ? up.t : null, leftAt: lost ? lost.t : null };
  });
  return { reads, out, end: w.t, moments: Object.entries(seen).filter(([, ok]) => !ok).map(([k]) => k), count: Object.keys(seen).length };
}`;

// What each film is for, beyond its beats: the walking rules it shows, read from the brain's own log.
const MOMENTS: Record<DemoId, string> = {
  look: `{ 'a view of the theater': e('grace-theater', 'promote', 'expanded'), 'the pocket': e('trattoria-da-lia', 'save'), 'the pocket at the light': e('pocket', 'surface'), 'a yield': window.__demoRec.scans > 0 }`,
  lunch: `{ 'the route': e('route', 'show', 'glance', 'reply'), 'the view at the door': e('big-bean', 'promote', 'expanded'), 'the order': e('big-bean', 'promote', 'expanded', 'choice'), 'the viewfinder down the rows': ['Cold brew', 'Oat latte'].every((r) => window.__demoRec.rows.includes(r)) && window.__demoRec.rows[window.__demoRec.rows.length - 1] === 'Cortado' }`,
  quiet: `{ 'the whisper': e('whisper', 'show'), 'the bus, rule 8': window.__demoRec.walk.overlayLog.some((x) => x.kind === 'aside' && (x.detail ?? '').includes('m4-bus')), 'the gate': frames.some((f) => f && f.gate.safety), 'the pocket at the light': e('pocket', 'surface'), 'the inspector': window.__demoRec.inspected }`,
};

async function play(browser: Awaited<ReturnType<typeof launch>>, d: Demo): Promise<boolean> {
  const dir = join(OUT, `${d.id}-raw`);
  rmSync(dir, { recursive: true, force: true });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, recordVideo: { dir, size: { width: 1920, height: 1080 } } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.addInitScript(recorder);
  await page.goto(`${base}?demo=${d.id}`);
  await page.waitForFunction(`Boolean(window.__demoRec?.first)`, null, { timeout: 180_000 });
  if (d.inspectorAt !== undefined) {
    await page.waitForFunction(`window.__demoRec.walk.t >= ${d.inspectorAt + 4}`, null, { timeout: (d.to - d.from + 60) * 1000, polling: 100 });
    await page.screenshot({ path: join(OUT, `${d.id}-inspector.jpg`), type: 'jpeg', quality: 85 });
    await page.evaluate(`window.__demoRec.inspected = window.__app.inspector.isOpen && !window.__app.walk.paused`);
  }
  await page.waitForFunction(`window.__demoRec.walk.ended`, null, { timeout: (d.to - d.from + 60) * 1000, polling: 200 });
  const titled = await page
    .waitForFunction(`window.__app.title.visible && window.__app.walk !== window.__demoRec.walk`, null, { timeout: 8000, polling: 100 })
    .then(() => true)
    .catch(() => false);
  await page.waitForTimeout(1200);
  const beats: Beat[] = d.reviewer.filter((b) => b.kind !== 'intent');
  const result = (await page.evaluate(`(${judge})(${JSON.stringify(beats)}, ${JSON.stringify(MOMENTS[d.id])})`)) as { reads: { id: string; level: string; s: number; from: number; levelAt: number | null; leftAt: number | null }[]; out: { name: string; at: number | null; ok: boolean; late?: number | null }[]; end: number; moments: string[]; count: number };
  const rec = (await page.evaluate(`(() => { const r = window.__demoRec; const { walk, ...rest } = r; return rest; })()`)) as { first: number; last: number; steps: number; pairs: number; worst: number; fails: string[]; dim: string[]; scans: number; far: number; farFails: string[]; head: [number, number, number, string, number][]; near: string[]; closest: number };
  const closedAt = Date.now();
  await context.close();
  const video = readdirSync(dir).find((f) => f.endsWith('.webm'));
  const webm = join(OUT, `${d.id}.webm`);
  if (video) renameSync(join(dir, video), webm);
  rmSync(dir, { recursive: true, force: true });
  const lengthWall = (rec.last - rec.first) / 1000;
  const lengthSim = result.end - d.from;
  const missed = result.out.filter((b) => !b.ok);
  const film = judgeFilm(d, rec.head, result.reads);
  const ok = film.fails.length === 0 && rec.near.length === 0 && errors.length === 0 && missed.length === 0 && result.moments.length === 0 && Math.abs(lengthWall - d.lengthS) <= LENGTH_S && Math.abs(lengthSim - d.lengthS) <= LENGTH_S && rec.fails.length === 0 && titled;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${d.id}: ${result.out.length - missed.length} of ${result.out.length} beats, ${result.count - result.moments.length} of ${result.count} moments · ${lengthWall.toFixed(1)} s by the clock, ${lengthSim.toFixed(1)} s of walk, planned ${d.lengthS} s · ${errors.length} console errors · ${rec.pairs} step pairs, worst ${rec.worst.toFixed(1)} px, ${rec.fails.length} over ${STEP_PX} · ${titled ? 'title' : 'NO TITLE'} after the fade`);
  console.log(`  head: peak ${film.peak.toFixed(0)} deg/s, scans ${film.scanPeak.toFixed(0)}; near field: closest ${rec.closest.toFixed(2)} m, ${rec.near.length} failures`);
  for (const r of result.reads) console.log(`  read ${r.id} ${r.level} ${r.s} s: turned ${(r.from - d.from).toFixed(1)}, level ${r.levelAt === null ? 'never' : (r.levelAt - d.from).toFixed(1)}, left ${r.leftAt === null ? 'never' : (r.leftAt - d.from).toFixed(1)}`);
  for (const f of film.fails.slice(0, 14)) console.log(`  film: ${f}`);
  for (const f of [...new Set(rec.near.map((n) => n.replace(/^[0-9.]+ /, '')))].slice(0, 10)) console.log(`  near: ${f} (first ${rec.near.find((n) => n.endsWith(f))?.split(' ')[0]})`);
  for (const m of result.moments) console.log(`  never happened: ${m}`);
  for (const b of missed) console.log(`  missed: ${b.name}${b.late ? `, landed at ${b.late}` : ''}`);
  for (const f of rec.fails.slice(0, Number(arg('fails', '12')))) console.log(`  moved: ${f}`);
  for (const f of rec.farFails.slice(0, Number(arg('fails', '12')))) console.log(`  far: ${f}`);
  for (const e of errors.slice(0, 6)) console.log(`  error: ${e}`);
  console.log(`  far from the center, worst ${rec.far.toFixed(1)} px`);
  if (rec.dim.length) console.log(`  the looked-at pane under 60%: ${rec.dim[0]} to ${rec.dim[rec.dim.length - 1]} (${rec.dim.length} steps)`);
  if (video) sheet(d, webm, duration(webm) - (closedAt - rec.first) / 1000);
  return ok;
}

// The video starts with the first paint, not with the page: the film is found from the end of the video, which is known.
function duration(webm: string): number {
  return Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', webm]).toString());
}

type HeadRow = [number, number, number, string, number];

// The film as a person would be judged: from the head's own trace, every sim step.
function judgeFilm(d: Demo, head: HeadRow[], reads: { id: string; level: string; s: number; from: number; levelAt: number | null; leftAt: number | null }[]): { fails: string[]; peak: number; scanPeak: number } {
  const fails: string[] = [];
  const rows = head.filter((r) => r[0] >= d.from - 1e-6 && r[0] <= d.to + 1e-6);
  const rate = rows.map((r, i) => (i === 0 ? 0 : (((r[1] - rows[i - 1]![1] + Math.PI * 3) % (Math.PI * 2)) - Math.PI) * 60 * RAD));
  let peak = 0;
  let scanPeak = 0;
  let peakAt = 0;
  rows.forEach((r, i) => {
    const a = Math.abs(rate[i]!);
    if (r[3] === 'scan') scanPeak = Math.max(scanPeak, a);
    else if (a > peak) {
      peak = a;
      peakAt = r[0] - d.from;
    }
  });
  if (peak > PEAK_DEG) fails.push(`peak yaw rate ${peak.toFixed(0)} deg/s over ${PEAK_DEG} at ${peakAt.toFixed(1)}`);
  if (scanPeak > SCAN_PEAK_DEG) fails.push(`scan peak ${scanPeak.toFixed(0)} deg/s over ${SCAN_PEAK_DEG}`);
  const first = rows.filter((r) => r[0] <= d.from + 1);
  if (first.length && Math.abs(first[first.length - 1]![1] - first[0]![1]) * RAD > 4) fails.push('a turn in the first second');
  // A turn: a run of steps above 6 deg/s one way.
  let i = 1;
  while (i < rows.length) {
    if (Math.abs(rate[i]!) < 6) {
      i++;
      continue;
    }
    const sign = Math.sign(rate[i]!);
    while (i > 1 && Math.sign(rate[i - 1]!) === sign && Math.abs(rate[i - 1]!) > 1.5) i--;
    let j = i;
    let top = 0;
    while (j < rows.length && Math.sign(rate[j]!) === sign && Math.abs(rate[j]!) >= 1.5) {
      top = Math.max(top, Math.abs(rate[j]!));
      j++;
    }
    const amount = Math.abs(rows[Math.min(j, rows.length - 1)]![1] - rows[i]![1]) * RAD;
    const seconds = (j - i) / 60;
    const scan = rows.slice(i, j + 1).some((r) => r[3] === 'scan');
    const at = (rows[i]![0] - d.from).toFixed(1);
    // A head scan is the one quick move: its 0.5 s legs are eased, but no eased move that short starts under a third of its peak.
    if (amount >= 15 && !scan) {
      if (seconds < 0.6) fails.push(`turn of ${amount.toFixed(0)} deg in ${seconds.toFixed(2)} s at ${at}`);
      const early = Math.max(...rate.slice(i, Math.min(i + 6, j)).map(Math.abs));
      if (early > top / 3) fails.push(`turn at ${at} starts at ${early.toFixed(0)} deg/s of a ${top.toFixed(0)} peak`);
      const on = rows[Math.min(j, rows.length - 1)]![3];
      for (let k = j; k < Math.min(j + 18, rows.length); k++) if ((on === 'read' || on === 'look') && rows[k]![3] === on && Math.sign(rate[k]!) === -sign && Math.abs(rate[k]!) > 4) {
        fails.push(`bounce after the turn at ${at}`);
        break;
      }
    }
    i = j;
  }
  // Quiet is the film about the glass saying almost nothing: nothing in it opens.
  if (d.id !== 'quiet' && !reads.some((r) => r.level === 'expanded')) fails.push('no read at expanded');
  for (const r of reads) {
    if (r.levelAt === null) fails.push(`read ${r.id} never reached ${r.level}`);
    else if (r.leftAt !== null && r.leftAt - r.levelAt < r.s - 0.11) fails.push(`read ${r.id} held ${(r.leftAt - r.levelAt).toFixed(1)} s of ${r.s}`);
  }
  if (reads.length && Math.min(...reads.map((r) => r.from)) < d.from + 4) fails.push('the first look comes under 4 s in');
  // The wander: 8 s windows of the head free show range, and 3 s stretches of the head free and the wearer walking show life.
  const free = (r: HeadRow): boolean => r[3] === 'rest' || r[3] === 'scan';
  const range = (win: HeadRow[]): number => (Math.max(...win.map((r) => r[1])) - Math.min(...win.map((r) => r[1]))) * RAD;
  for (let at = d.from; at + 8 <= d.to; at += 0.5) {
    const win = rows.filter((r) => r[0] >= at && r[0] < at + 8);
    if (win.every(free) && range(win) < 10) fails.push(`head within ${range(win).toFixed(0)} deg for 8 s from ${(at - d.from).toFixed(1)}`);
  }
  for (let at = d.from; at + 3 <= d.to; at += 0.5) {
    const win = rows.filter((r) => r[0] >= at && r[0] < at + 3);
    if (win.every(free) && range(win) < 1) fails.push(`head parked for 3 s from ${(at - d.from).toFixed(1)}`);
  }
  return { fails, peak, scanPeak };
}

function sheet(d: Demo, webm: string, offset: number): void {
  const count = Math.ceil(d.to - d.from) + 1;
  const out = join(OUT, `${d.id}-sheet.jpg`);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-ss', Math.max(0, offset).toFixed(2), '-i', webm, '-vf', `fps=1,scale=384:-1,tile=10x${Math.ceil(count / 10)}:padding=2`, '-frames:v', '1', '-q:v', '3', out]);
}

if (only && !demoById(only)) throw new Error('usage: pnpm demos [--only look|lunch|quiet]');
if (!process.argv.includes('--keep')) await waitQuiet(20);
mkdirSync(OUT, { recursive: true });
const server = await ensureServer(base);
const browser = await launch();
let pass = true;
for (const d of DEMOS) if (!only || d.id === only) pass = (await play(browser, d)) && pass;
await browser.close();
await server?.close();
console.log(pass ? 'PASS' : 'FAIL');
process.exit(pass ? 0 : 1);
