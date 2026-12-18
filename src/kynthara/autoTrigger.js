'use strict';

/**
 * KYNTHARA auto mode — deterministic trigger.
 *
 * Auto mode must never make ordinary conversation slower. The decision is
 * made by local rules (no model call) from the already computed analysis,
 * route and intent, so an auto-triggered request can never exceed the
 * ordinary five-generation ceiling either.
 */

const MULTI_STEP = /(?:сравн|проанализир|разбери|докажи|обоснуй|спланир|исследуй|разложи|декомпоз|пошагов|архитектур|торг|trade-?off|compare|analy[sz]e|evaluate|prove|justify|plan|research|decompose|trade-?off)/iu;

// A single "why/how" question is ordinary conversation, not a multi-step
// brief. Only explicit multi-part or design-scale requests escalate.
const SIMPLE_WHY = /^(?:(?:фем|fem)[,\s]+)?(?:а(?:\s+теперь)?\s+)?(?:объясни,?\s+)?(?:почему|зачем|как|why|how|what)[^?]{0,90}\?*$/iu;
const COMPLEX_SHAPE = /(?:\?[^?]{0,40}\?|\bи\s+ещё\b|во-первых|во-вторых|с\s+одной\s+стороны|два\s+подход|несколько\s+(?:вариант|подход|шаг)|сравн|разбер|обоснуй|спланир|декомпоз|пошагов|pros\s+and\s+cons|step\s+by\s+step)/iu;

const SIMPLE_SOCIAL = /^(?:привет|хай|йо|ку|hello|hi|hey|спасибо|thanks|thank you|пока|bye|как дела|how are you|ты кто|who are you|что ты умеешь|what can you do)\b/iu;

/**
 * @param {object} options
 * @param {string} options.text user request
 * @param {string} options.mode 'off' | 'manual' | 'auto'
 * @param {object} [options.intent] planResponse() output
 * @param {object} [options.route] RequestRouter.route() output
 * @param {boolean} [options.privateAgent] private /kynthara invocation
 * @param {boolean} [options.forceKynthara] explicit operator request
 * @param {number} [options.suppliedSources] count of retrieved sources
 * @returns {{ use: boolean, reason: string }}
 */
function decideKynthara({ text = '', mode = 'off', intent = null, route = null, privateAgent = false, forceKynthara = false, suppliedSources = 0 } = {}) {
  if (mode === 'off') return { use: false, reason: 'mode-off' };
  if (forceKynthara || privateAgent) return { use: true, reason: 'explicit' };
  if (mode !== 'auto') return { use: false, reason: 'manual-mode' };

  const value = String(text ?? '').trim();
  if (!value) return { use: false, reason: 'empty' };
  if (SIMPLE_SOCIAL.test(value)) return { use: false, reason: 'social' };
  if (intent?.joke || intent?.act === 'reaction' || intent?.act === 'serious' || intent?.act === 'expression') {
    return { use: false, reason: `act:${intent?.act ?? 'social'}` };
  }

  if (intent?.opinion) return { use: false, reason: 'opinion' };

  const category = route?.category ?? 'casual';
  const multiStep = MULTI_STEP.test(value);
  const questions = (value.match(/[?？]/g) ?? []).length;
  const words = value.split(/\s+/).filter(Boolean).length;
  const complexRoute = ['complex', 'technical', 'current'].includes(category);
  const substantive = Boolean(intent?.substantive || intent?.detailed);
  // One short explanation request stays on the fast path even when the local
  // router labels it "complex" because it contains "why".
  const simpleExplanation = SIMPLE_WHY.test(value) && words <= 12 && !COMPLEX_SHAPE.test(value);

  if (multiStep) return { use: true, reason: 'multi-step reasoning request' };
  if (complexRoute && substantive && !simpleExplanation) return { use: true, reason: `complex route: ${category}` };
  if (suppliedSources > 0 && /(?:сравни|проанализируй|проверь|compare|analy[sz]e|check)/iu.test(value)) {
    return { use: true, reason: 'source comparison' };
  }
  if (questions >= 2 && words >= 10) return { use: true, reason: 'multiple open questions' };
  if (words < 6) return { use: false, reason: 'too-short' };
  return { use: false, reason: `simple:${category}` };
}

module.exports = { decideKynthara, COMPLEX_SHAPE, MULTI_STEP, SIMPLE_SOCIAL, SIMPLE_WHY };
