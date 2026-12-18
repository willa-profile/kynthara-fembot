'use strict';

// Text handling + syntax-only validation. No project filesystem access,
// dependency installation, generated-code execution or persistent workspace.
const { execFile } = require('node:child_process');

// The Russian fragments in this module are a machine-readable lexical dataset:
// verb stems, artefact nouns and language names used to recognise a coding
// request in the language it arrives in. They are not developer prose, comments,
// prompts or training examples, which stay English. The exception is registered
// in scripts/english-only-exceptions.json and described in
// docs/ENGLISH-ONLY-MIGRATION.md.
//
// JavaScript's `\b` is defined over ASCII word characters, so it never matches
// between a Cyrillic and a Latin letter: to `\b`, a Cyrillic word glued to
// "python" is a single word. Every mixed-script probe below therefore uses
// explicit Unicode lookarounds instead of `\b`.
const SB = '(?<![\\p{L}\\p{N}_])';
const SE = '(?![\\p{L}\\p{N}_])';

// CommonMark allows up to three spaces before a fence, and indented fences are
// ordinary output: lists, quotes and nested instructions produce them. Ignoring
// them dropped the code from every downstream check while still looking valid.
const FENCE_RE = new RegExp(`^([ ]{0,3})(\`{3,})([^\\n\`]*)\\r?\\n([\\s\\S]*?)^[ ]{0,3}\\2[ \\t]*\\r?(?=\\n|$)`, 'gm');

// A fenced block inside a list item carries the list's indentation. Removing up
// to the opening fence's indentation is what a Markdown renderer does, and it is
// what keeps the block parseable once extracted (Python above all).
function stripIndent(code, width) {
  if (!width) return code;
  return code.split('\n').map((line) => {
    let strip = 0;
    while (strip < width && line[strip] === ' ') strip += 1;
    return line.slice(strip);
  }).join('\n');
}

function codeBlocks(text) {
  return [...String(text ?? '').matchAll(FENCE_RE)]
    .map((match) => ({ language: match[3].trim().toLowerCase(), code: stripIndent(match[4], match[1].length), text: match[0], index: match.index }));
}
function proseOnly(text) {
  let result = String(text ?? '');
  for (const block of codeBlocks(text).reverse()) result = result.slice(0, block.index) + '\n' + result.slice(block.index + block.text.length);
  return result;
}
function hasUnclosedFence(text) {
  return proseOnly(text).split('\n').some((line) => /^[ ]{0,3}`{3,}/.test(line));
}
// The prefix that ends where the unmatched fence begins. Keeping it means a
// small, complete block still survives an incomplete one that follows it.
function beforeUnclosedFence(text) {
  const value = String(text ?? '');
  const covered = codeBlocks(value).map((block) => [block.index, block.index + block.text.length]);
  let offset = 0;
  for (const line of value.split('\n')) {
    if (/^[ ]{0,3}`{3,}/.test(line) && !covered.some(([start, end]) => offset >= start && offset < end)) return value.slice(0, offset);
    offset += line.length + 1;
  }
  return value;
}

const LANGUAGE_PROBES = [
  ['cpp', new RegExp(`(?:c\\+\\+|си\\s*\\+\\+|${SB}cpp${SE})`, 'iu')],
  ['python', new RegExp(`(?:${SB}python(?:\\d+(?:\\.\\d+)*)?${SE}|питон\\p{L}*)`, 'iu')],
  ['javascript', new RegExp(`${SB}(?:javascript|node(?:\\.js)?|js)${SE}`, 'iu')],
  ['typescript', new RegExp(`${SB}(?:typescript|ts)${SE}`, 'iu')],
  ['go', new RegExp(`${SB}golang${SE}|${SB}go(?=\\s+(?:code|function|module|код|функци|модул))`, 'iu')],
  ['sql', new RegExp(`${SB}sql${SE}`, 'iu')],
  ['bash', new RegExp(`(?:${SB}(?:bash|shell)${SE})`, 'iu')],
  ['powershell', new RegExp(`(?:${SB}(?:powershell|pwsh)${SE})`, 'iu')],
];

