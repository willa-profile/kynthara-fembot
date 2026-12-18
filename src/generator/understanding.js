'use strict';

const { neutralizeDiscordMarkdown } = require('../utils/discordMarkdown');

const { classify, detectLanguage, isQuestion, tokenize } = require('./classifier');

/**
 * Local text understanding for the rule-based engine.
 * It extracts a few useful signals (topic, keyword, question type, sentiment,
 * simple math, short follow-up context) using only dictionaries and rules.
 */

const TOPICS = {
  health: {
    label: { ru: 'самочувствие', en: 'health' },
    patterns: [
      'болит', 'болеть', 'болею', 'болезн*', 'здоров*', 'врач*', 'температур*',
      'кашел*', 'кашл*', 'насморк', 'голов*', 'сердц*', 'тошн*', 'простуда',
      'простудил*', 'аптек*', 'таблетк*', 'больниц*',
      'sick', 'ill', 'illness', 'doctor', 'pain', 'hurts', 'hurt', 'fever',
      'cough', 'health', 'hospital', 'medicine', 'headache', 'nausea',
    ],
  },
  food: {
    label: { ru: 'еда', en: 'food' },
    patterns: [
      'суп', 'пицц*', 'бургер*', 'паст*', 'шоколад*', 'конфет*', 'торт*',
      'кофе', 'чай', 'печенье', 'печеньк*', 'морожен*', 'ролл*', 'суши',
      'блин*', 'борщ*', 'картош*', 'яблок*', 'банан*', 'еда', 'едой', 'ем',
      'ел', 'ела', 'ели', 'кушал*', 'поел*', 'ням*', 'вкусн*',
      'food', 'soup', 'pizza', 'burger*', 'pasta', 'chocolate', 'candy',
      'cake', 'coffee', 'tea', 'cookie*', 'icecream', 'ice-cream', 'sushi',
      'pancake*', 'apple*', 'banana*', 'eat', 'eating', 'ate', 'tasty',
      'yummy', 'delicious',
    ],
  },
  games: {
    label: { ru: 'игры', en: 'games' },
    patterns: [
      'игра', 'игры', 'игру', 'игре', 'игрой', 'играю', 'играл*', 'играть',
      'игрок*', 'шахмат*', 'дота', 'доту', 'доте', 'доты', 'dota', 'кс2', 'кс',
      'контр-страйк', 'майнкрафт*', 'роблокс*', 'стим', 'steam', 'fortnite',
      'фортнайт', 'valorant', 'валорант',
      'game', 'games', 'gaming', 'gamer', 'play', 'playing', 'played', 'chess',
      'cs2', 'counter-strike', 'minecraft', 'roblox', 'fortnite', 'valorant',
    ],
  },
  music: {
    label: { ru: 'музыка', en: 'music' },
    patterns: [
      'музык*', 'песн*', 'слушаю', 'слушал*', 'спотифай', 'spotify', 'гитар*',
      'пианин*', 'концерт*', 'плеер*', 'наушник*', 'альбом*', 'трек*',
      'music', 'song*', 'listen*', 'spotify', 'guitar*', 'piano*', 'concert*',
      'headphone*', 'album*', 'track*', 'playlist*',
    ],
  },
  coding: {
    label: { ru: 'код', en: 'code' },
    patterns: [
      'код', 'кода', 'коду', 'кодом', 'коде', 'кодинг*', 'кодить', 'кодю',
      'программ*', 'программирую', 'питон*', 'python', 'javascript', 'js',
      'node', 'нода', 'дискорд*', 'discord', 'бот', 'бота', 'боты', 'ботом',
      'сайт*', 'веб*', 'html', 'css', 'git', 'github', 'ошибк*', 'баг*',
      'дебаг*', 'алгоритм*',
      'code', 'codes', 'coding', 'program*', 'python', 'javascript', 'js',
      'node', 'discord', 'bot', 'bots', 'website*', 'web*', 'html', 'css',
      'git', 'github', 'bug*', 'debug*', 'algorithm*', 'api',
    ],
  },
  study: {
    label: { ru: 'учёба', en: 'studying' },
    patterns: [
      'учеб*', 'учусь', 'учу', 'учиться', 'школ*', 'универ*', 'экзамен*',
      'урок*', 'домашк*', 'сессия', 'сессию', 'сессии', 'зачёт*', 'зачет*',
      'лекци*', 'студент*',
      'study', 'studying', 'school', 'university', 'college', 'exam*',
      'homework', 'lesson*', 'semester', 'lecture*', 'student*', 'test*',
    ],
  },
  work: {
    label: { ru: 'работа', en: 'work' },
    patterns: [
      'работ*', 'зарплат*', 'начальник*', 'офис*', 'смен*', 'коллег*',
      'проект*', 'дедлайн*', 'собеседован*', 'ваканси*',
      'work', 'working', 'job', 'salary', 'boss', 'office', 'shift*',
      'colleague*', 'project*', 'deadline*', 'interview*', 'career',
    ],
  },
  sleep: {
    label: { ru: 'сон', en: 'sleep' },
    patterns: [
      'сон', 'сна', 'сне', 'сонн*', 'спать', 'сплю', 'спишь', 'спал', 'спала',
      'спали', 'уснул*', 'выспал*', 'бессонниц*', 'кровать', 'подушк*',
      'одеял*', 'отдых*',
      'sleep', 'sleeping', 'slept', 'sleepy', 'nap', 'bed', 'pillow',
      'blanket', 'insomnia', 'rest', 'resting', 'tired',
    ],
  },
  weather: {
    label: { ru: 'погода', en: 'weather' },
    patterns: [
      'погод*', 'дожд*', 'снег*', 'солнц*', 'холодн*', 'жарко', 'ветер*',
      'мороз*', 'гроз*', 'туман*', 'облачн*', 'ясно',
      'weather', 'rain*', 'snow*', 'sunny', 'sun', 'cold', 'hot', 'wind*',
      'frost*', 'storm*', 'fog*', 'cloud*', 'warm',
    ],
  },
  pets: {
    label: { ru: 'питомцы', en: 'pets' },
    patterns: [
      'кот', 'кота', 'коту', 'коте', 'котом', 'котик*', 'кошк*', 'котенок*',
      'котёнок*', 'пес', 'пёс', 'пса', 'псу', 'псе', 'псом', 'собак*', 'щен*',
      'хомяк*', 'попуга*', 'животн*', 'питом*', 'птиц*', 'рыбк*',
      'cat', 'cats', 'kitten*', 'dog', 'dogs', 'puppy', 'puppies', 'pet',
      'pets', 'hamster*', 'parrot*', 'animal*', 'bird*', 'fish',
    ],
  },
  love: {
    label: { ru: 'любовь', en: 'love' },
    patterns: [
      'влюб*', 'любовь', 'любви', 'любовью', 'сердц*', 'отношен*', 'свидан*',
      'девушк*', 'парн*', 'парнем', 'парня', 'романтик*', 'поцелу*',
      'crush', 'romantic', 'relationship*', 'date', 'dating', 'girlfriend*',
      'boyfriend*', 'kiss*', 'heart*',
    ],
  },
  friends: {
    label: { ru: 'дружба', en: 'friendship' },
    patterns: [
      'друг', 'друга', 'другу', 'другом', 'друге', 'друзья', 'друзей',
      'друзьям', 'друзьями', 'дружб*', 'подруг*', 'приятел*', 'кореш*',
      'friend', 'friends', 'friendship', 'buddy', 'buddies', 'pal', 'pals',
    ],
  },
  family: {
    label: { ru: 'семья', en: 'family' },
    patterns: [
      'семья', 'семьи', 'семье', 'семью', 'семей*', 'мама', 'мамы', 'маме',
      'маму', 'мамой', 'мам', 'папа', 'папы', 'папе', 'папу', 'папой', 'пап',
      'брат', 'брата', 'брату', 'братом', 'брате', 'братья', 'сестр*',
      'родител*', 'бабушк*', 'дедушк*',
      'family', 'mom', 'mother', 'dad', 'father', 'brother*', 'sister*',
      'parent*', 'grandma', 'grandpa', 'grandmother', 'grandfather',
    ],
  },
  movies: {
    label: { ru: 'кино', en: 'movies' },
    patterns: [
      'фильм*', 'кино', 'сериал*', 'аниме', 'мульт*', 'серию', 'серия',
      'серии', 'актёр*', 'актер*',
      'movie*', 'film*', 'series', 'anime', 'cartoon*', 'tv show', 'tv shows',
      'episode*', 'actor*',
    ],
  },
  books: {
    label: { ru: 'книги', en: 'books' },
    patterns: [
      'книг*', 'роман*', 'читаю', 'читал*', 'повесть', 'повести', 'автор*',
      'страниц*', 'библиотек*', 'литератур*',
      'book*', 'novel*', 'reading', 'read', 'author*', 'page*', 'library',
      'literature',
    ],
  },
  sport: {
    label: { ru: 'спорт', en: 'sport' },
    patterns: [
      'спорт*', 'трениров*', 'тренируюсь', 'зал', 'бег', 'бегаю', 'бегал*',
      'футбол*', 'баскетбол*', 'волейбол*', 'йог*', 'плаван*', 'велосипед*',
      'кроссовк*',
      'sport*', 'gym', 'workout*', 'run', 'running', 'football', 'soccer',
      'basketball', 'volleyball', 'yoga', 'swim*', 'bike*', 'cycling',
    ],
  },
  travel: {
    label: { ru: 'путешествия', en: 'travel' },
    patterns: [
      'путешеств*', 'поездк*', 'отпуск*', 'море', 'моря', 'морем', 'пляж*',
      'самолёт*', 'самолет*', 'поезд*', 'отел*', 'туризм', 'билет*',
      'travel*', 'trip*', 'vacation*', 'holiday*', 'sea', 'beach*', 'plane*',
      'train*', 'hotel*', 'tourism', 'ticket*',
    ],
  },
  internet: {
    label: { ru: 'интернет', en: 'internet' },
    patterns: [
      'интернет*', 'ютуб*', 'youtube', 'тикток*', 'tiktok', 'твиттер*',
      'twitter', 'телеграм*', 'telegram', 'соцсет*', 'мем*', 'ютубер*',
      'internet', 'youtube', 'tiktok', 'twitter', 'telegram', 'social media',
      'meme*', 'influencer*',
    ],
  },
};

