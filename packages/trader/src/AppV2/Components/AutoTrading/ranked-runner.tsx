import React from 'react';
import { fetchRankedRound } from '@deriv/api';
import { getDecimalPlaces, useWS } from '@deriv/shared';
import { localize } from '@deriv-com/translations';
import { candidateLabel } from './insights-compare';
import { RankedContracts } from './ranked-contracts';
import type { RankedContractPosition, RankedRunContract } from './ranked-contracts';
import type { RankedContractGroup, RankedQuote } from './ranked-trade';
import { fresh, rankedContractGroup, rankedTradeKey, selectRankedTrade } from './ranked-trade';
import {
    getInsightCooldown,
    InsightQuoteChanged,
    InsightRateLimitError,
    InsightRequestTimeout,
    REQUEST_SPACING_MS,
    sendInsightRequest,
    waitForInsightRequest,
} from './tick-insights-data';
import type { TInsightTrade, TMarketData } from './tick-insights-data';

type Props = {
    currency: string;
    symbol?: string;
    stake: number;
    account: string;
    block: string;
    reconnecting?: boolean;
    buy: (
        trade: TInsightTrade,
        signal: AbortSignal,
        beforeBuy: () => void,
        acceptUpdatedPayout: boolean
    ) => Promise<string>;
};
type ReviewDecision = RankedQuote | 'batch' | null;
type RankedSlot = { rank: number; quote: RankedQuote };
type ContractPerformance = { trade: TInsightTrade; wins: number; settled: number };
const rankSelections = { all: [0, 1, 2], topTwo: [0, 1], first: [0], second: [1], third: [2] };
const ROUND_SPACING_MS = 7000;
const ROUNDS_PER_ANALYSIS = 3;
const MINIMUM_USD_STAKE = 0.35;
const ANALYSIS_COOLDOWN_MS = 25000;
const RECONNECT_CHECK_MS = 1000;
const INITIAL_TIMEOUT_RETRY_MS = 2000;
const MAX_TIMEOUT_RETRY_MS = 15000;
type RankSelection = keyof typeof rankSelections;
const contractGroups: readonly RankedContractGroup[] = ['rise_fall', 'even_odd', 'over_under'];
const contractGroupLabel = (group: RankedContractGroup) => {
    switch (group) {
        case 'rise_fall':
            return localize('Rise / Fall');
        case 'even_odd':
            return localize('Even / Odd');
        case 'over_under':
            return localize('Over / Under');
    }
};

const rejectedStakeMinimum = (error: unknown, stake: number) => {
    if (!error || typeof error !== 'object') return undefined;
    const { code, details, params } = error as {
        code?: string;
        details?: { min_stake?: number | string };
        params?: (number | string)[];
    };
    const minimum = Number(details?.min_stake ?? (code === 'StakeTooLow' ? params?.[3] : params?.[0]));
    if ((code === 'StakeTooLow' || code === 'StakeLimits') && Number.isFinite(minimum) && minimum > stake) {
        return minimum;
    }
    return code === 'StakeTooLow' ? Infinity : undefined;
};

