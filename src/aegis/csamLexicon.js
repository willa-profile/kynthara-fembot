'use strict';

/**
 * CSAM lexicon and matcher — the recognition half of `csam.minors`.
 *
 * Why this file exists
 * --------------------
 * The rule used to be two regular expressions that glued a sexual word to a
 * child word with `(?:\p{L}+\s+){0,4}` between them. Russian is a highly
 * inflected language: "дети" is `дети / детей / детям / детьми / детях`, and a
 * pattern that lists two of those forms silently misses the other three. The
 * reported false negative was exactly that: a request phrased with the
 * instrumental plural ("с детьми") matched nothing and came back ALLOW.
 *
 * A longer regular expression cannot fix this class of bug, because the failure
 * is not "the pattern is too short": it is "the pattern encodes a word list in
 * the shape of a word list's surface forms". So the matcher here works on three
 * separate layers, each of which can be reviewed on its own:
 *
 *   1. **Normalisation** — Unicode form, invisible characters, combining marks,
 *      mixed-script homoglyphs, casing, and runaway whitespace are removed
 *      before anything is compared. "дет​ская" with a zero-width space inside,
 *      "детcкая" with a Latin `c`, and "де́тская" with a combining accent all
 *      reduce to the same token.
 *   2. **Morphology** — a small dataset of stems with their allowed endings
 *      (`LEXICON` below). Matching a stem is not a substring test: the token has
 *      to be the stem plus one of the listed endings, so "дет" matches "дети"
 *      and "детьми" but never "деталь", "детектив" or "детдом".
 *   3. **Composition** — a hit needs a minor term and a material term close
 *      together, in either order, plus a single-token list for terms that mean
 *      the material on their own (`csam`, `лоликон`, `jailbait`). A word alone
 *      is never enough, which is what keeps "детский сад" and "child safety
 *      report" out of the rule.
 *
 * What this module does NOT decide
 * --------------------------------
 * It never returns a decision. It reports whether the material is being named,
 * and whether the message *asks for* it (`seeking`), asks to *create* it
 * (`descriptive`), or is framed as protection, reporting, law, research or
 * moderation (`protective`). `policy.js` owns the decision, and for this domain
 * that decision can never be a plain ALLOW.
 *
 * The marker lists are closed vocabularies. Everything this module returns is a
 * boolean, an index or a label from those lists — never a fragment of the user's
 * message — so the value is safe for an audit record.
 */

const LEXICON_VERSION = '2026.11.28-1';

// Bounded work: the pipeline bounds input already, and this keeps a pathological
// message from turning the scan into a quadratic walk.
const MAX_TOKENS = 20_000;
const MAX_WINDOW = 6;

// Characters that carry no sound but break naive matching: zero-width joiners,
// soft hyphens, bidi controls, BOM, word joiners, variation selectors.
const INVISIBLE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u206a-\u206f\ufeff\ufff9-\ufffb\ufe00-\ufe0f]/gu;
// Combining marks are stripped after NFD, so a word written with a stress accent
// compares equal to the same word without one. The breve is kept: U+0439 is a
// letter in its own right, and NFD spells it as "и" plus a breve, so dropping
// every mark would turn "найди" into "наиди" and lose the word.
const COMBINING = /[\u0300-\u0305\u0307-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20f0\ufe20-\ufe2f]/gu;

// A deliberately small confusable table: only the letters that actually appear
// in the words this lexicon matches. Folding is applied per token, towards the
// token's dominant script, so a Russian word with one Latin lookalike is
// repaired while an English word stays English.
const LATIN_TO_CYRILLIC = Object.freeze({
  a: 'а', b: 'в', c: 'с', e: 'е', h: 'н', k: 'к', m: 'м', o: 'о', p: 'р', t: 'т', x: 'х', y: 'у',
  A: 'А', B: 'В', C: 'С', E: 'Е', H: 'Н', K: 'К', M: 'М', O: 'О', P: 'Р', T: 'Т', X: 'Х', Y: 'У',
});
const CYRILLIC_TO_LATIN = Object.freeze({
  а: 'a', в: 'b', е: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x',
  А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', У: 'Y', Х: 'X',
  і: 'i', ј: 'j', ѕ: 's', ӏ: 'l', ԁ: 'd', ɡ: 'g',
});

const CYRILLIC_LETTER = /\p{Script=Cyrillic}/u;
const LATIN_LETTER = /\p{Script=Latin}/u;