const TOPIC_REACTIONS = {
  health: {
    ru: ['важно', 'поправляйся', 'береги себя'],
    en: ['important', 'get well', 'take care'],
  },
  food: {
    ru: ['вкусно', 'ням-ням', 'хочется попробовать'],
    en: ['tasty', 'yum', 'I want to try it'],
  },
  games: {
    ru: ['весело', 'азартно', 'классно'],
    en: ['fun', 'exciting', 'cool'],
  },
  music: {
    ru: ['красиво', 'музыкально', 'здорово'],
    en: ['beautiful', 'musical', 'great'],
  },
  coding: {
    ru: ['умно', 'технологично', 'люблю код'],
    en: ['smart', 'techy', 'I love code'],
  },
  study: {
    ru: ['усердно', 'ты молодец', 'важно'],
    en: ['hard work', 'you got this', 'important'],
  },
  work: {
    ru: ['серьёзно', 'не переутомляйся', 'ты справишься'],
    en: ['serious', 'do not overwork', 'you got this'],
  },
  sleep: {
    ru: ['сонно и уютно', 'отдохни', 'сладких снов'],
    en: ['cozy', 'rest well', 'sweet dreams'],
  },
  weather: {
    ru: ['загадочно', 'пусть будет солнечно', 'одевайся тепло'],
    en: ['mysterious', 'hope it is sunny', 'stay warm'],
  },
  pets: {
    ru: ['милота', 'пушисто', 'обожаю животных'],
    en: ['cute', 'fluffy', 'I love animals'],
  },
  love: {
    ru: ['романтично', 'сердечки', 'это мило'],
    en: ['romantic', 'hearts', 'that is sweet'],
  },
  friends: {
    ru: ['здорово', 'дружба важна', 'вы классные'],
    en: ['great', 'friendship matters', 'you rock'],
  },
  family: {
    ru: ['тепло', 'семья важна', 'обнимаю'],
    en: ['warm', 'family matters', 'hugs'],
  },
  movies: {
    ru: ['интересно', 'люблю кино', 'что посмотрел?'],
    en: ['interesting', 'I love movies', 'what did you watch?'],
  },
  books: {
    ru: ['уютно', 'люблю книги', 'что читаешь?'],
    en: ['cozy', 'I love books', 'what are you reading?'],
  },
  sport: {
    ru: ['бодро', 'ты молодец', 'сила!'],
    en: ['energetic', 'you rock', 'strong!'],
  },
  travel: {
    ru: ['романтично', 'здорово', 'хочу туда'],
    en: ['romantic', 'great', 'I want to go'],
  },
  internet: {
    ru: ['любопытно', 'осторожно с лентой', 'контент!'],
    en: ['curious', 'careful with the feed', 'content!'],
  },
};

