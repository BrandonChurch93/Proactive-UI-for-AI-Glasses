import { angleWrap, clamp, pitchToward, yawToward, type Beat, type Level, type Vec3 } from '@lumen/shared';
import { Rng } from './random';

// A demo's head is a person's, not a servo: every move is a minimum-jerk profile whose length grows with its size, started from the head's
// own speed so one move can take over from another, and between looks it wanders over seeded resting points. The eval recordings keep Head.step.

const PEAK = (110 * Math.PI) / 180;
const SCAN_LEG_S = 0.5;
const SCAN_HOLD_S = 0.22;
const SCAN_RAD = (46 * Math.PI) / 180;
const MIN_TURN_S = 0.6;
const BIG_TURN = (15 * Math.PI) / 180;
const JERK_PEAK = 1.875;
const LANDED = 0.92;
const READ_GIVE_UP_S = 14;
const REST_S: readonly [number, number] = [1.5, 3.4];
const WANDER_MOVE_S: readonly [number, number] = [1.5, 2.5];
const HEAD_REACH = (112 * Math.PI) / 180;
const LEAVE_SLOWER = 1.4;
const BODY_TAU_S = 0.55;
const GLANCE_WAIT_S = 1;

export type GlanceDir = 'ahead' | 'across' | 'near' | 'up' | 'back' | 'still';

type Aim = { place: string; dy: number; dn: number; pitch?: number } | { rel: number; pitch: number } | { world: number; pitch: number };

export interface ReadLog {
  id: string;
  level: 'card' | 'expanded';
  s: number;
  from: number;
  reached: number | null;
  released: number | null;
}

interface Job {
  kind: 'look' | 'read' | 'glance' | 'scan' | 'rest';
  aim: Aim;
  until?: number;
  hold?: number;
  read?: ReadLog;
  legs?: { rel: number; hold: number }[];
  base?: number;
}

export interface DemoHeadWorld {
  t: number;
  eye: Vec3;
  bodyYaw: number;
  speed: number;
  stopped: boolean;
  anchorOf(id: string): Vec3 | undefined;
  levelOf(id: string): Level | undefined;
}

class Axis {
  private c: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0];
  private T = 1;

  start(x: number, v: number, a: number, to: number, T: number): void {
    const d = to - x;
    const vT = v * T;
    const aT = a * T * T;
    this.T = T;
    this.c = [x, vT, aT / 2, 10 * d - 6 * vT - 1.5 * aT, -15 * d + 8 * vT + 1.5 * aT, 6 * d - 3 * vT - 0.5 * aT];
  }

  at(u: number): number {
    const [c0, c1, c2, c3, c4, c5] = this.c;
    return c0 + u * (c1 + u * (c2 + u * (c3 + u * (c4 + u * c5))));
  }
}

export function turnSeconds(amount: number, wander = false): number {
  const base = 0.5 + 0.8 * amount;
  const t = Math.max(base, amount > BIG_TURN ? MIN_TURN_S : 0, (JERK_PEAK * amount) / PEAK);
  return wander ? clamp(t, WANDER_MOVE_S[0], WANDER_MOVE_S[1]) : t;
}

const ease = (u: number): number => u * u * u * (10 + u * (-15 + 6 * u));

export class DemoHead {
  yaw: number;
  pitch: number;
  readonly reads: ReadLog[] = [];
  private readonly beats: Beat[];
  private next = 0;
  private job: Job | null = null;
  private rng: Rng;
  private ax = new Axis();
  private ap = new Axis();
  private moveFrom = 0;
  private moveT = 0;
  private aimAtStart = { yaw: 0, pitch: 0 };
  private vy = 0;
  private vp = 0;
  private body: number;
  private bodyLag: number;
  private lastKind = 'ahead';
  private landedAt: number | null = null;
  private on: string | null = null;
  private dt = 0;

  constructor(beats: readonly Beat[], seed: number, yaw: number, pitch: number) {
    this.beats = beats.filter((b) => b.kind === 'gaze' || b.kind === 'glance' || b.kind === 'headScan').sort((a, b) => a.t - b.t);
    this.rng = new Rng(seed);
    this.yaw = yaw;
    this.pitch = pitch;
    this.body = yaw;
    this.bodyLag = yaw;
  }

  // The place the head is on once it has arrived: the look starts as the turn lands, as it does for a person.
  get look(): string | null {
    return this.on;
  }

  get resting(): boolean {
    return this.job?.kind === 'rest' && this.landedAt !== null;
  }

  private restPitch(w: DemoHeadWorld): number {
    if (w.speed < 0.2) return 0;
    if (w.speed < 0.9) return 0;
    return w.speed < 1.6 ? -0.07 : -0.11;
  }

