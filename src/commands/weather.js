'use strict';

const { SlashCommandBuilder } = require('discord.js');

const { CooldownStore } = require('../utils/limits');
const { friendlyWebError } = require('../web/errors');
const { deferEphemeral, respond } = require('./ui');

function buildData() {
  return new SlashCommandBuilder()
    .setName('weather')
    .setDescription('Текущая погода и краткий прогноз через Open-Meteo')
    .addStringOption((option) => option
      .setName('city')
      .setDescription('Город (например, Москва или Berlin)')
      .setRequired(true)
      .setMinLength(2)
      .setMaxLength(100))
    .addIntegerOption((option) => option
      .setName('days')
      .setDescription('Сколько дней прогноза показать (1-3)')
      .setMinValue(1)
      .setMaxValue(3));
}

const data = buildData();

function formatNumber(value, fallback = '—') {
  // `Number(null)` is 0, so a missing measurement would print as a real zero.
  // Only an actual finite number is displayed; anything else is "unknown".
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return String(Math.round(value));
}

function formatWeather(result) {
  const place = result.place || {};
  const location = [place.name, place.admin1, place.country].filter(Boolean).join(', ');
  const current = result.current || {};
  const units = result.units || {};

  const lines = [
    `🌤 **Погода: ${location || 'неизвестное место'}**`,
    `Сейчас: **${formatNumber(current.temperature)}${units.temperature || '°C'}** `
      + `(ощущается ${formatNumber(current.apparentTemperature)}${units.temperature || '°C'}), ${current.description || '—'}`,
    `Влажность: ${formatNumber(current.humidity)}${units.humidity || '%'} · `
      + `ветер ${formatNumber(current.windSpeed)} ${units.windSpeed || 'km/h'} · `
      + `осадки ${formatNumber(current.precipitation)} ${units.precipitation || 'mm'}`,
  ];

  const daily = Array.isArray(result.daily) ? result.daily : [];
  if (daily.length > 0) {
    lines.push('', '**Прогноз:**');
    for (const day of daily) {
      lines.push(
        `• ${day.date}: ${formatNumber(day.tempMin)}…${formatNumber(day.tempMax)}${units.temperature || '°C'}, `
        + `${day.description || '—'}, осадки ${formatNumber(day.precipitationProbability)}%`,
      );
    }
  }

  lines.push('', 'Источник: Open-Meteo');
  return lines.join('\n');
}

function createWeatherCommand({
  provider,
  settings = {},
  logger = null,
  userCooldowns = new CooldownStore(),
} = {}) {
  if (!provider || typeof provider.lookup !== 'function') {
    throw new TypeError('The /weather command requires an Open-Meteo provider.');
  }

  const cooldownMs = Math.max(0, Number(settings.webUserCooldownMs) || 0);

  return {
    data,
    async execute(interaction) {
      const userKey = `weather:user:${interaction.user?.id ?? 'unknown'}`;
      if (!userCooldowns.tryConsume(userKey, cooldownMs)) {
        await respond(interaction, 'ой, не так быстро~ подожди пару секунд перед следующим запросом. :3');
        return;
      }

      const city = String(interaction.options.getString('city', true) ?? '').trim();
      const days = Math.min(3, Math.max(1, Number(interaction.options.getInteger('days')) || 1));

      await deferEphemeral(interaction);

      try {
        const result = await provider.lookup(city, days);
        if (!result) {
          await respond(interaction, `не нашла город «${city}». Попробуй назвать его иначе.`);
          return;
        }
        await respond(interaction, formatWeather(result));
      } catch (error) {
        if (logger && typeof logger.warn === 'function') {
          logger.warn(`/weather failed: ${error?.message ?? error}`);
        }
        await respond(interaction, friendlyWebError(error));
      }
    },
  };
}

module.exports = {
  buildData,
  createWeatherCommand,
  formatWeather,
};