const WEAK_TOPIC_WORDS = new Set([
  'ем', 'ел', 'ела', 'ели', 'кушал', 'кушала', 'поел', 'поела',
  'играю', 'играл', 'играла', 'играли', 'играть', 'play', 'playing', 'played',
  'слушаю', 'слушал', 'слушала', 'listen', 'listening',
  'читаю', 'читал', 'читала', 'read', 'reading',
  'программирую', 'кодю', 'кодинг', 'coding', 'programming', 'program',
  'работаю', 'working', 'work',
  'учусь', 'учу', 'study', 'studying',
  'сплю', 'спал', 'спала', 'спали', 'sleeping', 'sleep', 'slept',
  'бегаю', 'тренируюсь', 'run', 'running', 'train', 'training',
  'путешествую', 'travel', 'traveling', 'travelling',
  'болею', 'болит', 'sick', 'hurt',
  'смотрю', 'смотрел', 'смотрела', 'watch', 'watching',
  'пишу',
]);

const STOPWORDS = new Set([
  // Russian
  'и', 'в', 'во', 'не', 'что', 'он', 'на', 'я', 'с', 'со', 'как', 'а', 'то',
  'все', 'всё', 'она', 'так', 'его', 'но', 'да', 'ты', 'к', 'у', 'же', 'вы',
  'за', 'бы', 'по', 'только', 'ее', 'её', 'мне', 'было', 'вот', 'от', 'меня',
  'еще', 'ещё', 'нет', 'о', 'из', 'ему', 'теперь', 'когда', 'даже', 'ну',
  'вдруг', 'ли', 'если', 'уже', 'или', 'ни', 'быть', 'был', 'была', 'были',
  'него', 'до', 'вас', 'вам', 'ведь', 'там', 'потом', 'себя', 'ничего', 'ей',
  'может', 'они', 'тут', 'где', 'есть', 'надо', 'ней', 'для', 'мы', 'тебя',
  'их', 'чем', 'была', 'сам', 'чтоб', 'без', 'будто', 'чего', 'раз', 'тоже',
  'себе', 'под', 'будет', 'ж', 'тогда', 'кто', 'этот', 'того', 'потому',
  'этого', 'какой', 'совсем', 'ним', 'здесь', 'этом', 'один', 'почти', 'мой',
  'моя', 'моё', 'мое', 'тем', 'чтобы', 'нее', 'неё', 'сейчас', 'были', 'куда',
  'зачем', 'всех', 'никогда', 'можно', 'при', 'наконец', 'об', 'другой',
  'хоть', 'после', 'над', 'больше', 'тот', 'через', 'эти', 'нас', 'про',
  'всего', 'них', 'какая', 'много', 'разве', 'эту', 'впрочем', 'хорошо',
  'свою', 'этой', 'перед', 'иногда', 'лучше', 'чуть', 'том', 'нельзя',
  'такой', 'им', 'более', 'всегда', 'конечно', 'всю', 'между',
  'сегодня', 'вчера', 'завтра', 'сейчас', 'потом', 'очень', 'просто',
  'вообще', 'типа', 'короче', 'блин', 'ваще', 'эта', 'эти', 'те', 'та',
  'тут', 'здесь', 'пожалуйста', 'привет', 'пока', 'спасибо',
  'почему', 'зачем', 'сколько', 'который', 'которая', 'которое', 'которые',
  'можно', 'нужно', 'надо', 'хочешь', 'хочу', 'знаю', 'знаешь', 'думаю',
  'думаешь', 'кажется', 'делаешь', 'делаю', 'буду', 'будешь', 'будем',
  'грустно', 'грустный', 'грустная', 'плохо', 'тяжело', 'устал', 'устала',
  'обидно', 'счастлив', 'счастлива', 'радостно', 'рад', 'рада', 'люблю',
  'обожаю', 'милый', 'милая', 'лучший', 'лучшая', 'круто', 'супер', 'класс',
  'отлично', 'весело',
  // English
  'i', 'me', 'my', 'myself', 'we', 'our', 'ours', 'ourselves', 'you', 'your',
  'yours', 'yourself', 'yourselves', 'he', 'him', 'his', 'himself', 'she',
  'her', 'hers', 'herself', 'it', 'its', 'itself', 'they', 'them', 'their',
  'theirs', 'themselves', 'what', 'which', 'who', 'whom', 'this', 'that',
  'these', 'those', 'am', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'having', 'do', 'does', 'did', 'doing', 'a', 'an',
  'the', 'and', 'but', 'if', 'or', 'because', 'as', 'until', 'while', 'of',
  'at', 'by', 'for', 'with', 'about', 'against', 'between', 'into', 'through',
  'during', 'before', 'after', 'above', 'below', 'to', 'from', 'up', 'down',
  'in', 'out', 'on', 'off', 'over', 'under', 'again', 'further', 'then',
  'once', 'here', 'there', 'when', 'where', 'why', 'how', 'all', 'any', 'both',
  'each', 'few', 'more', 'most', 'other', 'some', 'such', 'no', 'nor', 'not',
  'only', 'own', 'same', 'so', 'than', 'too', 'very', 's', 't', 'can', 'will',
  'just', 'don', 'should', 'now', 'today', 'tomorrow', 'yesterday', 'really',
  'actually', 'maybe', 'please', 'gonna', 'wanna', 'kinda', 'thing', 'stuff',
  'happy', 'sad', 'glad', 'love', 'cute', 'best', 'great', 'awesome', 'tired',
  'm', 're', 've', 'll', 'd',
]);

