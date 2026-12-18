'use strict';

const { WebError, WEB_CODES } = require('../web/errors');
const { optionalInteger, optionalNumber } = require('./numbers');

// A city name is a short label, not a document: the geocoder is asked for a place,
// and nothing longer than this is a place.
const MIN_CITY_LENGTH = 2;
const MAX_CITY_LENGTH = 100;

/** Latitude/longitude bounds, checked before any network request is made. */
const LATITUDE_RANGE = Object.freeze([-90, 90]);
const LONGITUDE_RANGE = Object.freeze([-180, 180]);

function within(value, [min, max]) {
  return Number.isFinite(value) && value >= min && value <= max;
}

const WMO_DESCRIPTIONS = new Map([
  [0, 'Ясно'],
  [1, 'Преимущественно ясно'],
  [2, 'Переменная облачность'],
  [3, 'Пасмурно'],
  [45, 'Туман'],
  [48, 'Изморозь и туман'],
  [51, 'Лёгкая морось'],
  [53, 'Умеренная морось'],
  [55, 'Сильная морось'],
  [56, 'Лёгкая ледяная морось'],
  [57, 'Сильная ледяная морось'],
  [61, 'Небольшой дождь'],
  [63, 'Умеренный дождь'],
  [65, 'Сильный дождь'],
  [66, 'Небольшой ледяной дождь'],
  [67, 'Сильный ледяной дождь'],
  [71, 'Небольшой снег'],
  [73, 'Умеренный снег'],
  [75, 'Сильный снег'],
  [77, 'Снежные зёрна'],
  [80, 'Небольшие ливни'],
  [81, 'Умеренные ливни'],
  [82, 'Сильные ливни'],
  [85, 'Небольшой снегопад'],
  [86, 'Сильный снегопад'],
  [95, 'Гроза'],
  [96, 'Гроза с небольшим градом'],
  [99, 'Гроза с сильным градом'],
]);

function describeWeather(code) {
  return WMO_DESCRIPTIONS.get(Number(code)) || 'Неизвестные условия';
}

class OpenMeteoProvider {
  constructor({ http } = {}) {
    if (!http || typeof http.getJson !== 'function') {
      throw new TypeError('OpenMeteoProvider requires an HTTP JSON client.');
    }
    this.http = http;
  }

  async geocode(city, { signal = null } = {}) {
    const name = String(city ?? '').trim();
    // Both bounds are enforced: a two-character name is the shortest real place,
    // and a pasted paragraph is not a place at all.
    if (name.length < MIN_CITY_LENGTH) {
      throw new WebError(WEB_CODES.INVALID_INPUT, 'The city name is too short.');
    }
    if (name.length > MAX_CITY_LENGTH) {
      throw new WebError(WEB_CODES.INVALID_INPUT, 'The city name is too long.');
    }

    const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=1&language=ru&format=json`;
    const data = await this.http.getJson(url, { ttlMs: 24 * 60 * 60 * 1000, signal });
    const result = Array.isArray(data?.results) ? data.results[0] : null;
    if (!result) return null;

    const latitude = optionalNumber(result.latitude);
    const longitude = optionalNumber(result.longitude);
    // A place without usable coordinates cannot be forecast; reporting it as a
    // place at (0, 0) would put the weather in the Gulf of Guinea.
    if (!within(latitude, LATITUDE_RANGE) || !within(longitude, LONGITUDE_RANGE)) return null;

    return {
      name: String(result.name || '').trim(),
      country: String(result.country || '').trim(),
      admin1: String(result.admin1 || '').trim(),
      latitude,
      longitude,
      timezone: String(result.timezone || '').trim(),
    };
  }

  async forecast({ latitude, longitude, days = 1, signal = null } = {}) {
    // Validated before the URL is built: an out-of-range coordinate is a caller
    // bug, not something to ask a stranger's API about.
    if (!within(latitude, LATITUDE_RANGE) || !within(longitude, LONGITUDE_RANGE)) {
      throw new WebError(
        WEB_CODES.INVALID_INPUT,
        `Coordinates must be latitude ${LATITUDE_RANGE.join('…')} and longitude ${LONGITUDE_RANGE.join('…')}.`,
      );
    }

    const forecastDays = Math.min(7, Math.max(1, Math.floor(Number(days) || 1)));
    const url = 'https://api.open-meteo.com/v1/forecast'
      + `?latitude=${encodeURIComponent(latitude)}`
      + `&longitude=${encodeURIComponent(longitude)}`
      + '&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,weather_code,wind_speed_10m,wind_direction_10m'
      + '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset'
      + `&timezone=auto&forecast_days=${forecastDays}`;

    return this.http.getJson(url, { ttlMs: 10 * 60 * 1000, signal });
  }

  async lookup(city, days = 1, { signal = null } = {}) {
    const place = await this.geocode(city, { signal });
    if (!place) return null;
    if (signal?.aborted) return null;

    const data = await this.forecast({
      latitude: place.latitude,
      longitude: place.longitude,
      days,
      signal,
    });

    const current = data?.current || {};
    const units = data?.current_units || {};
    const daily = data?.daily || {};
    const dailyUnits = data?.daily_units || {};
    const dates = Array.isArray(daily.time) ? daily.time : [];

    // Optional numbers stay optional: a day without a value is reported as
    // unknown (null) instead of being shown as 0 °C or 0 %.
    const daysResult = dates.map((date, index) => ({
      date: String(date),
      weatherCode: optionalInteger(daily.weather_code?.[index]),
      description: describeWeather(daily.weather_code?.[index]),
      tempMax: optionalNumber(daily.temperature_2m_max?.[index]),
      tempMin: optionalNumber(daily.temperature_2m_min?.[index]),
      precipitationProbability: optionalNumber(daily.precipitation_probability_max?.[index]),
    }));

    return {
      place,
      timezone: String(data?.timezone || place.timezone || '').trim(),
      current: {
        time: String(current.time || ''),
        temperature: optionalNumber(current.temperature_2m),
        apparentTemperature: optionalNumber(current.apparent_temperature),
        humidity: optionalNumber(current.relative_humidity_2m),
        precipitation: optionalNumber(current.precipitation),
        weatherCode: optionalInteger(current.weather_code),
        description: describeWeather(current.weather_code),
        windSpeed: optionalNumber(current.wind_speed_10m),
        windDirection: optionalNumber(current.wind_direction_10m),
        isDay: current.is_day === 1 || current.is_day === true,
      },
      units: {
        temperature: String(units.temperature_2m || '°C'),
        windSpeed: String(units.wind_speed_10m || 'km/h'),
        precipitation: String(units.precipitation || 'mm'),
        humidity: String(units.relative_humidity_2m || '%'),
      },
      daily: daysResult,
      dailyUnits: {
        temperature: String(dailyUnits.temperature_2m_max || '°C'),
        precipitation: String(dailyUnits.precipitation_probability_max || '%'),
      },
      source: 'Open-Meteo',
    };
  }
}

module.exports = {
  LATITUDE_RANGE,
  LONGITUDE_RANGE,
  MAX_CITY_LENGTH,
  MIN_CITY_LENGTH,
  OpenMeteoProvider,
  WMO_DESCRIPTIONS,
  describeWeather,
};