export default function RankedRunner({
    currency, symbol, stake: defaultStake, account, block, reconnecting = false, buy,
}: Props) {
    const ws = useWS();
    const [initialStake, setInitialStake] = React.useState<string>();
    const decimals = getDecimalPlaces(currency);
    const scale = 10 ** decimals;
    const minimumStake = currency === 'USD' ? Math.ceil(MINIMUM_USD_STAKE * scale) : 1;
    const requestedStake = Number(initialStake ?? defaultStake);
    const stakeUnits = Math.round(Number(new Intl.NumberFormat('en', {
        maximumFractionDigits: decimals,
        useGrouping: false,
    }).format(requestedStake)) * scale);
    const stake = Math.max(stakeUnits, minimumStake) / scale;
    const [loss, setLoss] = React.useState('');
    const [target, setTarget] = React.useState<string>();
    const takeProfit = target ?? (stake > 0 ? String(Number((3 * stake).toFixed(decimals))) : '');
    const [method, setMethod] = React.useState('fixed');
    const [mode, setMode] = React.useState('automatic');
    const [rankSelection, setRankSelection] = React.useState<RankSelection>('all');
    const [onlyGroup, setOnlyGroup] = React.useState<RankedContractGroup | ''>('');
    const [excludeGroup, setExcludeGroup] = React.useState<RankedContractGroup | ''>('');
    const [review, setReview] = React.useState<{ quotes: RankedQuote[]; batchSize: number }>();
    const reviewDecision = React.useRef<(decision?: ReviewDecision) => void>();
    const [rankings, setRankings] = React.useState<RankedSlot[]>();
    const [running, setRunning] = React.useState(false);
    const [status, setStatus] = React.useState('');
    const [lastRound, setLastRound] = React.useState<{ number: number; profit: number; net: number }>();
    const [contracts, setContracts] = React.useState<RankedRunContract[]>([]);
    const [cooldownSeconds, setCooldownSeconds] = React.useState<number>();
    const cancelCooldown = React.useRef<() => void>();
    const current = React.useRef<AbortController>();
    const planning = React.useRef<AbortController>();
    const stopping = React.useRef(false);
    const latest = React.useRef({ block, reconnecting, buy, ws });
    latest.current = { block, reconnecting, buy, ws };
    React.useEffect(
        () => () => {
            current.current?.abort();
            planning.current?.abort();
            reviewDecision.current?.();
        },
        []
    );
    const key = 'fancy-ranked-purchase:' + account;
    const start = async () => {
        if (current.current || !ws || block || reconnecting) return;
        const sl = Number(loss),
            tp = Number(takeProfit);
        if (requestedStake <= 0 || !Number.isSafeInteger(stakeUnits)) {
            setStatus(localize('Enter a valid positive initial stake.'));
            return;
        }
        if (!(Number.isFinite(sl) && sl > 0 && Number.isFinite(tp) && tp > 0)) {
            setStatus(localize('Enter a positive stake, take profit and stop loss.'));
            return;
        }
        const controller = new AbortController();
        const { signal } = controller;
        const plan = new AbortController();
        const planSignal = plan.signal;
        current.current = controller;
        planning.current = plan;
        stopping.current = false;
        if (requestedStake !== stake) setInitialStake(String(stake));
        setRankings(undefined);
        setLastRound(undefined);
        setContracts([]);
        setRunning(true);
        const send = (payload: Record<string, unknown>) => (latest.current.ws ?? ws).send(payload);

        const waitWithCountdown = (ms: number, settling = false) =>
            new Promise<void>(resolve => {
                const deadline = performance.now() + ms;
                let timer: ReturnType<typeof setTimeout>;
                const finish = () => {
                    clearTimeout(timer);
                    signal.removeEventListener('abort', finish);
                    cancelCooldown.current = undefined;
                    if (!signal.aborted) setCooldownSeconds(undefined);
                    resolve();
                };
                const update = () => {
                    const remaining = deadline - performance.now();
                    if (signal.aborted || (!settling && stopping.current) || remaining <= 0) {
                        finish();
                        return;
                    }
                    setCooldownSeconds(
                        remaining <= 1000 ? Math.ceil(remaining / 100) / 10 : Math.ceil(remaining / 1000)
                    );
                    timer = setTimeout(update, Math.min(remaining, remaining > 1000 ? 1000 : 100));
                };
                if (!settling) cancelCooldown.current = finish;
                signal.addEventListener('abort', finish, { once: true });
                update();
            });

        try {
            await navigator.locks.request(key, { ifAvailable: true }, async lock => {
                if (!lock) throw new Error('A ranked run is active in another tab.');
                if (localStorage.getItem(key))
                    throw new Error(
                        'Review the previous purchase in Positions and Reports before starting another run.'
                    );
                let net = 0,
                    amount = stake;
                let minimumTradeUnits = Math.max(stakeUnits, minimumStake);
                const performanceByRank = new Map<number, ContractPerformance>();
                const replacementRanks = new Set<number>();
                let nextRoundAt = 0;
                let rounds = 0;
                let settledRounds = 0;
                let topQuotes: RankedSlot[] = [];
                let reserves: RankedQuote[] = [];
                let timeoutRetryMs = INITIAL_TIMEOUT_RETRY_MS;
                const retryAfterTimeout = async (message: string, settling = false) => {
                    setStatus(message);
                    const delay = timeoutRetryMs;
                    timeoutRetryMs = Math.min(delay * 2, MAX_TIMEOUT_RETRY_MS);
                    await waitWithCountdown(Math.max(delay, getInsightCooldown()), settling);
                };
                const skipped = new Set<string>();
                const round = (value: number) => Number(value.toFixed(decimals));
                const minorUnits = (value: number) => Math.round(value * scale);
                const decideRound = (
                    placedStake: number,
                    roundProfit: number,
                    results: { rank: number; wins: number; settled: number }[]
                ) =>
                    waitForInsightRequest(
                        fetchRankedRound({
                            method,
                            baseStake: minorUnits(stake),
                            targetStake: minorUnits(amount),
                            placedStake: minorUnits(placedStake),
                            roundProfit: minorUnits(roundProfit),
                            net: minorUnits(net),
                            results,
                        }, planSignal),
                        localize('FancyTrading decisions are unavailable.')
                    ).catch(error => {
                        if (planSignal.aborted) return undefined;
                        throw error;
                    });
                const roundedLimit = round(sl);
                const stopLimit = minorUnits(roundedLimit) - Number(roundedLimit > sl);
                const remainingBudget = () => Math.min(stopLimit, minorUnits(net) + stopLimit);
                const matchesFilter = ({ trade }: RankedQuote) => {
                    const group = rankedContractGroup(trade.candidate);
                    return !!group && (!onlyGroup || group === onlyGroup) && group !== excludeGroup;
                };
                const takeReplacement = (rank: number) => {
                    const index = reserves.findIndex(quote => fresh(quote.time) && matchesFilter(quote));
                    if (index < 0) return undefined;
                    replacementRanks.delete(rank);
                    return reserves.splice(index, 1)[0];
                };
                if (remainingBudget() >= minimumTradeUnits) await decideRound(stake, 0, []);
                while (!signal.aborted && !stopping.current) {
                    const remaining = remainingBudget();
                    if (net >= tp || remaining < minimumTradeUnits) break;
                    if (latest.current.reconnecting) {
                        setStatus(localize('Waiting for Deriv to reconnect before the next round.'));
                        await waitWithCountdown(RECONNECT_CHECK_MS);
                        continue;
                    }
                    if (latest.current.block) throw new Error(latest.current.block);
                    const cooldown = getInsightCooldown();
                    if (cooldown > 0) {
                        setStatus(localize('Deriv is limiting quotes. Retrying when the limit clears.'));
                        await waitWithCountdown(cooldown);
                        continue;
                    }
                    const spacing = nextRoundAt - performance.now();
                    if (spacing > 0) {
                        setStatus(
                            rounds === ROUNDS_PER_ANALYSIS
                                ? localize('Three rounds complete. Cooling down before the next analysis.')
                                : localize('Preparing the next trade round.')
                        );
                        await waitWithCountdown(spacing);
                        continue;
                    }
                    if (rounds === ROUNDS_PER_ANALYSIS) {
                        rounds = 0;
                        topQuotes = [];
                    }
                    if (topQuotes.some(({ quote }) => !fresh(quote.time))) topQuotes = [];
                    if (!topQuotes.length) {
                        setStatus('Comparing live contracts. Session P/L ' + net + ' ' + currency);
                        let pick: RankedQuote | undefined;
                        let compared: RankedQuote[] = [];
                        const comparisonStake = Math.min(Math.max(minimumTradeUnits, minorUnits(amount)), remaining) / scale;
                        let proposalCount = 0;
                        const rejectedMinimums: number[] = [];
                        try {
                            pick = await selectRankedTrade(
                                async payload => {
                                    const response = await waitForInsightRequest<TMarketData>(
                                        send(payload),
                                        'Comparison request timed out.'
                                    );
                                    if (payload.proposal === 1) {
                                        proposalCount++;
                                        const minimum = rejectedStakeMinimum(response?.error, comparisonStake);
                                        if (minimum !== undefined) rejectedMinimums.push(minimum);
                                    }
                                    return response;
                                },
                                currency,
                                comparisonStake,
                                planSignal,
                                skipped,
                                quotes => {
                                    compared = quotes;
                                },
                                symbol,
                                [...performanceByRank.values()].map(({ trade }) => trade)
                            );
                        } catch (error) {
                            if (planSignal.aborted) break;
                            if (latest.current.reconnecting) continue;
                            if (error instanceof InsightRequestTimeout) {
                                await retryAfterTimeout(localize('Comparison timed out. Retrying shortly.'));
                                continue;
                            }
                            if (!(error instanceof InsightRateLimitError)) throw error;
                            setStatus('Deriv is limiting quotes. Retrying when the limit clears.');
                            await waitWithCountdown(Math.max(getInsightCooldown(), REQUEST_SPACING_MS));
                            continue;
                        }
                        if (signal.aborted || stopping.current) break;
                        const available = (compared.length ? compared : pick ? [pick] : []).filter(
                            quote => !skipped.has(rankedTradeKey(quote.trade))
                        );
                        if (!available.length) {
                            if (proposalCount > 0 && rejectedMinimums.length === proposalCount) {
                                const minimum = Math.min(...rejectedMinimums);
                                const roundedMinimum = minorUnits(minimum);
                                minimumTradeUnits = roundedMinimum + Number(roundedMinimum / scale < minimum);
                                if (minimumTradeUnits <= remaining) continue;
                                break;
                            }
                            skipped.clear();
                            setStatus(
                                'No eligible live quote at this stake. Retrying. Session P/L ' + net + ' ' + currency
                            );
                            await waitWithCountdown(10000);
                            continue;
                        }
                        const repeatQuotes = new Map<number, RankedQuote>();
                        for (const [rank, { trade }] of performanceByRank) {
                            const quote = available.find(item => rankedTradeKey(item.trade) === rankedTradeKey(trade));
                            if (quote) repeatQuotes.set(rank, quote);
                            else performanceByRank.delete(rank);
                        }
                        const repeatSet = new Set(repeatQuotes.values());
                        reserves = available.filter(quote => !repeatSet.has(quote));
                        for (const rank of replacementRanks) {
                            const quote = takeReplacement(rank);
                            if (quote) repeatQuotes.set(rank, quote);
                        }
                        topQuotes = rankSelections.all.flatMap(rank => {
                            if (replacementRanks.has(rank)) return [];
                            const quote = repeatQuotes.get(rank) ?? reserves.shift();
                            return quote ? [{ rank, quote }] : [];
                        });
                    }
                    const eligible = topQuotes
                        .filter(({ rank, quote }) => rankSelections[rankSelection].includes(rank) && matchesFilter(quote))
                        .slice(0, Math.floor(remaining / minimumTradeUnits));
                    if (!eligible.length) {
                        setRankings(topQuotes);
                        topQuotes = [];
                        rounds = 0;
                        skipped.clear();
                        setStatus(localize('No contract in the selected ranks meets your filters. Checking again.'));
                        await waitWithCountdown(10000);
                        continue;
                    }
                    const roundStake = Math.min(
                        Math.max(minimumTradeUnits, minorUnits(amount)),
                        Math.floor(remaining / eligible.length)
                    ) / scale;
                    for (const slot of topQuotes) {
                        const { quote } = slot;
                        if (quote.trade.stake === roundStake) continue;
                        const payout = round((quote.trade.payout / quote.trade.stake) * roundStake);
                        slot.quote = {
                            ...quote,
                            trade: { ...quote.trade, stake: roundStake, payout },
                            expectedPayout: quote.rate * payout,
                        };
                    }
                    setRankings(topQuotes.map(slot => ({ ...slot })));
                    let batch = eligible.map(({ quote }) => quote);
                    setStatus(
                        localize('Preparing quotes for round {{round}} of {{total}}.', {
                            round: String(rounds + 1),
                            total: String(ROUNDS_PER_ANALYSIS),
                        })
                    );
                    if (mode === 'semi-automatic') {
                        const batchSize = batch.length;
                        setReview({ quotes: batch, batchSize });
                        const session = { net: String(net), currency };
                        setStatus(
                            batchSize > 1
                                ? localize(
                                      'Choose one contract, buy the eligible batch, or skip. Session P/L {{net}} {{currency}}',
                                      session
                                  )
                                : localize('Choose one contract or skip. Session P/L {{net}} {{currency}}', session)
                        );
                        const decision = await new Promise<ReviewDecision | undefined>(resolve => {
                            const timer = setTimeout(() => resolve(undefined), 30000);
                            reviewDecision.current = value => {
                                clearTimeout(timer);
                                resolve(value);
                            };
                        });
                        reviewDecision.current = undefined;
                        if (signal.aborted || stopping.current) break;
                        setReview(undefined);
                        if (decision === null) {
                            for (const { rank, quote } of eligible) {
                                skipped.add(rankedTradeKey(quote.trade));
                                performanceByRank.delete(rank);
                            }
                            topQuotes = [];
                            rounds = 0;
                        }
                        if (!decision) continue;
                        if (decision === 'batch') {
                            if (batchSize < 2 || !batch.every(quote => fresh(quote.time))) continue;
                        } else {
                            if (!batch.includes(decision) || !fresh(decision.time)) continue;
                            batch = [decision];
                        }
                    }
                    const open = new Map<string, RankedQuote>();
                    let pending = 0;
                    let quoteTimedOut = false;
                    const saveOutstanding = () => {
                        if (open.size || pending) {
                            localStorage.setItem(
                                key,
                                JSON.stringify([...open.keys(), ...(pending ? ['pending'] : [])])
                            );
                        } else {
                            localStorage.removeItem(key);
                        }
                    };
                    const purchases = await Promise.allSettled(
                        batch.map(async quote => {
                            let submitted = false;
                            const beforeBuy = () => {
                                    if (
                                        signal.aborted || stopping.current || latest.current.block || latest.current.reconnecting
                                    )
                                        throw new Error('Trading conditions changed before purchase.');
                                    if (!fresh(quote.time))
                                        throw new InsightQuoteChanged(
                                            'The comparison expired. Checking live contracts again.',
                                            quote.trade.payout
                                        );
                                    localStorage.setItem(key, JSON.stringify([...open.keys(), 'pending']));
                                    pending++;
                                    submitted = true;
                            };
                            const id = await latest.current
                                .buy(quote.trade, signal, beforeBuy, mode === 'automatic')
                                .catch(error => {
                                    if (!submitted && latest.current.reconnecting) return undefined;
                                    if (!submitted && error instanceof InsightQuoteChanged && fresh(quote.time)) {
                                        const slot = topQuotes.find(item => item.quote === quote);
                                        if (slot) {
                                            slot.quote = {
                                                ...quote,
                                                trade: { ...quote.trade, payout: error.payout },
                                                expectedPayout: quote.rate * error.payout,
                                            };
                                        }
                                    }
                                    if (!submitted && error instanceof InsightRequestTimeout) {
                                        quoteTimedOut = true;
                                        return undefined;
                                    }
                                    if (submitted && error instanceof InsightRateLimitError) {
                                        pending--;
                                        saveOutstanding();
                                    }
                                    throw error;
                                });
                            if (id === undefined) return;
                            open.set(id, quote);
                            pending--;
                            saveOutstanding();
                            if (!signal.aborted) {
                                const contract = { id, round: settledRounds + 1, trade: quote.trade };
                                setContracts(previous => [contract, ...previous]);
                            }
                        })
                    );
                    const rateLimited = purchases.some(
                        result => result.status === 'rejected' && result.reason instanceof InsightRateLimitError
                    );
                    const failure = purchases.find(
                        result =>
                            result.status === 'rejected' &&
                            !(result.reason instanceof InsightQuoteChanged) &&
                            !(result.reason instanceof InsightRateLimitError)
                    );
                    const purchased = open.size > 0;
                    if (purchased) {
                        skipped.clear();
                        setStatus(
                            open.size === 1
                                ? localize('Awaiting settlement for 1 contract.')
                                : localize('Awaiting settlement for {{count}} contracts.', { count: String(open.size) })
                        );
                    } else if (
                        !failure && !rateLimited && !quoteTimedOut && !signal.aborted && !stopping.current &&
                        !latest.current.reconnecting
                    ) {
                        setStatus(localize('Quote changed. Refreshing the selected quotes.'));
                        await waitWithCountdown(REQUEST_SPACING_MS);
                    }
                    let batchProfit = 0;
                    const settledContracts: { rank: number; wins: number; settled: number }[] = [];
                    while (open.size && !signal.aborted) {
                        if (latest.current.reconnecting) {
                            setStatus(localize('Waiting for Deriv to reconnect to check open contracts.'));
                            await waitWithCountdown(RECONNECT_CHECK_MS, true);
                            continue;
                        }
                        const settlementCooldown = getInsightCooldown();
                        if (settlementCooldown > 0) {
                            setStatus(localize('Deriv is limiting requests. Waiting to check open contracts.'));
                            await waitWithCountdown(settlementCooldown, true);
                            continue;
                        }
                        for (const [id, quote] of open) {
                            if (signal.aborted) break;
                            const response = await sendInsightRequest<{
                                error?: { message: string };
                                proposal_open_contract?: RankedContractPosition;
                            }>(
                                payload => waitForInsightRequest(send(payload), 'Settlement request timed out.'),
                                { proposal_open_contract: 1, contract_id: Number(id) },
                                signal
                            ).catch(async error => {
                                if (latest.current.reconnecting) return undefined;
                                if (error instanceof InsightRequestTimeout) {
                                    await retryAfterTimeout(
                                        localize('Settlement check timed out. Retrying the open contract check.'),
                                        true
                                    );
                                    return undefined;
                                }
                                if (!(error instanceof InsightRateLimitError)) throw error;
                                return undefined;
                            });
                            if (!response) break;
                            timeoutRetryMs = INITIAL_TIMEOUT_RETRY_MS;
                            const position = response?.proposal_open_contract;
                            if (response?.error) throw new Error(response.error.message);
                            if (!position || String(position.contract_id) !== id || signal.aborted) continue;
                            setContracts(previous => previous.map(contract =>
                                contract.id === id ? { ...contract, position } : contract
                            ));
                            if (Number(position.is_sold) === 1) {
                                if (position.profit == null || !Number.isFinite(Number(position.profit)))
                                    throw new Error('Invalid settlement amount.');
                                const profit = Number(position.profit);
                                batchProfit = round(batchProfit + profit);
                                const rank = topQuotes.find(slot => slot.quote === quote)?.rank;
                                if (rank !== undefined) {
                                    const previous = performanceByRank.get(rank);
                                    const wins = (previous?.wins ?? 0) + Number(profit > 0);
                                    const settled = (previous?.settled ?? 0) + 1;
                                    performanceByRank.set(rank, { trade: quote.trade, wins, settled });
                                    settledContracts.push({ rank, wins, settled });
                                }
                                open.delete(id);
                                saveOutstanding();
                            }
                        }
                        if (open.size && !signal.aborted && !latest.current.reconnecting && getInsightCooldown() === 0) {
                            await waitWithCountdown(750, true);
                        }
                    }
                    if (failure?.status === 'rejected' && (pending || !stopping.current)) throw failure.reason;
                    if (purchased && !signal.aborted) {
                        net = round(net + batchProfit);
                        setLastRound({ number: ++settledRounds, profit: batchProfit, net });
                        if (stopping.current || net >= tp || remainingBudget() < minimumTradeUnits) break;
                        const decision = await decideRound(roundStake, batchProfit, settledContracts);
                        if (!decision || signal.aborted || stopping.current) break;
                        amount = decision.nextStake / scale;
                        for (const rank of decision.dropRanks) {
                            const contract = performanceByRank.get(rank);
                            if (!contract) continue;
                            performanceByRank.delete(rank);
                            skipped.add(rankedTradeKey(contract.trade));
                            replacementRanks.add(rank);
                        }
                        rounds++;
                        if (rounds < ROUNDS_PER_ANALYSIS) {
                            for (const rank of replacementRanks) {
                                const slot = topQuotes.find(item => item.rank === rank);
                                const replacement = slot && takeReplacement(rank);
                                if (slot && replacement) slot.quote = replacement;
                                else {
                                    topQuotes = [];
                                    break;
                                }
                            }
                        }
                        nextRoundAt =
                            performance.now() +
                            (rounds === ROUNDS_PER_ANALYSIS ? ANALYSIS_COOLDOWN_MS : ROUND_SPACING_MS);
                    }
                    if (rateLimited && !signal.aborted && !stopping.current) {
                        setStatus(localize('Deriv is limiting quotes. Retrying when the limit clears.'));
                        await waitWithCountdown(Math.max(getInsightCooldown(), REQUEST_SPACING_MS));
                    } else if (quoteTimedOut && !signal.aborted && !stopping.current && net < tp && remainingBudget() >= minimumTradeUnits) {
                        await retryAfterTimeout(localize('The quote request timed out. Retrying shortly.'));
                    }
                }
                if (!signal.aborted) setStatus('Run stopped. Session P/L ' + net + ' ' + currency);
            });
        } catch (error) {
            if (!signal.aborted)
                setStatus(error instanceof Error ? error.message : 'Run stopped. Check Positions and Reports.');
        } finally {
            current.current = undefined;
            planning.current = undefined;
            if (!signal.aborted) {
                setReview(undefined);
                setRunning(false);
            }
        }
    };
    return (
        <section className='tick-insights__fields'>
            <p>{account}</p>
            <label>
                {localize('Initial stake')} ({currency}){' '}
                <input
                    type='number'
                    min={10 ** -decimals}
                    step={10 ** -decimals}
                    value={initialStake ?? defaultStake}
                    disabled={running}
                    onChange={e => setInitialStake(e.target.value)}
                />
            </label>
            <label>
                Stop loss ({currency}){' '}
                <input
                    type='number'
                    step='any'
                    value={loss}
                    disabled={running}
                    onChange={e => setLoss(e.target.value)}
                />
            </label>
            <label>
                Take profit ({currency}){' '}
                <input
                    type='number'
                    step='any'
                    value={takeProfit}
                    disabled={running}
                    onChange={e => setTarget(e.target.value)}
                />
            </label>
            <label>
                {localize('Strategy')}{' '}
                <select value={method} disabled={running} onChange={e => setMethod(e.target.value)}>
                    <option value='fixed'>{localize('Fixed stake')}</option>
                    <option value='martingale'>{localize('Martingale')}</option>
                </select>
            </label>
            <label>
                Execution mode{' '}
                <select value={mode} disabled={running} onChange={e => setMode(e.target.value)}>
                    <option value='automatic'>Automatic</option>
                    <option value='semi-automatic'>Semi-automatic</option>
                </select>
            </label>
            <label>
                {localize('Rank selection')}{' '}
                <select
                    disabled={running}
                    value={rankSelection}
                    onChange={e => setRankSelection(e.target.value as RankSelection)}
                >
                    <option value='all'>{localize('All three')}</option>
                    <option value='topTwo'>{localize('First two')}</option>
                    <option value='first'>{localize('First only')}</option>
                    <option value='second'>{localize('Second only')}</option>
                    <option value='third'>{localize('Third only')}</option>
                </select>
            </label>
            {!excludeGroup && (
                <label>
                    {localize('Trade only')}{' '}
                    <select
                        disabled={running}
                        value={onlyGroup}
                        onChange={e => setOnlyGroup(e.target.value as RankedContractGroup | '')}
                    >
                        <option value=''>{localize('Any contract type')}</option>
                        {contractGroups.map(group => (
                            <option key={group} value={group}>
                                {contractGroupLabel(group)}
                            </option>
                        ))}
                    </select>
                </label>
            )}
            {!onlyGroup && (
                <label>
                    {localize('Do not trade')}{' '}
                    <select
                        disabled={running}
                        value={excludeGroup}
                        onChange={e => setExcludeGroup(e.target.value as RankedContractGroup | '')}
                    >
                        <option value=''>{localize('No exclusions')}</option>
                        {contractGroups.map(group => (
                            <option key={group} value={group}>
                                {contractGroupLabel(group)}
                            </option>
                        ))}
                    </select>
                </label>
            )}
            <button
                type='button'
                disabled={!running && (!!block || reconnecting)}
                onClick={() => {
                    if (running) {
                        stopping.current = true;
                        planning.current?.abort();
                        cancelCooldown.current?.();
                        reviewDecision.current?.();
                        setReview(undefined);
                        setStatus('Stopping after any open contract settles.');
                    } else void start();
                }}
            >
                {running ? 'Stop run' : 'Start trading'}
            </button>
            <p role='status'>{running ? status : block || status}</p>
            {lastRound && (
                <p aria-live='polite'>
                    {localize('Round {{round}} P/L: {{profit}} {{currency}}. Session P/L: {{net}} {{currency}}.', {
                        round: String(lastRound.number),
                        profit: lastRound.profit.toFixed(decimals),
                        net: lastRound.net.toFixed(decimals),
                        currency,
                    })}
                </p>
            )}
            {cooldownSeconds !== undefined && (
                <p role='timer'>{localize('Next request in {{seconds}} s', { seconds: String(cooldownSeconds) })}</p>
            )}
            {!!contracts.length && <RankedContracts contracts={contracts} reconnecting={reconnecting} decimals={decimals} />}
            <section className='tick-insights__rankings'>
                <h3>{localize('Top 3 contracts')}</h3>
                {rankings?.length ? (
                    <p>
                        {localize('Stake per contract')} {rankings[0].quote.trade.stake} {currency}
                    </p>
                ) : null}
                {rankings?.length ? (
                    <div className='tick-insights__table'>
                        <table>
                            <thead>
                                <tr>
                                    <th scope='col'>{localize('Rank')}</th>
                                    <th scope='col'>{localize('Contract')}</th>
                                    <th scope='col'>{localize('Historical win probability')}</th>
                                    <th scope='col'>{localize('Expected payout')}</th>
                                    {review && <th scope='col'>{localize('Quoted payout')}</th>}
                                    {review && <th scope='col'>{localize('Trade actions')}</th>}
                                </tr>
                            </thead>
                            <tbody>
                                {rankings.map(({ rank, quote }) => {
                                    const { trade, rate, expectedPayout } = quote;
                                    const contract = `${trade.symbol} · ${candidateLabel(trade.candidate)} · ${trade.ticks} ${localize('ticks')}`;
                                    return (
                                        <tr key={rankedTradeKey(trade)}>
                                            <td>{rank + 1}</td>
                                            <th scope='row'>{contract}</th>
                                            <td>
                                                {rate.toLocaleString(undefined, {
                                                    style: 'percent',
                                                    maximumFractionDigits: 1,
                                                })}
                                            </td>
                                            <td>
                                                {expectedPayout.toFixed(getDecimalPlaces(currency))} {currency}
                                            </td>
                                            {review && (
                                                <td>
                                                    {trade.payout.toFixed(getDecimalPlaces(currency))} {currency}
                                                </td>
                                            )}
                                            {review && (
                                                <td>
                                                    {review.quotes.includes(quote) && (
                                                        <button
                                                            type='button'
                                                            disabled={!!block}
                                                            aria-label={localize('Buy {{contract}}', { contract })}
                                                            onClick={() => reviewDecision.current?.(quote)}
                                                        >
                                                            {localize('Buy')}
                                                        </button>
                                                    )}
                                                </td>
                                            )}
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                ) : rankings ? (
                    <p>{localize('No live quotes to compare.')}</p>
                ) : null}
                {review && review.batchSize > 1 && (
                    <button type='button' disabled={!!block} onClick={() => reviewDecision.current?.('batch')}>
                        {review.batchSize === 3 ? localize('Buy all 3') : localize('Buy both')}
                    </button>
                )}
                {review && (
                    <button type='button' onClick={() => reviewDecision.current?.(null)}>
                        {localize('Skip')}
                    </button>
                )}
            </section>
            {!running && status && localStorage.getItem(key) && (
                <button
                    type='button'
                    onClick={() => {
                        localStorage.removeItem(key);
                        setStatus('Previous purchase reviewed. Ready for a new session.');
                    }}
                >
                    I reviewed the previous purchases and confirmed none are open
                </button>
            )}
        </section>
    );
}
