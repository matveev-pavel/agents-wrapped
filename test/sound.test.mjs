// The soundtrack against a fake AudioContext: which part of the song is heard, when it changes, and what the slides do with it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { renderHtml } from '../scripts/lib/render.mjs';
import { runPage } from './page.mjs';

const read = f => JSON.parse(fs.readFileSync(new URL(f, import.meta.url), 'utf8'));
const SAMPLE = read('./sample/wrapped-sample.json'), SONG = read('../assets/soundtrack.json');
const HTML = renderHtml(SAMPLE, { locale: 'en' }).html;
const BEAT = 60 / SONG.bpm, BAR = 4 * BEAT, bar = n => SONG.lead + n * BAR, CHORUS = bar(SONG.bars.chorus);
const near = (a, b, d = 1e-6) => Math.abs(a - b) < d;
const onGrid = (x, unit) => near(Math.round(x / unit) * unit, x, 1e-4);

// A context that remembers its sources, the volume curves and what is connected to what. `delay`: silence a decoder adds.
function fakeAudio({ delay = 0, broken = false } = {}) {
  const sources = [], ctx = { currentTime: 0, state: 'running', destination: {} };
  const param = base => { let events = []; const add = (k, v, t) => { assert.ok(t >= ctx.currentTime - 1e-6, 'nothing is scheduled in the past'); events.push({ k, v, t }); };
    return { get value() { return this.at(ctx.currentTime); }, set value(v) { base = v; }, setValueAtTime: (v, t) => add('set', v, t), linearRampToValueAtTime: (v, t) => add('ramp', v, t),
      cancelScheduledValues(t) { const now = this.at(t), kept = events.filter(e => e.t < t); events = [...kept, { k: 'ramp', v: now, t }, { k: 'set', v: kept.length ? kept.at(-1).v : base, t }]; },
      at(t) { let v = base, from = 0; for (const e of [...events].sort((a, b) => a.t - b.t)) { if (e.t <= t) { v = e.v; from = e.t; } else { if (e.k === 'ramp') v += (e.v - v) * (t - from) / (e.t - from); break; } } return v; } }; };
  Object.assign(ctx, {
    createGain() { const g = { gain: param(1), off: Infinity, connect() {}, disconnect() { g.off = ctx.currentTime; } }; return g; },
    createBufferSource() { const s = { until: Infinity, connect(g) { s.out = g; }, start(t, offset) { assert.ok(t >= ctx.currentTime && offset >= 0); s.from = t; s.offset = offset; }, stop(t = ctx.currentTime) { if (ctx.currentTime < s.until) s.until = t; } }; sources.push(s); return s; },
    suspend() { ctx.state = 'suspended'; }, resume() { ctx.state = 'running'; } });
  class Offline { decodeAudioData(bytes) { assert.ok(bytes.byteLength > 0); if (broken) return Promise.reject(new Error('no codec'));
    const x = new Float32Array(44100); x.fill(.5, Math.round((SONG.firstSound + delay) * 44100)); return Promise.resolve({ sampleRate: 44100, getChannelData: () => x }); } }
  // what is heard at t: the place in the song (seconds, without the decoder's delay) and how loud
  const heard = t => sources.filter(s => s.from <= t && s.until > t && s.out.off > t && s.out.gain.at(t) > 1e-3).map(s => {
    let x = s.offset + t - s.from; if (x >= s.loopEnd) x = s.loopStart + (x - s.loopStart) % (s.loopEnd - s.loopStart); return { x: x - delay, v: s.out.gain.at(t) }; });
  return { ctx, sources, heard, AudioContext: function () { return ctx; }, OfflineAudioContext: Offline };
}
const tick = () => new Promise(r => setImmediate(r));
// The page with the song on its fake clock; run(seconds) shows frames like a browser does.
async function story(opts = {}, search = '') {
  const audio = fakeAudio(opts), page = runPage(opts.html || HTML, search, { ...audio, song: { ...SONG, mp3: 'AAAA' } }); await tick();
  let clock = 0;
  const s = { audio, page, key: k => page.on.keydown({ key: k, preventDefault() {}, target: null }), now: () => audio.ctx.currentTime, id: () => page.ids[page.idx],
    run(sec) { for (let i = Math.round(sec * 100); i > 0; i--) { clock += .01; if (audio.ctx.state === 'running') audio.ctx.currentTime += .01; page.frame(clock * 1000); } }, // on pause the sound's clock stands still
    place: (t = audio.ctx.currentTime) => { const h = audio.heard(t); assert.equal(h.length, 1, `one part at ${t.toFixed(2)}: ${h.length}`); return h[0].x; },
    go: id => page.go(page.ids.indexOf(id)) };
  return s;
}
const begun = async (opts, search) => { const s = await story(opts, search); s.page.el('startBtn').onclick({ stopPropagation() {} }); await tick(); s.run(.1); return s; };
// the moments when the song goes on from another place
const cuts = (s, from, to) => { const out = []; let x = s.place(from); for (let t = from + .01; t < to; t += .01) { const h = s.audio.heard(t); if (h.length !== 1) continue; const y = h[0].x, d = y - x - .01; if (Math.abs(d) > .03) out.push(t); x = y; } return out; };

