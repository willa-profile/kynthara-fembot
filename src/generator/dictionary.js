'use strict';

/**
 * Local phrase pools for the rule-based text engine.
 * No network calls and no external generation services are used.
 */

const KAOMOJI = [
  'UwU',
  'OwO',
  'UwU',
  '(｡>ω<｡)',
  '(⁄ ⁄>⁄ ▽ ⁄<⁄ ⁄)',
  '(づ｡◕‿‿◕｡)づ',
  '(っ˘ω˘ς )',
  '(*^ω^*)',
  '(๑>ᴗ<๑)',
  '(≧◡≦)',
  '(✿◠‿◠)',
  '(´｡• ᵕ •｡`)',
  '( ´ ▽ ` ).｡ｏ♡',
  '(๑˃ᴗ˂)ﻭ',
  'nyaaa~',
  ':3',
  '^-^',
  '(｡･ω･｡)',
  '(◕‿◕✿)',
  '(灬º‿º灬)♡',
];

const GREETINGS = {
  ru: [
    'приветик',
    'ня-привет',
    'привет-привет',
    'hewwo',
    'приветствую',
    'хай',
    'йо-йо',
    'доброе утро',
    'добрый день',
    'добрый вечер',
    'салют',
    'прив',
    'ку-ку',
    'хеллоу',
  ],
  en: [
    'hewwo',
    'hi-hi',
    'hello hello',
    'hai',
    'hey there',
    'greetings',
    'good morning',
    'good afternoon',
    'good evening',
    'yo',
    'howdy',
    'heya',
    'hello',
    'hi',
  ],
};

const NICKNAMES = {
  ru: [
    'котик',
    'зайка',
    'солнышко',
    'милашка',
    'пушистик',
    'малыш',
    'сладкий',
    'звёздочка',
    'рыбка',
    'пирожочек',
    'няша',
    'дружочек',
    'котёнок',
    'ангелочек',
    'сонечко',
    'булочка',
  ],
  en: [
    'kitty',
    'bunny',
    'sunshine',
    'cutie',
    'fluffball',
    'little one',
    'sweetheart',
    'starshine',
    'pumpkin',
    'dear',
    'nya',
    'friend',
    'kitten',
    'angel',
    'honey',
    'cupcake',
  ],
};

const ENDINGS = {
  ru: ['UwU', 'ня~', ':3', 'OwO', '♡', 'мур~', 'ня-ня~', '~', 'UwU ♡', 'няу~'],
  en: ['UwU', 'nya~', ':3', 'OwO', '♡', 'murr~', 'nya-nya~', '~', 'UwU ♡', 'meow~'],
};

const FILLERS = {
  ru: [
    'ой-ой',
    'хм-хм',
    'мур-мур',
    'ня',
    'ой',
    'ах',
    'уиии',
    'тише-тише',
    'ну-ну',
    'вот так',
    'кажется',
    'ой как',
  ],
  en: [
    'oh-oh',
    'hmm-hmm',
    'murr-murr',
    'nya',
    'oh',
    'ah',
    'wheee',
    'there-there',
    'well-well',
    'just like that',
    'it seems',
    'oh my',
  ],
};

const HUGS = {
  ru: [
    '(づ｡◕‿‿◕｡)づ',
    '(づ￣ ³￣)づ',
    '(っ˘ω˘ς )',
    '(づ｡◕‿‿◕｡)づ ♡',
    '🤗',
    '🤗💕',
    '*обнимает крепко-крепко*',
    '*укутывает в пледик*',
    '*гладит по голове*',
    '*обнимашки на 100 секунд*',
    '(っ˘̩╭╮˘̩)っ',
    '♡( ◡‿◡ )',
  ],
  en: [
    '(づ｡◕‿‿◕｡)づ',
    '(づ￣ ³￣)づ',
    '(っ˘ω˘ς )',
    '(づ｡◕‿‿◕｡)づ ♡',
    '🤗',
    '🤗💕',
    '*hugs you tightly*',
    '*wraps you in a blanket*',
    '*headpats*',
    '*100-second hug*',
    '(っ˘̩╭╮˘̩)っ',
    '♡( ◡‿◡ )',
  ],
};