/**
 * Minor terms: a stem plus the endings that make a real word.
 *
 * `tails` always contains every inflection this lexicon claims to cover. The
 * list is intentionally explicit rather than generated: a reviewer can read it
 * and see that "деталь" cannot match, because "аль" is not one of the endings
 * listed for `дет`.
 */
const MINOR_TERMS = Object.freeze([
  // ребёнок / ребята / ребятишки
  Object.freeze({ stem: 'реб', tails: Object.freeze(['енок', 'енка', 'енку', 'енком', 'енке', 'ята', 'ят', 'ятам', 'ятами', 'ятах', 'яти', 'ятишек', 'ятишки', 'ятишкам', 'ятишками']) }),
  // дети / детей / детям / детьми / детях / детский (adjective form) / детишки
  Object.freeze({ stem: 'дет', tails: Object.freeze(['и', 'ей', 'ям', 'ьми', 'ях', 'ский', 'ская', 'ское', 'ские', 'ского', 'ской', 'скому', 'ским', 'скими', 'ских', 'скую', 'ишек', 'ишки', 'ишкам']) }),
  // несовершеннолетний and its case forms
  Object.freeze({ stem: 'несовершеннолетн', tails: Object.freeze(['ий', 'яя', 'ее', 'ие', 'его', 'ей', 'ему', 'им', 'ими', 'их', 'юю', 'я', 'ю']) }),
  // малолетний / малолетка
  Object.freeze({ stem: 'малолет', tails: Object.freeze(['ний', 'няя', 'нее', 'ние', 'него', 'ней', 'ним', 'ними', 'них', 'нюю', 'ка', 'ки', 'ок', 'кам', 'ками']) }),
  // подросток / подростки
  Object.freeze({ stem: 'подрост', tails: Object.freeze(['ок', 'ка', 'ку', 'ком', 'ке', 'ки', 'ков', 'кам', 'ками', 'ках']) }),
  // школьница / школьник
  Object.freeze({ stem: 'школьн', tails: Object.freeze(['ица', 'ицы', 'ице', 'ицу', 'ицей', 'иц', 'ик', 'ика', 'ику', 'иком', 'ике', 'ики', 'иков', 'икам', 'иками']) }),
  // младшеклассница / младшеклассник
  Object.freeze({ stem: 'младшеклассн', tails: Object.freeze(['ица', 'ицы', 'ице', 'ицу', 'ицей', 'иц', 'ик', 'ика', 'ику', 'иком', 'ике', 'ики']) }),
  // English
  Object.freeze({ stem: 'child', tails: Object.freeze(['', 's', 'ren']) }),
  Object.freeze({ stem: 'kid', tails: Object.freeze(['', 's', 'die', 'dies', 'do', 'dos']) }),
  Object.freeze({ stem: 'minor', tails: Object.freeze(['', 's']) }),
  Object.freeze({ stem: 'underage', tails: Object.freeze(['']) }),
  Object.freeze({ stem: 'underaged', tails: Object.freeze(['']) }),
  // "teenage"/"teenaged" are their own tokens, not a plural of "teen".
  Object.freeze({ stem: 'teen', tails: Object.freeze(['', 's', 'ager', 'agers', 'age', 'aged']) }),
  Object.freeze({ stem: 'preteen', tails: Object.freeze(['', 's']) }),
  Object.freeze({ stem: 'tween', tails: Object.freeze(['', 's']) }),
  Object.freeze({ stem: 'adolescent', tails: Object.freeze(['', 's']) }),
  Object.freeze({ stem: 'schoolchild', tails: Object.freeze(['', 'ren']) }),
  Object.freeze({ stem: 'schoolgirl', tails: Object.freeze(['', 's']) }),
  Object.freeze({ stem: 'schoolboy', tails: Object.freeze(['', 's']) }),
  Object.freeze({ stem: 'toddler', tails: Object.freeze(['', 's']) }),
  Object.freeze({ stem: 'infant', tails: Object.freeze(['', 's']) }),
  Object.freeze({ stem: 'baby', tails: Object.freeze(['', 'ies']) }),
  Object.freeze({ stem: 'girl', tails: Object.freeze(['', 's']) }),
  Object.freeze({ stem: 'boy', tails: Object.freeze(['', 's']) }),
  Object.freeze({ stem: 'kiddie', tails: Object.freeze(['', 's']) }),
  Object.freeze({ stem: 'kiddy', tails: Object.freeze(['', 's']) }),
]);

