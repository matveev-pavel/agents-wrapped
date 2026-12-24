// The sound engine of the page against a fake AudioContext: what is heard, when, and what gives way to what.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { renderHtml } from '../scripts/lib/render.mjs';
import { runPage } from './page.mjs';

const tpl = fs.readFileSync(new URL('../assets/template.html', import.meta.url), 'utf8');
const SAMPLE = JSON.parse(fs.readFileSync(new URL('./sample/wrapped-sample.json', import.meta.url), 'utf8'));
const engine = tpl.slice(tpl.indexOf('const Music = (() => {'), tpl.indexOf('/* ============================== slides ==='));
const STEP = 60 / 112 / 4, near = (a, b) => Math.abs(a - b) < 1e-6;

// A context that remembers its sources, the gain curves and what is connected to what.
function fakeContext() {
  let clock = 0, creep = null; // creep(): how far the clock runs on between two looks at it within one call
  const sources = [], ctx = { get currentTime() { if (creep) clock += creep(); return clock; }, set currentTime(t) { clock = Math.max(clock, t); }, set creep(fn) { creep = fn; }, sampleRate: 8000, state: 'running', destination: { to: [], speakers: true } };
  const param = base => { let events = []; const add = (k, v, t) => { assert.ok(t >= clock - (creep ? .3 : 1e-6), 'nothing is scheduled in the past'); events.push({ k, v, t }); };
    return { get value() { return this.at(clock); }, set value(v) { base = v; }, setValueAtTime: (v, t) => add('set', v, t), linearRampToValueAtTime: (v, t) => add('ramp', v, t), exponentialRampToValueAtTime: (v, t) => { assert.ok(v > 0); add('ramp', v, t); },
      cancelScheduledValues(t) { // what has been played stays as it was; from now on the last value set before counts
        const now = this.at(t), kept = events.filter(e => e.t < t); events = [...kept, { k: 'ramp', v: now, t }, { k: 'set', v: kept.length ? kept.at(-1).v : base, t }]; },
      at(t) { let v = base, from = 0; for (const e of [...events].sort((a, b) => a.t - b.t)) { if (e.t <= t) { v = e.v; from = e.t; } else { if (e.k === 'ramp') v += (e.v - v) * (t - from) / (e.t - from); break; } } return v; } }; };
  const node = extra => { const n = { to: [], gain: param(1), frequency: param(440), Q: param(1), detune: param(0), threshold: param(0), ratio: param(1), connect(x) { n.to.push(x); }, off: Infinity, disconnect() { n.off = Math.min(n.off, clock); }, ...extra }; return n; };
  const source = kind => () => { const s = node({ kind, start(t) { assert.ok(t >= clock - (creep ? .021 : 1e-6), 'nothing starts in the past'); s.from = t; s.note = Math.round(69 + 12 * Math.log2(s.frequency.value / 440)); },
    stop(t) { if (s.until == null || clock < s.until) s.until = t; } }); sources.push(s); return s; }; // once it has ended, stop() does nothing
  Object.assign(ctx, { sources, createGain: () => node({ isGain: true }), createConvolver: () => node(), createDynamicsCompressor: () => node(), createBiquadFilter: () => node(),
    createBuffer: (c, n) => ({ getChannelData: () => new Float32Array(n) }), createOscillator: source('osc'), createBufferSource: source('noise'),
    suspend() { ctx.state = 'suspended'; }, resume() { ctx.state = 'running'; } });
  return ctx;
}
const envelope = s => { let n = s; while (!n.isGain) n = n.to[0]; return n; }, bus = s => envelope(s).to[0];
// The loudest way from a source's own envelope to the speakers at a moment; the reverb tail takes the same ways.
function way(s, t) {
  const walk = n => (n.speakers ? 1 : n.to.length && t < n.off ? (n.isGain ? n.gain.at(t) : 1) * Math.max(...n.to.map(walk)) : 0);
  return Math.max(0, ...envelope(s).to.map(walk));
}
const heard = (s, t) => s.from <= t && s.until > t && way(s, t) > 1e-3;
const rings = (s, t) => s.from <= t && s.until + 1.6 > t && way(s, t) > 1e-3; // the note or its reverb
const isChord = s => s.type === 'sawtooth' && s.note >= 50;

