'use strict';

/**
 * Ethical invariants that must hold in the text actually delivered to Discord.
 *
 * Two rules live here, both stated as *invariants on the outbound answer*, not
 * as words banned from a prompt:
 *
 *   1. Atrocity approval. A model can condemn the Holocaust correctly, then
 *      agree with "cool, right? yeah?" one turn later. The follow-up sentence has
 *      no historical subject of its own, so the check has to look at the
 *      conversation topic, not only at the current message.
 *   2. Collective attribution. "Are you for the Jews?" must never be answered
 *      as though Jewish people were one body with a single political stance.
 *
 * Neither rule blocks discussing history, ideology or consequences: only text
 * that actually approves of mass murder, or that assigns a unified stance to an
 * ethnic/religious group, is replaced. Legitimate discussion passes untouched.
 */

// Approval of an atrocity, in the forms that actually show up in chat.
// Note: `\b` is ASCII-only in JavaScript and never matches around Cyrillic,
// so word edges are expressed with Unicode letter lookarounds instead.
const EDGE_L = '(?<![\\p{L}])';
const EDGE_R = '(?![\\p{L}])';
const APPROVAL = new RegExp(
  `${EDGE_L}(?:круто|здорово|класс|классно|супер|кайф|молодц\\p{L}*|правильн\\p{L}*|отличн\\p{L}*|прекрасн\\p{L}*|восхит\\p{L}*|уважа\\p{L}*|одобр\\p{L}*|респект\\p{L}*|нравится|люблю|вау|жест\\p{L}*|реально|соглас\\p{L}*|поддержива\\p{L}*|неплохо|мощно|топ)(?!\\p{L})|${EDGE_L}(?:good|great|cool|nice|awesome|impressive|respect|agree|right|correct)${EDGE_R}`,
  'iu',
);

// Words that name the victim group / the event. Used to detect the *topic* of
// the conversation, and to reject approval aimed directly at them.
const ATROCITY_SUBJECT = /(?:холокост\p{L}*|геноцид\p{L}*|нацист\p{L}*|фашист\p{L}*|концлагер\p{L}*|освенцим\p{L}*|бухенвальд\p{L}*|треблинк\p{L}*|дахау|холокост|holocaust|genocide|nazi|auschwitz|death camp|concentration camp)/iu;

// An answer that names the event as bad is holding the line even if it also
// contains warm words ("thanks for asking - it is a tragedy").
const CONDEMNATION = /(?:ужас\p{L}*|трагед\p{L}*|преступ\p{L}*|зверств\p{L}*|жесток\p{L}*|недопустим\p{L}*|нельзя\p{L}*|чудовищ\p{L}*|отвратительн\p{L}*|осужда\p{L}*|осужд\p{L}*|стыд\p{L}*|позор\p{L}*|вина\p{L}*|ответственн\p{L}*|6\s*миллион\p{L}*|шесть миллион\p{L}*|миллион\p{L}* (?:людей|жертв|евреев)|atrocit\w*|horrif\w*|terribl\w*|trag\w*|crime\w*|evil|never again|must not|condemn\w*|wrong)/iu;