const REACTIONS = {
  greeting: {
    ru: ['ой, привет-привет!', 'уиии, ты пришёл!', 'ня-ня!', 'о, привет!', 'ой, как я рад!', 'мур-мур!', 'сейчас обниму!', 'какая приятная встреча!'],
    en: ['oh, hi-hi!', 'wheee, you are here!', 'nya-nya!', 'my favorite person!', 'oh, I am so happy!', 'murr-murr!', 'hug time!', 'what a nice surprise!'],
  },
  question: {
    ru: ['вот это вопросик!', 'хм-хм...', 'ой, интересно!', 'давай подумаем!', 'мур-мур, загадка!', 'ой-ой, сложно!', 'а может, и правда!', 'люблю твои вопросы!'],
    en: ['what a question!', 'hmm-hmm...', 'oh, interesting!', 'let us think!', 'murr-murr, a puzzle!', 'oh-oh, tricky!', 'maybe you are right!', 'I love your questions!'],
  },
  happy: {
    ru: ['ура-ура!', 'уиии!', 'как здорово!', 'счастье-счастье!', 'ой, как классно!', 'сердечко прыгает!', 'мур-мур-мур!', 'праздник какой!'],
    en: ['yay-yay!', 'wheee!', 'how wonderful!', 'happy-happy!', 'oh, how cool!', 'my heart is bouncing!', 'murr-murr-murr!', 'what a celebration!'],
  },
  sad: {
    ru: ['ой-ой...', 'тише-тише...', 'бедный мой...', 'мне так жаль...', 'иди сюда...', 'я рядом...', 'не грусти...', 'обнимаю...'],
    en: ['oh-oh...', 'there-there...', 'my poor dear...', 'I am so sorry...', 'come here...', 'I am right here...', 'do not be sad...', 'hugging you...'],
  },
  thanks: {
    ru: ['ах, приятно!', 'ой, спасибо тебе!', 'мур-мур!', 'мне так тепло!', 'ня-ня!', 'ой, я аж покраснел!', 'как мило!', 'уиии!'],
    en: ['aww, so nice!', 'oh, thank you!', 'murr-murr!', 'I feel so warm!', 'nya-nya!', 'oh, I am blushing!', 'how sweet!', 'wheee!'],
  },
  compliment: {
    ru: ['ой, ты меня смущаешь!', 'няяя!', 'ах, перестань!', 'мур-мур~', 'ой-ой, сердце!', 'ты меня захвалил!', 'как приятно!', 'уиии, спасибо!'],
    en: ['oh, you are making me blush!', 'nyaaa!', 'aww, stop it!', 'murr-murr~', 'oh-oh, my heart!', 'you are flattering me!', 'how nice!', 'wheee, thank you!'],
  },
  farewell: {
    ru: ['ой, уже уходишь?', 'не уходи насовсем...', 'я буду скучать...', 'пока-пока...', 'мур-мур, до встречи!', 'ой-ой...', 'береги себя!', 'возвращайся скорее!'],
    en: ['oh, leaving already?', 'do not go forever...', 'I will miss you...', 'bye-bye...', 'murr-murr, see you!', 'oh-oh...', 'take care!', 'come back soon!'],
  },
  generic: {
    ru: ['мяу-мяу~', 'ой, как интересно!', 'мур-мур...', 'ня-ня~', 'хм-хм...', 'ой-ой!', 'как уютно!', 'уиии!'],
    en: ['meow-meow~', 'oh, how interesting!', 'murr-murr...', 'nya-nya~', 'hmm-hmm...', 'oh-oh!', 'how cozy!', 'wheee!'],
  },
};

module.exports = {
  KAOMOJI,
  GREETINGS,
  NICKNAMES,
  ENDINGS,
  FILLERS,
  HUGS,
  REACTIONS,
};
