import { afterEach, expect, it, vi } from 'vitest';
import { geocode, getForecast } from '../weather';

afterEach(() => { vi.unstubAllGlobals(); });

const city = { name: 'Vancouver', latitude: 49.28, longitude: -123.12, country: 'Canada' };

function mockForecast(highs: number[]) {
    vi.stubGlobal('fetch', vi.fn()
        .mockResolvedValueOnce(Response.json({ results: [city] }))
        .mockResolvedValueOnce(Response.json({
            current: {
                time: '12:00', is_day: 1, temperature_2m: 10,
                apparent_temperature: 9, weather_code: 0
            },
            hourly: { time: ['11:00', '12:00'], temperature_2m: [8, 10] },
            daily: {
                time: ['2026-12-14'], weather_code: [0],
                temperature_2m_min: [4], temperature_2m_max: highs
            }
        })));
}

it('starts hourly readings at the current time and retains daily values', async () => {
    mockForecast([12]);
    expect(await getForecast(city.name)).toMatchObject({
        place: 'Vancouver, Canada',
        hourly: [{ time: '12:00', temperature: 10 }],
        daily: [{ low: 4, high: 12 }]
    });
});

it('rejects incomplete forecast series', async () => {
    mockForecast([]);
    await expect(getForecast(city.name)).rejects.toThrow('Forecast is unavailable');
});

it('rejects nonnumeric coordinates', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
        results: [{ ...city, latitude: 'invalid' }]
    })));
    await expect(geocode(city.name)).rejects.toThrow('Ask for a more specific city');
});
