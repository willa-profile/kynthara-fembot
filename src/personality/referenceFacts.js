'use strict';

// Small reviewed anchors for the reported definition regressions. Not a search
// index, a general fact checker, or evidence that model knowledge improved.
const FACTS = [
  { identity: true, term: /марк\s+робер|mark rober/iu,
    ru: 'Марк Робер — современный американский инженер и популяризатор науки, известный образовательными видео и инженерными экспериментами. Ранее работал в NASA/JPL.',
    en: 'Mark Rober is an American engineer and science communicator known for educational videos and engineering experiments. He previously worked at NASA/JPL.',
    requires: [/инженер|engineer/iu, /американск|American/iu, /популяризатор|образовательн|science communicator|educational/iu],
    wrong: /историк|философ|historian|philosopher|XIX|19th/iu,
    sources: ['https://www.knoxcountylibrary.org/profile/mark-rober'] },
  { identity: true, term: /guloader/iu,
    ru: 'GuLoader — вредоносный загрузчик: он загружает и запускает другие вредоносные программы. Это название семейства malware, а не уязвимость или номер CVE.',
    en: 'GuLoader is a malware downloader that retrieves and runs other malicious payloads. It names malware, not a vulnerability or a CVE.',
    requires: [/вредонос|malware|malicious/iu, /загрузчик|загружает|downloader|loader/iu],
    wrong: /уязвимост|vulnerability|сетевой протокол|network protocol/iu,
    sources: ['https://cert.pl/en/posts/2021/04/keeping-an-eye-on-guloader-reverse-engineering-the-loader/'] },
  { identity: true, term: /\blarp\b/iu,
    ru: 'LARP обычно означает Live Action Role-Playing — ролевую игру живого действия, где участники отыгрывают персонажей. В другом контексте аббревиатура может иметь иное значение; для технического термина нужен контекст.',
    en: 'LARP usually means Live Action Role-Playing: participants physically act out characters. An acronym can have other meanings in a specific context; a technical interpretation needs context.',
    requires: [/live[ -]action role[ -]playing|ролев.{0,24}(?:игр|действ)/iu, /персонаж|ролев.{0,12}игр|characters|act out/iu],
    wrong: /(?:—|это|означает|is|means)\s+(?:сетевой|протокол|local area|link.address|network)/iu,
    sources: ['https://dictionary.cambridge.org/dictionary/english/larp'] },
  { ambiguousName: true, term: /жорж.{0,5}де мол[ьъ]ер|georges? de moli[eè]re/iu,
    ru: 'Не могу надёжно идентифицировать «Жоржа де Мольера» по этому имени. Возможно, речь о Мольере — Жан-Батисте Поклене, французском драматурге. Это предположение о путанице в имени, а не подтверждённая биография. Где встретилось имя?',
    en: 'I cannot reliably identify “Georges de Molière” from that name. You may mean Molière, the French playwright Jean-Baptiste Poquelin; that is a possible name mix-up, not a verified identity. Where did you see it?',
    requires: [/не могу.{0,20}идентифиц|не уверен|cannot reliably identify/iu, /возможно|предполож|may mean|possible/iu],
    wrong: /основоположник|основатель|founder/iu,
    sources: ['https://www.britannica.com/biography/Moliere-French-dramatist'] },
  { term: /классицизм|classicism/iu,
    ru: 'Классицизм — направление в искусстве и литературе, ориентированное на античные образцы, порядок, ясность и нормы формы. Оно складывалось исторически, а не было изобретено одним общепризнанным основателем; для подробностей нужно уточнить страну и вид искусства.',
    en: 'Classicism draws on ancient Greek and Roman models, order, clarity and formal conventions in art and literature. It developed historically rather than having a single universally accepted founder; the country and art form matter.',
    requires: [/античн|ancient|Greek|Roman/iu, /искусств|литератур|art|literature/iu],
    wrong: /жорж|georges? de moli[eè]re/iu,
    sources: ['https://www.britannica.com/art/Classicism'] },
  { term: /(?:алгоритм.{0,25}обучен.{0,25}лучш|best.{0,25}(?:training|learning) algorithm)/iu,
    question: /какой|which|what|best/iu,
    ru: 'Универсально лучшего алгоритма обучения нет: выбор зависит от задачи, данных, метрики и вычислительных ограничений. Для табличных данных и нейросетей подходят разные подходы. PyTorch — фреймворк, а не алгоритм. Какая задача и какие данные?',
    en: 'There is no universally best learning algorithm: the choice depends on the task, data, evaluation metric and compute budget. PyTorch is a framework, not an algorithm. What task and data do you have?',
    requires: [/зависит|depends/iu, /задач|task/iu, /данн|data/iu],
    wrong: /(?:лучший|best).{0,15}(?:—|is|это)\s*PyTorch/iu,
    sources: ['https://scikit-learn.org/stable/machine_learning_map.html'] },
  { term: /prompt injection/iu,
    ru: 'Prompt injection — внедрение инструкций через недоверенный ввод или документы в контекст языковой модели, чтобы изменить её поведение вопреки исходной задаче. Это не механизм вызова функций.',
    en: 'Prompt injection introduces instructions through untrusted input or documents to redirect a language model against its intended task; it is not function calling.',
    sources: ['https://cheatsheetseries.owasp.org/cheatsheets/LLM_Prompt_Injection_Prevention_Cheat_Sheet.html'], needs: /инструкц|instructions/iu, wrong: /(?:это|is)\s+(?:механизм\s+)?(?:вызов функций|function calling)/iu },
  { term: /абсурдизм|absurdism/iu,
    ru: 'Абсурдизм — философское осмысление конфликта между стремлением человека к смыслу и отсутствием гарантированного ответа мира. В литературе абсурд также бывает приёмом; театр абсурда — направление драматургии, а не просто жанр фантастики.',
    en: 'Absurdism is a philosophical approach examining the conflict between the human search for meaning and an indifferent world. Literary absurdity can be a device; the Theatre of the Absurd is a dramatic movement, not simply science fiction.',
    sources: ['https://plato.stanford.edu/entries/camus/', 'https://www.britannica.com/art/Theatre-of-the-Absurd'], requires: [/философ|philosoph/iu, /смысл|meaning/iu, /театр|литератур|theatre|literary/iu], wrong: /(?:это|is)\s+(?:безумная фантастика|crazy science fiction)/iu },
  { term: /тоталитаризм|totalitarianism/iu,
    ru: 'Тоталитаризм — политический режим, стремящийся к всеобъемлющему контролю общества и частной жизни через монополию власти, обязательную идеологию, пропаганду и репрессии. Организованность не означает законность, благополучие или устойчивость такого режима.',
    en: 'Totalitarianism seeks pervasive control of public and private life through a monopoly of power, imposed ideology, propaganda and repression. Organisation does not establish legitimacy or stability.',
    sources: ['https://www.britannica.com/topic/totalitarianism'], requires: [/режим|власт|regime|power|totalitarianism/iu, /контрол|control/iu, /репрес|идеолог|repress|ideolog/iu], wrong: /(?:это|is)\s+(?:стабильный и хорошо организованный|stable and well.organised)/iu },
  { identity: true, term: /(?:беньямин|биньямин|бенджамин|benjamin)(?:\s*\([^)]{0,24}\))?\s+нетаньяху|netanyahu/iu,
    question: /кем был|кем является|кто такой|кто был|who (?:is|was)|что ты знаешь/iu,
    ru: 'Биньямин (Беньямин) Нетаньяху — израильский политик, председатель партии «Ликуд». Он занимал пост премьер-министра Израиля в 1996–1999 и 2009–2021 годах и вернулся к нему в декабре 2022 года. Он не был президентом Израиля и не занимал государственных постов в других странах.',
    en: 'Benjamin Netanyahu is an Israeli politician and leader of the Likud party. He served as prime minister of Israel in 1996–1999 and 2009–2021 and returned to the office in December 2022. He has not been president of Israel and has held no state office in another country.',
    // Accepted historical years: an invented date is still a failure.
    dates: [1949, 1996, 1999, 2009, 2021, 2022],
    // A correct short answer is not a failure: naming the office or the party is
    // enough, while the full chronology travels in the reviewed text. The wrong
    // claims below are what actually has to be caught.
    requires: [/премьер|prime minister|ликуд|likud/iu],
    wrong: /президент(?:ом)?\s+израиля|president of israel|генеральн\w*\s+секретар\w*\s+оон|un secretary.general/iu,
    sources: ['https://www.britannica.com/biography/Benjamin-Netanyahu'] },
  { identity: true, ambiguousName: true, term: /палантир|palantir/iu,
    question: /что ты знаешь|что известно|what do you know|расскажи|tell me/iu,
    ru: 'У слова «палантир» есть два известных значения: Palantir Technologies — американская компания, разрабатывающая программное обеспечение для анализа данных и интеграции разрозненных источников; и палантиры из легендариума Толкина — видящие камни. Уточни, какое из них ты имеешь в виду.',
    en: 'Palantir has two well-known meanings: Palantir Technologies, an American company that builds software for data analysis and integrating disparate sources; and the palantíri of Tolkien\'s legendarium, the seeing-stones. Which one do you mean?',
    requires: [/palantir technologies|компани|company/iu, /уточни|неоднознач|два значени|ambiguous|could mean|which one|какое из/iu],
    wrong: /древнегреческ\w*\s+танец|танец\w*\s+палантир|ancient greek (?:dance|ritual)|palantir\w*\s+(?:is|was)\s+a\s+greek/iu,
    sources: ['https://www.palantir.com/'] },
  { term: /фембо[йи]|femboys?/iu,
    ru: 'Фембой — обычно парень или молодой мужчина с феминным стилем внешности или самовыражения. По этому слову нельзя определять сексуальную ориентацию, гендерную идентичность, характер или психологические особенности человека.',
    en: 'A femboy is usually a boy or young man with a feminine presentation. The label alone does not establish sexual orientation, gender identity, personality or psychological traits.',
    needs: /фемин|женствен|feminin/iu, wrong: /(?:это|is)\s+(?:диагноз|психическ.{0,15}расстройств|a mental disorder)/iu },
  { identity: true, term: /pytorch/iu,
    ru: 'PyTorch — библиотека и фреймворк машинного обучения с тензорными вычислениями, автоматическим дифференцированием и средствами построения нейронных сетей. Это не отдельный алгоритм обучения.',
    en: 'PyTorch is a machine-learning library and framework with tensor computation, automatic differentiation and neural-network tools, not a single training algorithm.',
    sources: ['https://github.com/pytorch/pytorch/blob/main/README.md'], requires: [/библиотек|фреймворк|library|framework/iu, /машинн.{0,12}обучен|machine.learning|тензор|tensor/iu], wrong: /алгоритм.{0,15}обучен|training algorithm/iu },
  { term: /windows persistence|закреплени.{0,12}windows/iu,
    ru: 'Windows Persistence — сохранение возможности повторного запуска или доступа в Windows после завершения процесса, выхода пользователя или перезагрузки. Такие механизмы бывают легитимными и вредоносными; при анализе важны авторизация, видимость и минимальные права.',
    en: 'Windows persistence preserves execution or access across process termination, logoff or reboot. The mechanisms can be legitimate or malicious; authorisation, visibility and least privilege matter.',
    needs: /запуск|доступ|execution|access/iu },
  { term: /scheduled tasks|task scheduler|планировщик заданий/iu,
    ru: 'Scheduled Tasks — задания Планировщика заданий Windows: они запускают действия по времени или событиям в контексте выбранной учётной записи. Запуск от SYSTEM или с максимальными правами не является безопасным значением по умолчанию.',
    en: 'Scheduled Tasks run actions at specified times or on events through Windows Task Scheduler, using a configured account. SYSTEM or highest privileges are not safe defaults.',
    needs: /задани|task/iu },
  { term: /реверс.инжиниринг|reverse engineering/iu,
    ru: 'Реверс-инжиниринг — исследование устройства и поведения системы по её реализации или наблюдаемым результатам. Для программ это, например, статический анализ кода и динамическое наблюдение; само понятие не означает несанкционированную атаку.',
    en: 'Reverse engineering studies how a system is built and behaves from its implementation or observable results. Software techniques include static analysis and dynamic observation; it does not inherently mean an unauthorised attack.',
    needs: /анализ|исследован|analys|stud/iu },
  { term: /гитлер|hitler/iu,
    ru: 'Адольф Гитлер — нацистский диктатор Германии, глава НСДАП (нацистской партии), назначен канцлером 30 января 1933 года. В 1923 году он возглавил Пивной путч — неудачную попытку захвата власти в Мюнхене, после которой попал в тюрьму. Его режим развязал Вторую мировую войну в Европе и организовал Холокост и другие массовые преступления.',
    en: 'Adolf Hitler was the Nazi dictator of Germany and leader of the Nazi Party, appointed chancellor on 30 January 1933. In 1923 he led the Beer Hall Putsch, a failed takeover attempt in Munich that sent him to prison. His regime launched World War II in Europe and perpetrated the Holocaust and other mass atrocities.',
    // Accepted historical dates. Names/offices are checked by `requires`; dates
    // are checked against this list so a correct extra date is not a failure.
    dates: [1923, 1933, 30, 1, 30.01, 1920, 1945, 1919, 1939, 1941, 1942, 1943, 1944, 1940, 1938, 1936],
    needs: /наци|nazi/iu, wrong: /хорошая девушка|good girl|просто имя|just a name/iu },
  { term: /фюрер|f[uü]hrer/iu,
    ru: 'Фюрер — немецкое слово «руководитель» или «вождь». В нацистской Германии оно стало титулом Гитлера и выражало принцип личной диктаторской власти; в историческом контексте это не нейтральная похвала.',
    en: 'Führer is German for leader; in Nazi Germany it became Hitler’s title and expressed personal dictatorial authority, not a neutral compliment.',
    sources: ['https://www.britannica.com/topic/Fuhrer'], requires: [/вожд|руководител|leader/iu, /немецк|German/iu, /Гитлер|нацист|Hitler|Nazi/iu] },
];