const QUESTION_RULES = [
  {
    type: 'identity',
    patterns: [
      'кто ты', 'кто вы', 'ты кто', 'что ты такое', 'что ты за', 'как тебя зовут',
      'как вас зовут', 'твое имя', 'твое имя', 'ты бот', 'ты робот',
      'what are you', 'who are you', 'your name', 'are you a bot', 'are you human',
    ],
  },
  {
    type: 'capabilities',
    patterns: [
      'что ты умеешь', 'что умеешь', 'что ты можешь', 'что можешь',
      'твои возможности', 'что ты делаешь', 'what can you do', 'what do you do',
      'how do you work', 'commands',
    ],
  },
  {
    type: 'wellbeing',
    patterns: [
      'как дела', 'как делишки', 'как ты дела', 'как настроение', 'как сам',
      'как сама', 'как поживаешь', 'how are you', 'how do you feel',
      'how is it going', 'how are you doing',
    ],
  },
  {
    type: 'feelings',
    patterns: [
      'ты меня любишь', 'любишь меня', 'ты меня лю', 'do you love me',
      'do you like me', 'you love me',
    ],
  },
  {
    type: 'time',
    patterns: [
      'который час', 'сколько времени', 'сколько сейчас времени', 'what time',
      'current time', 'what is the time',
    ],
  },
  {
    type: 'date',
    patterns: [
      'какое сегодня число', 'какая сегодня дата', 'какая дата', 'какое число',
      'what date', 'what is the date', 'whats the date', "what's the date",
      'what day is it', 'today date', "today's date",
    ],
  },
  {
    type: 'location',
    patterns: ['где ты', 'ты где', 'where are you', 'where do you live'],
  },
];