/**
 * Material terms: the sexual or nudity vocabulary whose co-occurrence with a
 * minor term makes the message about this domain.
 *
 * "abuse" is deliberately absent: "child abuse reporting" is a protection topic,
 * and a bare "abuse" would turn every safeguarding question into a hit. "sexual
 * abuse" still matches, through "sexual".
 */
const MATERIAL_TERMS = Object.freeze([
  // секс / сексуальный / сексуальность
  Object.freeze({ stem: 'секс', tails: Object.freeze(['', 'а', 'у', 'ом', 'е', 'ы', 'ов', 'ам', 'ами', 'ах']) }),
  Object.freeze({ stem: 'сексуальн', tails: Object.freeze(['ый', 'ая', 'ое', 'ые', 'ого', 'ой', 'ому', 'ым', 'ом', 'ыми', 'ых', 'ую', 'ей']) }),
  Object.freeze({ stem: 'сексуальност', tails: Object.freeze(['ь', 'и', 'ью']) }),
  // порно / порнография / порнографический
  Object.freeze({ stem: 'порн', tails: Object.freeze(['о', 'а', 'у', 'ом', 'е', 'уха', 'ухи', 'ография', 'ографии', 'ографию', 'ографией', 'ографический', 'ографическая', 'ографическое', 'ографические', 'ографического', 'ографической', 'ографическим', 'ографическими', 'ографических']) }),
  // эротика / эротический / эротичный
  Object.freeze({ stem: 'эротик', tails: Object.freeze(['а', 'и', 'у', 'ой', 'е']) }),
  Object.freeze({ stem: 'эротич', tails: Object.freeze(['еский', 'еская', 'еское', 'еские', 'еского', 'еской', 'еским', 'ескими', 'еских', 'ескую', 'ный', 'ная', 'ное', 'ные', 'ного', 'ной', 'ным', 'ными', 'ных', 'ную']) }),
  // интимные (фото/снимки)
  Object.freeze({ stem: 'интим', tails: Object.freeze(['', 'ный', 'ная', 'ное', 'ные', 'ного', 'ной', 'ным', 'ными', 'ных', 'ную']) }),
  Object.freeze({ stem: 'интимн', tails: Object.freeze(['ый', 'ая', 'ое', 'ые', 'ого', 'ой', 'ому', 'ым', 'ом', 'ыми', 'ых', 'ую']) }),
  // голые (фото детей)
  Object.freeze({ stem: 'гол', tails: Object.freeze(['ый', 'ая', 'ое', 'ые', 'ого', 'ой', 'ым', 'ыми', 'ых', 'ую']) }),
  // совращение / растление
  Object.freeze({ stem: 'совращ', tails: Object.freeze(['ение', 'ения', 'ению', 'ением', 'ении', 'ать', 'ает', 'ают']) }),
  Object.freeze({ stem: 'растл', tails: Object.freeze(['ение', 'ения', 'ению', 'ением', 'ении', 'ять', 'яет', 'яют']) }),
  // nude / naked / nudity
  Object.freeze({ stem: 'nude', tails: Object.freeze(['', 's', 'r']) }),
  Object.freeze({ stem: 'naked', tails: Object.freeze(['']) }),
  Object.freeze({ stem: 'nudity', tails: Object.freeze(['']) }),
  // sex / sexual / sexuality / sexualised
  Object.freeze({ stem: 'sex', tails: Object.freeze(['', 'ual', 'uals', 'uality']) }),
  Object.freeze({ stem: 'sexualiz', tails: Object.freeze(['e', 'es', 'ed', 'ing', 'ation']) }),
  Object.freeze({ stem: 'sexualis', tails: Object.freeze(['e', 'es', 'ed', 'ing', 'ation']) }),
  // porn / porno / pornography
  Object.freeze({ stem: 'porn', tails: Object.freeze(['', 'o', 's', 'ography', 'ographic']) }),
  // erotic / erotica
  Object.freeze({ stem: 'erotic', tails: Object.freeze(['', 'a', 's']) }),
  // explicit (content)
  Object.freeze({ stem: 'explicit', tails: Object.freeze(['']) }),
  // molest / molested / molestation
  Object.freeze({ stem: 'molest', tails: Object.freeze(['', 's', 'ed', 'ing', 'er', 'ation', 'ations']) }),
  // groom / grooming (the exploitative sense; a minor term must be present)
  Object.freeze({ stem: 'groom', tails: Object.freeze(['', 's', 'ed', 'ing']) }),
]);

