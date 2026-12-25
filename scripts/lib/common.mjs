// Shared helpers for collectors: use-case categories, prompt/reply "receipts", aggregate shape.
// Everything here returns keys and numbers; visible text lives in locales/*.json.

export const GAP_CAP_MS = 10 * 60 * 1000; // idle gaps longer than this do not count as active time

// Use-case "genres", scored from the first prompts of each session or chat.
// [key, legacy English name (old JSON files), regex]. Slide labels: locales → usecase.<key>.
export const CATEGORIES = [
  ['build', 'Building apps & sites', /\b(build|app|website|site|landing page|component|frontend|front-end|react|next\.?js|ui|page|feature|implement|dashboard|game|prototype|mvp|extension)\b/g],
  ['bugs', 'Fixing bugs', /\b(bug|bugs|error|errors|fix|fixing|broken|crash|crashing|failing|fails|doesn'?t work|not working|issue|traceback|exception|stack trace|debug)\b/g],
  ['automation', 'Automation & agents', /\b(automate|automation|workflow|n8n|zapier|make\.com|agent|agents|cron|schedule|scheduled|webhook|integration|mcp|pipeline|bot|scrape|scraper)\b/g],
  ['writing', 'Writing & content', /\b(write|writing|rewrite|script|post|linkedin|email|copy|blog|article|caption|newsletter|youtube|outline|tweet|thread|hook|title|description|proposal)\b/g],
  ['data', 'Data & analysis', /\b(data|analy[sz]e|analysis|csv|spreadsheet|sheet|excel|chart|report|metrics|sql|database|numbers|stats|dashboard|forecast)\b/g],
  ['research', 'Research & learning', /\b(research|explain|what is|how does|how do|learn|compare|summari[sz]e|understand|teach|why does|find out)\b/g],
  ['design', 'Design & media', /\b(design|logo|thumbnail|image|images|video|animation|animate|color|font|style|brand|branding|figma|render|edit|photo|music)\b/g],
  ['devops', 'DevOps & setup', /\b(deploy|deployment|install|setup|set up|config|configure|server|docker|git|github|vercel|netlify|env|ssh|vps|aws|domain|dns|ci)\b/g],
  ['refactor', 'Refactoring & cleanup', /\b(refactor|clean ?up|organi[sz]e|rename|simplify|restructure|reorgani[sz]e|migrate|migration|tidy)\b/g],
  ['testing', 'Testing & review', /\b(test|tests|testing|review|audit|verify|check|qa|lint|coverage)\b/g],
];
export const OTHER_CATEGORY = 'other';
// Old JSON (before locales) stored English names; render.mjs maps them back to keys.
export const LEGACY_CATEGORY_KEYS = Object.fromEntries([...CATEGORIES.map(([k, n]) => [n, k]), ['Everything else', OTHER_CATEGORY]]);

export function categorize(text) {
  if (!text) return OTHER_CATEGORY;
  const t = text.toLowerCase();
  let cat = null, best = 0;
  for (const [key, , re] of CATEGORIES) { const m = t.match(re); if (m && m.length > best) { best = m.length; cat = key; } }
  return cat || OTHER_CATEGORY;
}

export const pad = n => (n < 10 ? '0' + n : '' + n);
export const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const inc = (o, k, n = 1) => { o[k] = (o[k] || 0) + n; };

// ---------- time ----------
// Active time is kept as stretches [first minute, last minute] of the year. → minutes covered by any of them:
// parallel work does not add up.
export function spanMinutes(spans) {
  let n = 0, end = -1;
  for (const [a, b] of [...spans].sort((x, y) => x[0] - y[0])) {
    if (b > end) { n += b - Math.max(a, end + 1) + 1; end = b; }
  }
  return n;
}

// ---------- what a person typed ----------
// Commands that manage the app itself, and shell lines ("!ls"), are not requests, whatever the agent.
const CONTROL = new Set(['about', 'add-dir', 'agents', 'approvals', 'auth', 'bashes', 'bug', 'chat', 'clear', 'compact', 'config',
  'context', 'copy', 'cost', 'diff', 'doctor', 'effort', 'exit', 'export', 'fast', 'feedback', 'help', 'hooks', 'ide', 'insights',
  'install-github-app', 'login', 'logout', 'mcp', 'memory', 'mention', 'model', 'new', 'output-style', 'permissions', 'plugin',
  'plugins', 'privacy-settings', 'quit', 'release-notes', 'remote-control', 'rename', 'resume', 'rewind', 'sandbox', 'settings',
  'skills', 'stats', 'status', 'statusline', 'tasks', 'terminal-setup', 'theme', 'todos', 'tools', 'undo', 'upgrade', 'usage', 'vim']);
// Built in as well, but they carry a task: requests, only not "your commands".
const TASK_COMMANDS = new Set(['btw', 'goal', 'init', 'loop']);
export const commandName = t => (String(t).trim().match(/^\/([A-Za-z][\w:.-]*)(?=\s|$)/) || [])[1] || null; // «/Users/…» is a path
export const isControl = t => /^\s*!(?![\s!?[])/.test(t) || CONTROL.has(commandName(t));
export const isBuiltin = name => CONTROL.has(name) || TASK_COMMANDS.has(name);
// "[Pasted text #1 +20 lines]" and "[Image #2]" are marks the app leaves, not words of the person.
export const PLACEHOLDER = /\[(?:Pasted text|Image)[^\]]*\]/g;

export function wordCount(s) {
  let n = 0, inWord = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ws = c === 32 || c === 10 || c === 9 || c === 13;
    if (!ws && !inWord) { n++; inWord = true; } else if (ws) inWord = false;
  }
  return n;
}

export function newAgg() {
  return {
    files: 0, bytes: 0, subagentFiles: 0,
    usage: {},                // YYYY-MM-DD -> model -> { msgs, input, output, cacheRead, cacheWrite, usd, unpriced }
    recorded: {},             // YYYY-MM-DD -> model -> { tokens: [low, high], usd: [low, high] }: days kept only as totals
    tools: {}, skills: {}, slash: {}, mcp: {}, agentTypes: {}, langs: {},
    hours: new Array(24).fill(0), weekdays: new Array(7).fill(0),
    days: {},                 // YYYY-MM-DD -> { prompts, sessions, stats? (taken from the agent's statistics) }
    sessions: [],
    prompts: 0, promptWords: 0, slashPrompts: 0,
    please: 0, thanks: 0, sorry: 0, swears: 0, pushback: 0, allCaps: 0, questions: 0, wow: 0,
    interrupts: 0, absolutelyRight: 0, greatQuestion: 0, claudeWords: 0, assistantTurns: 0,
    gitCommits: 0, gitPushes: 0, webSearches: 0, webFetches: 0, subagentsSpawned: 0, todoUpdates: 0,
    linesWritten: 0,
    entrypoints: {}, versions: {},
    firstPrompt: null, longestPrompt: null,
  };
}


// ---------- receipts: please / thanks / sorry / swears / pushback / wow, and the agent's catchphrases ----------
// One regex per receipt across languages: EN, RU, ES, DE, FR, PT (whole words, Unicode-aware) and ZH, JA (substrings,
// these scripts have no spaces between words). Matched against the lower-cased prompt.
function receipt(words, cjk = []) {
  const parts = [];
  if (words.length) parts.push(`(?<![\\p{L}\\p{N}_])(?:${words.join('|')})(?![\\p{L}\\p{N}_])`);
  if (cjk.length) parts.push(`(?:${cjk.join('|')})`);
  return new RegExp(parts.join('|'), 'u');
}
export const RECEIPTS = {
  please: receipt([
    'please', 'pls', 'plz',                                   // en
    'пожалуйста', 'пожалуйсто', 'плиз', 'пжлст', 'пжл', 'пж', // ru
    'por favor', 'porfa',                                     // es, pt
    'bitte',                                                  // de
    "s'il te pla[iî]t", "s'il vous pla[iî]t", 'stp', 'svp',   // fr
  ], ['请', '麻烦你', 'ください', 'お願い', 'おねがい']),
  thanks: receipt([
    'thank you', 'thanks', 'thx', 'ty', 'appreciate it',
    'спасибо', 'спс', 'пасиб\\p{L}*', 'благодарю', 'сенкс',
    'gracias', 'danke', 'vielen dank', 'merci', 'obrigad[oa]', 'valeu',
  ], ['谢谢', '多谢', '感谢', 'ありがとう', '有難う', 'サンキュー']),
  sorry: receipt([
    'sorry', 'my bad', 'apologies',
    'извини\\p{L}*', 'прости\\p{L}*', 'сорян', 'сорри', 'сори', 'виноват\\p{L}*',
    'perd[oó]n', 'lo siento', 'disculpa\\p{L}*', 'entschuldigung', 'tut mir leid',
    'd[ée]sol[ée]e?s?', 'pardon', 'desculp\\p{L}*',
  ], ['对不起', '抱歉', '不好意思', 'ごめん', 'すみません', '申し訳']),
  swears: receipt([
    'wtf', 'wth', 'ffs', 'fuck\\p{L}*', 'shit\\p{L}*', 'damn\\p{L}*', 'goddamn', 'ugh+', 'bruh',
    'бля\\p{L}*', 'хуй\\p{L}*', 'хуе\\p{L}*', 'нахуй', 'пизд\\p{L}*', 'ёб\\p{L}*', 'еба\\p{L}*', 'ебу\\p{L}*', 'сука', 'чёрт', 'черт', 'капец',
    'mierda', 'joder', 'carajo', 'hostia',
    'schei(?:ß|ss)e', 'verdammt', 'mist',
    'merde', 'putain', 'bordel',
    'porra', 'merda', 'caralho',
  ], ['他妈', '卧槽', '我靠', 'くそ', 'クソ', 'ちくしょう']),
  pushback: receipt([
    "that'?s wrong", "still (?:not|broken|doesn'?t|isn'?t)", 'not what i (?:asked|wanted)', "doesn'?t work", 'try again', 'you broke', 'nope',
    'не то', 'неправильно', 'всё ещё не', 'все еще не', 'до сих пор не', 'не работает', 'ты сломал\\p{L}*', 'опять сломал\\p{L}*', 'не так',
    'no funciona', 'sigue sin', 'est[aá] mal', 'no es lo que',
    'funktioniert nicht', 'immer noch nicht', 'das ist falsch',
    'ne marche pas', 'ne fonctionne pas', 'toujours pas', "c'est faux",
    'n[aã]o funciona', 'ainda n[aã]o', 'est[aá] errado',
  ], ['不对', '还是不行', '不是我要的', '違う', 'ちがう', '動かない']),
  wow: receipt([
    'wow', 'amazing', 'incredible', 'perfect', 'beautiful', 'love it', 'nailed it', 'awesome', 'insane',
    'вау', 'круто', 'идеально', 'отлично', 'шикарно', 'потрясающе', 'огонь', 'супер',
    'incre[ií]ble', 'perfecto', 'genial', 'guau',
    'perfekt', 'gro(?:ß|ss)artig', 'wahnsinn',
    'g[ée]nial', 'parfait', 'incroyable',
    'incr[ií]vel', 'perfeito', 'sensacional',
  ], ['太棒了', '完美', '厉害', 'すごい', 'すげー', '完璧', '最高']),
};
// The agent's catchphrases (matched against reply text).
export const CATCHPHRASES = {
  absolutelyRight: receipt([
    'absolutely right', 'абсолютно прав\\p{L}*', 'совершенно прав\\p{L}*',
    'tienes toda la raz[oó]n', 'du hast (?:v[öo]llig |absolut |vollkommen )?recht', '(?:tu as|vous avez) (?:tout [àa] fait |enti[èe]rement |parfaitement )?raison',
    '(?:voc[êe] )?tem toda (?:a )?raz[aã]o',
  ], ['你说得对', '您说得对', 'おっしゃる通り', 'その通りです']),
  greatQuestion: receipt([
    'great question', 'отличный вопрос', 'хороший вопрос', 'buena pregunta', 'excelente pregunta',
    'gute frage', 'tolle frage', 'bonne question', 'excellente question', 'boa pergunta', '[óo]tima pergunta',
  ], ['好问题', 'いい質問']),
};

// Counts one human prompt into the aggregate: words, the receipts, questions, and ALL CAPS.
// Returns the prompt's word count.
export function scorePrompt(A, prompt) {
  const words = wordCount(prompt);
  A.promptWords += words;
  const low = prompt.toLowerCase();
  for (const [k, re] of Object.entries(RECEIPTS)) if (re.test(low)) A[k] = (A[k] || 0) + 1;
  if (prompt.includes('?') || prompt.includes('？') || prompt.includes('؟')) A.questions++;
  const upper = (prompt.match(/\p{Lu}/gu) || []).length, lower = (prompt.match(/\p{Ll}/gu) || []).length;
  if (upper + lower >= 12 && upper / (upper + lower) > 0.75) A.allCaps++;
  return words;
}

// Counts one agent reply's text: words and the catchphrases.
export function scoreReply(A, text) {
  A.claudeWords += wordCount(text);
  const low = text.toLowerCase();
  if (CATCHPHRASES.absolutelyRight.test(low)) A.absolutelyRight++;
  if (CATCHPHRASES.greatQuestion.test(low)) A.greatQuestion++;
}