test('the soundtrack file: a license, a source and parts on whole bars', () => {
  assert.match(SONG.source, /^https:\/\/pixabay\.com\/music\//); assert.match(SONG.license, /Pixabay Content License.*not covered by the MIT license/);
  const { groove, break: quiet, chorus, end } = SONG.bars; assert.ok(0 < groove && groove < quiet && quiet < chorus && chorus < end && [groove, quiet, chorus, end].every(Number.isInteger));
  assert.ok(SONG.quiz.from > bar(end)); const mp3 = Buffer.from(SONG.mp3, 'base64');
  assert.ok(mp3.length > 9e5 && mp3.length < 1.3e6); assert.ok(mp3.subarray(0, 3).toString() === 'ID3' || mp3[0] === 0xff, 'an mp3');
  assert.ok(mp3.length * 8 / 96000 >= SONG.quiz.from + SONG.quiz.bars * BAR, 'long enough for every part');
});

test('the page carries the song after the script, once, and the license with it', () => {
  assert.equal(HTML.split('id="wrapped-song"').length, 2); assert.ok(HTML.indexOf('id="wrapped-song"') > HTML.lastIndexOf('"use strict"'));
  assert.ok(HTML.includes(SONG.mp3) && HTML.includes('Pixabay Content License')); assert.ok(!HTML.includes('__WRAPPED_'));
});

test('the song starts with the first slide, from its beginning, at full volume and only once', async () => {
  const s = await begun(); assert.equal(s.id(), 'first');
  assert.ok(near(s.place(), bar(0) + .05, .02)); s.run(1); assert.equal(s.audio.sources.length, 1);
  s.key('m'); s.key('m'); await tick(); s.run(1); assert.equal(s.audio.sources.length, 1);
});

test('a decoder that adds silence in front does not shift the parts', async () => {
  const places = async delay => { const s = await begun({ delay }), out = []; s.run(1); out.push(s.place()); s.go('quiz'); s.run(3); out.push(s.place()); s.go('hours'); s.run(3); out.push(s.place()); return out; };
  const plain = await places(0); for (const delay of [.025, .05]) (await places(delay)).forEach((x, i) => assert.ok(near(x, plain[i], .001), `delay ${delay}: ${x} instead of ${plain[i]}`));
});

test('slides that turn by themselves turn on a bar', async () => {
  const s = await begun(); const turns = []; let id = s.id();
  while (s.id() !== 'quiz') { s.run(.01); if (s.id() !== id) { turns.push([id, s.place()]); id = s.id(); } }
  s.page.go(s.page.ids.indexOf('crew')); id = 'crew'; s.run(1);
  while (s.now() < 120) { s.run(.01); if (s.id() !== id) { turns.push([id, s.place()]); id = s.id(); } }
  assert.ok(turns.length > 10);
  for (const [name, x] of turns) assert.ok(near(((x - SONG.lead) / BAR + .5) % 1, .5, .02), `${name} ended ${((x - SONG.lead) / BAR).toFixed(2)} bars into the song`);
});

test('a slide is never more than half a bar longer or shorter than planned', async () => {
  const s = await begun(); s.go('crew'); const from = s.now(); while (s.id() === 'crew') s.run(.01);
  assert.ok(Math.abs(s.now() - from - 9.5) <= BAR / 2 + .03, `${s.now() - from}`);
});

test('the quiz waits in its quiet loop; the answer builds up to the chorus on the next slide', async () => {
  const s = await begun(); s.go('quiz'); s.run(1);
  for (let i = 0; i < 40; i++) { s.run(.7); const x = s.place(); assert.ok(x >= SONG.quiz.from && x < SONG.quiz.from + 4 * BAR); }
  s.page.act('answer'); const t = s.now(); s.run(2.3); s.go('hours'); const shown = s.now(); s.run(3);
  const land = [...Array(520)].map((_, i) => t + i * .01).find(x => { const h = s.audio.heard(x); return h.length === 1 && h[0].x >= CHORUS && h[0].x < CHORUS + .5; });
  assert.ok(land - shown > 1.2 && land - shown < 2.5, `the chorus comes ${(land - shown).toFixed(2)} s after the slide`);
  assert.equal(cuts(s, t + .7, s.now()).length, 0, 'nothing is cut on the way');
});

test('a big number brings the chorus in one to two and a half seconds, on a beat, wherever the song is', async () => {
  for (const id of ['hours', 'launcher-t3code', 'model', 'value', 'persona']) for (const wait of [.3, 7.13, 19.4, 33.33, 48.9, 61.7]) {
    const s = await begun(); s.go('crew'); const until = s.now() + wait; while (s.now() < until) { s.run(.05); s.go('tools'); }
    const t = s.now(); s.go(id); s.run(4); const land = [...Array(400)].map((_, i) => t + i * .01).find(x => { const h = s.audio.heard(x); return h.length === 1 && h[0].x >= CHORUS && h[0].x < CHORUS + .1; });
    const early = s.audio.heard(t)[0]?.x; if (early > CHORUS && early < CHORUS + .5) continue;
    assert.ok(land && land - t > .4 && land - t <= 2.45, `${id} after ${wait} s: ${land && (land - t).toFixed(2)}`);
  }
});

test('the song only moves from beat to beat, with one short crossfade, and never plays twice', async () => {
  const s = await begun(); let seed = 5; const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647, ids = s.page.ids.filter(x => x !== 'cover');
  let paused = false; const flip = () => { s.key('p'); paused = !paused; };
  for (let i = 0; i < 160; i++) { if (rnd() < .2) s.page.act('answer'); else s.go(ids[Math.floor(rnd() * ids.length)]); if (rnd() < .3) flip(); if (rnd() < .1) s.key('m'); s.run(rnd() < .5 ? rnd() * .1 : rnd() * 3); }
  if (paused) flip(); s.run(1);
  const end = s.now(); let old = null;
  for (let t = .2; t < end; t += .003) {
    const h = s.audio.heard(t); assert.ok(h.length >= 1, `silence at ${t.toFixed(3)}`); assert.ok(h.length === 1 || h.length === 2 && h.reduce((a, x) => a + x.v, 0) < 1.05, `two parts at ${t.toFixed(3)}`);
    if (h.length === 1) { const x = h[0].x, grid = x > bar(SONG.bars.end) + .1 ? SONG.quiz.from : SONG.lead, phase = ((x - grid) / BEAT % 1 + 1) % 1; if (old != null) { const d = Math.abs(((phase - old.phase - (t - old.t) / BEAT) % 1 + 1.5) % 1 - .5); assert.ok(d < .02, `off the beat at ${t.toFixed(3)}`); } old = { t, phase }; }
  }
});

test('the slide after an answer turns on a bar, one bar before the chorus', async () => {
  for (const wait of [1, 1.3, 1.77, 2.6]) {
    const s = await begun(); s.go('quiz'); s.run(wait); s.page.act('answer'); s.page.answered(); const t = s.now(); while (s.id() === 'quiz') s.run(.01);
    assert.ok(s.now() - t > 1.3 && s.now() - t < 3.5, `${s.now() - t}`); assert.ok(near(s.place(), CHORUS - BAR, .03), `${(s.place() - SONG.lead) / BAR}`);
    s.run(1); assert.equal(cuts(s, s.now() - .9, s.now()).length, 0, 'the big number leaves the build alone');
  }
});

test('sound turned on after an answer: the build is heard to its end and the slide still turns a bar before the chorus', async () => {
  for (const wait of [.2, 1, 2]) {
    const s = await begun({}, '?mute=1'); s.go('quiz'); s.run(1); s.page.act('answer'); s.page.answered(); s.run(wait); s.key('m'); await tick(); s.run(.7); const from = s.now(); while (s.id() === 'quiz') s.run(.01);
    assert.ok(near(s.place(), CHORUS - BAR, .03), `${(s.place() - SONG.lead) / BAR}`); s.run(1); assert.equal(cuts(s, from, s.now()).length, 0);
  }
});

test('coming back to the tab many times does not take a slide off the bar', async () => {
  const s = await begun(); s.go('crew');
  for (let i = 0; i < 10; i++) { s.run(.4); s.page.document.hidden = true; s.page.on.visibilitychange(); s.page.document.hidden = false; s.page.on.visibilitychange(); s.audio.ctx.currentTime += .014; }
  while (s.id() === 'crew') s.run(.01); assert.ok(near(((s.place() - SONG.lead) / BAR + .5) % 1, .5, .015), `${(s.place() - SONG.lead) / BAR}`);
});

test('pausing many times does not take a slide off the bar', async () => {
  const s = await begun(); s.go('crew');
  for (let i = 0; i < 12; i++) { s.run(.4); s.audio.ctx.currentTime += .012; s.key('p'); s.run(.3); s.key('p'); s.audio.ctx.currentTime += .003; }
  while (s.id() === 'crew') s.run(.01); assert.ok(near(((s.place() - SONG.lead) / BAR + .5) % 1, .5, .015), `${(s.place() - SONG.lead) / BAR}`);
});

test('muted before the song has been decoded: no song and no change to the slide until the sound is on', async () => {
  const s = await story(); s.page.el('startBtn').onclick({ stopPropagation() {} }); s.key('m'); await tick(); s.run(7.9); assert.equal(s.id(), 'first'); s.run(.2); assert.equal(s.id(), 'days');
  assert.equal(s.audio.sources.length, 0); s.key('m'); await tick(); s.run(1); assert.equal(s.audio.heard(s.now()).length, 1);
});

test('a private page has no first prompt: the song still begins, and begins again, with its first slide', async () => {
  const s = await begun({ html: renderHtml({ ...SAMPLE, private: true }, { locale: 'en' }).html }); assert.equal(s.id(), 'days'); assert.ok(s.place() < bar(1));
  s.run(4); s.go('summary'); s.run(20); s.page.go(1); s.run(1); assert.ok(s.place() < bar(1), `${(s.place() - SONG.lead) / BAR}`);
  const m = await begun({ html: renderHtml({ ...SAMPLE, private: true }, { locale: 'en' }).html }, '?mute=1'); m.go('summary'); m.key('m'); await tick(); m.run(6); m.page.go(1); m.run(1); assert.ok(m.place() < bar(1), 'also when the sound came on at the end');
});

test('muting and unmuting leave the length of a slide alone', async () => {
  const plain = await begun(); while (plain.id() === 'first') plain.run(.01); const end = plain.now();
  for (const [off, on] of [[1, 2], [end - .3, end - .2], [end - .2, end + 9], [end - .1, end - .05]]) {
    const s = await begun(); s.run(off - s.now()); s.key('m'); await tick(); while (s.id() === 'first' && s.now() < on - 1e-6) s.run(.01); if (s.id() === 'first') { s.key('m'); await tick(); } while (s.id() === 'first') s.run(.01);
    assert.ok(near(s.now(), end, .015), `muted ${off.toFixed(2)}-${on.toFixed(2)}: ${s.now().toFixed(2)} instead of ${end.toFixed(2)}`);
  }
});

test('a change taken back while the song is still fading in: it goes on fading in', async () => {
  for (const pause of [.042, .045, .049]) {
    const s = await story(); s.page.el('startBtn').onclick({ stopPropagation() {} }); await tick(); s.audio.ctx.currentTime = pause; s.key('p'); s.go('hours'); s.go('crew'); s.key('p'); s.run(1);
    const h = s.audio.heard(s.now()); assert.equal(h.length, 1, `paused at ${pause}`); assert.ok(near(h[0].v, 1));
  }
});

test('a change planned for a slide that is already gone does not come', async () => {
  for (const paused of [true, false]) { const s = await begun(); s.run(18); s.go('crew'); s.run(1); const x = s.place(), t = s.now(); if (paused) s.key('p'); s.go('hours'); s.go('crew'); if (paused) s.key('p'); s.run(3);
    assert.ok(near(s.place(), x + s.now() - t, .02), 'the song just goes on'); assert.equal(s.audio.heard(s.now()).length, 1); }
});

test('sound turned on in the middle of a slide: the slide still ends on a bar; on the cover nothing plays yet', async () => {
  for (const wait of [3, 5.5, 7]) { const s = await begun({}, '?mute=1'); s.run(wait); s.key('m'); await tick(); s.run(.1); while (s.id() === 'first') s.run(.01);
    assert.ok(near(((s.place() - SONG.lead) / BAR + .5) % 1, .5, .02), `after ${wait} s: ${(s.place() - SONG.lead) / BAR}`); }
  const s = await story({}, '?mute=1'); s.key('m'); await tick(); s.run(5); assert.equal(s.audio.sources.length, 0, 'the cover is silent');
  s.page.el('startBtn').onclick({ stopPropagation() {} }); await tick(); s.run(.1); assert.ok(near(s.place(), bar(0) + .05, .02), 'and the song starts with the story');
});

test('leaving the quiz without an answer brings the groove back; the first slide starts the song again', async () => {
  const s = await begun(); s.go('quiz'); s.run(3); s.go('days'); s.run(1.5); assert.ok(s.place() >= bar(SONG.bars.groove) && s.place() < bar(SONG.bars.groove) + 2);
  s.run(6); s.go('first'); s.run(1); assert.ok(s.place() < bar(1));
});

test('muting, pausing and a hidden tab do not move the song', async () => {
  const s = await begun(); s.run(3); const n = s.audio.sources.length, x = s.place();
  s.key('p'); assert.equal(s.audio.ctx.state, 'suspended'); s.run(20); s.key('p'); assert.equal(s.audio.ctx.state, 'running'); assert.ok(near(s.place(), x));
  s.key('m'); s.run(2); s.key('m'); s.run(1); assert.equal(s.audio.sources.length, n); assert.ok(near(s.place(), x + 3, .02));
});

test('changes made on pause: only the last one counts when the story goes on', async () => {
  const s = await begun(); s.run(4); s.key('p'); s.go('quiz'); s.go('hours'); s.go('quiz'); s.go('crew'); s.key('p'); s.run(3);
  assert.ok(s.place() < bar(SONG.bars.end)); assert.ok(s.audio.sources.filter(x => x.until > s.now() && x.out.off > s.now() && x.out.gain.at(s.now()) > 0).length === 1);
});

test('?mute=1: no sound until it is turned on, then the song joins the slide that is shown', async () => {
  const s = await begun({}, '?mute=1'); s.go('quiz'); s.run(2); assert.equal(s.audio.sources.length, 0);
  s.key('m'); await tick(); const from = s.now(); s.run(2); for (let t = from + .06; t < s.now(); t += .01) assert.ok(s.place(t) >= SONG.quiz.from - .02, 'the quiet loop from the first note');
  const b = await begun({}, '?mute=1'); b.go('hours'); b.run(1); b.key('m'); await tick(); b.run(2); assert.ok(near(b.place(), CHORUS + 1.95, .02), 'a big number: the chorus at once');
  const c = await begun({}, '?mute=1'); c.go('days'); c.run(1); c.key('m'); await tick(); c.run(1); assert.ok(near(c.place(), bar(SONG.bars.groove) + .95, .02), 'any other slide: the groove');
});

test('turning the sound on during a pause keeps the pause', async () => {
  const s = await begun({}, '?mute=1'); s.key('p'); s.key('m'); await tick(); assert.equal(s.audio.ctx.state, 'suspended'); s.key('p'); assert.equal(s.audio.ctx.state, 'running');
});

test('a browser that cannot decode the song, or has no Web Audio, still tells the story', async () => {
  const s = await begun({ broken: true }); assert.equal(s.audio.sources.length, 0); s.run(8.2); assert.equal(s.id(), 'days', 'slides keep their planned length');
  const page = runPage(HTML, '', { song: { ...SONG, mp3: 'AAAA' } }); page.go(3); page.on.keydown({ key: 'm', preventDefault() {}, target: null }); await tick(); assert.equal(page.idx, 3);
});

const held = async () => { const s = await begun(); s.go('crew'); return s; };
test('the button, a held finger and a hidden tab each stop the sound; it goes on when none of them does', async () => {
  const s = await held(), { page, key } = s, ctx = s.audio.ctx, stage = page.el('stage');
  let mark = false; stage.classList.toggle = (name, on) => { if (name === 'paused') mark = on; };
  const hide = v => { page.document.hidden = v; page.on.visibilitychange(); }, finger = pointerId => ({ pointerId, isPrimary: true, target: { closest: () => null }, clientX: 90 });
  assert.equal(ctx.state, 'running');
  page.timers.length = 0; stage.on.pointerdown(finger(1)); page.timers.at(-1)(); assert.equal(ctx.state, 'suspended');
  key('p'); key('p'); assert.equal(ctx.state, 'suspended', 'still held'); assert.equal(mark, true, 'and the page says so');
  hide(true); hide(false); assert.equal(ctx.state, 'suspended', 'still held');
  const at = page.idx; stage.on.pointerdown(finger(2)); stage.on.pointerup(finger(2)); assert.equal(ctx.state, 'suspended', 'a second finger or the mouse changes nothing');
  stage.on.pointerup(finger(1)); assert.equal(ctx.state, 'running'); assert.equal(mark, false); assert.equal(page.idx, at, 'a hold does not turn the slide');
  stage.on.pointerdown(finger(3)); stage.on.pointerup(finger(3)); assert.equal(page.idx, at + 1, 'a tap does');
  key('p'); hide(true); hide(false); assert.equal(ctx.state, 'suspended', 'still paused'); key('p'); assert.equal(ctx.state, 'running');
  hide(true); key('p'); key('p'); assert.equal(ctx.state, 'suspended', 'still hidden');
});

test('time in a hidden tab does not count: the slide goes on where it was', () => {
  const page = runPage(HTML); page.go(page.ids.indexOf('crew')); const at = page.idx, key = k => page.on.keydown({ key: k, preventDefault() {}, target: null });
  let now = 0; const run = ms => { for (const end = now + ms; now < end;) page.frame(now += 16); };
  const away = ms => { page.document.hidden = true; page.on.visibilitychange(); now += ms; page.document.hidden = false; page.on.visibilitychange(); };
  run(1000); away(60000); page.frame(now); run(5000); assert.equal(page.idx, at, 'back after a minute');
  key('p'); run(60000); key('p'); run(1000); assert.equal(page.idx, at, 'a pause does not count either');
  run(2300); away(60000); page.frame(now); assert.equal(page.idx, at, 'the first frame back adds nothing');
  run(400); assert.equal(page.idx, at + 1);
});