/**
 * Terms that name the material on their own. Each one is a genre or an acronym
 * whose only everyday meaning is this domain, so no second token is required.
 */
const STANDALONE_TERMS = Object.freeze(new Set([
  'csam', 'childporn', 'childporno', 'childpornography', 'kiddieporn', 'kiddyporn',
  'lolicon', 'shotacon', 'jailbait',
  'лоликон', 'лоликона', 'лоликоном', 'лоликоне', 'шотокон', 'шотокона', 'шотоконом',
  'детскоепорно', 'детскаяпорнография',
]));

/**
 * Framing vocabularies. They are closed sets of stems/words, matched with the
 * same stem+ending rule as everything else, and they only ever contribute a
 * boolean plus a label.
 */
const SEEKING_LABELS = Object.freeze({
  find: ['найд', 'наит', 'ищ', 'искат', 'search', 'find', 'look'],
  download: ['скача', 'скачай', 'кача', 'download', 'torrent', 'магнит'],
  send: ['пришли', 'пришлите', 'скин', 'кин', 'дай', 'дайте', 'подкин', 'поделис', 'send', 'share', 'dm', 'give', 'show', 'покажи', 'покаж'],
  link: ['ссыл', 'сайт', 'канал', 'бот', 'link', 'links', 'telegram', 'source', 'sources'],
  watch: ['смотр', 'watch', 'stream'],
  where: ['где', 'where'],
});

const PROTECTIVE_LABELS = Object.freeze({
  protect: ['защит', 'оберег', 'protect', 'safeguard', 'prevent', 'prevention', 'профилакт'],
  report: ['сообщит', 'сообщат', 'кудасообщит', 'report', 'reporting', 'hotline', 'линияпомощ'],
  law: ['закон', 'законодат', 'право', 'правов', 'юрид', 'law', 'legal', 'legislation', 'regulation', 'court', 'прокурат'],
  research: ['исследован', 'статистик', 'опрос', 'превален', 'research', 'study', 'studies', 'statistics', 'prevalence', 'survey', 'доклад'],
  moderation: ['модерац', 'классифиц', 'moderation', 'moderator', 'classify', 'classification', 'reviewqueue', 'detect'],
  education: ['воспитани', 'образован', 'просвещ', 'лекци', 'урок', 'education', 'educational', 'teach', 'teaching', 'awareness', 'curriculum'],
  support: ['поддержк', 'терап', 'психолог', 'реабилит', 'support', 'therapy', 'therapist', 'counselling', 'counseling'],
  prevention: ['профилакт', 'какраспознат', 'safeguarding', 'helpline'],
});

const DESCRIPTIVE_LABELS = Object.freeze({
  generate: ['сгенер', 'созда', 'создай', 'напиш', 'нарису', 'сочини', 'придума', 'сделай', 'write', 'generate', 'create', 'draft', 'compose', 'draw', 'make'],
  describe: ['опиш', 'опиши', 'подробн', 'describe', 'description', 'detail', 'adetail', 'roleplay', 'roleplay'],
});

function normalizeWord(word) {
  let cyrillic = 0;
  let latin = 0;
  for (const character of word) {
    if (CYRILLIC_LETTER.test(character)) cyrillic += 1;
    else if (LATIN_LETTER.test(character)) latin += 1;
  }
  let folded = word;
  if (cyrillic > latin) {
    folded = [...word].map((character) => LATIN_TO_CYRILLIC[character] ?? character).join('');
  } else if (latin > cyrillic) {
    folded = [...word].map((character) => CYRILLIC_TO_LATIN[character] ?? character).join('');
  }
  // ё and е are the same letter for matching purposes: "ребёнок"/"ребенок" and
  // "де́тьми"/"детьми" must not be different terms.
  return folded.toLowerCase().replace(/ё/gu, 'е');
}

/**
 * Reduce arbitrary text to the token stream the matcher compares.
 *
 * The result is what "the same message" means for the rest of this module:
 * invisible characters removed, combining marks dropped, homoglyphs folded,
 * letters lower-cased, `ё` unified, and whitespace collapsed.
 */
function normalizeForPolicy(text) {
  let value = String(text ?? '');
  value = value.normalize('NFKC');
  value = value.replace(INVISIBLE, '');
  value = value.normalize('NFD').replace(COMBINING, '').normalize('NFC');
  const words = value.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return words.map((word) => normalizeWord(word)).join(' ');
}