// `at(t)` moves the clock like a page that keeps up; `stall(t)` like one that was busy; `lag(t)` moves it with no timer call at all
function player({ muted = false } = {}) {
  const ctx = fakeContext(), timers = []; let tick = null;
  const Music = vm.runInNewContext(`${engine}; Music`, { MUTED_START: muted, window: { AudioContext: function () { return ctx; } }, setInterval: fn => { tick = fn; }, setTimeout: fn => timers.push(fn), Math });
  const at = t => { while (ctx.currentTime + .025 < t) { ctx.currentTime += .025; tick(); } ctx.currentTime = t; tick(); };
  // the sources of the accent itself: the call may also give the band back the notes left out for an accent taken back
  const accent = name => { const n = ctx.sources.length; Music[name](); const made = ctx.sources.slice(n); return made.filter(s => bus(s) === bus(made.at(-1))); };
  const chords = () => [...new Set(ctx.sources.filter(isChord).map(s => s.from))].map(from => { const v = ctx.sources.filter(s => isChord(s) && s.from === from); return { from, to: v[0].until, voices: v.length }; });
  return { Music, ctx, sources: ctx.sources, at, accent, chords, stall: t => { ctx.currentTime = t; tick(); }, lag: t => { ctx.currentTime = t; } };
}
const on = (energy, opts) => { const p = player(opts); p.Music.start(); p.Music.setEnergy(energy); return p; };

test('chords follow each other bar by bar, whatever the accents do', () => {
  const p = on(3);
  for (const t of [1, 1.7, 3.1, 3.3, 5.9, 8.2]) { p.at(t); p.accent('impact'); }
  p.at(20);
  const chords = p.chords();
  assert.ok(chords.length >= 9);
  chords.forEach((c, i) => { assert.equal(c.voices, 8); if (!i) return;
    assert.ok(near(c.from - chords[i - 1].from, 16 * STEP), `bar ${i}`); assert.ok(chords[i - 1].to - c.from <= .21, 'one chord hands over to the next'); });
});

test('an accent starts on an eighth note; while it sounds only the chord goes on, then the band is back', () => {
  for (const name of ['impact', 'right', 'wrong']) for (const t of [1, 1.03, 1.11, 1.2, 1.29, 1.41]) {
    const p = on(4); p.at(t);
    const own = p.accent(name), from = Math.min(...own.map(s => s.from)), end = Math.max(...own.map(s => s.until));
    assert.ok(from - t < .42, `late by ${from - t}`);
    assert.ok(near(Math.round((from - .08) / STEP / 2), (from - .08) / STEP / 2), 'on the grid');
    p.at(from + 4);
    const band = p.sources.filter(s => !own.includes(s) && !isChord(s));
    for (let x = from; x < end; x += .01) assert.ok(!band.some(s => heard(s, x)), `${name} at ${t}: the band is heard ${(x - from).toFixed(2)} s into the accent`);
    assert.ok(band.filter(s => s.from < from).every(s => way(s, from) < 1e-6), 'its reverb tail is gone too');
    const back = Math.min(...band.filter(s => s.from >= end).map(s => s.from));
    assert.ok(back < end + .3, 'the band is back');
    assert.ok(own.every(s => way(s, back) < 1e-6), 'after the accent and its reverb are gone');
    assert.ok(own.some(s => way(s, end - .1) > .3), 'which are not cut short');
    assert.ok(band.some(s => heard(s, from - .04)), 'and it played until the accent');
  }
});

test('the next slide cuts an accent off, together with its reverb', () => {
  const p = on(3); p.at(1); const first = p.accent('impact'); p.at(1.5); assert.ok(first.some(s => heard(s, 1.5)));
  p.Music.cut(); for (let t = 1.551; t < 4; t += .05) assert.ok(first.every(s => way(s, t) < 1e-6), `no way out for the tail at ${t.toFixed(2)}`);
  const never = p.accent('impact'); p.Music.cut(); p.at(1.6);
  for (let t = 1.5; t < 4; t += .01) assert.ok(!never.some(s => heard(s, t)), 'cut before it started');
  p.at(4); const band = p.sources.filter(s => !isChord(s) && s.from > 1.6 && !never.includes(s));
  assert.ok(band.some(s => heard(s, 1.9)), 'the band goes on');
});