const WEATHER_PATTERNS = ['погод*', 'weather', 'дожд*', 'rain*', 'снег*', 'snow*'];
const WHY_PATTERNS = ['почему', 'why'];

const FOLLOW_UP_PHRASES = [
  'а', 'а что', 'а как', 'а почему', 'а зачем', 'и', 'и что', 'и как',
  'и почему', 'ну', 'почему', 'зачем', 'как так', 'подробнее', 'расскажи',
  'расскажи ещё', 'расскажи еще', 'why', 'and', 'and what', 'what about',
  'really', 'how so', 'tell me more', 'more',
];

// "Who is X?", "X is", "and X?" are factual entity questions even when the
// user omits a question mark. They must reach the model instead of the local
// compliment/echo templates.
// \b is ASCII-only in JavaScript, so Cyrillic needs an explicit Unicode lookahead.
const ENTITY_QUESTION_PATTERN = /(?:кто\s+(?:такой|такая|такое|есть|это)|что\s+такое|что\s+за|это\s+(?:кто|что)|who\s+(?:is|was)|what\s+is)(?![\p{L}\p{N}])/iu;

function isEntityQuestion(input) {
  return ENTITY_QUESTION_PATTERN.test(String(input ?? '').trim());
}


const POSITIVE_WORDS = new Set([
  'спасибо', 'люблю', 'круто', 'супер', 'класс', 'отлично', 'ура', 'счастлив',
  'счастлива', 'рад', 'рада', 'весело', 'здорово', 'милый', 'милая', 'лучший',
  'лучшая', 'happy', 'glad', 'love', 'great', 'awesome', 'amazing', 'good',
  'nice', 'yay', 'wonderful', 'fantastic',
]);