  private rest(w: DemoHeadWorld, ahead = false): Job {
    const r = this.rng;
    const p = r.next();
    const base = this.restPitch(w);
    let kind: GlanceDir = p < 0.34 ? 'ahead' : p < 0.64 ? 'across' : p < 0.84 ? 'near' : 'up';
    // Never the same place twice running, or the head is parked.
    if (kind === this.lastKind) kind = kind === 'ahead' ? 'across' : 'ahead';
    if (ahead) kind = 'ahead';
    this.lastKind = kind;
    const deg = Math.PI / 180;
    const rel = kind === 'ahead' ? r.range(-7, 7) * deg : kind === 'across' ? r.range(20, 40) * deg : kind === 'near' ? r.range(-34, -16) * deg : r.range(-12, 12) * deg;
    const pitch = kind === 'up' ? base + r.range(0.12, 0.2) : kind === 'ahead' ? base + r.range(-0.05, 0.02) : base + r.range(-0.03, 0.04);
    return { kind: 'rest', aim: { rel, pitch }, hold: r.range(REST_S[0], REST_S[1]) };
  }

  private dirAim(dir: GlanceDir, w: DemoHeadWorld): Aim {
    const deg = Math.PI / 180;
    const base = this.restPitch(w);
    if (dir === 'across') return { rel: 38 * deg, pitch: base + 0.02 };
    if (dir === 'near') return { rel: -30 * deg, pitch: base };
    if (dir === 'up') return { rel: 0, pitch: base + 0.18 };
    if (dir === 'back') return { rel: 105 * deg, pitch: base };
    if (dir === 'still') return { world: this.yaw, pitch: this.pitch };
    return { rel: 0, pitch: base };
  }

  private target(a: Aim, w: DemoHeadWorld): { yaw: number; pitch: number } {
    if ('rel' in a) return { yaw: this.body + a.rel, pitch: a.pitch };
    if ('world' in a) return { yaw: a.world, pitch: a.pitch };
    const p = w.anchorOf(a.place);
    if (!p) return { yaw: this.body, pitch: this.restPitch(w) };
    const q = { ...p, y: p.y - a.dy, z: p.z - a.dn };
    return { yaw: yawToward(w.eye, q), pitch: a.pitch ?? clamp(pitchToward(w.eye, q), -0.4, 0.3) };
  }

  private moveTo(a: Aim, w: DemoHeadWorld, T?: number): void {
    const to = this.target(a, w);
    const dy = angleWrap(to.yaw - this.yaw);
    const dp = to.pitch - this.pitch;
    const big = Math.hypot(dy, dp);
    // A step in, so the handover frame moves: starting at zero progress would stall the head for a step at every change of move.
    this.moveFrom = w.t - this.dt;
    // A glance at nothing in particular takes its time, as a wander does; a turn to a place has somewhere to be.
    this.moveT = T ?? turnSeconds(big, this.job?.kind === 'rest' || (this.job?.kind === 'glance' && !('place' in a)));
    this.aimAtStart = { yaw: this.yaw + dy, pitch: to.pitch };
    // From the head's own speed, so a move taking over from another has no corner; not its acceleration, which at the end of a quick move would throw it back.
    this.ax.start(this.yaw, this.vy, 0, this.aimAtStart.yaw, this.moveT);
    this.ap.start(this.pitch, this.vp, 0, to.pitch, this.moveT);
    this.landedAt = null;
    // A move across the same place's pane is still a look at it.
    if (!('place' in a) || a.place !== this.on) this.on = null;
  }

  private begin(job: Job | null, w: DemoHeadWorld, T?: number): void {
    this.job = job;
    if (job) this.moveTo(job.aim, w, T);
  }

  private startBeat(b: Beat, w: DemoHeadWorld): void {
    if (b.kind === 'gaze') {
      if (b.id === null) {
        this.begin(this.rest(w), w);
        return;
      }
      const aim: Aim = { place: b.id, dy: b.dy ?? 0, dn: b.dn ?? 0, ...(b.pitch !== undefined ? { pitch: b.pitch } : {}) };
      if (b.read) {
        const read: ReadLog = { id: b.id, level: b.read.level, s: b.read.s, from: w.t, reached: null, released: null };
        this.reads.push(read);
        this.begin({ kind: 'read', aim, read }, w);
      } else this.begin({ kind: 'look', aim }, w);
      return;
    }
    if (b.kind === 'glance') {
      const dir = this.dirAim(b.dir ?? 'ahead', w);
      const aim: Aim = b.id ? { place: b.id, dy: 0, dn: b.dn ?? 0, ...(b.pitch !== undefined ? { pitch: b.pitch } : {}) } : b.pitch !== undefined ? { ...dir, pitch: b.pitch } : dir;
      this.begin({ kind: 'glance', aim, hold: b.holdS }, w);
      return;
    }
    if (b.kind === 'headScan') {
      const legs: { rel: number; hold: number }[] = [];
      for (const d of b.sequence) {
        if (d === 'center') {
          legs.push({ rel: 0, hold: 0 });
          continue;
        }
        if (legs.length && legs[legs.length - 1]!.rel !== 0) legs.push({ rel: 0, hold: 0 });
        legs.push({ rel: d === 'left' ? SCAN_RAD : -SCAN_RAD, hold: SCAN_HOLD_S });
      }
      // In the world, not from the body: rule 5 ends the scan when the head is back where it began, and the body may still be turning.
      const base = this.yaw;
      const pitch = this.restPitch(w);
      const first = legs.shift()!;
      const job: Job = { kind: 'scan', aim: { world: base + first.rel, pitch }, legs, base, hold: first.hold };
      this.begin(job, w, SCAN_LEG_S);
    }
  }