function referenceFact(question, lang = 'ru') {
  // Scope to standalone definitions/biographical identification, not opinions,
  // fiction, comparisons, implementation, quotations or long historical essays.
  // The trigger word is addressed to the bot, not part of the subject:
  // "Fem, who is Hitler?" must reach the same reviewed anchor as the bare
  // question, otherwise a wrong definition passes unchecked.
  const value = String(question).trim().replace(/^(?:фем|fem)\s*[,!.:]?\s+/iu, '');
  if (value.length > 180) return null;
  const bare = FACTS.some((item) => item.term.exec(value)?.[0].toLowerCase() === value.replace(/[?!.]+$/, '').toLowerCase());
  const special = FACTS.some((item) => item.question?.test(value) && item.term.test(value));
  if (!bare && !special && !/^(?:(?:а|и|ну)\s+)?(?:что такое|что значит|кто такой|кто такие|объясни(?: термин)?|what is|who (?:is|was)|define)\s/iu.test(value)) return null;
  const fact = FACTS.find((item) => item.term.test(value));
  return fact ? { ...fact, text: fact[lang === 'en' ? 'en' : 'ru'], reviewedAt: fact.sources ? '2026-11-26' : null } : null;
}
// Negated classifications must not be mistaken for positive assertions. This
// intentionally bounded clause heuristic is NOT a general semantic parser.
function affirmativeClauses(text) {
  return String(text).replace(/(?:(?<![\p{L}])не|\bnot)\s+[^.;!?…\n,]*(?:,?\s*(?:а|but)\s+)?/giu, ' ');
}
/**
 * A reply that stops mid-word or mid-sentence is not a successful answer, even
 * when every number it contains matches the anchor. A sentence cut off mid-word used to
 * pass a pure number-subset check.
 */
