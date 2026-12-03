import { getStoredToken } from './useRestAPI';

export type TPremiumAccess = { access: 'free' | 'locked' } | { access: 'paid' | 'preview'; expiresAt: number };

const requestPremium = (path: string, signal: AbortSignal, input?: object) => {
    const token = getStoredToken();
    return fetch(`/api/premium/${path}`, {
        method: input ? 'POST' : 'GET',
        headers: {
            ...(token && { Authorization: `Bearer ${token}` }),
            ...(input && { 'Content-Type': 'application/json' }),
        },
        body: input && JSON.stringify(input),
        cache: 'no-store',
        redirect: 'error',
        signal,
    });
};

export const fetchPremiumAccess = async (feature: string, signal: AbortSignal): Promise<TPremiumAccess> => {
    const response = await requestPremium(encodeURIComponent(feature), signal);
    if (!response.ok) throw new Error('Unable to check premium access');
    return response.json();
};

export const fetchTickInsights = async <T>(input: object, signal: AbortSignal): Promise<T | null> => {
    const response = await requestPremium('tick-insights/analysis', signal, input);
    if (response.status === 403) return null;
    if (!response.ok) throw new Error('Unable to analyze ticks');
    return response.json();
};

export const fetchStrategyFinder = async <T>(settings: URLSearchParams, signal: AbortSignal): Promise<T | null> => {
    const response = await requestPremium(`tick-insights/scan?${settings}`, signal);
    if (response.status === 403) return null;
    if (!response.ok) throw new Error('Cached market data is unavailable');
    return response.json();
};

type RankedRound = {
    method: string;
    baseStake: number;
    targetStake: number;
    placedStake: number;
    roundProfit: number;
    net: number;
    results: { rank: number; wins: number; settled: number }[];
};

export const fetchRankedRound = async (input: RankedRound, signal: AbortSignal) => {
    const response = await requestPremium('tick-insights/ranked-round', signal, input);
    if (!response.ok) throw new Error('FancyTrading decisions are unavailable.');
    const { nextStake, dropRanks } = await response.json();
    if (
        !Number.isSafeInteger(nextStake) || nextStake <= 0 ||
        !Array.isArray(dropRanks) || dropRanks.some(rank => !input.results.some(result => result.rank === rank))
    ) throw new Error('Invalid FancyTrading decision.');
    return { nextStake: nextStake as number, dropRanks: dropRanks as number[] };
};
