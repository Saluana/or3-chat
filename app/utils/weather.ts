import { z } from 'zod';

const locations = z.object({
    results: z.array(z.object({
        name: z.string(),
        country: z.string().optional(),
        latitude: z.number().finite(),
        longitude: z.number().finite()
    }))
});

const series = z.array(z.number().finite());
const forecastResponse = z.object({
    current: z.object({
        time: z.string(),
        is_day: z.number(),
        temperature_2m: z.number(),
        apparent_temperature: z.number(),
        weather_code: z.number()
    }),
    hourly: z.object({ time: z.array(z.string()), temperature_2m: series }),
    daily: z.object({
        time: z.array(z.string()),
        temperature_2m_min: series,
        temperature_2m_max: series,
        weather_code: series
    })
});

function reading(values: number[], index: number): number {
    const value = values[index];
    if (value === undefined) throw new Error('Forecast is unavailable');
    return value;
}

export interface Forecast {
    place: string;
    isDay: boolean;
    current: { code: number; temperature: number; summary: string; time: string; feelsLike: number };
    hourly: { time: string; temperature: number }[];
    daily: { date: string; low: number; high: number; summary: string }[];
    note?: string;
}
export function weatherSummary(code: number) {
    return code === 0
        ? 'Clear sky'
        : code <= 3
          ? 'Partly cloudy'
          : code <= 48
            ? 'Fog'
            : code <= 67
              ? 'Rain'
              : code <= 77
                ? 'Snow'
                : code <= 82
                  ? 'Rain showers'
                  : code <= 86
                    ? 'Snow showers'
                    : 'Thunderstorms';
}
export async function geocode(location: string, signal?: AbortSignal) {
    const response = await fetch(
        'https://geocoding-api.open-meteo.com/v1/search?' +
            new URLSearchParams({
                name: location,
                count: '1',
                language: 'en',
                format: 'json'
            }),
        { signal }
    );
    if (!response.ok) throw new Error('Location search is unavailable');
    const place = locations.safeParse(await response.json()).data?.results[0];
    if (!place)
        throw new Error('Ask for a more specific city');
    return {
        latitude: place.latitude,
        longitude: place.longitude,
        place: [place.name, place.country].filter(Boolean).join(', ')
    };
}
export async function getForecast(
    location?: string,
    signal?: AbortSignal
): Promise<Forecast | { note: string }> {
    let point: { latitude: number; longitude: number; place: string };
    if (location?.trim()) point = await geocode(location, signal);
    else {
        try {
            const position = await new Promise<GeolocationPosition>((resolve, reject) =>
                navigator.geolocation.getCurrentPosition(resolve, reject, {
                    timeout: 6000,
                    maximumAge: 300000
                })
            );
            point = {
                latitude: position.coords.latitude,
                longitude: position.coords.longitude,
                place: 'Your location'
            };
        } catch {
            return {
                note: 'Location access was unavailable. Ask the user for a city.'
            };
        }
    }
    const query = new URLSearchParams({
        latitude: String(point.latitude),
        longitude: String(point.longitude),
        current: 'temperature_2m,apparent_temperature,weather_code,is_day',
        hourly: 'temperature_2m',
        daily: 'weather_code,temperature_2m_max,temperature_2m_min',
        timezone: 'auto',
        forecast_days: '7'
    });
    const response = await fetch('https://api.open-meteo.com/v1/forecast?' + query, {
        signal
    });
    if (!response.ok) throw new Error('Forecast is unavailable');
    const body = forecastResponse.safeParse(await response.json()).data;
    if (!body) throw new Error('Forecast is unavailable');
    const start = Math.max(
        0,
        body.hourly.time.findIndex((time: string) => time >= body.current.time)
    );
    return {
        place: point.place,
        isDay: body.current.is_day === 1,
        current: {
            code: body.current.weather_code,
            time: body.current.time,
            feelsLike: body.current.apparent_temperature,
            temperature: body.current.temperature_2m,
            summary: weatherSummary(body.current.weather_code)
        },
        hourly: body.hourly.time
            .slice(start, start + 12)
            .map((time, index) => ({
                time,
                temperature: reading(body.hourly.temperature_2m, start + index)
            })),
        daily: body.daily.time.slice(0, 7).map((date, index) => ({
            date,
            low: reading(body.daily.temperature_2m_min, index),
            high: reading(body.daily.temperature_2m_max, index),
            summary: weatherSummary(reading(body.daily.weather_code, index))
        }))
    };
}
