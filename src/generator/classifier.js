'use strict';

/**
 * Local, rule-based message classifier. No LLM and no network access.
 * Labels are intentionally coarse: they only choose a cute response style.
 */

const LABELS = Object.freeze([
  'greeting',
  'question',
  'happy',
  'sad',
  'thanks',
  'compliment',
  'farewell',
  'generic',
]);

const WORDS = {
  thanks: {
    ru: ['спасибо', 'спасибки', 'спс', 'пасибо', 'благодарю', 'благодарность', 'дякую'],
    en: ['thanks', 'thank', 'thankyou', 'thx', 'ty', 'cheers', 'appreciate', 'grateful'],
  },
  farewell: {
    ru: [
      'пока', 'пока-пока', 'до свидания', 'до встречи', 'до скорого', 'прощай',
      'увидимся', 'спокойной ночи', 'доброй ночи', 'бай', 'ухожу', 'уезжаю',
      'мне пора', 'бывай',
    ],
    en: [
      'bye', 'bye-bye', 'goodbye', 'good-bye', 'see you', 'see ya', 'farewell',
      'good night', 'goodnight', 'cya', 'later', 'take care', 'leaving', 'gotta go',
    ],
  },
  greeting: {
    ru: [
      'привет', 'приветик', 'приветствую', 'здравствуй', 'здравствуйте', 'хай',
      'ку', 'привет-привет', 'доброе утро', 'добрый день', 'добрый вечер',
      'салют', 'йо', 'хелло', 'хеллоу', 'прив', 'здарова',
      // Common greetings that were simply missing, so a greeting was treated as
      // an ordinary statement and answered by a small model out of the blue.
      'салам', 'салам алейкум', 'ассалам', 'ассаламу алейкум', 'алейкум',
      'здрасьте', 'здорово', 'доброго дня', 'доброго времени', 'доброй ночи',
      'приветствую', 'хай-хай', 'хеллоу',
    ],
    en: [
      'hi', 'hello', 'hey', 'heya', 'hiya', 'howdy', 'greetings', 'yo', 'sup',
      'hai', 'hewwo', 'good morning', 'good afternoon', 'good evening', 'hello there',
    ],
  },
  sad: {
    ru: [
      'грустно', 'грустный', 'грустная', 'грущу', 'печально', 'печаль', 'тоска',
      'тоскливо', 'уныло', 'плохо', 'тяжело', 'устал', 'устала', 'одиноко',
      'одинокий', 'одинокая', 'плачу', 'плакать', 'рыдаю', 'депрессия', 'депресс',
      'обидно', 'жаль', 'болит', 'больно', 'не получается', 'всё плохо', 'все плохо',
      'несчастен', 'несчастна', 'рыдаю',
    ],
    en: [
      'sad', 'sadness', 'depressed', 'depression', 'unhappy', 'lonely', 'alone',
      'cry', 'crying', 'cried', 'upset', 'awful', 'terrible', 'horrible', 'hurt',
      'hurts', 'pain', 'tired', 'exhausted', 'miserable', 'heartbroken', 'miss you',
    ],
  },
  compliment: {
    ru: [
      'милый', 'милая', 'милое', 'милашка', 'красивый', 'красивая', 'симпатичный',
      'симпатичная', 'лучший', 'лучшая', 'умный', 'умная', 'умница', 'классный',
      'классная', 'крутой', 'крутая', 'хороший', 'хорошая', 'добрый', 'добрая',
      'замечательный', 'замечательная', 'очаровательный', 'очаровательная',
      'обожаю', 'люблю тебя', 'ты супер', 'ты молодец', 'ты лучший',
    ],
    en: [
      'cute', 'beautiful', 'pretty', 'handsome', 'smart', 'clever', 'best',
      'great', 'awesome', 'amazing', 'lovely', 'kind', 'sweet', 'adorable',
      'wonderful', 'fantastic', 'love you', 'you rock', 'well done', 'good job',
    ],
  },
  happy: {
    ru: [
      'ура', 'рад', 'рада', 'радостно', 'радость', 'счастлив', 'счастлива',
      'счастье', 'круто', 'супер', 'класс', 'отлично', 'весело', 'праздник',
      'получилось', 'удалось', 'повезло', 'люблю', 'обожаю', 'восторг',
      'хорошие новости', 'у меня всё хорошо',
    ],
    en: [
      'yay', 'happy', 'glad', 'great', 'awesome', 'amazing', 'excited', 'excitement',
      'wonderful', 'fantastic', 'love', 'yippee', 'woohoo', 'hooray', 'good news',
      'feeling good', 'so good', 'best day',
    ],
  },
};

