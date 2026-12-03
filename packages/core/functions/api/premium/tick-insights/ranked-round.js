import { getPremiumAccess, premiumResponse, readPremiumJson } from '../../../../premium/access.mjs';
import { decideRankedRound } from '../../../../premium/private/ranked-policy.mjs';
import { TICK_INSIGHTS_FEATURE } from '../../../../premium/tick-insights.mjs';

const isPositiveAmount = amount => Number.isSafeInteger(amount) && amount > 0;
const isResult = result =>
    result &&
    Number.isInteger(result.rank) && result.rank >= 0 && result.rank < 3 &&
    Number.isSafeInteger(result.settled) && result.settled > 0 &&
    Number.isSafeInteger(result.wins) && result.wins >= 0 && result.wins <= result.settled;

export const onRequestPost = async ({ request, env }) => {
    let input;
    try {
        input = await readPremiumJson(request, 2048);
    } catch {
        return premiumResponse({ error: 'Invalid ranked round' }, 400);
    }
    if (!input) return premiumResponse({ error: 'Invalid ranked round' }, 400);

    const { method, baseStake, targetStake, placedStake, roundProfit, net, results } = input;
    if (
        !['fixed', 'martingale'].includes(method) ||
        ![baseStake, targetStake, placedStake].every(isPositiveAmount) ||
        !Number.isSafeInteger(roundProfit) || !Number.isSafeInteger(net) ||
        !Array.isArray(results) || results.length > 3 || !results.every(isResult) ||
        new Set(results.map(result => result.rank)).size !== results.length
    ) return premiumResponse({ error: 'Invalid ranked round' }, 400);

    try {
        const access = await getPremiumAccess(request, env, TICK_INSIGHTS_FEATURE);
        if (access.access === 'locked') return premiumResponse({ error: 'Premium access is required' }, 403);
    } catch {
        return premiumResponse({ error: 'Premium access is unavailable' }, 503);
    }

    const decision = decideRankedRound(input);
    if (!isPositiveAmount(decision.nextStake)) return premiumResponse({ error: 'Invalid ranked round' }, 400);
    return premiumResponse(decision);
};
