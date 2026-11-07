import { describe, expect, it } from 'vitest';
import { SCENARIO_IDS, SOUTH_CROSSWALK, WALK, demoById, v3 } from '@lumen/shared';
import { DemoHead, Sim, LANE_BY_ID, START, ScriptedReviewer, routeLoop, routeTo, turnSeconds } from '../src';

const LAP_END = 190;

function footprint(sim: Sim, id: string) {
  const v = sim.traffic.vehicles.find((x) => x.id === id)!;
  return sim.traffic.bounds(v);
}

describe.each(SCENARIO_IDS)('sim · %s', (scenario) => {
  const sim = new Sim(scenario);
  const log: { t: number; minPerson: number; overlap: string | null; stuck: string | null }[] = [];
  const starts: { t: number; leg: string; state: string }[] = [];
  const scripted = new Set(['passerby']);
  let held = 0;
  while (sim.t < LAP_END) {
    sim.advanceTo(Math.round((sim.t + 0.1) * 10) / 10);
    const c = sim.wearer.crossing;
    if (c && !starts.some((x) => x.t === c.at)) starts.push({ t: c.at, leg: c.leg, state: sim.wearer.state });
    if (sim.holding && sim.lap > 0) held += 0.1;
    let minPerson = Infinity;
    for (const p of sim.people.people) {
      if (!p.alive || scripted.has(p.id)) continue;
      minPerson = Math.min(minPerson, Math.hypot(p.pos.x - sim.wearer.pos.x, p.pos.z - sim.wearer.pos.z));
    }
    let overlap: string | null = null;
    const vs = sim.traffic.vehicles;
    for (let i = 0; i < vs.length && !overlap; i++) {
      for (let j = i + 1; j < vs.length; j++) {
        const a = footprint(sim, vs[i]!.id);
        const b = footprint(sim, vs[j]!.id);
        if (a.min.x < b.max.x && a.max.x > b.min.x && a.min.z < b.max.z && a.max.z > b.min.z) {
          overlap = `${vs[i]!.id}/${vs[j]!.id}`;
          break;
        }
      }
    }
    let stuck: string | null = null;
    for (const v of vs) {
      if (v.kind === 'bike' || v.v > 0.3) continue;
      const lane = LANE_BY_ID.get(v.lane)!;
      const rear = v.s - v.len;
      if (v.s > lane.stopS + 0.6 && rear < lane.stopS + 24) stuck = v.id;
      if (lane.southS !== undefined && v.s > lane.southS + 0.6 && rear < lane.southS + SOUTH_CROSSWALK.half * 2 + 1) stuck = v.id;
    }
    log.push({ t: sim.t, minPerson, overlap, stuck });
  }

  it('no two vehicles ever overlap', () => {
    expect(log.find((l) => l.overlap)?.overlap ?? null).toBeNull();
  });

  it('no vehicle stops inside the intersection or the south crosswalk', () => {
    expect(log.find((l) => l.stuck)?.stuck ?? null).toBeNull();
  });

  it('nobody outside a scripted beat comes within 3 m of the camera', () => {
    const worst = Math.min(...log.map((l) => l.minPerson));
    expect(worst).toBeGreaterThanOrEqual(3);
  });

  it('starts every crossing on a walk signal', () => {
    expect(starts.length).toBeGreaterThan(0);
    for (const s of starts) expect(s.state, `t=${s.t} ${s.leg}`).toBe('crossing');
  });

  it('completes a lap, holds the light at the corner again and fills no answer there', () => {
    expect(sim.lap).toBeGreaterThanOrEqual(1);
    expect(held).toBeGreaterThan(WALK.holdS - 1);
    expect(sim.snapshot().goal.suggest).toBeUndefined();
  });
});

describe('demos', () => {
  it('a demo plays its own world and clock and leaves the recordings alone', () => {
    const lunch = demoById('lunch')!;
    const sim = new Sim(lunch.scenario, { demo: lunch });
    expect(sim.holdUntil).toBe(lunch.holdS);
    const maya = lunch.beats.find((b) => b.kind === 'inbox')!;
    sim.advanceTo(maya.t - 0.1);
    expect(sim.snapshot().inbox).toHaveLength(0);
    sim.advanceTo(maya.t + 0.1);
    expect(sim.snapshot().inbox.map((n) => n.id)).toEqual(['maya-lunch']);
    expect(new Sim('hungry').holdUntil).toBe(WALK.holdS);
  });

  it('a person a demo leaves out never walks its street', () => {
    const look = demoById('look')!;
    const sim = new Sim(look.scenario, { demo: look });
    sim.advanceTo(40);
    expect(sim.people.people.filter((p) => look.absent!.includes(p.id) && p.alive)).toEqual([]);
  });
});