const QUESTION_STARTERS = {
  ru: ['как', 'что', 'почему', 'зачем', 'когда', 'где', 'кто', 'какой', 'какая', 'какие', 'сколько', 'можно', 'могу', 'будешь', 'правда'],
  en: ['what', 'why', 'how', 'when', 'where', 'who', 'which', 'can', 'could', 'would', 'will', 'should', 'may', 'shall', 'is', 'are', 'am', 'do', 'does', 'did'],
};

const RU_LEADING_PARTICLES = new Set(['а', 'и', 'ну', 'ой', 'эх']);

function tokenize(text) {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function matchesWords(tokens, text, words) {
  for (const word of words) {
    if (word.includes(' ') || word.includes('-')) {
      if (text.includes(word)) return true;
    } else if (tokens.includes(word)) {
      return true;
    }
  }
  return false;
}

function isQuestion(tokens, text) {
  if (text.includes('?')) return true;
  if (text.includes('как дела') || text.includes('how are you')) return true;
  if (text.includes('что делаешь') || text.includes('what are you doing')) return true;

  const [first, second] = tokens;

  // Auxiliaries like "are"/"am"/"do" only start a question when they are the
  // first token, so "you are cute" and "I am happy" stay statements.
  if (QUESTION_STARTERS.en.includes(first)) return true;
  if (QUESTION_STARTERS.ru.includes(first)) return true;
  if (RU_LEADING_PARTICLES.has(first) && QUESTION_STARTERS.ru.includes(second)) return true;

  return false;
}

/**
 * @param {unknown} input
 * @returns {'greeting'|'question'|'happy'|'sad'|'thanks'|'compliment'|'farewell'|'generic'}
 */
function classify(input) {
  if (typeof input !== 'string') return 'generic';

  const text = input.trim().toLowerCase();
  if (!text) return 'generic';

  const tokens = tokenize(text);

  // Order matters: these intents are more specific than a generic question.
  if (matchesWords(tokens, text, WORDS.thanks.ru) || matchesWords(tokens, text, WORDS.thanks.en)) {
    return 'thanks';
  }

  if (matchesWords(tokens, text, WORDS.farewell.ru) || matchesWords(tokens, text, WORDS.farewell.en)) {
    return 'farewell';
  }

  if (matchesWords(tokens, text, WORDS.greeting.ru) || matchesWords(tokens, text, WORDS.greeting.en)) {
    return 'greeting';
  }

  if (matchesWords(tokens, text, WORDS.sad.ru) || matchesWords(tokens, text, WORDS.sad.en)) {
    return 'sad';
  }

  if (isQuestion(tokens, text)) return 'question';

  if (matchesWords(tokens, text, WORDS.compliment.ru) || matchesWords(tokens, text, WORDS.compliment.en)) {
    return 'compliment';
  }

  if (matchesWords(tokens, text, WORDS.happy.ru) || matchesWords(tokens, text, WORDS.happy.en)) {
    return 'happy';
  }

  return 'generic';
}

/**
 * Detects the response language from the incoming text.
 * Cyrillic wins ties; empty input defaults to Russian.
 */
function detectLanguage(input) {
  const text = String(input ?? '').replace(/```[\s\S]*?```|`[^`]*`|https?:\/\/\S+/g, ' ');
  const cyrillic = (text.match(/[а-яё]/gi) ?? []).length;
  const latin = (text.match(/[a-z]/gi) ?? []).length;

  if (cyrillic === 0 && latin === 0) return 'ru';
  // Russian prose often surrounds long English identifiers or product names.
  const russianWords = text.match(/[а-яё]{2,}/giu) ?? [];
  return russianWords.length >= 2 || cyrillic >= latin ? 'ru' : 'en';
}

module.exports = { LABELS, classify, detectLanguage, tokenize, isQuestion };
