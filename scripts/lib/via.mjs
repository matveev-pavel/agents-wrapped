// "Via": which launcher (bb, T3 Code, Orca, Conductor, Vibe Kanban, ...) started an agent session, or 'direct'.
// Launchers (scripts/launchers/*.mjs) report the agent session ids and working-folder prefixes they own;
// collectors (scripts/collectors/*.mjs) ask Via to label each session, and Split keeps one Builder per label,
// so every session is counted exactly once and the carousel can show "where you worked with agents".
import path from 'node:path';
import { Builder } from './agg.mjs';

const norm = p => (p ? path.resolve(String(p)) : null);
// Entries of a run started by a script or another program rather than a person (CONTRACT.md, "entry").
const SCRIPTED = new Set(['exec', 'sdk', 'automation', 'scheduled']);
const inside = (p, root) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

export class Via {
  // loaded: [{ id, label, data }] where data is a launcher's load() result
  constructor(loaded = []) {
    this.launchers = loaded.filter(l => l.data);
    this.byId = new Map();     // agent session id → { via, child, ref }
    this.prefixes = [];        // [{ root, via }] longest first
    this.extraHomes = {};      // agentId → [dirs]
    this.service = {};         // launcherId → [RegExp] texts the launcher itself injects as "user" messages
    for (const { id, data } of this.launchers) {
      this.service[id] = (data.servicePrompts || []).map(r => r instanceof RegExp ? r : new RegExp(String(r)));
      for (const [sid, ref] of data.sessions || []) if (!this.byId.has(sid)) this.byId.set(sid, { via: id, child: !!ref?.child, ref });
      for (const root of data.cwdPrefixes || []) if (root) this.prefixes.push({ root: norm(root), via: id, child: !!data.prefixSessionsAreChild });
      for (const [agent, dirs] of Object.entries(data.agentHomes || {})) (this.extraHomes[agent] ||= []).push(...dirs);
    }
    this.prefixes.sort((a, b) => b.root.length - a.root.length);
  }

  // → { via: 'direct' | launcherId, child: bool }. child = the launcher says an agent (not a human) started
  // this session (sub-thread); its tokens and tools count, its prompts and hours do not.
  classify({ sessionId, cwd, parentSessionId } = {}) {
    const hit = (sessionId && this.byId.get(String(sessionId))) || null;
    if (hit) return { via: hit.via, child: hit.child };
    // A sub-session inherits its parent's label; whether it is a subagent is the collector's call (isSub).
    if (parentSessionId) { const p = this.byId.get(String(parentSessionId)); if (p) return { via: p.via, child: false }; }
    const c = norm(cwd);
    // A session found only by its folder: some launchers (bb) never let a human start one there by hand,
    // so it is an agent's own run (a review, a title, an automation) — tokens count, prompts and hours don't.
    if (c) for (const { root, via, child } of this.prefixes) if (inside(c, root)) return { via, child };
    return { via: 'direct', child: false };
  }

  // Extra data roots where launchers make this agent write its logs (e.g. per-account homes).
  homes(agentId) { return [...new Set(this.extraHomes[agentId] || [])]; }

  // True if a "user" message in a session started by this launcher was written by the launcher, not a human.
  isService(via, text) { const rs = this.service[via]; return !!rs?.length && rs.some(r => r.test(String(text || '').trimStart())); }

  labels() { return Object.fromEntries(this.launchers.map(l => [l.id, l.label])); }
}

// One Builder per via label for a collector.
//   const split = new Split(ctx);                  // ctx from wrapped.mjs: { year, via, ... }
//   const s = split.session({ id, cwd, parentId, isSub, entry, project, via? });
//   ... s.prompt(...), s.reply(...), s.usage(...), s.tool(...), s.end()
//   return { parts: split.result(), coverage, notes };
export class Split {
  constructor(ctx) {
    this.year = ctx.year; this.via = ctx.via || new Via();
    this.builders = new Map(); this.viaOf = new Map();
  }
  builder(v) { let b = this.builders.get(v); if (!b) { b = new Builder(this.year); this.builders.set(v, b); } return b; }
  // Label without opening a session (e.g. to decide early whether to parse a file). child = not started by a person:
  // an agent's sub-thread, or a script's run outside any launcher.
  classify(meta) {
    const r = meta.via ? { via: meta.via, child: !!meta.child }
      : meta.parentId && this.viaOf.has(String(meta.parentId)) ? { via: this.viaOf.get(String(meta.parentId)), child: false }
        : this.via.classify({ sessionId: meta.id, cwd: meta.cwd, parentSessionId: meta.parentId });
    return r.via === 'direct' && SCRIPTED.has(meta.entry) ? { via: r.via, child: true } : r;
  }
  session(meta) {
    const { via, child } = this.classify(meta);
    if (meta.id != null) this.viaOf.set(String(meta.id), via);
    const s = this.builder(via).session({ ...meta, isSub: !!meta.isSub || child, entry: meta.entry || (via === 'direct' ? null : via) });
    if (via !== 'direct' && this.via.service?.[via]?.length) {
      const prompt = s.prompt.bind(s);
      s.prompt = (ts, text, o) => { if (this.via.isService(via, text)) { s.A.agentMessages = (s.A.agentMessages || 0) + 1; s.event(ts, null); return; } return prompt(ts, text, o); };
    }
    return s;
  }
  // { [via]: { A, minuteMap, extra } } for labels that saw any activity
  result() {
    const out = {};
    for (const [v, b] of this.builders) {
      const r = b.result();
      const A = r.A;
      if (A.prompts || A.assistantTurns || A.sessions.length || Object.keys(A.usage).length) out[v] = r;
    }
    return out;
  }
}
