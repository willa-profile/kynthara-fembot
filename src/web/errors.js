'use strict';

const WEB_CODES = Object.freeze({
  DISABLED: 'WEB_DISABLED',
  INVALID_INPUT: 'WEB_INVALID_INPUT',
  INVALID_URL: 'WEB_INVALID_URL',
  BLOCKED_HOST: 'WEB_BLOCKED_HOST',
  BLOCKED_IP: 'WEB_BLOCKED_IP',
  DNS: 'WEB_DNS',
  TIMEOUT: 'WEB_TIMEOUT',
  TOO_LARGE: 'WEB_TOO_LARGE',
  TOO_MANY_REDIRECTS: 'WEB_TOO_MANY_REDIRECTS',
  HTTP: 'WEB_HTTP',
  NOT_FOUND: 'WEB_NOT_FOUND',
  RATE_LIMITED: 'WEB_RATE_LIMITED',
  UNSUPPORTED_CONTENT: 'WEB_UNSUPPORTED_CONTENT',
  PARSE: 'WEB_PARSE',
  NETWORK: 'WEB_NETWORK',
  // The caller cancelled: not a fault of the site, and never retried.
  ABORTED: 'WEB_ABORTED',
  // The per-retrieval cap on outgoing requests was reached.
  REQUEST_BUDGET: 'WEB_REQUEST_BUDGET',
});

class WebError extends Error {
  constructor(code, message, { cause, status, retryAfterMs, details } = {}) {
    super(message);
    this.name = 'WebError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
    if (status !== undefined) this.status = status;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
    if (details !== undefined) this.details = details;
  }
}

const FRIENDLY = {
  [WEB_CODES.DISABLED]: 'эта функция сейчас отключена в настройках бота~',
  [WEB_CODES.INVALID_INPUT]: 'проверь запрос: он выглядит слишком коротким или недопустимым.',
  [WEB_CODES.INVALID_URL]: 'это не похоже на обычную http(s)-ссылку. Пришли полный URL сайта.',
  [WEB_CODES.BLOCKED_HOST]: 'этот адрес запрещён: локальные и служебные хосты не открываю.',
  [WEB_CODES.BLOCKED_IP]: 'этот адрес ведёт во внутреннюю или служебную сеть, поэтому я его не открываю.',
  [WEB_CODES.DNS]: 'не удалось найти этот домен. Проверь ссылку.',
  [WEB_CODES.TIMEOUT]: 'сайт слишком долго не отвечает. Попробуй позже или другую ссылку.',
  [WEB_CODES.TOO_LARGE]: 'страница слишком большая, я не стала её скачивать целиком.',
  [WEB_CODES.TOO_MANY_REDIRECTS]: 'слишком много перенаправлений. Ссылка выглядит подозрительно.',
  [WEB_CODES.HTTP]: 'сайт вернул ошибку. Попробуй позже.',
  [WEB_CODES.NOT_FOUND]: 'ничего не нашла по этому запросу.',
  [WEB_CODES.RATE_LIMITED]: 'источник временно ограничил запросы. Подожди немного и повтори.',
  [WEB_CODES.UNSUPPORTED_CONTENT]: 'это не HTML/текст/RSS, такие файлы я не разбираю.',
  [WEB_CODES.PARSE]: 'не получилось разобрать страницу: возможно, она сломана или нестандартная.',
  [WEB_CODES.NETWORK]: 'не удалось подключиться к сайту. Проверь ссылку или попробуй позже.',
  [WEB_CODES.ABORTED]: 'запрос отменён — дальше по этой ссылке я не пойду.',
  [WEB_CODES.REQUEST_BUDGET]: 'на один вопрос ушло бы слишком много внешних запросов, поэтому остановилась на лимите.',
};

function friendlyWebError(error) {
  return FRIENDLY[error?.code] ?? 'что-то пошло не так при запросе к сайту~ попробуй ещё раз позже.';
}

module.exports = {
  FRIENDLY,
  WEB_CODES,
  WebError,
  friendlyWebError,
};
