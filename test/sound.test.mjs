// The sound engine of the page against a fake AudioContext: what sounds, when, and what gives way to what.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const tpl = fs.readFileSync(new URL('../assets/template.html', import.meta.url), 'utf8');
const engine = tpl.slice(tpl.indexOf('const Music = (() => {'), tpl.indexOf('/* ============================== slides ==='));
const STEP = 60 / 112 / 4, near = (a, b) => Math.abs(a - b) < 1e-6;

// Every source is recorded with its type, first frequency, start and end; `at(t)` moves the clock like a real page does.
function player({ muted = false } = {}) {
  const sources = [], ctx = { currentTime: 0, sampleRate: 8000, state: 'running', destination: {} };
  let tick = null;
  const param = () => ({ value: 0, setValueAtTime(v) { this.value = v; }, linearRampToValueAtTime() {}, exponentialRampToValueAtTime(v) { assert.ok(v > 0); }, cancelScheduledValues() {} });
  const node = extra => ({ gain: param(), frequency: param(), Q: param(), detune: param(), threshold: param(), ratio: param(), connect() {}, ...extra });
  const source = kind => () => { const s = node({ kind, start(t) { assert.ok(t >= ctx.currentTime - 1e-6, 'nothing starts in the past'); s.from = t; s.note = Math.round(69 + 12 * Math.log2(s.frequency.value / 440)); }, stop(t) { s.to = t; } }); sources.push(s); return s; };
  Object.assign(ctx, { createGain: () => node(), createConvolver: () => node(), createDynamicsCompressor: () => node(), createBiquadFilter: () => node(),
    createBuffer: (c, n) => ({ getChannelData: () => new Float32Array(n) }), createOscillator: source('osc'), createBufferSource: source('noise'),
    suspend() { ctx.state = 'suspended'; }, resume() { ctx.state = 'running'; } });
  const Music = vm.runInNewContext(`${engine}; Music`, { MUTED_START: muted, window: { AudioContext: function () { return ctx; } }, setInterval: fn => { tick = fn; }, Math });
  const at = t => { while (ctx.currentTime + .025 < t) { ctx.currentTime += .025; tick(); } ctx.currentTime = t; tick(); };
  const chords = () => [...new Set(sources.filter(s => s.type === 'sawtooth' && s.note >= 50).map(s => s.from))].map(from => { const v = sources.filter(s => s.type === 'sawtooth' && s.note >= 50 && s.from === from); return { from, to: v[0].to, voices: v.length }; });
  return { Music, ctx, sources, at, chords, since: n => sources.slice(n), stall: t => { ctx.currentTime = t; tick(); } };
}
const sounding = (list, t) => list.filter(s => s.from <= t && s.to > t);

test('chords follow each other bar by bar, whatever the accents do', () => {
  const p = player(); p.Music.start(); p.Music.setEnergy(3);
  for (const t of [1, 1.7, 3.1, 3.3, 5.9, 8.2]) { p.at(t); p.Music.impact(); }
  p.at(20);
  const chords = p.chords();
  assert.ok(chords.length >= 9);
  chords.forEach((c, i) => { if (!i) return; const gap = c.from - chords[i - 1].from;
    assert.ok(near(gap, 16 * STEP), `bar ${i} is ${gap}`); assert.ok(chords[i - 1].to - c.from <= .21, 'one chord hands over to the next'); assert.equal(c.voices, 8); });
});

test('an accent starts on an eighth note, and melody, bass and drums wait until it is over', () => {
  for (const t of [1, 1.03, 1.11, 1.2, 1.29, 1.41]) {
    const p = player(); p.Music.start(); p.Music.setEnergy(4); p.at(t);
    const n = p.sources.length; p.Music.impact(); const accent = p.since(n), from = Math.min(...accent.map(s => s.from));
    assert.ok(from - t < .42, `late by ${from - t}`);
    assert.ok(near(((from - .08) / STEP / 2) % 1, 0) || near(((from - .08) / STEP / 2) % 1, 1), 'on the grid');
    p.at(from + 3);
    const others = p.since(n + accent.length).filter(s => s.from >= from - 1e-6 && s.from < from + 8 * STEP - 1e-6);
    assert.ok(others.every(s => s.kind === 'noise' || s.note >= 50 && s.type === 'sawtooth'), 'only hats and the chord go on');
    assert.ok(p.since(n + accent.length).some(s => s.type === 'triangle' && s.from >= from + 8 * STEP - 1e-6), 'then the melody is back');
  }
});

test('the next slide or accent cuts the previous accent off', () => {
  const p = player(); p.Music.start(); p.Music.setEnergy(3); p.at(1);
  let n = p.sources.length; p.Music.impact(); const first = p.since(n); p.at(1.5);
  n = p.sources.length; p.Music.impact(); const second = p.since(n);
  assert.ok(first.every(s => s.to <= 1.6), 'the first accent is gone');
  p.Music.cut(); assert.ok(second.every(s => s.to <= 1.6), 'cut before it started: it never sounds');
  p.at(6); n = p.sources.length; p.Music.right(); const bells = p.since(n); p.at(9); const ends = bells.map(s => s.to); p.Music.cut();
  assert.deepEqual(bells.map(s => s.to), ends, 'a finished accent is left alone');
  assert.ok(sounding(p.sources, 1.59).length < 40);
});

test('swiping through every slide leaves one accent at a time', () => {
  const p = player(); p.Music.start(); p.Music.setEnergy(4); const accents = [];
  for (let i = 0; i < 30; i++) { p.at(1 + i * .2); const n = p.sources.length; p.Music.impact(); accents.push(p.since(n)); }
  for (let t = 1; t < 9; t += .01) assert.ok(accents.filter(a => sounding(a, t).length).length <= 1, `two accents at ${t.toFixed(2)}`);
});

test('steps missed while the page was busy are skipped, not played at once', () => {
  const p = player(); p.Music.start(); p.Music.setEnergy(4); p.at(2);
  const n = p.sources.length; p.stall(5); const after = p.since(n);
  assert.ok(after.length <= 24, `${after.length} sources after a stall`);
  p.at(12); const chords = p.chords().filter(c => c.from > 5.5);
  chords.forEach((c, i) => { if (i) assert.ok(near(c.from - chords[i - 1].from, 16 * STEP)); });
});

test('accents are made of notes that fit every chord of the loop', () => {
  for (const name of ['impact', 'right', 'wrong']) {
    const p = player(); p.Music.start(); p.Music.setEnergy(1); p.at(1); const n = p.sources.length; p.Music[name]();
    const notes = p.since(n).filter(s => s.type === 'sine' || s.type === 'triangle').filter((s, i) => name === 'wrong' || i % 3 === 0).map(s => s.note % 12);
    assert.ok(notes.length >= 2 && notes.every(x => [0, 2, 7].includes(x)), `${name}: ${notes}`);
  }
});

test('turning the sound on during a pause keeps the pause; a muted page makes no accents', () => {
  const p = player({ muted: true }); p.Music.suspend(); p.Music.toggle();
  assert.equal(p.ctx.state, 'suspended'); p.Music.resume(); assert.equal(p.ctx.state, 'running');
  p.at(1); p.Music.toggle(); const n = p.sources.length; p.Music.impact(); p.Music.right(); assert.equal(p.sources.length, n);
});