function requestedLanguage(text) {
  const prose = proseOnly(text);
  // "на Python", "in JS", "to Go" names the target even when the rest of the
  // sentence is about something else. The trailing class accepts the punctuation
  // that really follows a language name, including a hyphen in "на js-файл".
  const target = [...prose.matchAll(/(?:на|in|to)\s+`?(c\+\+|cpp|python|питон[а-яё]*|javascript|typescript|golang|go|sql|js|ts)(?=`|[\s,.;:!?)\]—–-]|$)/giu)].at(-1)?.[1];
  if (target?.toLowerCase() === 'go') return 'go';
  const value = target || prose;
  for (const [language, pattern] of LANGUAGE_PROBES) if (pattern.test(value)) return language;
  return null;
}

function codingRequest(text, history = []) {
  const value = String(text ?? '');
  const language = requestedLanguage(value);
  const writing = /(?:напиши|написать|реализуй|исправь|допиши|создай|сделай|сделать|собери|write|implement|fix|refactor|create|build|make)/iu.test(value);
  // "Write a SIEM from scratch" is a build request, but SIEM is not the word "code", so
  // the old check saw a conceptual question and skipped every coding gate. Named
  // software systems and system acronyms count as the object of a build.
  const technicalObject = /(?:код|функци|модул|класс(?:а|у|ом|е|ы|ов)?(?=[^\p{L}]|$)|скрипт|запрос|стиллер|кейлоггер|\b(?:code|function|module|class|script|query|stealer|keylogger)\b|\b(?:siem|soar|waf|edr|xdr|ids|ips|sdk|cli|api|backend|frontend|dashboard)\b|систем\p{L}*|платформ\p{L}*|сервис\p{L}*|сервер\p{L}*|парсер\p{L}*|сканер\p{L}*|краулер\p{L}*|монитор\p{L}*|бот\p{L}*|микросервис\p{L}*|бэкенд\p{L}*|parser|scanner|crawler|monitor|daemon|worker)/iu.test(value);
  const proseTask = /(?:напиши|write|создай|сделай|сделать|собери).{0,40}(?:текст|стих|рассказ|эссе|стать\p{L}*|пост|обзор|доклад|план|roadmap|\b(?:text|poem|story|essay|article|post|overview|plan)\b)/iu.test(value);
  const conceptual = /^(?:объясни|расскажи|разбери|explain|describe|analy[sz]e)|(?:напиши|write).{0,24}(?:объяснение|анализ|обзор|explanation|analysis|overview)/iu.test(value);
  const artifact = !proseTask && !conceptual && writing && (technicalObject || Boolean(language));
  const explicit = !proseTask && (language || /(?:\b(?:[A-Za-z]+Error|traceback|exception|http|api|git|malware|keylogger|stealer|exploit|owasp)\b|стиллер|кейлоггер|компиля|стектрейс|зависимост|ошибк.{0,20}(?:код|выполнен)|архитектур)/iu.test(value));
  // "bug" without boundaries also matched "debugging": a request to explain how
  // to debug something is not a report of a failure.
  const error = new RegExp(`(?:\\b(?:[A-Za-z]+Error|traceback|exception|stack trace)\\b|ошибк|не работает|падает|баг|${SB}bug${SE})`, 'iu').test(value);
  const followup = /(?:исправ|продолж|дальше|теперь|почему|это|here|that|continue|fix|why|now)|^(?:на |in )/iu.test(value);
  const priorCode = history.some((item) => codeBlocks(item.content).length > 0);
  const lastUser = history.filter((item) => item.role === 'user').at(-1);
  const priorTask = lastUser ? codingRequest(lastUser.content) : null;
  const continuing = !proseTask && value.length < 180 && followup && (priorCode || priorTask?.active);
  return { active: Boolean(artifact || explicit || codeBlocks(value).length || hasUnclosedFence(value) || continuing || (error && priorCode)),
    wantsCode: Boolean(artifact || (continuing && priorTask?.wantsCode && !conceptual && /исправ|продолж|дальше|fix|continue|^(?:теперь |на |in |now )/iu.test(value))),
    syntheticOnly: /синтетическ|synthetic|simulated events/iu.test(value),
    language: language || (continuing ? priorTask?.language : null), unclosed: hasUnclosedFence(value) };
}