  step(w: DemoHeadWorld, dt: number): void {
    this.dt = dt;
    // Twice filtered, so a corner reaches the head as a slow swing and not a step.
    this.bodyLag += angleWrap(w.bodyYaw - this.bodyLag) * Math.min(1, dt / BODY_TAU_S);
    this.body += angleWrap(this.bodyLag - this.body) * Math.min(1, dt / BODY_TAU_S);
    const j = this.job;
    let leaving = false;
    if (j && this.landedAt !== null) {
      if (j.kind === 'read' && j.read) {
        const lv = w.levelOf(j.read.id);
        const reached = lv === j.read.level || (j.read.level === 'card' && lv === 'expanded');
        if (reached) j.read.reached ??= w.t;
        const done = j.read.reached !== null ? w.t >= j.read.reached + j.read.s - 1e-6 : w.t >= j.read.from + READ_GIVE_UP_S;
        if (done) {
          j.read.released = w.t;
          this.job = null;
          leaving = true;
        }
      } else if (j.kind === 'glance' || j.kind === 'rest') {
        if (w.t >= this.landedAt + (j.hold ?? 0) - 1e-6) this.begin(this.rest(w), w);
      } else if (j.kind === 'scan' && w.t >= this.moveFrom + this.moveT + (j.hold ?? 0) - 1e-6) {
        const leg = j.legs?.shift();
        if (leg) {
          j.aim = { world: (j.base ?? 0) + leg.rel, pitch: 'world' in j.aim ? j.aim.pitch : 0 };
          j.hold = leg.hold;
          this.begin(j, w, SCAN_LEG_S);
        } else this.job = null;
      }
    }
    const k = this.job?.kind;
    if (k !== 'read' && k !== 'scan') {
      while (this.next < this.beats.length && this.beats[this.next]!.t <= w.t + 1e-9) {
        const b = this.beats[this.next]!;
        // A glance can wait for a wander's move to land: nothing about it is that urgent, and a head changing its mind mid-swing reads as a machine.
        if (b.kind === 'glance' && !b.id && k === 'rest' && this.landedAt === null && w.t < b.t + GLANCE_WAIT_S) break;
        this.next++;
        this.startBeat(b, w);
      }
    }
    if (!this.job && leaving) {
      // The turn away from a read is slow, so the descent plays out in frame.
      const next = this.rest(w, true);
      const to = this.target(next.aim, w);
      this.begin(next, w, turnSeconds(Math.hypot(angleWrap(to.yaw - this.yaw), to.pitch - this.pitch)) * LEAVE_SLOWER);
    } else if (!this.job) this.begin(this.rest(w), w);
    this.pose(w, dt);
  }

  private pose(w: DemoHeadWorld, dt: number): void {
    const job = this.job!;
    const u = clamp((w.t - this.moveFrom) / Math.max(1e-6, this.moveT), 0, 1);
    if (u >= LANDED && this.landedAt === null) {
      this.landedAt = w.t;
      if ('place' in job.aim && !job.aim.place.includes(':')) this.on = job.aim.place;
    }
    const to = this.target(job.aim, w);
    const drifting = !('place' in job.aim) && job.kind !== 'scan';
    const breath = drifting ? 0.026 * Math.sin(w.t * 0.9 + 1.1) + 0.014 * Math.sin(w.t * 2.05) : 0;
    const nod = drifting ? 0.009 * Math.sin(w.t * 1.3 + 0.4) : 0;
    const s = ease(u);
    const yaw = this.ax.at(u) + s * (angleWrap(to.yaw - this.aimAtStart.yaw) + breath);
    const pitch = this.ap.at(u) + s * (to.pitch - this.aimAtStart.pitch + nod);
    const limited = this.body + clamp(angleWrap(yaw - this.body), -HEAD_REACH, HEAD_REACH);
    const ny = this.yaw + angleWrap(limited - this.yaw);
    if (dt > 0) {
      this.vy = (ny - this.yaw) / dt;
      this.vp = (pitch - this.pitch) / dt;
    }
    this.yaw = ny;
    this.pitch = pitch;
  }
}