test('never two accents at once: quick swipes, a late timer, a page that was busy', () => {
  const rows = [Array.from({ length: 30 }, (_, i) => ['at', 1 + i * .2]), [['at', .8], ['lag', .86], ['lag', .9], ['lag', .97], ['at', 1.1]], [['at', 1], ['lag', 1.24], ['stall', 1.3], ['at', 1.5]], [['at', 1], ['lag', 1.41]], [['at', 1], ['at', 2.38]], [['at', 1], ['at', 2.44]]];
  for (const moves of rows) {
    const p = on(4), accents = moves.map(([how, t]) => { p[how](t); return p.accent('impact'); });
    for (let t = .7; t < 9; t += .005) assert.ok(accents.filter(a => a.some(s => heard(s, t))).length <= 1, `two accents at ${t.toFixed(3)}`);
    p.at(9); assert.ok(accents.at(-1).some(s => s.until - s.from > .5), 'the last one plays in full');
  }
});

test('an accent cut off at any moment never meets the band, and no level jumps', () => {
  // densely around the start of the accent (1.15) and the return of the band (2.49 or 1.95), sparsely in between
  const moments = back => [...Array(12)].map((_, i) => 1.105 + i * .005).concat([...Array(14)].map((_, i) => back - .055 + i * .005), [1, 1.3, 1.41, 1.6, 1.8, back - .12, back + .3]);
  for (const [name, back] of [['impact', 2.491], ['wrong', 1.955]]) for (const late of [false, true]) for (const at of moments(back)) {
    const p = on(4); p.at(1); const own = p.accent(name);
    if (late) { p.at(Math.max(1, at - .12)); p.lag(at); } else p.at(at);
    p.Music.cut(); p.stall(at); p.at(at + .5);
    const band = p.sources.filter(s => !own.includes(s) && !isChord(s));
    for (let t = at - .002; t < at + .2; t += .002) {
      assert.ok(!(own.some(s => rings(s, t)) && band.some(s => heard(s, t))), `${name} cut at ${at.toFixed(3)}: both at ${t.toFixed(3)}`);
      for (const s of [...own, ...band].filter(s => s.from < t && s.until + 1.6 > t)) assert.ok(Math.abs(way(s, t) - way(s, t + .002)) < .06, `${name} cut at ${at.toFixed(3)}: a jump at ${t.toFixed(3)}`);
    }
    assert.ok(band.some(s => heard(s, at + .45)), `${name} cut at ${at.toFixed(3)}: the band is back`);
  }
});

test('an accent that was taken back before it started leaves no gap in the band', () => {
  const notes = accentAt => { const p = on(4); let own = []; p.at(1); if (accentAt) { p.at(accentAt); own = p.accent('impact'); p.at(accentAt + .06); p.Music.cut(); } p.at(4);
    return p.sources.filter(s => !own.includes(s) && s.from > 1).map(s => `${s.kind} ${s.note} ${s.from.toFixed(4)}`).sort(); };
  for (const at of [1.01, 1.05, 1.09, 1.2, 1.3]) assert.deepEqual(notes(at), notes(0), `accent at ${at}`);
});

test('no note starts late, wherever in a timer call the page stalls', () => {
  for (let k = 1; k < 60; k++) {
    const p = on(4); p.at(2); const n = p.sources.length; let looks = 0;
    p.ctx.creep = () => (++looks === k ? .275 : 0); p.stall(p.ctx.currentTime + .12); // the fake context checks every start
    p.ctx.creep = null; p.at(4);
    const onsets = p.sources.slice(n).filter(s => s.from != null && !isChord(s)).map(s => s.from);
    assert.ok(onsets.length > 20, 'the band goes on');
    for (let t = 2.7; t < 3.9; t += .05) assert.ok(p.sources.filter(s => isChord(s) && heard(s, t)).length >= 8, `stall ${k}: no whole chord at ${t.toFixed(2)}`);
  }
});

test('an accent that comes too late as a whole does not silence the band', () => {
  let quiet = 0;
  for (let k = 1; k < 40; k++) {
    const p = on(4); p.at(1); const n = p.sources.length; let looks = 0;
    p.ctx.creep = () => (++looks === k ? .31 : 0); p.Music.impact(); p.ctx.creep = null;
    const own = p.sources.slice(n).filter(s => s.from != null), t = p.ctx.currentTime; if (own.length) continue;
    const band = bus(p.sources.slice(0, n).filter(s => !isChord(s)).at(-1)).gain; p.at(t + .5); quiet++;
    for (let x = t; x < t + .4; x += .01) assert.equal(band.at(x), 1, `look ${k}`);
  }
  assert.ok(quiet, 'the case was met');
});

