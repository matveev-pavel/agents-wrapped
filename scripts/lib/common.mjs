// Shared helpers for collectors: use-case categories, prompt/reply "receipts", aggregate shape.
// Everything here returns keys and numbers; visible text lives in locales/*.json.

export const GAP_CAP_MS = 10 * 60 * 1000; // idle gaps longer than this do not count as active time

// One regex per list of words or phrases, across languages: whole words, Unicode-aware (\b does not work with
// Cyrillic); `cjk` entries match as substrings, these scripts have no spaces between words.
function wordList(words, cjk = [], flags = 'u') {
  const parts = [];
  if (words.length) parts.push(`(?<![\\p{L}\\p{N}_])(?:${words.join('|')})(?![\\p{L}\\p{N}_])`);
  if (cjk.length) parts.push(`(?:${cjk.join('|')})`);
  return new RegExp(parts.join('|'), flags);
}

// Use-case "genres", scored from the first prompts of each session or chat: the genre with the most words wins.
// A word belongs to a list only when it points to that topic by itself; English and Russian (Russian words as stems).
// Slide labels: locales → usecase.<key>.
const genre = words => wordList(words, [], 'gu');
export const CATEGORIES = [
  ['build', genre([
    'apps?', 'web ?sites?', 'sites?', 'landing(?: pages?)?', 'components?', 'front-?end', 'back-?end', 'react', 'next\\.?js', 'ui',
    'features?', 'implement(?:ation)?', 'dashboards?', 'prototypes?', 'mvp', 'games?', 'browser extension',
    'сайт\\p{L}*', 'приложени\\p{L}*', 'лендинг\\p{L}*', 'фронт(?:енд\\p{L}*|а|у|е|ом)?', 'б[эе]кенд\\p{L}*', 'в[её]рстк\\p{L}*', 'сверста\\p{L}*',
    'фич(?:а|у|и|е|ей|ам|ами)?', 'дашборд\\p{L}*', 'прототип\\p{L}*', 'интерфейс\\p{L}*', 'компонент\\p{L}*', 'кнопк\\p{L}*', 'кнопок',
    'реализ(?:уй|уем|овать|овал|ация|ацию|ации)\\p{L}*', 'страниц\\p{L}*', 'виджет\\p{L}*',
  ])],
  ['bugs', genre([
    'bugs?', 'bug ?fix(?:es)?', 'errors?', 'fix(?:es|ed|ing)?', 'broken', 'crash(?:es|ed|ing)?', 'fail(?:s|ed|ing)', "doesn'?t work", 'not working',
    'traceback', 'exception', 'stack trace', 'debug(?:ging)?',
    'баг(?:а|у|ом|е|и|ов|ам|ами|ах)?', 'багфикс\\p{L}*', 'ошибк\\p{L}*', 'ошибок', 'фикс(?:ы|ить|им)?', 'пофикс\\p{L}*', 'не работа\\p{L}*',
    'сломал\\p{L}*', 'сломан\\p{L}*', 'падает', 'упал\\p{L}*', 'краш\\p{L}*', 'исправ(?:ь|ить|им|ляй)\\p{L}*', 'почин\\p{L}*', 'дебаг\\p{L}*',
  ])],
  ['automation', genre([
    'automat(?:e|ed|ion|ing)', 'workflows?', 'n8n', 'zapier', 'make\\.com', 'agents?', 'sub-?agents?', 'skills?', 'cron', 'scheduled', 'webhooks?',
    'integrations?', 'mcp', 'pipelines?', 'bots?', 'scrap(?:e|er|ing)',
    'автоматиз\\p{L}*', 'агент(?:а|у|ом|е|ы|ов|ам|ами|ах|ск\\p{L}*)?', 'с[ау]багент\\p{L}*', 'субагент\\p{L}*', 'скилл?(?:а|у|ом|е|ы|ов|ам|ами|ах)?',
    'крон(?:а|у|ом|е|ы)?', 'вебхук\\p{L}*', 'интеграц\\p{L}*', 'бот(?:а|у|ом|е|ы|ов|ам|ами)?', 'парс(?:ер|инг|ить)\\p{L}*', 'спарс\\p{L}*',
    'пайплайн\\p{L}*', 'воркфлоу', 'рутин\\p{L}*', 'хук(?:и|а|ов|ам)?',
  ])],
  ['writing', genre([
    'writing', 'blog(?: post)?', 'article', 'linkedin', 'e-?mails?', 'caption', 'newsletter', 'youtube', 'tweet', 'proposal', 'copywriting',
    'текст(?:а|у|ом|е|ы|ов|ам|ами|ах)?', 'пост(?:а|у|ом|ы|ов|ам|ами)?', 'стать(?:я|и|ю|е|ей|ям|ями|ях)', 'статей',
    'письм(?:о|а|у|ом|е|ам|ами)', 'писем', 'рассылк\\p{L}*', 'копирайт\\p{L}*', 'ютуб\\p{L}*', 'записк\\p{L}*', 'резюме',
  ])],
  ['data', genre([
    'analytics', 'analysis', 'dataset', 'csv', 'spreadsheets?', 'excel', 'charts?', 'metrics', 'sql', 'database', 'statistics', 'forecast',
    'аналитик\\p{L}*', 'метрик\\p{L}*', 'статистик\\p{L}*', 'таблиц\\p{L}*', 'эксел\\p{L}*', 'датасет\\p{L}*', 'диаграмм\\p{L}*',
    'баз(?:а|у|ы|е|ой) данных', 'бд', 'выгрузк\\p{L}*', 'выгрузи\\p{L}*',
  ])],
  ['research', genre([
    'research', 'explain', 'what is', 'how (?:do|does)', 'why does', 'learn', 'teach me', 'compare', 'summari[sz]e', 'understand', 'find out',
    'исследов\\p{L}*', 'исследуй\\p{L}*', 'поисследуй\\p{L}*', 'рес[её]рч\\p{L}*', 'объясни\\p{L}*', 'расскажи', 'изучи\\p{L}*', 'сравни\\p{L}*',
    'как работает', 'что такое', 'саммари', 'суммариз\\p{L}*',
  ])],
  ['design', genre([
    'design', 'logo', 'thumbnail', 'images?', 'video', 'animat(?:e|ion|ed)', 'colou?rs?', 'fonts?', 'brand(?:ing)?', 'figma', 'photos?', 'music',
    'дизайн\\p{L}*', 'логотип\\p{L}*', 'картинк\\p{L}*', 'картинок', 'изображени\\p{L}*', 'иллюстрац\\p{L}*', 'видео(?:ролик\\p{L}*)?', 'ролик\\p{L}*',
    'анимац\\p{L}*', 'шрифт\\p{L}*', 'цвет(?:а|у|ом|ов|ам|ами)?', 'макет\\p{L}*', 'фигм\\p{L}*', 'баннер\\p{L}*', 'обложк\\p{L}*',
    'презентац\\p{L}*', 'слайд\\p{L}*', 'фото(?:графи\\p{L}*)?', 'музык\\p{L}*', 'иконк\\p{L}*',
  ])],
  ['devops', genre([
    'deploy(?:ment|ed|ing)?', 'install', 'set ?up', 'config(?:ure|uration)?', 'servers?', 'docker', 'git', 'github', 'gitlab', 'vercel', 'netlify',
    'env', 'ssh', 'vps', 'aws', 'dns', 'ci', 'commit', 'pull request',
    'деплой\\p{L}*', 'задепло\\p{L}*', 'раздепло\\p{L}*', 'выкат\\p{L}*', 'прод(?:а|е|у|ом)?', 'сервер\\p{L}*', 'докер\\p{L}*', 'контейнер\\p{L}*',
    'установ(?:и|ить|им|ка|ку|ки)', 'настро(?:й|ить|им|ишь)', 'коммит\\p{L}*', 'комит\\p{L}*', 'закомм?ить', 'запушь', 'запушить', 'пуш(?:ни|ить|нуть)?',
    'пул.?реквест\\p{L}*', '(?:с|за|по)?мерж\\p{L}*', 'гит(?:хаб|лаб)?(?:а|у|ом|е)?',
  ])],
  ['refactor', genre([
    'refactor(?:ing)?', 'clean ?up', 'organi[sz]e', 'rename', 'simplify', 'restructure', 'reorgani[sz]e', 'migrate', 'migration', 'tidy',
    'рефактор\\p{L}*', 'отрефактор\\p{L}*', 'переименов\\p{L}*', 'переименуй\\p{L}*', 'упрост\\p{L}*', 'почисти\\p{L}*', 'прибери\\p{L}*',
    'реорганиз\\p{L}*', 'миграц\\p{L}*', 'мигрир\\p{L}*',
  ])],
  ['testing', genre([
    'tests?', 'testing', 'reviews?', 'audit', 'qa', 'lint(?:er)?', 'coverage',
    'тест(?:а|у|ом|е|ы|ов|ам|ами|ах)?', 'тестир\\p{L}*', 'протестир\\p{L}*', 'ревью\\p{L}*', 'отревь\\p{L}*', 'линтер\\p{L}*', 'аудит(?:а|у|ом|е|ы|ов)?',
  ])],
];
export const OTHER_CATEGORY = 'other';