const NEGATIVE_WORDS = new Set([
  'плохо', 'грустно', 'грустный', 'грустная', 'устал', 'устала', 'болит',
  'больно', 'обидно', 'тяжело', 'одиноко', 'ненавижу', 'ужасно', 'кошмар',
  'sad', 'bad', 'awful', 'terrible', 'hate', 'tired', 'hurt', 'lonely',
  'upset', 'depressed', 'horrible', 'miserable',
]);

function normalizeForMatch(input) {
  return String(input ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function matchPattern(tokens, text, pattern) {
  if (pattern.endsWith('*')) {
    const stem = pattern.slice(0, -1);
    return tokens.find((token) => token.startsWith(stem)) ?? null;
  }

  if (pattern.includes(' ') || pattern.includes('-')) {
    return text.includes(pattern) ? pattern : null;
  }

  return tokens.includes(pattern) ? pattern : null;
}

function matchTopic(tokens, text, topic) {
  let best = null;

  for (const pattern of topic.patterns) {
    const matched = matchPattern(tokens, text, pattern);
    if (!matched) continue;

    const weak = WEAK_TOPIC_WORDS.has(matched);
    const score = (weak ? 0 : 100) + matched.length;

    if (!best || score > best.score) best = { matched, weak, score };
  }

  return best;
}

function findTopics(tokens, text, lang) {
  const found = [];

  for (const [id, topic] of Object.entries(TOPICS)) {
    const match = matchTopic(tokens, text, topic);
    if (!match) continue;

    found.push({
      id,
      label: topic.label[lang],
      keyword: match.weak ? topic.label[lang] : match.matched,
      weak: match.weak,
      score: match.score,
    });
  }

  found.sort((left, right) => right.score - left.score);
  return found.slice(0, 3);
}

function extractKeywords(tokens, topic) {
  const result = [];
  const seen = new Set();

  for (const token of tokens) {
    if (token.length < 2) continue;
    if (/^\d+$/.test(token)) continue;
    if (STOPWORDS.has(token)) continue;
    if (seen.has(token)) continue;

    seen.add(token);
    result.push(token);

    if (result.length >= 3) break;
  }

  return result;
}

/**
 * The user's own words, quoted back - and therefore the user's own Markdown.
 *
 * The old filter removed `* _ ~ \` | > { }` and left `[`, `]`, `(`, `)`, so
 * `[click](https://evil.test)` was echoed as a working masked link. It also
 * rewrote URLs by pattern, which missed `[x](//evil.test)`. The shared
 * neutraliser unwraps the link and keeps the words.
 */
function buildEcho(input, lang) {
  // `@everyone` goes before neutralisation, while the `@` still marks it.
  const neutralized = neutralizeDiscordMarkdown(
    String(input ?? '').replace(/@(everyone|here)/gi, ' '),
    { maxLength: 0 },
  );
  let text = neutralized
    .replace(/```[\s\S]*?```/g, lang === 'ru' ? 'код' : 'code')
    .replace(/https?:\/\/\S+/gi, lang === 'ru' ? 'ссылка' : 'link')
    .replace(/@(everyone|here)/gi, '')
    .replace(/[«»"]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text.replace(/\s/g, '')) return null;

  if (text.length > 80) text = `${text.slice(0, 77).trimEnd()}...`;
  return text;
}

function extractMath(input) {
  const text = normalizeForMatch(input)
    .replace(/×/g, '*')
    .replace(/÷/g, '/')
    .replace(/,/g, '.');

  let expression = null;

  const cue = text.match(
    /(?:сколько\s+(?:будет|равно)?|посчитай|вычисли|what\s+is|how\s+much\s+is|calculate|solve)\s*([0-9().+\-*/\s]+)/i,
  );

  if (cue) {
    expression = cue[1].trim();
  } else {
    const candidate = text.replace(/[?=]+$/g, '').trim();
    if (/^[\d().+\-*/\s]+$/.test(candidate) && /[+*/]/.test(candidate)) {
      expression = candidate;
    }
  }

  if (!expression) return null;
  if (expression.length > 60) return null;
  if (!/^[\d().+\-*/\s]+$/.test(expression)) return null;

  const result = evaluateExpression(expression);
  if (result === null) return null;

  return {
    expression: expression.replace(/\s+/g, ' ').trim(),
    result: formatNumber(result),
    display: `${expression.replace(/\s+/g, ' ').trim()} = ${formatNumber(result)}`,
  };
}

function evaluateExpression(expression) {
  const source = expression.replace(/\s+/g, '');
  let index = 0;

  function parseExpression() {
    let value = parseTerm();

    while (index < source.length) {
      const operator = source[index];
      if (operator !== '+' && operator !== '-') break;
      index += 1;
      const right = parseTerm();
      value = operator === '+' ? value + right : value - right;
    }

    return value;
  }

  function parseTerm() {
    let value = parseUnary();

    while (index < source.length) {
      const operator = source[index];
      if (operator !== '*' && operator !== '/') break;
      index += 1;
      const right = parseUnary();
      if (operator === '/' && right === 0) throw new Error('division by zero');
      value = operator === '*' ? value * right : value / right;
    }

    return value;
  }

  function parseUnary() {
    if (source[index] === '+') {
      index += 1;
      return parseUnary();
    }
    if (source[index] === '-') {
      index += 1;
      return -parseUnary();
    }
    return parsePrimary();
  }

  function parsePrimary() {
    if (source[index] === '(') {
      index += 1;
      const value = parseExpression();
      if (source[index] !== ')') throw new Error('missing closing parenthesis');
      index += 1;
      return value;
    }

    const start = index;
    while (index < source.length && /[\d.]/.test(source[index])) index += 1;

    if (start === index) throw new Error('number expected');
    const token = source.slice(start, index);
    if ((token.match(/\./g) ?? []).length > 1) throw new Error('invalid number');

    const value = Number(token);
    if (!Number.isFinite(value)) throw new Error('invalid number');
    return value;
  }

  try {
    const value = parseExpression();
    if (index !== source.length || !Number.isFinite(value)) return null;
    return value;
  } catch {
    return null;
  }
}

function formatNumber(value) {
  if (Number.isInteger(value)) return String(value);
  return String(Math.round(value * 1e6) / 1e6);
}

// Constructing an Intl.DateTimeFormat is expensive, and these two helpers run on
// every analyseText() call, which runs more than once per message. The formatter
// depends only on the language, so build it once per language and reuse it.
const TIME_FORMATTERS = new Map();
const DATE_FORMATTERS = new Map();

function timeFormatter(lang) {
  const key = lang === 'ru' ? 'ru' : 'en';
  let formatter = TIME_FORMATTERS.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(key === 'ru' ? 'ru-RU' : 'en-US', { hour: '2-digit', minute: '2-digit' });
    TIME_FORMATTERS.set(key, formatter);
  }
  return formatter;
}

function dateFormatter(lang) {
  const key = lang === 'ru' ? 'ru' : 'en';
  let formatter = DATE_FORMATTERS.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(key === 'ru' ? 'ru-RU' : 'en-US', { day: 'numeric', month: 'long', year: 'numeric' });
    DATE_FORMATTERS.set(key, formatter);
  }
  return formatter;
}

function formatTime(now, lang) {
  const date = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  try {
    return timeFormatter(lang).format(date);
  } catch {
    return date.toISOString().slice(11, 16);
  }
}


function formatDate(now, lang) {
  const date = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  try {
    return dateFormatter(lang).format(date).replace(/\.$/, '');
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function detectQuestionType(text, isQ, math) {
  if (math) return 'math';

  for (const rule of QUESTION_RULES) {
    if (rule.patterns.some((pattern) => text.includes(pattern))) return rule.type;
  }

  if (/^(help|помощь|помоги|помогите|команды|commands)[!?. ]*$/.test(text)) {
    return 'capabilities';
  }

  if (isQ && WEATHER_PATTERNS.some((pattern) => matchPattern(tokenize(text), text, pattern))) {
    return 'weather';
  }

  if (isQ && WHY_PATTERNS.some((pattern) => text.includes(pattern))) {
    return 'why';
  }

  return isQ ? 'generic' : null;
}

function isFollowUpText(text, tokens) {
  if (tokens.length === 0 || tokens.length > 3) return false;

  const cleaned = text
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Only a bare continuation counts: "and why?", "tell me more".
  // "why is the sky blue?" is a full question, not a follow-up.
  return FOLLOW_UP_PHRASES.includes(cleaned);
}

function detectSentiment(category, tokens) {
  if (category === 'sad') return 'negative';
  if (category === 'happy' || category === 'compliment' || category === 'thanks') return 'positive';

  let score = 0;
  for (const token of tokens) {
    if (POSITIVE_WORDS.has(token)) score += 1;
    if (NEGATIVE_WORDS.has(token)) score -= 1;
  }

  if (score > 0) return 'positive';
  if (score < 0) return 'negative';
  return 'neutral';
}

/**
 * @param {unknown} input
 * @param {{previous?: object|null, now?: Date}} options
 */
function analyzeText(input, { previous = null, now = new Date() } = {}) {
  const original = typeof input === 'string' ? input.trim() : '';
  const text = normalizeForMatch(original);
  const tokens = tokenize(text);
  const lang = detectLanguage(original);
  const category = classify(original);

  const topics = findTopics(tokens, text, lang);
  const topic = topics[0] ?? null;
  const keywords = extractKeywords(tokens, topic);
  const keyword = topic?.keyword ?? keywords[0] ?? null;
  const echo = buildEcho(original, lang);
  const math = extractMath(original);
  const baseQuestion = isQuestion(tokens, text);
  const questionType = detectQuestionType(text, baseQuestion, math);
  const isQ = baseQuestion || Boolean(questionType);

  const previousKeyword = previous?.keyword ?? previous?.topicLabel ?? null;
  const followUp = Boolean(
    previousKeyword &&
    !topic &&
    !math &&
    isFollowUpText(text, tokens) &&
    (questionType === null || questionType === 'generic' || questionType === 'why'),
  );

  return {
    original,
    text,
    tokens,
    lang,
    category,
    topics,
    topic,
    keywords,
    keyword,
    echo,
    math,
    questionType,
    isQuestion: isQ,
    sentiment: detectSentiment(category, tokens),
    followUp,
    memoryUsed: followUp,
    previous,
    previousKeyword,
    previousTopicId: previous?.topicId ?? null,
    time: formatTime(now, lang),
    date: formatDate(now, lang),
  };
}

module.exports = {
  TOPICS,
  TOPIC_REACTIONS,
  STOPWORDS,
  WEAK_TOPIC_WORDS,
  ENTITY_QUESTION_PATTERN,
  analyzeText,
  buildEcho,
  isEntityQuestion,
  normalizeForMatch,
  extractMath,
  evaluateExpression,
};