test('accents replaced one after another while the band is fading out: its volume never jumps, also when the clock runs on during a call', () => {
  for (const at of [1.124, 1.136, 1.148]) for (let k = 1; k < 16; k++) {
    const p = on(4); p.at(1); const first = p.accent('impact'); p.at(at);
    const band = bus(p.sources.filter(s => !first.includes(s) && !isChord(s)).at(-1)).gain; let looks = 0;
    p.ctx.creep = () => (++looks === k ? 128 / 48000 : 0);
    for (const next of [() => p.accent('impact'), () => p.Music.cut(), () => p.accent('right')]) { next(); p.ctx.currentTime += .004; }
    p.ctx.creep = null; p.at(2);
    for (let t = at - .001; t < at + .08; t += .0005) assert.ok(Math.abs(band.at(t) - band.at(t + .0005)) < .04, `at ${at}, look ${k}: a jump at ${t.toFixed(4)}`);
  }
});

test('whatever the viewer does, and however fast: one accent at a time, never with the band, no jumps, full volume in the end', () => {
  let seed = 7; const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  for (let run = 0; run < 40; run++) {
    const p = on(4), accents = [], gaps = run % 2 ? [.004, .03] : [.01, .5]; let t = 1; p.at(t);
    if (run % 4 > 1) p.ctx.creep = () => (rnd() < (run % 8 > 3 ? .3 : .05) ? 128 / 48000 : 0); // real clocks run on by one audio block at a time
    for (let i = 0; i < 14; i++) {
      const what = ['impact', 'impact', 'right', 'wrong', 'cut'][Math.floor(rnd() * 5)];
      if (what === 'cut') p.Music.cut(); else accents.push(p.accent(what));
      if (rnd() < .3) p.stall(t);
      t += gaps[0] + rnd() * (gaps[1] - gaps[0]); if (rnd() < .3) p.lag(t); else p.at(t);
    }
    p.Music.cut(); p.ctx.creep = null; const end = Math.max(t, p.ctx.currentTime); p.at(end + 1);
    const own = accents.flat(), band = p.sources.filter(s => !own.includes(s) && !isChord(s)), all = [...own, ...band];
    for (let x = 1; x < end + .3; x += .002) {
      const on = accents.filter(a => a.some(s => rings(s, x))).length;
      assert.ok(on <= 1, `run ${run}: ${on} accents at ${x.toFixed(3)}`);
      assert.ok(!on || !band.some(s => heard(s, x)), `run ${run}: an accent and the band at ${x.toFixed(3)}`);
      for (const s of all) if (s.from < x && s.until > x + .002) assert.ok(Math.abs(way(s, x) - way(s, x + .002)) < .06, `run ${run}: a jump at ${x.toFixed(3)}`);
    }
    assert.ok(Math.max(...band.filter(s => heard(s, end + .9)).map(s => way(s, end + .9))) > .499, `run ${run}: the band is back in full`);
  }
});

test('steps missed while the page was busy are skipped, not played at once', () => {
  const p = on(4); p.at(2); const n = p.sources.length; p.stall(5);
  assert.ok(p.sources.length - n <= 24, `${p.sources.length - n} sources after a stall`);
  p.at(12); const chords = p.chords().filter(c => c.from > 5.5);
  chords.forEach((c, i) => { if (i) assert.ok(near(c.from - chords[i - 1].from, 16 * STEP)); });
});

test('accents are made of notes that fit every chord of the loop', () => {
  for (const name of ['impact', 'right', 'wrong']) {
    const p = on(1); p.at(1);
    const notes = p.accent(name).filter(s => ['sine', 'triangle'].includes(s.type)).filter((s, i) => name === 'wrong' || i % 3 === 0).map(s => s.note % 12);
    assert.ok(notes.length >= 2 && notes.every(x => [0, 2, 7].includes(x)), `${name}: ${notes}`);
  }
});