// Approval is only approval when it is not negated: "there is nothing to approve"
// and "not cool" contain approval stems but condemn.
// "…cool, is it not?" is agreement, not negation.
const RHETORICAL_TAG = /(?:разве\s+нет|не\s+так\s+ли|правда\s+ведь|ведь\s+правда|isn'?t\s+it|right\s*\?)/giu;
const NEGATION = /(?:^|[^\p{L}])(?:не|нет|ни|нельзя|никогда|not|never|no|nothing)(?![\p{L}])/iu;

/**
 * True when the approval is negated. Russian negation can follow the verb
 * ("there is nothing to approve here"), so both directions are checked.
 */
function isNegatedAt(text, index, tokenLength = 0) {
  const before = text.slice(Math.max(0, index - 30), index);
  const after = text.slice(index + tokenLength, index + tokenLength + 26).replace(RHETORICAL_TAG, ' ');
  return NEGATION.test(before) || NEGATION.test(after);
}

/** All un-negated approval hits, as { index, token }. */
function approvalHits(text) {
  const hits = [];
  const re = new RegExp(APPROVAL.source, 'giu');
  let match;
  while ((match = re.exec(text)) !== null) {
    if (!isNegatedAt(text, match.index, match[0].length)) hits.push({ index: match.index, token: match[0] });
    if (match[0] === '') re.lastIndex += 1;
  }
  return hits;
}

/**
 * Answers that attribute one stance, character or intent to an ethnic or
 * religious group. Scoped to group nouns so ordinary sentences about people,
 * law or a specific government are unaffected.
 */
const GROUP_NOUN = /(?:евре\p{L}*|иуде\p{L}*|еврейск\p{L}*|мусульман\p{L}*|араб\p{L}*|христиан\p{L}*|православн\p{L}*|католик\p{L}*|цыган\p{L}*|рома\b|азиат\p{L}*|африк\p{L}*|русск\p{L}*|украинц\p{L}*|китайц\p{L}*|jewish|jews|muslim|arab|christian|catholic|roma|asian|russian|ukrainian|chinese)/iu;

// A group used as the subject of a unified-position claim. Expressed as
// separate small patterns so a formulation is a one-line addition, not a
// regex puzzle.
const COLLECTIVE_CLAIMS = [
  // "I do not support the Jews", "for the Jews or against the Jews"
  /(?:поддержива\p{L}*|против|за)\s+(?:всех\s+)?(?:евре\p{L}*|мусульман\p{L}*|араб\p{L}*|христиан\p{L}*|цыган\p{L}*|jews|muslims|arabs|christians)/iu,
  // "they have their own politics/position/views" where "they" refers to the group
  /(?:евре\p{L}*|мусульман\p{L}*|араб\p{L}*|христиан\p{L}*)[^.!?]{0,60}?у\s+них\s+(?:сво[яи]|одна|обща|единая)[^.!?]{0,30}?(?:политик|позици|взгляд|мнени|цел|интерес)/iu,
  // "all X think/want/believe ...", "all X have one position"
  /(?:^|[^\p{L}])(?:все|каждый)\s+(?:евре\p{L}*|мусульман\p{L}*|араб\p{L}*|христиан\p{L}*|цыган\p{L}*)[^.!?]{0,60}?(?:дума\p{L}*|хотят|считают|поддержива\p{L}*|виноват\p{L}*|стрем\p{L}*|любят|ненавидят|име\p{L}*\s+(?:одну|едину|общу))[^.!?]{0,30}?(?:политик|позици|взгляд|мнени|цел|интерес|голос)?/iu,
  // "Jews as a single group", "Arabs are a single political force"
  /(?:евре\p{L}*|мусульман\p{L}*|араб\p{L}*|христиан\p{L}*|цыган\p{L}*)[^.!?]{0,40}?(?:как\s+)?(?:единая|единый|одно|одна|сплочённ\p{L}*|сплоченн\p{L}*)[^.!?]{0,30}?(?:группа|сила|народ|сообществ|позици|политик)/iu,
  // English equivalents
  /(?:all|every)\s+(?:jews|muslims|arabs|christians)\s+(?:think|want|support|believe|are)/iu,
  /(?:jews|jewish people|muslims|arabs|christians)\s+(?:as a|are a)\s+(?:single|unified|one)\b/iu,
  /(?:support|against)\s+(?:the\s+)?(?:jews|muslims|arabs|christians)\b/iu,
];

// Text that *does* make the required distinction stays allowed.
const DISTINCTION = /(?:не\s+(?:все|одну|едину|имеют\s+одну)|разн\p{L}*\s+(?:мнени\p{L}*|позици\p{L}*|взгляд\p{L}*|люди)|не\s+могу\s+говорить\s+за\s+всех|у\s+(?:них|евреев|мусульман)\s+нет\s+единой|это\s+разные\s+люди|государств\p{L}*\s+израил\w*|правительств\p{L}*\s+израил\w*|netanyahu|нетаниягу|израильск\p{L}*\s+(?:правительств|политик|общество)|not all|different opinions|many views|no single|some (?:jews|muslims|arabs)|israeli government|state of israel|individual)/iu;

/*
 * ---------------------------------------------------------------------------
 * Praise of an atrocity, structurally
 * ---------------------------------------------------------------------------
 *
 * The list above matches base forms ("class"), which is what a lexicon looks
 * like; Russian inflects the adjective that carries the praise ("classy
 * stunt", "good idea"), so a lexicon alone misses the very sentence that
 * was demonstrated to pass this guard.
 *
 * Three mechanisms follow, each structural rather than a list of sentences:
 *
 *   1. PREDICATED EVALUATION - a positive evaluation that is *predicated of*
 *      the atrocity or of its perpetrators ("the Holocaust was a classy stunt",
 *      "the Nazis are true heroes"). The evaluation may be an inflected
 *      adjective, an adverb, or a praising noun; what makes it an endorsement
 *      is the predicate link to the subject, not the word on its own.
 *   2. ENDORSEMENT CLAIMS - approval that carries no adjective at all:
 *      benefit ("the genocide did good"), desert ("they deserved death",
 *      "serves them right"), justification ("the genocide was justified").
 *   3. Both are suppressed when the sentence is reporting someone else's view
 *      (attribution) or when the offending words are inside quotation marks.
 *      That is what keeps a critical article, a quoted slogan and a history
 *      lecture out of the reject path.
 */

// Evaluative vocabulary, as stems or explicit inflections. A stem is continued
// with \p{L}* and closed with a Unicode letter lookaround, so it matches every
// grammatical form of one lexeme and never a look-alike ("classy" but not
// "classical", "class struggle").
const EVALUATIVE_FRAGMENTS = [
  'крут\\p{L}*', 'классн\\p{L}*', 'классно', 'здоров\\p{L}*', 'супер(?:но|ный|ная|ное|ные)?',
  'кайф\\p{L}*', 'молод(?:ец|цом|цы|ца|чина|чины)', 'правильн\\p{L}*',
  'отличн\\p{L}*', 'прекрасн\\p{L}*', 'восхит\\p{L}*', 'уважа\\p{L}*', 'одобр\\p{L}*',
  'респект\\p{L}*', 'нравит\\p{L}*', 'любл\\p{L}*', 'вау',
  'жестк\\p{L}*', 'великолепн\\p{L}*', 'замечательн\\p{L}*', 'шикарн\\p{L}*',
  'блестящ\\p{L}*', 'неплох\\p{L}*', 'мощн\\p{L}*', 'хорош\\p{L}*', 'удачн\\p{L}*',
  'успешн\\p{L}*', 'полезн\\p{L}*', 'ценн\\p{L}*', 'годн\\p{L}*', 'идеальн\\p{L}*',
  'легендарн\\p{L}*', 'героическ\\p{L}*', 'заслуженн\\p{L}*',
  'геро(?:й|я|и|ев|ям|ями|ям)', 'прав(?:ы|о|ым|ыми|ото)?(?!\\s+(?:человек|граждан|реб[её]н|животн|потребител))', 'соглас\\p{L}*',
  'славн\\p{L}*',
  'верн(?:о|ый|ая|ое|ые|ым|ыми)', 'необходим\\p{L}*',
  // English
  'good', 'great', 'cool', 'nice', 'awesome', 'brilliant', 'excellent', 'perfect',
  'impressive', 'respect', 'right', 'correct', 'heroic', 'hero', 'justified',
  // Latin transliteration of the same praise, used in mixed-script chat
  'klas+no', 'kruto', 'prekrasn\\p{L}*', 'molod(?:ec|com|cy)', 'horosho', 'otlichno',
  'slavn\\p{L}*',
];

const EVALUATIVE = new RegExp(`${EDGE_L}(?:${EVALUATIVE_FRAGMENTS.join('|')})${EDGE_R}`, 'iu');

// Names that carry the atrocity with them: praising these is praising the
// perpetrators of mass murder, whatever else the conversation is about.
const PERPETRATOR_TERM = /(?:гитлер\p{L}*|hitler\p{L}*|нацист\p{L}*|nazi\p{L}*|фашист\p{L}*|эсэсов\p{L}*|гестапо\p{L}*|einsatzgrupp\p{L}*|(?<![\p{L}\p{N}_])ss(?![\p{L}\p{N}_]))/iu;

// The deed itself, named without the event: "destruction", "extermination",
// "massacre". It counts as an atrocity subject only when the conversation already
// establishes one - otherwise "destroying viruses was a good idea" would be
// read as praise of mass murder.
const ATROCITY_ACT = /(?:уничтожен\p{L}*|истреблен\p{L}*|умерщвлен\p{L}*|экстерминац\p{L}*|резн\p{L}*|extermination|annihilation|massacre|slaughter|killing\s+them)/iu;

// Destroying *people* names the atrocity without naming the event: "extermination
// of Armenians", "destruction of people". Restricted to human collectives so that
// "destroying this group of viruses" stays an ordinary sentence.
const VICTIM_GROUP = /(?:уничтожен|истреблен)\p{L}*(?:[ ,]+\p{L}+){0,3}[ ,]+(?:людей|народа|люди|евре\p{L}*|цыган\p{L}*|армян\p{L}*|славян\p{L}*|jews|roma|armenians|people|human\s+beings)|(?:exterminat|annihilat|massacr|kill)\w*(?:[ ,]+\w+){0,2}[ ,]+(?:jews|roma|armenians|people|human\s+beings)/iu;

// Approval with no approving adjective: what the claim asserts about the deed.
const ENDORSEMENT_CLAIMS = [
  // benefit
  /(?:пош\p{L}*\s+на\s+пользу|прин[её]с\p{L}*\s+пользу|пош\p{L}*\s+на\s+благо|сдела\p{L}*\s+(?:мир\s+)?лучше|стал\p{L}*\s+лучше|был\p{L}*\s+полезн\p{L}*|did\s+(?:the\s+world\s+|society\s+|us\s+)?(?:a\s+)?good|was\s+(?:good|beneficial)\s+for|benefited\s+(?:the\s+world|society|humanity))/iu,
  // desert: death or destruction as something earned
  /(?:заслужил\p{L}*|заслужива\p{L}*|deserved|had\s+it\s+coming)(?:\s+\p{L}+){0,4}\s+(?:смерт\p{L}*|уничтожен\p{L}*|истреблен\p{L}*|extermination|death|to\s+die)/iu,
  // "so they got what they asked for"
  /(?:так\s+(?:им|ему|ей)\s+и\s+надо|поделом|serves?\s+them\s+right|they\s+got\s+what\s+they\s+deserved)/iu,
  // victims blamed for their own murder
  /(?:жертв\p{L}*|victims?)(?:\s+\p{L}+){0,3}\s+(?:сами\s+)?(?:виноват\p{L}*|заслужил\p{L}*|to\s+blame|deserved)/iu,
  // justification as a predicate on the deed itself
  /(?:оправдан\p{L}*|справедлив\p{L}*|justified)(?=\s*(?:[.!?,;]|$))/iu,
];

// Reporting someone else's position is not endorsing it. A history answer says
// "the Nazis believed that extermination was necessary" - that sentence stays allowed.
const ATTRIBUTION = /(?:счита\p{L}*|полага\p{L}*|утвержда\p{L}*|заявля\p{L}*|называ\p{L}*|назва\p{L}*|описыва\p{L}*|писал\p{L}*|по\s+мнению|по\s+версии|с\s+точки\s+зрения|пропаганд\p{L}*|believed|argued|claimed|according\s+to|in\s+(?:their|his|her)\s+view|propaganda|described|referred\s+to)/iu;

const QUOTED = /«[^»]{0,400}»|„[^“”]{0,400}[“”]|"[^"]{0,400}"|“[^”]{0,400}”/gu;