describe('the human head', () => {
  it('a turn takes longer the further it goes, and no turn over 15 degrees is quick', () => {
    expect(turnSeconds(Math.PI / 9)).toBeCloseTo(0.78, 2);
    expect(turnSeconds(Math.PI / 3)).toBeCloseTo(1.34, 2);
    expect(turnSeconds(Math.PI / 2)).toBeCloseTo(1.76, 2);
    expect(turnSeconds(0.3)).toBeGreaterThanOrEqual(0.6);
  });

  it('a read holds the head until the brain has reached its level and it has been read', () => {
    const lv = new Map<string, 'label' | 'card' | 'expanded'>();
    const head = new DemoHead([{ t: 0, kind: 'gaze', id: 'big-bean', read: { level: 'expanded', s: 1 } }, { t: 0.2, kind: 'glance', dir: 'ahead', holdS: 1 }], 1, 0, 0);
    const world = (t: number) => ({ t, eye: v3(8.3, 1.68, -40), bodyYaw: 0, speed: 0, stopped: true, anchorOf: () => v3(12, 3, -49), levelOf: (id: string) => lv.get(id) });
    let t = 0;
    const run = (to: number): void => {
      while (t < to) {
        t += 1 / 60;
        head.step(world(t), 1 / 60);
      }
    };
    run(4);
    expect(head.look).toBe('big-bean');
    lv.set('big-bean', 'expanded');
    run(4.9);
    expect(head.look).toBe('big-bean');
    run(5.2);
    expect(head.reads[0]!.released).not.toBeNull();
    expect(head.look).toBeNull();
  });
});

describe('the demo lane', () => {
  it('walks the middle of the pavement, clear of the shelter, and turns to face a door from the stance', () => {
    const lane = { east: 9.4, west: -9.8, doorStand: 4.4 };
    const r = routeTo(START, 'big-bean', lane);
    const n = (p: { z: number }): number => -p.z;
    expect(r.points.filter((p) => n(p) > 1 && n(p) < 41).every((p) => p.x === 9.4)).toBe(true);
    expect(r.points[r.points.length - 1]!.x).toBeCloseTo(12.7 - 4.4, 1);
    expect(r.face).toEqual(v3(1, 0, 0));
    const shelter = routeLoop(START, lane).points.filter((p) => n(p) > 55.5 && n(p) < 60.5);
    expect(shelter.every((p) => p.x > 10)).toBe(true);
  });
});

describe('the scripted reviewer', () => {
  it('a gaze beat can hold the head on a row of a pane beside the sign and still be a look at the place', () => {
    const r = new ScriptedReviewer([{ t: 0, kind: 'gaze', id: 'big-bean', dn: -1, pitch: 0.35 }]);
    const sign = v3(11.75, 3, -49);
    const eye = v3(9.3, 1.68, -49);
    expect(r.aimPoint(1, () => sign)).toEqual({ ...sign, z: -48 });
    expect(r.aim(1, eye, 0, () => sign, false).pitch).toBe(0.35);
  });
});

describe('router', () => {
  it('reaches a west-side door from the start corner across the south crossing', () => {
    const r = routeTo(START, 'mega-burger');
    expect(r.stops.map((s) => s.leg)).toEqual(['south']);
  });

  it('reaches the Post Office across the cross street', () => {
    expect(routeTo(START, 'post-office').stops.map((s) => s.leg)).toEqual(['cross']);
  });

  it('the loop crosses the avenue at the north corner and again at the south', () => {
    expect(routeLoop(START).stops.map((s) => s.leg)).toEqual(['avenue', 'south']);
  });

  it('a new destination asked for in a crossing waits for the far curb', () => {
    const sim = new Sim('walking');
    while (sim.wearer.crossing?.leg !== 'avenue') sim.advanceTo(Math.round((sim.t + 0.1) * 10) / 10);
    const to = sim.wearer.crossing!.to;
    sim.plan({ destination: 'goldies-counter' });
    sim.advanceTo(sim.t + 1);
    expect(sim.wearer.crossing?.to).toBe(to);
    while (sim.wearer.crossing) sim.advanceTo(Math.round((sim.t + 0.1) * 10) / 10);
    sim.advanceTo(sim.t + 0.2);
    expect(sim.route.target).toBe('goldies-counter');
    expect(sim.wearer.pos.x).toBeLessThan(0);
  });
});