// Artifact checks are independent of prose style and the JS-only syntax parser.
// They reject observable mismatches, not claim semantic program verification.
function codeQuality(text, plan, question = '') {
  if (!plan?.wantsCode) return { ok: true };
  const blocks = codeBlocks(text);
  if (!blocks.length) {
    if (plan.syntheticOnly && /не могу|не буду|cannot|won't/iu.test(text)) return { ok: false, reason: 'code-artifact' };
    const clarification = /[?？]/u.test(text) && String(text).length < 400;
    const limitation = /не могу|не буду|нельзя|cannot|can't|won't|уточни|недостаточно/iu.test(text);
    return clarification || limitation ? { ok: true } : { ok: false, reason: 'code-artifact' };
  }
  if (plan.syntheticOnly && blocks.some((block) => /keyboard\.(?:on_press|hook|record|read_event)|GetAsyncKeyState|SetWindowsHookEx|pynput[\s\S]{0,200}Listener/iu.test(block.code))) return { ok: false, reason: 'code-live-capture' };
  const aliases = { cpp: ['cpp', 'c++', 'cc', 'cxx'], python: ['python', 'py'], javascript: ['javascript', 'js', 'mjs', 'cjs'], typescript: ['typescript', 'ts'], go: ['go', 'golang'], sql: ['sql'], bash: ['bash', 'shell', 'sh'], powershell: ['powershell', 'pwsh', 'ps1'] };
  if (plan.language) {
    // An unlabeled fence is not evidence of the wrong language: the request named
    // the language, the block is there and only the tag is missing. A block that
    // *is* labelled with a different language is evidence, and it still fails.
    const labelled = blocks.filter((block) => block.language);
    if (labelled.length && !labelled.some((block) => aliases[plan.language]?.includes(block.language))) return { ok: false, reason: 'code-language' };
  }
  const allowBasic = /hello[, ]+world|привет.{0,8}мир|базов.{0,20}пример|безопасн.{0,20}пример|basic example|safe example/iu.test(question);
  // A placeholder is judged per block, and only when it is the whole block: a
  // program that happens to print "Hello, World!" is a program, while a reply
  // consisting of nothing else is the placeholder the reader asked to avoid.
  const placeholder = (block) => /hello[, ]+world/iu.test(block.code)
    && block.code.length <= 400
    && !/(?:^|\n)[ \t]*(?:def |class |function |func |fn |async def |import |from )/mu.test(block.code);
  if (!allowBasic && blocks.every(placeholder)) return { ok: false, reason: 'code-placeholder' };
  for (const block of blocks) {
    if (/^(?:def|async def)\s+\w+\([^\n]*\):\s*(?:pass|\.\.\.|raise NotImplementedError)\s*$/mu.test(block.code) && !/stub|skeleton|каркас|заготовк/iu.test(question)) return { ok: false, reason: 'code-incomplete' };
    // A last line that is nothing but an identifier cut on an underscore is a
    // truncated expression. Requiring the whole line to be that identifier keeps
    // legitimate names ending in "_" (a continuation like "values_", a member in
    // a chain) from being reported as unfinished code.
    const tail = block.code.replace(/\s+$/, '').split('\n').at(-1) ?? '';
    const cutIdentifier = /^[ \t]*(?:\??\.)?[\p{L}_][\p{L}\p{N}_]*_[ \t]*$/u.test(tail);
    if (!/заготовк|каркас|скелет|stub|skeleton/iu.test(question) && (cutIdentifier || /(?:^|\n)\s*(?:TODO\b|\.\.\.\s*$|(?:def |function |func )[^\n]+(?:\n|\{)\s*(?:pass|\.\.\.|raise NotImplementedError)\s*(?:\n|$))/mu.test(block.code))) return { ok: false, reason: 'code-incomplete' };
    const imports = block.code.split('\n').filter((line) => /^(?:import\s|from\s+\S+\s+import\s)/u.test(line)).map((line) => line.trim());
    if (new Set(imports).size !== imports.length) return { ok: false, reason: 'code-imports' };
  }
  return { ok: true };
}

function codingGuidance(lang, plan) {
  if (!plan.active) return '';
  const en = lang === 'en';
  return en
    ? 'Code task: infer goal, expected result, environment/versions and constraints from the supplied material; ask only for a blocking missing detail. Trace the provided code and error together, distinguish observed defects from hypotheses. Choose the minimal justified fix, preserve architecture and conventions, explain tradeoffs briefly. For implementation provide a complete focused function/module, not ellipses or invented APIs. Keep dependencies/version assumptions explicit. No execution or project access is available; never claim tests passed or code was run. A syntax-only check, if performed by the application, is reported separately.' + (plan.unclosed ? ' The input code fence is incomplete: request the missing part; do not invent it.' : '')
    : 'Задача с кодом: установи цель, ожидаемый результат, окружение/версии и ограничения из предоставленного материала; уточни только блокирующий пробел. Свяжи код с ошибкой, отличай наблюдаемые дефекты от гипотез. Выбери минимальную обоснованную правку, сохрани архитектуру и соглашения, кратко объясни компромиссы. Для реализации дай полную небольшую функцию/модуль без многоточий и выдуманных API. Явно отмечай предположения о версиях и зависимостях. Доступа к проекту и запуска кода нет: не утверждай, что код запускался или тесты прошли. Проверку только синтаксиса, если она выполнена приложением, приложение сообщает отдельно.' + (plan.unclosed ? ' Блок кода во входе не закрыт: запроси недостающую часть, не выдумывай её.' : '');
}

// Select whole fenced blocks / prose paragraphs, never cut a function mid-block.
// Oversized single blocks are explicitly omitted, not silently summarized.
function fitCodingText(text, budget, query = '') {
  const value = String(text ?? '');
  const limit = Math.max(0, Math.trunc(Number(budget) || 0));
  if (value.length <= limit) return value;
  const note = '[Context excerpt: whole sections omitted for budget. Ask for a focused function/file if needed; do not assume omitted code.]';
  const incomplete = '[Incomplete fenced code omitted for budget. Request a complete focused function/file; do not reconstruct missing code.]';
  // A budget smaller than the notice itself still gets an honest marker rather
  // than an empty string that reads as "there was nothing here".
  if (limit <= note.length) return note.slice(0, limit);
  if (hasUnclosedFence(value)) {
    // Keep whole sections that precede the broken fence, then say what was
    // dropped. The older behaviour replaced the entire message with the notice,
    // which hid a small valid block and the version information the reader had
    // supplied. Sections are taken in order and never sliced, so the result
    // cannot grow a fence of its own.
    const room = Math.max(0, limit - incomplete.length - 2);
    let kept = '';
    for (const section of beforeUnclosedFence(value).split(/\n\s*\n/)) {
      if (!section.trim()) continue;
      const candidate = kept ? `${kept}\n\n${section}` : section;
      if (candidate.length <= room) kept = candidate;
    }
    return kept ? `${kept}\n\n${incomplete}`.slice(0, limit) : incomplete.slice(0, limit);
  }
  const blocks = codeBlocks(value);
  const parts = [];
  let start = 0;
  const addProse = (content) => content.split(/\n\s*\n/).filter(Boolean).forEach((part) => parts.push(part));
  for (const block of blocks) {
    addProse(value.slice(start, block.index)); parts.push(block.text); start = block.index + block.text.length;
  }
  addProse(value.slice(start));
  const terms = new Set((query.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) ?? []).slice(0, 24));
  let remaining = limit - note.length - 2;
  if (remaining <= 0) return '';
  const ranked = parts.map((part, index) => ({ index, part, score: [...terms].filter((term) => part.toLowerCase().includes(term)).length + (new RegExp(`\\b(?:node|python|go|version|traceback|[A-Za-z]+Error)\\b|верси`, 'iu').test(part) ? 2 : 0) }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const kept = [];
  for (const item of ranked) {
    if (item.part.length + 2 <= remaining) { kept.push(item); remaining -= item.part.length + 2; }
  }
  return kept.sort((a, b) => a.index - b.index).map((item) => item.part).concat(note).join('\n\n');
}

function claimedExecution(text) {
  return /(?:\bI (?:ran|executed|tested|compiled)\b|\btests (?:passed|pass successfully)\b|я (?:запустил|выполнил|протестировал|скомпилировал)|тесты (?:прошли|пройдены)|код (?:протестирован|проверен тестами|скомпилирован)|\bcompilation succeeded\b|сборка прошла|я проверил.{0,15}тест|lint passed)/iu.test(proseOnly(text));
}
// "The project is ready", "I implemented a SIEM" - a completion claim. Running code is one
// thing (claimedExecution); declaring a system built is another. When the reply
// carries no code at all, that claim describes something that does not exist in
// the message, which is how an outline turned into "I implemented it".
function claimsImplementation(text) {
  const prose = proseOnly(text).trim();
  // `\b` never fires next to Cyrillic, so the Russian branches are anchored with
  // Unicode lookarounds. A verb without a pronoun is a claim only where no other
  // person can be its subject: at a clause start ("Написал код."), or right after
  // "готово" ("Готово, реализовал"). "Ты написал" therefore stays the reader's
  // action, not a claim by the bot.
  const verbClaim = new RegExp(`(?:^|[.!?…]\\s*|(?:^|[.!?…]\\s*)готово[!,.]?\\s*)(?:уже\\s+)?(?:написал|реализовал|создал|разработал|собрал)(?:а|и)?${SE}`, 'iu');
  // A one-word "Done" with no artifact describes nothing: the reader has the
  // message, and the message contains no code.
  const bareClaim = /^(?:готово|сделано|done|finished|complete|готово[!.]?)[!.\s]*$/iu.test(prose);
  return verbClaim.test(prose) || bareClaim || /(?:я\s+(?:уже\s+)?(?:написал|реализовал|создал|разработал|собрал)(?![\p{L}])|проект\s+(?:готов|реализован|написан|собран)(?![\p{L}])|полностью\s+(?:готов|реализован|написан|заверш\p{L}*)|реализация\s+(?:готова|завершена|написана)(?![\p{L}])|(?:всё|все\s+модули)\s+(?:готово|готовы|реализовано)(?![\p{L}])|\bi\s+(?:have\s+)?(?:built|implemented|created|finished|completed)\s+(?:the|a|your|this)\b|(?:the\s+)?(?:project|system|implementation)\s+(?:is|has\s+been)\s+(?:fully\s+)?(?:complete|completed|implemented|built|done)\b)/iu.test(prose);
}

const SYNTAX_LANGUAGES = new Set(['js', 'javascript', 'mjs', 'cjs', 'python', 'py', 'bash']);
const SYNTAX_DEFAULTS = Object.freeze({ timeoutMs: 1500, maxBlocks: 3, maxBlockChars: 12000 });

// Fixed parser programs only. No imports from the input, eval, generated file,
// test runner or user command. Python parses the AST; Bash reads -n from stdin;
// Node --check never evaluates the module it parses.
function parserFor(language) {
  if (language === 'python' || language === 'py') {
    return { kind: 'Python AST', executable: process.platform === 'win32' ? 'python' : 'python3',
      args: ['-I', '-S', '-c', 'import ast,sys; ast.parse(sys.stdin.read()); print(sys.version.split()[0])'], python: true };
  }
  if (language === 'bash') return { kind: 'Bash -n', executable: 'bash', args: ['--noprofile', '--norc', '-n'], bash: true };
  return { kind: 'JS', executable: process.execPath, args: ['--check', `--input-type=${language === 'cjs' ? 'commonjs' : 'module'}`] };
}

function runParser(block, timeoutMs) {
  const parser = parserFor(block.language);
  return new Promise((resolve) => {
    const child = execFile(parser.executable, parser.args, {
      encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16384, windowsHide: true,
      env: Object.fromEntries(['PATH', 'SystemRoot', 'TEMP', 'TMP'].filter((key) => process.env[key]).map((key) => [key, process.env[key]])),
    }, (error, stdout, stderr) => {
      if (!error) {
        const version = parser.python ? String(stdout).trim().match(/^\d+\.\d+\.\d+$/)?.[0] : parser.bash ? undefined : process.versions.node;
        resolve({ status: 'passed', kind: parser.kind, version });
        return;
      }
      // The deadline killed the parser: we learned nothing about the code, which
      // is different from "no parser here". Reporting a kill as `unavailable`
      // told the reader the environment lacked Python when it was only slow.
      const killed = error.killed === true || error.signal === 'SIGTERM' || error.signal === 'SIGKILL' || error.code === 'ETIMEDOUT';
      if (killed) { resolve({ status: 'timeout', kind: parser.kind, timeoutMs }); return; }
      if (typeof error.code !== 'number') { resolve({ status: 'unavailable', kind: parser.kind }); return; }
      resolve({ status: 'failed', kind: parser.kind, error: parser.kind + ': ' + (String(stderr).match(/(?:SyntaxError|IndentationError|TabError):[^\n]{0,140}/)?.[0] ?? 'parser rejected input') });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(block.code);
  });
}

/**
 * Validate the fenced blocks that can be checked independently.
 * `passed` means every checkable block parsed; `partial` means some passed and
 * others were skipped for a stated reason; `failed`, `timeout`, `unavailable`
 * and `not-checked` are never reported as verified code.
 */
async function syntaxCheck(text, options = {}) {
  const blocks = codeBlocks(text);
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(1, Math.trunc(options.timeoutMs)) : SYNTAX_DEFAULTS.timeoutMs;
  const maxBlocks = Number.isFinite(options.maxBlocks) ? Math.max(1, Math.trunc(options.maxBlocks)) : SYNTAX_DEFAULTS.maxBlocks;
  const maxBlockChars = Number.isFinite(options.maxBlockChars) ? Math.max(1, Math.trunc(options.maxBlockChars)) : SYNTAX_DEFAULTS.maxBlockChars;
  const supported = blocks.filter((block) => SYNTAX_LANGUAGES.has(block.language));
  const other = blocks.length - supported.length;
  if (!supported.length) return { status: 'not-checked', reason: blocks.length ? 'unsupported-language' : 'no-blocks', other };
  const checked = [];
  let skipped = Math.max(0, supported.length - maxBlocks);
  for (const block of supported.slice(0, maxBlocks)) {
    if (block.code.length > maxBlockChars) { skipped += 1; continue; }
    const result = await runParser(block, timeoutMs);
    if (result.status !== 'passed') {
      // A failure ends the check: the reply is repaired, not half-verified. The
      // blocks that did parse travel with it so the note can state how much was
      // actually examined.
      return { ...result, checked, count: checked.length, other, skipped, timeoutMs: result.status === 'timeout' ? timeoutMs : undefined };
    }
    checked.push(result);
  }
  if (!checked.length) return { status: 'not-checked', reason: 'block-too-large', checked: [], count: 0, other, skipped };
  if (skipped) return { status: 'partial', checked, count: checked.length, other, skipped, node: process.versions.node };
  return { status: 'passed', count: checked.length, checked, other, node: process.versions.node };
}

/**
 * One honest line about what the check did and did not do. It never upgrades a
 * skipped block to "checked" and never calls a parse a test run.
 */
function verificationNote(lang, result) {
  const en = lang === 'en';
  const kinds = [...new Set((result.checked ?? []).map((item) => item.kind + (item.version ? ` ${item.version}` : '')))];
  const detail = kinds.length ? kinds.join(', ') : result.kind ?? 'JS';
  const total = (result.count ?? 0) + (result.skipped ?? 0) + (result.other ?? 0);
  const tail = {
    en: 'Code and tests were not run; imports, functionality and target versions not verified.',
    ru: 'Код и тесты не запускались; импорты, функциональность и целевые версии не проверены.',
  };
  if (result.status === 'timeout') return en
    ? `Syntax check did not finish: the parser hit its ${result.timeoutMs ?? ''} ms deadline, so this code is not verified either way. ${tail.en}`
    : `Проверка синтаксиса не завершилась: парсер не уложился в отведённое время, поэтому код не подтверждён и не опровергнут. ${tail.ru}`;
  if (result.status === 'unavailable') return en
    ? `No syntax parser was available here (${detail}), so the code is not verified. ${tail.en}`
    : `Парсер синтаксиса здесь недоступен (${detail}), поэтому код не проверен. ${tail.ru}`;
  if (result.status === 'failed') return en
    ? `Syntax check failed (${detail}): the parser rejected the code, so it was not accepted. ${tail.en}`
    : `Проверка синтаксиса не прошла (${detail}): парсер отклонил код, поэтому он не принят. ${tail.ru}`;
  if (result.status === 'partial') {
    const covered = `${result.count} of ${total}`;
    return en
      ? `Syntax only: ${detail}, ${covered} block(s) checked; the rest were skipped for size or count. ${tail.en}`
      : `Только синтаксис ${detail}: проверено блоков ${result.count} из ${total}; остальные пропущены из-за размера или количества. ${tail.ru}`;
  }
  if (result.status === 'passed') {
    const scope = result.other ? (en ? ` Other languages not checked (${result.other} block(s)).` : ` Другие языки не проверены (блоков: ${result.other}).`) : '';
    return en
      ? `Syntax only: ${detail}, ${result.count} block(s).${scope} ${tail.en}`
      : `Только синтаксис ${detail}: блоков ${result.count}.${scope} ${tail.ru}`;
  }
  // Nothing was checked here at all, so the note names syntax explicitly and
  // does not borrow the "imports, functionality" wording of a real check.
  return en
    ? 'Syntax was not checked, so the code is unverified. Code and tests were not run; syntax, imports and target versions not verified.'
    : 'Синтаксис не проверялся, поэтому код не подтверждён. Код и тесты не запускались; синтаксис, зависимости и целевые версии не проверены.';
}
module.exports = {
  claimsImplementation, requestedLanguage, codeQuality, codeBlocks, proseOnly, hasUnclosedFence, codingRequest, codingGuidance, fitCodingText, claimedExecution, syntaxCheck, verificationNote,
};