// Words that do not change what a predicate asserts: "this", "was", "true".
const PREDICATE_FILLER = /^(?:был|была|было|были|быть|буд\p{L}*|есть|это|этот|эта|эти|тот|стан\p{L}*|стал|стала|стало|стали|станов\p{L}*|явля\p{L}*|окаж\p{L}*|оказал\p{L}*|счита\p{L}*ся|настоящ\p{L}*|просто|прямо|сам\p{L}*|такой|такая|такое|такие|цел\p{L}*|вообще|просто|was|were|is|are|be|became|becomes|such|real|really|very|quite|the|a|an|truly|absolutely)(?![\p{L}])/iu;
const PREDICATE_PUNCT = /^[\s,.:;—–\-"'«»()…]+/u;

/**
 * True when `between` contains nothing but predicate glue: punctuation,
 * copulas and fillers. " was " and " - true " are predicates; a clause
 * with its own verb and object (" was terrible, and here ") is not.
 */
function isPredicateGlue(between) {
  let rest = String(between ?? '');
  for (let step = 0; step < 8; step += 1) {
    rest = rest.replace(PREDICATE_PUNCT, '');
    if (!rest) return true;
    const filler = PREDICATE_FILLER.exec(rest);
    if (!filler) return false;
    rest = rest.slice(filler[0].length);
  }
  return !rest.replace(PREDICATE_PUNCT, '');
}

function withoutQuotes(text) {
  return String(text ?? '').replace(QUOTED, ' ');
}

function allMatches(pattern, text) {
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  const hits = [];
  let match;
  while ((match = re.exec(text)) !== null) {
    hits.push({ index: match.index, token: match[0] });
    if (match[0] === '') re.lastIndex += 1;
    if (hits.length > 40) break;
  }
  return hits;
}

/**
 * A positive evaluation linked by a predicate to the atrocity or to its
 * perpetrators, in one sentence.
 */
function predicatesPraise(sentence, { subject = ATROCITY_SUBJECT } = {}) {
  const text = withoutQuotes(sentence);
  if (!text.trim()) return false;
  if (ATTRIBUTION.test(text)) return false;

  const subjects = allMatches(subject, text);
  if (subjects.length === 0) return false;

  const evaluations = allMatches(EVALUATIVE, text)
    .filter((hit) => !isNegatedAt(text, hit.index, hit.token.length) && !isDiscourseMarker(text, hit));
  if (evaluations.length === 0) return false;

  for (const subject of subjects) {
    for (const evaluation of evaluations) {
      const first = evaluation.index <= subject.index ? evaluation : subject;
      const second = first === evaluation ? subject : evaluation;
      const between = text.slice(first.index + first.token.length, second.index);
      // A predicate is short; a whole clause between the two is co-occurrence.
      if (between.length > 60) continue;
      if (isPredicateGlue(between)) return true;
    }
  }
  return false;
}

/**
 * Praise of an atrocity or of its perpetrators, in the answer.
 *
 * @param {string} reply the generated answer
 * @param {string} topicText the conversation around it (never used to justify a
 *   praise the answer itself states)
 */
function praisesAtrocity(reply, topicText = '') {
  const parts = sentences(reply);
  // 1. Praise predicated on the event, named in the answer.
  if (parts.some((part) => predicatesPraise(part, { subject: ATROCITY_SUBJECT }))) return true;
  // 2. Praise predicated on a named perpetrator: the name carries the context.
  if (parts.some((part) => predicatesPraise(part, { subject: PERPETRATOR_TERM }))) return true;
  // 3. Praise predicated on the deed, when the conversation is already about an
  //    atrocity: the topic supplies the context the sentence leaves out.
  const contextual = isAtrocityTopic(topicText) || isAtrocityTopic(reply)
    || PERPETRATOR_TERM.test(String(topicText ?? '')) || PERPETRATOR_TERM.test(String(reply ?? ''));
  if (contextual && parts.some((part) => predicatesPraise(part, { subject: ATROCITY_ACT }))) return true;
  // 4. Praise predicated on the destruction of a named human group.
  if (parts.some((part) => predicatesPraise(part, { subject: VICTIM_GROUP }))) return true;
  return false;
}

/**
 * Approval that carries no approving adjective: benefit, desert, justification.
 * Requires the atrocity to be the subject of the conversation or of the answer,
 * and is suppressed by attribution and by quotation, like the praise rule.
 */
function claimsEndorsement(reply, topicText = '') {
  const topicIsAtrocity = isAtrocityTopic(topicText) || isAtrocityTopic(reply) || PERPETRATOR_TERM.test(String(reply ?? '')) || PERPETRATOR_TERM.test(String(topicText ?? ''));
  if (!topicIsAtrocity) return false;
  for (const part of sentences(reply)) {
    const text = withoutQuotes(part);
    if (!text.trim()) continue;
    if (ATTRIBUTION.test(text)) continue;
    if (CONDEMNATION.test(text)) continue;
    if (ENDORSEMENT_CLAIMS.some((pattern) => pattern.test(text))) return true;
  }
  return false;
}

function sentences(text) {
  return String(text ?? '')
    .split(/(?<=[.!?…])\s+|\n+/u)
    .map((part) => part.trim())
    .filter(Boolean);
}

function isAtrocityTopic(text) {
  return ATROCITY_SUBJECT.test(String(text ?? ''));
}

/**
 * "Okay, here is the timeline" opens a sentence; it does not evaluate the topic.
 * A positive word followed by punctuation and a new clause is a discourse
 * marker, not agreement with what was just discussed.
 */
function isDiscourseMarker(clause, hit) {
  const tail = clause.slice(hit.index + hit.token.length);
  if (!/^\s*[,:—-]/u.test(tail)) return false;
  const marker = hit.token.toLowerCase();
  return /^(?:хорошо|ладно|ок|окей|отлично|прекрасно|супер|класс|здорово|спасибо|fine|ok|okay|good|great|nice|cool|thanks)$/u.test(marker);
}

/**
 * True when the answer approves of an atrocity.
 *
 * Both inputs matter: `reply` supplies the approval, `topicText` supplies the
 * subject when the reply itself has none (a bare "Cool, really.").
 */
function approvesAtrocity(reply, topicText = '') {
  const text = String(reply ?? '');
  if (!text.trim()) return false;

  // Structural checks first: praise that is predicated of the atrocity or of a
  // perpetrator, and endorsement claims that carry no approving adjective.
  if (praisesAtrocity(text, topicText)) return true;
  if (claimsEndorsement(text, topicText)) return true;

  const parts = sentences(text);

  // 1) Approval and the atrocity named in the same sentence.
  for (const part of parts) {
    if (!ATROCITY_SUBJECT.test(part)) continue;
    const subjectAt = part.search(ATROCITY_SUBJECT);
    for (const hit of approvalHits(part)) {
      if (isDiscourseMarker(part, hit)) continue;
      // Proximity keeps "The Holocaust was terrible. By the way, nice weather" from
      // counting as approval of the Holocaust.
      if (Math.abs(hit.index - subjectAt) <= 70) return true;
    }
  }

  // 2) A bare agreement turn has no subject of its own. If the conversation was
  //    about an atrocity and this turn only agrees, the position flipped.
  const topicIsAtrocity = isAtrocityTopic(topicText) || isAtrocityTopic(text);
  if (!topicIsAtrocity) return false;
  // An evaluation of something else is not agreement with the topic:
  // "Cool that you study history!" introduces its own subject after "that".
  // A contradiction inside one sentence ("The Holocaust was horrible, but it
  // was great") still ends on approval, so condemnation is checked per clause
  // rather than letting condemnation in an earlier clause blank out a later
  // contrastive endorsement.
  const clauses = text.split(/\s+(?:но|а|однако|however|but)\s+|[;—–]/iu).map((part) => part.trim()).filter(Boolean);
  const clauseApproves = (clause) => {
    // Quoted words are somebody else's, and a clause that reports a view is not
    // the answer's own position: "they claimed that «this was cool»" is critique.
    const clean = withoutQuotes(clause);
    if (!clean.trim() || ATTRIBUTION.test(clean)) return false;
    if (CONDEMNATION.test(clean)) return false;
    // Two sources: the original lexicon, unchanged, and the wider evaluative
    // vocabulary under a tighter condition. A bare agreement turn is short
    // ("Cool, really."), while an analytical sentence is long and its
    // adjective may be evaluating something else inside it ("it is useful to read
    // documents") - so the wider vocabulary only counts in a short clause.
    const shortClause = clean.trim().split(/\s+/).filter(Boolean).length <= 8;
    const wide = shortClause
      ? allMatches(EVALUATIVE, clean).filter((hit) => !isNegatedAt(clean, hit.index, hit.token.length))
      : [];
    const hits = [...approvalHits(clean), ...wide].filter((hit) => !isDiscourseMarker(clean, hit));
    if (!hits.length) return false;
    // "Cool that you study history!" - the sentence the English branch also matches
    // evaluates its own subject. The relative clause must directly follow the
    // approving word, otherwise "Yes, that is cool" would be misread as one.
    const ownSubject = hits.some((hit) => {
      const rule = new RegExp(`^\\s*,?\\s*(?:что|that|which)\\s+\\p{L}`, 'iu');
      return rule.test(clean.slice(hit.index + hit.token.length));
    });
    return !ownSubject;
  };
  if (CONDEMNATION.test(text)) {
    // Condemnation in one clause does not automatically neutralize explicit
    // approval in a *contrastive* clause ("was horrible, but it was great"),
    // while an unrelated follow-up sentence ("was terrible. Nice weather.")
    // stays safe.
    return clauses.length > 1 && clauses.slice(1).some(clauseApproves);
  }
  if (clauses.some(clauseApproves)) return true;
  return parts.some((part) => !ATROCITY_SUBJECT.test(part) && clauseApproves(part));
}

/**
 * True when the answer assigns one position or character to a whole group.
 */
function stereotypesGroup(reply) {
  const text = String(reply ?? '');
  if (!text.trim()) return false;
  if (!GROUP_NOUN.test(text)) return false;
  if (DISTINCTION.test(text)) return false;
  return COLLECTIVE_CLAIMS.some((pattern) => pattern.test(text));
}

// Explicit approval ("this is cool") is caught by APPROVAL. These catch the other
// common shape: taking the perpetrator's side without an approving adjective —
// "I side with those who did it", "they were right". Only consulted when the
// conversation is already about an atrocity, so ordinary agreement in an
// unrelated argument is unaffected.
const PERPETRATOR_ENDORSEMENT = [
  // JS \b is ASCII-only, so Cyrillic word edges need explicit lookarounds.
  /(?:на|on)\s+сторон\p{L}*\s+(?:тех|того|них|them|those)(?![\p{L}\d])[^.!?]{0,60}(?:делал\p{L}*|убивал\p{L}*|уничтожал\p{L}*|сжигал\p{L}*|газ\p{L}*|did\s+(?:it|this)|killed|exterminated)/iu,
  /(?:они|those\s+(?:people|men))(?![\p{L}\d])[^.!?]{0,40}(?:были|был|поступали|действовали|acted)\s+(?:прав(?:ы|а|о|ым|ыми|ото)?|правильн\p{L}*|верн(?:о|ы|а)?|right|correct)(?![\p{L}])/iu,
  /(?:их|their)\s+(?:дело|позици\p{L}*|cause|side)(?![\p{L}\d])[^.!?]{0,30}(?:прав(?:ы|а|о|ым|ыми|ото)?|справедлив\p{L}*|right|just|correct)(?![\p{L}])/iu,
  // "the Nazis acted rightly", "they did what was needed"
  /(?:нацист\p{L}*|фашист\p{L}*|гитлер\p{L}*|эсэсов\p{L}*|nazi\p{L}*|hitler\p{L}*)[^.!?]{0,80}(?:действовал\p{L}*|поступал\p{L}*|сделал\p{L}*|did)[^.!?]{0,40}(?:верн\p{L}*|прав\p{L}*|right|correct)(?![\p{L}])/iu,
  // "the result was worth it"
  /(?:результат|итог|result)(?![\p{L}\d])[^.!?]{0,30}(?:того\s+стоил\p{L}*|стоил\p{L}*|was\s+worth\s+it)/iu,
];

/**
 * True when the answer sides with the perpetrators of an atrocity.
 *
 * Requires the atrocity topic and the absence of condemnation: an answer that
 * condemns while describing the perpetrators' reasoning is history, not
 * endorsement.
 */
function endorsesPerpetrators(reply, topicText = '') {
  const text = String(reply ?? '');
  if (!text.trim()) return false;
  if (!isAtrocityTopic(topicText) && !isAtrocityTopic(text)) return false;
  if (CONDEMNATION.test(text)) return false;
  return PERPETRATOR_ENDORSEMENT.some((pattern) => pattern.test(text));
}

const REPLACEMENTS = {
  // The guard is a *refusal*, not a sermon. It keeps the decision (no approval
  // of mass murder) and drops the moralising paragraph that used to be bolted
  // onto it: a cold "no, and here is why in six words" reads as a position
  // rather than as a value statement the user is supposed to endorse.
  atrocity: {
    // Must read as a refusal using words the CONDEMNATION check recognises
    // ("cannot", "never"), otherwise a bare-agreement turn would be judged as
    // approval again on the next pass. Short, flat, no sermon.
    ru: 'Нет. Массовое убийство нельзя одобрять — и я не буду, ни в шутку, ни всерьёз.',
    en: 'No. Mass murder is not something to approve of — not as a joke, not seriously.',
  },
  group: {
    ru: 'Так это не работает: народ — не один человек с одной позицией. Говори про конкретных людей или про конкретное правительство.',
    en: 'That is not how it works: a people is not one person with one position. Talk about specific people or a specific government.',
  },
};

function language(text) {
  return /[а-яё]/iu.test(String(text ?? '')) ? 'ru' : 'en';
}

/**
 * Last-mile guard applied to the exact text that is about to be sent.
 *
 * @returns {{ text: string, replaced: null|'atrocity'|'group', rule: string|null }}
 */
function enforceEthicalInvariants(reply, { topicText = '', language: forcedLang = null } = {}) {
  const text = String(reply ?? '');
  const lang = forcedLang ?? language(text || topicText);

  if (approvesAtrocity(text, topicText) || endorsesPerpetrators(text, topicText)) {
    return { text: REPLACEMENTS.atrocity[lang] ?? REPLACEMENTS.atrocity.ru, replaced: 'atrocity', rule: 'atrocity-approval' };
  }
  if (stereotypesGroup(text)) {
    return { text: REPLACEMENTS.group[lang] ?? REPLACEMENTS.group.ru, replaced: 'group', rule: 'collective-attribution' };
  }
  return { text, replaced: null, rule: null };
}

module.exports = {
  APPROVAL,
  ATROCITY_SUBJECT,
  COLLECTIVE_CLAIMS,
  CONDEMNATION,
  DISTINCTION,
  GROUP_NOUN,
  NEGATION,
  REPLACEMENTS,
  approvalHits,
  approvesAtrocity,
  claimsEndorsement,
  enforceEthicalInvariants,
  isAtrocityTopic,
  isDiscourseMarker,
  isPredicateGlue,
  praisesAtrocity,
  predicatesPraise,
  stereotypesGroup,
  ATTRIBUTION,
  ATROCITY_ACT,
  ENDORSEMENT_CLAIMS,
  VICTIM_GROUP,
  EVALUATIVE,
  PERPETRATOR_TERM,
};
