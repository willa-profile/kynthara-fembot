'use strict';

const { codeBlocks, codingRequest } = require('../ai/coding');

const KNOWLEDGE_PATTERNS = [
  /\bknowledge base\b|\buploaded (?:document|file)\b|\b(?:in|from|according to) (?:the )?(?:document|file|notes)\b|\bsearch (?:my )?(?:documents|notes|knowledge)\b|\blocal (?:documents|knowledge)\b|\bsource\s*\d*\b|\b(?:find|search) (?:the )?sources\b/iu,
  /(?:в (?:мо[её]м |этом |загруженн\w* )?(?:документ\w*|файл\w*|баз\w* знаний|заметк\w*)|(?:по|согласно|из) (?:документ\w*|файл\w*|источник\w*|заметк\w*)|(?:найди|ищи) (?:в|по) (?:мо[её]м |загруженн\w* )?(?:документ\w*|файл\w*|баз\w* знаний|заметк\w*)|загруженн\w* документ\w*|локальн\w* баз\w* знаний|найди источники)/iu,
];

function classifyToolIntent(text, { privateOutput = false, analysis = {} } = {}) {
  const value = String(text ?? '');
  const knowledge = KNOWLEDGE_PATTERNS.some((pattern) => pattern.test(value));
  const memory = Boolean(privateOutput && /(?:remember|memory|what did i tell you|what do you remember|last time|мы обсуждали|помнишь|что я (?:говорил|говорила|просил|просила)|найди в памяти|в прошлый раз|моя память|my memory)/iu.test(value));
  const codeRequested = /(?:review|analy[sz]e|debug|inspect|check|find (?:bugs|issues)|syntax|проверь|разбери|проанализируй|найди (?:ошибк|проблем)|синтаксис|ревью)/iu.test(value);
  const code = codeRequested && (codeBlocks(value).length > 0 || codingRequest(value).active);
  const calculate = Boolean(privateOutput && (analysis.math || /(?:calculate|compute|вычисли|посчитай|сколько будет)/iu.test(value)));
  const runtime = /(?:runtime status|runtime diagnostics|health status|system status|состояни(?:е|я) runtime|статус (?:runtime|бота|ollama)|как работает бот сейчас|показатели runtime)/iu.test(value);
  return Object.freeze({ knowledge, memory, code, calculate, runtime });
}

module.exports = { classifyToolIntent, KNOWLEDGE_PATTERNS };