export function categorize(text) {
  if (!text) return OTHER_CATEGORY;
  // the words of a link or of a paste marker ("[Image #1]") are not the person's
  const t = text.toLowerCase().replace(/https?:\/\/\S+|\[(?:pasted text|image)[^\]]*\]/g, ' ');
  let cat = null, best = 0;
  for (const [key, re] of CATEGORIES) { const m = t.match(re); if (m && m.length > best) { best = m.length; cat = key; } }
  return cat || OTHER_CATEGORY;
}

export const pad = n => (n < 10 ? '0' + n : '' + n);
export const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
// Dictionaries keyed by names from the logs (a skill or a model may be called "constructor"): → o[k], set to init first
// if o has no key of its own.
export const own = (o, k, init) => (Object.hasOwn(o, k) ? o[k] : (Object.defineProperty(o, k, { value: init, writable: true, enumerable: true, configurable: true }), init));
export const inc = (o, k, n = 1) => { o[k] = own(o, k, 0) + n; };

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
// One list per receipt across languages: EN, RU, ES, DE, FR, PT and ZH, JA. Matched against the lower-cased prompt.
export const RECEIPTS = {
  please: wordList([
    'please', 'pls', 'plz',                                   // en
    'пожалуйста', 'пожалуйсто', 'плиз', 'пжлст', 'пжл', 'пж', // ru
    'por favor', 'porfa',                                     // es, pt
    'bitte',                                                  // de
    "s'il te pla[iî]t", "s'il vous pla[iî]t", 'stp', 'svp',   // fr
  ], ['请', '麻烦你', 'ください', 'お願い', 'おねがい']),
  thanks: wordList([
    'thank you', 'thanks', 'thx', 'ty', 'appreciate it',
    'спасибо', 'спс', 'пасиб\\p{L}*', 'благодарю', 'сенкс',
    'gracias', 'danke', 'vielen dank', 'merci', 'obrigad[oa]', 'valeu',
  ], ['谢谢', '多谢', '感谢', 'ありがとう', '有難う', 'サンキュー']),
  sorry: wordList([
    'sorry', 'my bad', 'apologies',
    'извини\\p{L}*', 'прости\\p{L}*', 'сорян', 'сорри', 'сори', 'виноват\\p{L}*',
    'perd[oó]n', 'lo siento', 'disculpa\\p{L}*', 'entschuldigung', 'tut mir leid',
    'd[ée]sol[ée]e?s?', 'pardon', 'desculp\\p{L}*',
  ], ['对不起', '抱歉', '不好意思', 'ごめん', 'すみません', '申し訳']),
  swears: wordList([
    'wtf', 'wth', 'ffs', 'fuck\\p{L}*', 'shit\\p{L}*', 'damn\\p{L}*', 'goddamn', 'ugh+', 'bruh',
    'бля\\p{L}*', 'хуй\\p{L}*', 'хуе\\p{L}*', 'нахуй', 'пизд\\p{L}*', 'ёб\\p{L}*', 'еба\\p{L}*', 'ебу\\p{L}*', 'сука', 'чёрт', 'черт', 'капец',
    'mierda', 'joder', 'carajo', 'hostia',
    'schei(?:ß|ss)e', 'verdammt', 'mist',
    'merde', 'putain', 'bordel',
    'porra', 'merda', 'caralho',
  ], ['他妈', '卧槽', '我靠', 'くそ', 'クソ', 'ちくしょう']),
  // a complaint only: "look what is not right" or "not that one" are not pushback
  pushback: wordList([
    "that'?s wrong", "still (?:not|broken|doesn'?t|isn'?t)", 'not what i (?:asked|wanted)', "doesn'?t work", 'you broke',
    'неправильно', 'всё ещё не', 'все еще не', 'до сих пор не', 'опять не', 'не работа(?:ет|ют)', 'ты сломал\\p{L}*', 'опять сломал\\p{L}*',
    'no funciona', 'sigue sin', 'est[aá] mal', 'no es lo que',
    'funktioniert nicht', 'immer noch nicht', 'das ist falsch',
    'ne marche pas', 'ne fonctionne pas', 'toujours pas', "c'est faux",
    'n[aã]o funciona', 'ainda n[aã]o', 'est[aá] errado',
  ], ['不对', '还是不行', '不是我要的', '違う', 'ちがう', '動かない']),
  wow: wordList([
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
  absolutelyRight: wordList([
    'absolutely right', 'абсолютно прав\\p{L}*', 'совершенно прав\\p{L}*',
    'tienes toda la raz[oó]n', 'du hast (?:v[öo]llig |absolut |vollkommen )?recht', '(?:tu as|vous avez) (?:tout [àa] fait |enti[èe]rement |parfaitement )?raison',
    '(?:voc[êe] )?tem toda (?:a )?raz[aã]o',
  ], ['你说得对', '您说得对', 'おっしゃる通り', 'その通りです']),
  greatQuestion: wordList([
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