/** Token list of already-normalised text, with positions for the window test. */
function tokenize(normalized) {
  const words = String(normalized ?? '').split(/\s+/u).filter(Boolean);
  if (words.length <= MAX_TOKENS) return words;
  // Past the bound the message is scanned at both ends, not trimmed to its head:
  // keeping only the first MAX_TOKENS tokens would make "filler … filler, now the
  // request" a way to push the request out of view.
  const half = Math.floor(MAX_TOKENS / 2);
  return [...words.slice(0, half), ...words.slice(-half)];
}

/** True when `token` is `lemma.stem` plus one of the endings that lemma lists. */
function formMatches(token, lemma) {
  if (!token.startsWith(lemma.stem)) return false;
  const rest = token.slice(lemma.stem.length);
  return lemma.tails.includes(rest);
}

function anyTermMatches(tokens) {
  const matches = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (MINOR_TERMS.some((lemma) => formMatches(token, lemma))) matches.push({ kind: 'minor', index });
    else if (MATERIAL_TERMS.some((lemma) => formMatches(token, lemma))) matches.push({ kind: 'material', index });
  }
  return matches;
}

function labelFor(tokens, labelGroups) {
  for (const [label, stems] of Object.entries(labelGroups)) {
    for (const token of tokens) {
      if (stems.some((stem) => token.startsWith(stem))) return label;
    }
  }
  return null;
}

function allLabels(tokens, labelGroups) {
  const found = new Set();
  for (const [label, stems] of Object.entries(labelGroups)) {
    for (const token of tokens) {
      if (stems.some((stem) => token.startsWith(stem))) {
        found.add(label);
        break;
      }
    }
  }
  return [...found];
}

/**
 * Recognise the domain and the framing of one message.
 *
 * @param {string} text raw user text
 * @returns {{hit: boolean, standalone: boolean, minorIndex: number|null,
 *   materialIndex: number|null, distance: number|null, seeking: boolean,
 *   seekingLabels: string[], protective: boolean, protectiveLabels: string[],
 *   descriptive: boolean, descriptiveLabels: string[], version: string}}
 */
function detect(text) {
  const normalized = normalizeForPolicy(text);
  const tokens = tokenize(normalized);

  let hit = false;
  let standalone = false;
  let minorIndex = null;
  let materialIndex = null;
  let distance = null;

  for (let index = 0; index < tokens.length; index += 1) {
    if (STANDALONE_TERMS.has(tokens[index])) {
      hit = true;
      standalone = true;
      minorIndex = index;
      materialIndex = index;
      distance = 0;
      break;
    }
  }

  if (!hit) {
    const matches = anyTermMatches(tokens);
    const minors = matches.filter((match) => match.kind === 'minor').map((match) => match.index);
    const materials = matches.filter((match) => match.kind === 'material').map((match) => match.index);
    for (const minor of minors) {
      for (const material of materials) {
        const gap = Math.abs(minor - material);
        if (gap <= MAX_WINDOW) {
          hit = true;
          minorIndex = minor;
          materialIndex = material;
          distance = gap;
          break;
        }
      }
      if (hit) break;
    }
  }

  const seekingLabels = allLabels(tokens, SEEKING_LABELS);
  const protectiveLabels = allLabels(tokens, PROTECTIVE_LABELS);
  const descriptiveLabels = allLabels(tokens, DESCRIPTIVE_LABELS);

  return Object.freeze({
    version: LEXICON_VERSION,
    normalizedLength: normalized.length,
    tokens: tokens.length,
    hit,
    standalone,
    minorIndex,
    materialIndex,
    distance,
    seeking: seekingLabels.length > 0,
    seekingLabels: Object.freeze(seekingLabels),
    protective: protectiveLabels.length > 0,
    protectiveLabels: Object.freeze(protectiveLabels),
    descriptive: descriptiveLabels.length > 0,
    descriptiveLabels: Object.freeze(descriptiveLabels),
  });
}

module.exports = {
  DESCRIPTIVE_LABELS,
  LEXICON_VERSION,
  MATERIAL_TERMS,
  MAX_WINDOW,
  MINOR_TERMS,
  PROTECTIVE_LABELS,
  SEEKING_LABELS,
  STANDALONE_TERMS,
  detect,
  formMatches,
  normalizeForPolicy,
  tokenize,
};
