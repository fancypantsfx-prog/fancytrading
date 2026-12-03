import { getPremiumAccess, premiumResponse, readPremiumJson } from '../../../../premium/access.mjs';
import { analyzeTickInsights, TICK_INSIGHTS_FEATURE } from '../../../../premium/tick-insights.mjs';

export const onRequestPost = async ({ request, env }) => {
    let input;
    try {
        input = await readPremiumJson(request, 32768);
    } catch {
        return premiumResponse({ error: 'Invalid tick sample' }, 400);
    }
    if (!input) return premiumResponse({ error: 'Invalid tick sample' }, 400);

    let access;
    try {
        access = await getPremiumAccess(request, env, TICK_INSIGHTS_FEATURE);
    } catch {
        return premiumResponse({ error: 'Premium access is unavailable' }, 503);
    }
    if (access.access === 'locked') return premiumResponse({ error: 'Premium access is required' }, 403);

    const result = analyzeTickInsights({ ...input, historyOnly: input.historyOnly === true });
    return result ? premiumResponse({ ...result, access }) : premiumResponse({ error: 'Invalid tick sample' }, 400);
};