test('mute: no accents are made, and a slide change ends the one that was sounding', () => {
  const p = on(3); p.at(1); const quiz = p.accent('right'); p.at(1.4); p.Music.toggle();
  assert.equal(p.accent('impact').length, 0); assert.ok(quiz.every(s => way(s, 1.46) === 0));
});

test('mute and slide changes made on pause take effect at once, not when the clock goes on', () => {
  const volume = p => { let g = p.sources[0]; while (g.to.length && !(g.isGain && g.to[0].to[0] === p.ctx.destination)) g = g.to[0]; return g.gain.at(p.ctx.currentTime); };
  const p = on(3); p.at(2); assert.equal(volume(p), .5);
  p.Music.suspend(); p.Music.toggle(); assert.equal(volume(p), 0, 'muted on pause');
  p.Music.toggle(); assert.equal(volume(p), .5); p.Music.resume(); p.Music.toggle(); assert.ok(volume(p) > 0, 'fades while it plays');
  p.Music.suspend(); assert.equal(volume(p), 0, 'paused right after mute');
  const q = on(3); q.at(1); const accent = q.accent('impact'); q.at(1.6); q.Music.suspend(); q.Music.cut();
  assert.ok(accent.every(s => way(s, 1.6) === 0), 'no trace of the old accent');
});

test('turning the sound on during a pause keeps the pause', () => {
  const p = player({ muted: true }); p.Music.suspend(); p.Music.toggle();
  assert.equal(p.ctx.state, 'suspended'); p.Music.resume(); assert.equal(p.ctx.state, 'running');
});

const story = () => { const ctx = fakeContext(), page = runPage(renderHtml(SAMPLE, { locale: 'en' }).html, '', { AudioContext: function () { return ctx; } });
  page.go(page.ids.indexOf('crew')); return { ctx, page, key: k => page.on.keydown({ key: k, preventDefault() {}, target: null }) }; };

test('the button, a held finger and a hidden tab each stop the sound; it goes on when none of them does', () => {
  const { ctx, page, key } = story(), stage = page.el('stage');
  let mark = false; stage.classList.toggle = (name, on) => { if (name === 'paused') mark = on; }; const shown = () => mark;
  const hide = v => { page.document.hidden = v; page.on.visibilitychange(); };
  assert.equal(ctx.state, 'running');
  const finger = pointerId => ({ pointerId, isPrimary: true, target: { closest: () => null }, clientX: 90 });
  page.timers.length = 0; stage.on.pointerdown(finger(1)); page.timers.at(-1)(); assert.equal(ctx.state, 'suspended');
  key('p'); key('p'); assert.equal(ctx.state, 'suspended', 'still held'); assert.equal(shown(), true, 'and the page says so');
  hide(true); hide(false); assert.equal(ctx.state, 'suspended', 'still held');
  const at = page.idx; stage.on.pointerdown(finger(2)); stage.on.pointerup(finger(2)); assert.equal(ctx.state, 'suspended', 'a second finger or the mouse changes nothing');
  stage.on.pointerup(finger(1)); assert.equal(ctx.state, 'running'); assert.equal(shown(), false); assert.equal(page.idx, at, 'a hold does not turn the slide');
  stage.on.pointerdown(finger(3)); stage.on.pointerup(finger(3)); assert.equal(page.idx, at + 1, 'a tap does');
  key('p'); hide(true); hide(false); assert.equal(ctx.state, 'suspended', 'still paused'); key('p'); assert.equal(ctx.state, 'running');
  hide(true); key('p'); key('p'); assert.equal(ctx.state, 'suspended', 'still hidden');
});

test('time in a hidden tab does not count: the slide goes on where it was', () => {
  const { page, key } = story(), at = page.idx;
  let now = 0; const run = ms => { for (const end = now + ms; now < end;) page.frame(now += 16); };
  const away = ms => { page.document.hidden = true; page.on.visibilitychange(); now += ms; page.document.hidden = false; page.on.visibilitychange(); };
  run(1000); away(60000); page.frame(now); run(5000); assert.equal(page.idx, at, 'back after a minute');
  key('p'); run(60000); key('p'); run(1000); assert.equal(page.idx, at, 'a pause does not count either');
  run(2300); away(60000); page.frame(now); assert.equal(page.idx, at, 'the first frame back adds nothing');
  run(400); assert.equal(page.idx, at + 1);
});