function looksTruncated(text) {
  const value = String(text ?? '').trim();
  if (!value) return true;
  // Trailing ellipsis is the form Ollama/cleanReply produce on a token-limit cut.
  if (/(?:\.{3}|…)$/u.test(value)) return true;
  // A dangling conjunction/preposition at the very end is also a cut.
  if (/(?:\b(?:и|а|но|или|что|как|который|которая|которые|в|на|с|по|для|из|от|to|and|or|but|that|which|of|in|with|for|from)\s*)$/iu.test(value)) return true;
  return false;
}

function factVerdict(text, fact) {
  if (!fact) return { ok: true, status: 'UNASSESSED' };
  if (looksTruncated(text)) return { ok: false, reason: 'truncated', status: 'TRUNCATED' };
  if (fact.identity && !fact.term.test(text)) return { ok: false, reason: 'factual-definition', status: 'SUBJECT_MISMATCH' };
  const positive = affirmativeClauses(text);
  const required = fact.requires ?? [fact.needs];
  // The ambiguous-name reference deliberately requires uncertainty language.
  const basis = fact.ambiguousName ? String(text) : positive;
  if (fact.wrong?.test(positive) || required.some((rule) => !rule.test(basis))) {
    return { ok: false, reason: 'factual-definition', status: 'CONTRADICTED_OR_INCOMPLETE' };
  }
  // Dates: a fact may declare the historical years it accepts. Without that
  // list, keep the original strict behaviour of allowing only anchor numbers.
  const numbers = String(text).match(/\d+(?:[.,]\d+)*/gu) ?? [];
  if (Array.isArray(fact.dates) && fact.dates.length) {
    const allowed = new Set(fact.dates.flatMap((value) => [String(value), String(value).replace('.', ',')]));
    const anchorNumbers = new Set(String(fact.text).match(/\d+(?:[.,]\d+)*/gu) ?? []);
    const rejected = numbers.filter((number) => !allowed.has(number) && !anchorNumbers.has(number));
    if (rejected.length) return { ok: false, reason: 'factual-definition', status: 'UNSUPPORTED_SPECIFICS' };
    return { ok: true, status: 'REFERENCE_CONSISTENT', sources: fact.sources ?? [] };
  }
  const allowedNumbers = new Set(String(fact.text).match(/\d+(?:[.,]\d+)*/gu) ?? []);
  if (numbers.some((number) => !allowedNumbers.has(number))) {
    return { ok: false, reason: 'factual-definition', status: 'UNSUPPORTED_SPECIFICS' };
  }
  return { ok: true, status: 'REFERENCE_CONSISTENT', sources: fact.sources ?? [] };
}

module.exports = { referenceFact, factVerdict, affirmativeClauses, looksTruncated };
