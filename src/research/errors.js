'use strict';

const CODES = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  BIN_MISSING: 'BIN_MISSING',
  MODEL_MISSING: 'MODEL_MISSING',
  MODEL_NOT_FREE: 'MODEL_NOT_FREE',
  MODEL_CATALOG: 'MODEL_CATALOG',
  SEARCH_UNSUPPORTED: 'SEARCH_UNSUPPORTED',
  SEARCH_UNAVAILABLE: 'SEARCH_UNAVAILABLE',
  SEARCH_RATE_LIMITED: 'SEARCH_RATE_LIMITED',
  SEARCH_FALLBACK_BLOCKED: 'SEARCH_FALLBACK_BLOCKED',
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  FREE_TIER: 'FREE_TIER',
  RATE_LIMITED: 'RATE_LIMITED',
  TIMEOUT: 'TIMEOUT',
  CANCELLED: 'CANCELLED',
  BUSY: 'BUSY',
  SESSION_INVALID: 'SESSION_INVALID',
  WORKSPACE_INVALID: 'WORKSPACE_INVALID',
  OUTPUT_TOO_LARGE: 'OUTPUT_TOO_LARGE',
  EMPTY_RESULT: 'EMPTY_RESULT',
  OPENCODE_FAILED: 'OPENCODE_FAILED',
  POLICY_REFUSED: 'POLICY_REFUSED',
});

class ResearchError extends Error {
  constructor(code, message, { cause, details } = {}) {
    super(message);
    this.name = 'ResearchError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
    if (details !== undefined) this.details = details;
  }
}

const FRIENDLY = {
  [CODES.INVALID_INPUT]: 'ня, запрос пустой — напиши, что именно исследовать. :3',
  [CODES.BIN_MISSING]:
    'не нашла OpenCode CLI. Установи OpenCode или укажи путь к opencode.exe в OPENCODE_BIN.',
  [CODES.MODEL_MISSING]:
    'выбранная бесплатная модель OpenCode недоступна в этой установке. Проверь OPENCODE_RESEARCH_MODEL и каталог `opencode models`.',
  [CODES.MODEL_NOT_FREE]:
    'выбранная модель OpenCode сейчас не бесплатная. Исследование остановлено, чтобы не было платных запросов. Смени OPENCODE_RESEARCH_MODEL на бесплатную модель.',
  [CODES.MODEL_CATALOG]:
    'не удалось прочитать каталог моделей OpenCode. Проверь установку CLI.',
  [CODES.SEARCH_UNSUPPORTED]:
    'выбранный поисковый провайдер не поддерживается установленной версией OpenCode. Укажи поддерживаемый провайдер в OPENCODE_RESEARCH_SEARCH_PROVIDER.',
  [CODES.SEARCH_UNAVAILABLE]:
    'бесплатный поиск TinyFish недоступен. Добавь TINYFISH_API_KEY в локальный .env (Search и Fetch бесплатны в пределах лимитов). Платные провайдеры не используются.',
  [CODES.SEARCH_RATE_LIMITED]:
    'TinyFish временно ограничил поиск (лимит запросов). Подожди и повтори позже. Платный fallback не включаю.',
  [CODES.SEARCH_FALLBACK_BLOCKED]:
    'OpenCode попытался использовать другого поискового провайдера вместо TinyFish. Исследование остановлено, чтобы не было платных запросов.',
  [CODES.AUTH_REQUIRED]:
    'OpenCode просит авторизацию. Открой `opencode` в терминале и выполни `/connect`, затем выбери провайдера и бесплатную модель.',
  [CODES.FREE_TIER]:
    'OpenCode вернул 403 FreeTierError. Бесплатный доступ к модели ограничен. Останавливаюсь, без обхода ограничений и платных моделей.',
  [CODES.RATE_LIMITED]:
    'бесплатная модель OpenCode временно ограничила запросы (rate limit). Подожди и повтори позже. Платную модель не включаю.',
  [CODES.TIMEOUT]:
    'исследование заняло слишком много времени и было остановлено. Попробуй сузить запрос.',
  [CODES.CANCELLED]: 'исследование отменено. :3',
  [CODES.BUSY]:
    'сейчас уже идёт другое исследование. Подожди, пока оно закончится, или отмени его через `/research cancel`.',
  [CODES.SESSION_INVALID]:
    'исследовательская сессия OpenCode больше недоступна. Запусти `/research new` и повтори запрос.',
  [CODES.WORKSPACE_INVALID]:
    'рабочая папка исследования настроена небезопасно. Укажи отдельную папку в OPENCODE_RESEARCH_DIR.',
  [CODES.OUTPUT_TOO_LARGE]:
    'OpenCode вернул слишком большой объём данных. Попробуй более узкий запрос.',
  [CODES.EMPTY_RESULT]:
    'OpenCode завершился без отчёта. Попробуй ещё раз или переформулируй запрос.',
  [CODES.OPENCODE_FAILED]:
    'OpenCode не смог выполнить исследование. Подробности записаны в локальный лог.',
  [CODES.POLICY_REFUSED]:
    'этот запрос я не выполняю. Могу вместо этого подсказать, куда сообщить о проблеме и как защитить человека.',
};

function friendlyErrorMessage(error) {
  const code = error && typeof error === 'object' ? error.code : null;
  return FRIENDLY[code] || 'ой, исследование не получилось~ попробуй позже :3';
}

module.exports = { CODES, ResearchError, friendlyErrorMessage, FRIENDLY };
