import React from 'react';
import { act, configure, fireEvent, render, screen, within } from '@testing-library/react';
import { fetchRankedRound } from '@deriv/api';
import RankedRunner from '../ranked-runner';
import { selectRankedTrade } from '../ranked-trade';
import type { RankedQuote } from '../ranked-trade';
import { getInsightCooldown, InsightRateLimitError, InsightRequestTimeout, sendInsightRequest } from '../tick-insights-data';

jest.mock('../ranked-trade', () => ({
    ...jest.requireActual('../ranked-trade'),
    fresh: () => true,
    rankedTradeKey: ({ symbol }: { symbol: string }) => symbol,
    selectRankedTrade: jest.fn(),
}));
const mockSend = jest.fn();
const mockSubscribe = jest.fn();
jest.mock('@deriv/api', () => ({ fetchRankedRound: jest.fn() }));
jest.mock('@deriv/shared', () => ({
    getDecimalPlaces: () => 2,
    useWS: () => ({ send: mockSend, subscribeProposalOpenContract: mockSubscribe }),
}));
jest.mock('../tick-insights-data', () => ({
    ...jest.requireActual('../tick-insights-data'),
    getInsightCooldown: jest.fn(jest.requireActual('../tick-insights-data').getInsightCooldown),
    sendInsightRequest: jest.fn((send, payload) => send(payload)),
    waitForInsightRequest: (request: Promise<unknown>) => request,
}));

configure({ asyncUtilTimeout: 5000 });

beforeEach(() => {
    mockSubscribe.mockReset();
    jest.mocked(fetchRankedRound).mockReset().mockImplementation(async ({ baseStake }) => ({
        nextStake: baseStake,
        dropRanks: [],
    }));
    Object.defineProperty(navigator, 'locks', {
        configurable: true,
        value: {
            request: (_: string, __: unknown, run: (lock: object) => Promise<void>) => run({}),
        },
    });
});

const finishRun = async (duration: number, status: string) => {
    jest.useFakeTimers();
    try {
        await act(async () => fireEvent.click(screen.getByText('Start trading')));
        await act(async () => jest.advanceTimersByTimeAsync(duration));
        expect(screen.getByText(status)).toBeInTheDocument();
    } finally {
        jest.useRealTimers();
    }
};

it.each(['fixed', 'martingale'])('%s reduces each batch as the budget falls and stops at the initial stake floor', async method => {
    mockRankings(['CALL', 'DIGITEVEN', 'DIGITOVER:5']);
    const compare = jest.mocked(selectRankedTrade);
    compare.mockClear();
    mockSend.mockImplementation(async ({ contract_id }) => ({
        proposal_open_contract: { contract_id, is_sold: 1, profit: contract_id === 5 ? 3 : -5 },
    }));
    let id = 0;
    const buy = jest.fn(async (_trade, _signal, guard) => {
        guard();
        return String(++id);
    });
    render(<RankedRunner currency='USD' stake={5} account='exhausted-budget' block='' buy={buy} />);
    fireEvent.change(screen.getByLabelText('Strategy'), { target: { value: method } });
    fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '26' } });
    await finishRun(40000, 'Run stopped. Session P/L -22 USD');
    expect(buy.mock.calls.map(([trade]) => [trade.symbol, trade.stake])).toEqual([
        ['Market 1', 5], ['Market 2', 5], ['Market 3', 5],
        ['Market 1', 5], ['Market 2', 5],
        ['Market 1', 5],
    ]);
    expect(compare).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('timer')).not.toBeInTheDocument();
});

it('shows broker updates for each run contract and keeps the final result after stopping', async () => {
    jest.useFakeTimers();
    try {
        mockRankings(['CALL']);
        const unsubscribe = jest.fn();
        mockSubscribe.mockReturnValue({ unsubscribe });
        let settled = false;
        mockSend.mockImplementation(async ({ contract_id }) => ({
            proposal_open_contract: settled
                ? { contract_id, is_sold: 1, profit: 3, exit_spot: '104.00' }
                : { contract_id, is_sold: 0 },
        }));
        const buy = jest.fn(async (_trade, _signal, guard) => {
            guard();
            return '701';
        });
        render(<RankedRunner currency='USD' stake={5} account='live-positions' block='' buy={buy} />);
        fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '20' } });
        fireEvent.change(screen.getByLabelText(/Take profit/), { target: { value: '3' } });
        await act(async () => fireEvent.click(screen.getByText('Start trading')));

        const contracts = within(screen.getByRole('region', { name: 'Run contracts' }));
        expect(contracts.getByRole('link', { name: '#701' })).toHaveAttribute('href', '/contract/701');
        expect(contracts.getByText('Open')).toBeInTheDocument();
        expect(mockSubscribe).toHaveBeenCalledWith(701, expect.any(Function), { fancytrading_insights: true });
        const receive = mockSubscribe.mock.calls[0][1];
        act(() => receive({ proposal_open_contract: { contract_id: 702, profit: 99 } }));
        expect(contracts.queryByText('99.00 USD')).not.toBeInTheDocument();
        act(() => receive({ proposal_open_contract: { contract_id: '701', entry_spot: '100.00', current_spot: '102.50', profit: '1.25' } }));
        expect(contracts.getByText('102.50')).toBeInTheDocument();
        expect(contracts.getByText('1.25 USD')).toBeInTheDocument();

        settled = true;
        await act(async () => jest.advanceTimersByTimeAsync(1000));
        expect(contracts.getByText('Won')).toBeInTheDocument();
        expect(contracts.getByText('104.00')).toBeInTheDocument();
        expect(contracts.getByText('3.00 USD')).toBeInTheDocument();
        expect(screen.getByText('Run stopped. Session P/L 3 USD')).toBeInTheDocument();
        expect(unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
        jest.useRealTimers();
    }
});

it('stops before requesting quotes if the budget is below the initial stake', async () => {
    mockRankings(['CALL', 'DIGITEVEN', 'DIGITOVER:5']);
    mockSend.mockResolvedValue({ proposal_open_contract: { contract_id: 1, is_sold: 1, profit: 1 } });
    const buy = jest.fn(async (_trade, _signal, guard) => {
        guard();
        return '1';
    });
    render(<RankedRunner currency='USD' stake={10} account='one-affordable-rank' block='' buy={buy} />);
    fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '0.61' } });
    fireEvent.change(screen.getByLabelText(/Take profit/), { target: { value: '1' } });
    await finishRun(0, 'Run stopped. Session P/L 0 USD');
    expect(buy).not.toHaveBeenCalled();
});

it('cancels ranking requests when the run is stopped manually', async () => {
    jest.mocked(selectRankedTrade).mockImplementationOnce((_send, _currency, _stake, signal) =>
        new Promise(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true }))
    );
    const buy = jest.fn();
    render(<RankedRunner currency='USD' stake={5} account='stop-while-ranking' block='' buy={buy} />);
    fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '20' } });
    fireEvent.click(screen.getByText('Start trading'));
    await screen.findByText(/Comparing live contracts/);
    fireEvent.click(screen.getByRole('button', { name: 'Stop run' }));
    expect(await screen.findByText('Run stopped. Session P/L 0 USD')).toBeInTheDocument();
    expect(buy).not.toHaveBeenCalled();
});

it('rounds the requested stake and retries at the broker minimum when it fits the budget', async () => {
    const compare = jest.mocked(selectRankedTrade);
    compare.mockClear();
    compare.mockImplementation(async (send, currency, stake) => {
        const { error } = await send({ proposal: 1, amount: stake });
        if (error) return undefined;
        return {
            rate: 0.6,
            expectedPayout: stake * 1.2,
            time: Date.now(),
            trade: { family: 'digital', symbol: 'R_50', candidate: 'CALL', currency, stake, ticks: 1, payout: stake * 2 },
        };
    });
    mockSend.mockImplementation(async ({ proposal, amount, contract_id }) => {
        if (proposal === 1) {
            return amount < 0.5 ? { error: { code: 'StakeTooLow', details: { min_stake: '0.50' } } } : {};
        }
        return { proposal_open_contract: { contract_id, is_sold: 1, profit: 1 } };
    });
    const buy = jest.fn(async (_trade, _signal, guard) => {
        guard();
        return '1';
    });
    render(<RankedRunner currency='EUR' stake={0.405} account='broker-minimum' block='' buy={buy} />);
    fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '0.51' } });
    fireEvent.change(screen.getByLabelText(/Take profit/), { target: { value: '1' } });
    await finishRun(0, 'Run stopped. Session P/L 1 EUR');
    expect(compare.mock.calls.map(([, , stake]) => stake)).toEqual([0.41, 0.5]);
    expect(buy.mock.calls[0][0]).toMatchObject({ stake: 0.5 });
});

it.each([
    ['fixed', [10, 10, 10], -30],
    ['martingale', [10, 17], -27],
])('settles each purchase and adjusts the stake using %s', async (method, expectedStakes, net) => {
    const decisions = jest.mocked(fetchRankedRound);
    if (method === 'martingale') {
        decisions.mockResolvedValueOnce({ nextStake: 1000, dropRanks: [] });
        decisions.mockResolvedValueOnce({ nextStake: 1700, dropRanks: [] });
        decisions.mockResolvedValueOnce({ nextStake: 3800, dropRanks: [] });
    } else {
        decisions.mockResolvedValueOnce({ nextStake: 1000, dropRanks: [] });
        decisions.mockResolvedValueOnce({ nextStake: 1000, dropRanks: [] });
        decisions.mockResolvedValueOnce({ nextStake: 1000, dropRanks: [] });
        decisions.mockResolvedValueOnce({ nextStake: 1000, dropRanks: [0] });
    }
    (selectRankedTrade as jest.Mock).mockImplementation(async (_, currency, stake, _signal, skipped) => ({
        rate: 0.7,
        expectedPayout: stake * 1.4,
        time: Date.now(),
        trade: { symbol: skipped.has('R_50') ? 'R_25' : 'R_50', candidate: 'CALL', currency, stake, ticks: 1, payout: stake * 2 },
    }));
    const stakes: number[] = [];
    mockSend.mockImplementation(async ({ contract_id }) => ({
        proposal_open_contract: { contract_id, is_sold: 1, profit: -stakes[contract_id - 1] },
    }));
    const buy = jest.fn(async (trade, _signal, guard) => {
        guard();
        stakes.push(trade.stake);
        return String(stakes.length);
    });
    render(<RankedRunner currency='USD' stake={10} account='demo-test' block='' buy={buy} />);
    expect(screen.getByLabelText('Strategy')).toHaveValue('fixed');
    fireEvent.change(screen.getByLabelText('Strategy'), { target: { value: method } });
    fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '35' } });
    await finishRun(39000, `Run stopped. Session P/L ${net} USD`);
    expect(stakes).toEqual(expectedStakes);
    expect(localStorage.getItem('fancy-ranked-purchase:demo-test')).toBeNull();
});

it.each([
    ['automatic', 30, 3],
    ['automatic', 29, 2],
    ['automatic', 10, 1],
    ['semi-automatic', 29, 2],
] as const)('%s buys within the stop loss of %i before checking settlement', async (mode, loss, contracts) => {
    const markets = ['Market 1', 'Market 2', 'Market 3'].slice(0, contracts);
    mockRankings(['CALL', 'CALL', 'CALL']);
    const bought: string[] = [];
    const buy = jest.fn(async (trade, _signal, guard) => {
        guard();
        bought.push(trade.symbol);
        const id = String(bought.length);
        await Promise.resolve();
        expect(bought).toEqual(markets);
        return id;
    });
    mockSend.mockClear();
    mockSend.mockImplementation(async ({ contract_id }) => {
        expect(bought).toEqual(markets);
        return { proposal_open_contract: { contract_id, is_sold: 1, profit: 2 } };
    });
    const account = `demo-batch-${mode}-${loss}`;
    render(<RankedRunner currency='USD' stake={10} account={account} block='' buy={buy} />);
    fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: String(loss) } });
    fireEvent.change(screen.getByLabelText(/Take profit/), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Execution mode'), { target: { value: mode } });
    fireEvent.click(screen.getByText('Start trading'));
    if (mode === 'semi-automatic') {
        const buyAll = await screen.findByRole('button', { name: 'Buy both' });
        expect(buy).not.toHaveBeenCalled();
        fireEvent.click(buyAll);
    }
    await screen.findByText(`Run stopped. Session P/L ${markets.length * 2} USD`);
    expect(bought).toEqual(markets);
    expect(buy.mock.calls.map(([trade]) => trade.stake)).toEqual(markets.map(() => 10));
    expect(mockSend).toHaveBeenCalledTimes(markets.length);
    expect(localStorage.getItem(`fancy-ranked-purchase:${account}`)).toBeNull();
});

it('skips a shortlist and buys only the selected contract from the next top three', async () => {
    const pick = (symbol: string) => ({
        rate: 2 / 3,
        expectedPayout: 12,
        time: Date.now(),
        trade: { symbol, candidate: 'CALL', currency: 'USD', stake: 10, ticks: 1, payout: 18 },
    });
    (selectRankedTrade as jest.Mock)
        .mockImplementationOnce(async (_send, _currency, _stake, _signal, _skipped, onCompared) => {
            const quotes = ['R_50', 'R_25', 'R_75', 'R_10'].map(pick);
            onCompared(quotes);
            return quotes[0];
        })
        .mockImplementationOnce(async (_send, _currency, _stake, _signal, skipped, onCompared) => {
            expect([...skipped]).toEqual(['R_50', 'R_25', 'R_75']);
            const quotes = ['R_100', 'R_200', 'R_300'].map(pick);
            onCompared(quotes);
            return quotes[0];
        });
    mockSend.mockResolvedValue({ proposal_open_contract: { contract_id: 1, is_sold: 1, profit: 8 } });
    const buy = jest.fn(async (_trade, _signal, guard) => {
        guard();
        return '1';
    });
    render(<RankedRunner currency='USD' stake={10} account='demo-review' block='' buy={buy} />);
    fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '31' } });
    fireEvent.change(screen.getByLabelText(/Take profit/), { target: { value: '8' } });
    fireEvent.change(screen.getByLabelText('Execution mode'), { target: { value: 'semi-automatic' } });
    fireEvent.click(screen.getByText('Start trading'));

    expect(await screen.findByRole('button', { name: /Buy R_50/ })).toBeInTheDocument();
    expect(screen.getAllByRole('rowheader')).toHaveLength(3);
    expect(screen.getAllByRole('cell', { name: '66.7%' })).toHaveLength(3);
    expect(screen.getAllByRole('cell', { name: '12.00 USD' })).toHaveLength(3);
    expect(screen.getAllByRole('button', { name: /^Buy R_/ })).toHaveLength(3);
    expect(buy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    const third = await screen.findByRole('button', { name: /Buy R_300/ });
    expect(buy).not.toHaveBeenCalled();
    fireEvent.click(third);
    await screen.findByText('Run stopped. Session P/L 8 USD');
    expect(buy).toHaveBeenCalledTimes(1);
    expect(buy.mock.calls[0][0]).toMatchObject({ symbol: 'R_300' });
});

it.each([true, false])(
    'reuses the winning contract in its selected rank when a fresh quote is available (%s)',
    async available => {
        const contract = { symbol: 'R_25', candidate: 'DIGITOVER:5', currency: 'USD', stake: 10, ticks: 3, payout: 18 };
        const quote = (symbol: string, payout = 18) => ({
            rate: 0.6,
            expectedPayout: payout * 0.6,
            time: Date.now(),
            trade: { ...contract, symbol, payout },
        });
        (selectRankedTrade as jest.Mock)
            .mockImplementationOnce(async (_send, _currency, _stake, _signal, _skipped, onCompared) => {
                const quotes = [quote('R_50'), quote(contract.symbol), quote('R_75')];
                onCompared(quotes);
                return quotes[0];
            })
            .mockImplementationOnce(
                async (_send, _currency, _stake, _signal, _skipped, onCompared, _symbol, repeat) => {
                    expect(repeat).toEqual([contract]);
                    const quotes = [quote('R_10'), quote('R_100'), quote('R_200')];
                    if (available) quotes.push(quote(contract.symbol, 16));
                    onCompared(quotes);
                    return quotes[0];
                }
            );
        mockSend.mockImplementation(async ({ contract_id }) => ({
            proposal_open_contract: { contract_id, is_sold: 1, profit: 2 },
        }));
        let id = 0;
        const buy = jest.fn(async (_trade, _signal, guard) => {
            guard();
            return String(++id);
        });
        render(<RankedRunner currency='USD' stake={10} account='repeat-winner' block='' buy={buy} />);
        fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '30' } });
        fireEvent.change(screen.getByLabelText(/Take profit/), { target: { value: '8' } });
        fireEvent.change(screen.getByLabelText('Rank selection'), { target: { value: 'second' } });
        jest.useFakeTimers();
        try {
            await act(async () => fireEvent.click(screen.getByText('Start trading')));
            await act(async () => jest.advanceTimersByTimeAsync(14000));
            expect(buy).toHaveBeenCalledTimes(3);
            expect(screen.getByRole('timer')).toHaveTextContent('Next request in 25 s');
            await act(async () => jest.advanceTimersByTimeAsync(24999));
            expect(buy).toHaveBeenCalledTimes(3);
            await act(async () => jest.advanceTimersByTimeAsync(1));
            expect(screen.getByText('Run stopped. Session P/L 8 USD')).toBeInTheDocument();
        } finally {
            jest.useRealTimers();
        }
        expect(buy.mock.calls.map(([trade]) => trade)).toEqual([
            contract,
            contract,
            contract,
            available ? { ...contract, payout: 16 } : { ...contract, symbol: 'R_100' },
        ]);
    }
);

const mockRankings = (candidates: string[], expectedReturns = candidates.map(() => 1.2)) => {
    (selectRankedTrade as jest.Mock).mockImplementation(
        async (_send, currency, stake, _signal, _skipped, onCompared) => {
            const quotes = candidates.map((candidate, index) => ({
                rate: 0.6,
                expectedPayout: stake * expectedReturns[index],
                time: Date.now(),
                trade: { symbol: `Market ${index + 1}`, candidate, currency, stake, ticks: 1, payout: stake * 2 },
            }));
            onCompared(quotes);
            return quotes[0];
        }
    );
};

it.each([
    ['all', 45, -40, ['Market 1', 'Market 2', 'Market 3']],
    ['topTwo', 35, -30, ['Market 1', 'Market 2']],
    ['third', 25, -20, ['Market 3']],
] as const)(
    'reduces the %s selection after settlement without changing the selected ranks',
    async (ranks, loss, net, markets) => {
        mockRankings(['CALL', 'DIGITEVEN', 'DIGITOVER:5']);
        const purchased: [string, number][] = [];
        mockSend.mockImplementation(async ({ contract_id }) => ({
            proposal_open_contract: { contract_id, is_sold: 1, profit: -purchased[contract_id - 1][1] },
        }));
        const buy = jest.fn(async (trade, _signal, guard) => {
            guard();
            purchased.push([trade.symbol, trade.stake]);
            return String(purchased.length);
        });
        render(<RankedRunner currency='USD' stake={10} account='follow-up' block='' buy={buy} />);
        fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: String(loss) } });
        fireEvent.change(screen.getByLabelText('Rank selection'), { target: { value: ranks } });
        await finishRun(14000, `Run stopped. Session P/L ${net} USD`);
        expect(purchased).toEqual([...markets, markets[0]].map(market => [market, 10]));
    }
);

it.each([
    ['first', '', '', ['Market 1']],
    ['second', '', '', ['Market 2']],
    ['third', 'even_odd', '', ['Market 3']],
    ['topTwo', '', '', ['Market 1', 'Market 2']],
    ['topTwo', '', 'rise_fall', ['Market 2']],
    ['all', 'over_under', '', ['Market 2']],
])('enforces the %s rank selection with include %s and exclude %s', async (ranks, only, exclude, markets) => {
    mockRankings(['CALL', 'DIGITOVER:5', 'DIGITEVEN']);
    mockSend.mockImplementation(async ({ contract_id }) => ({
        proposal_open_contract: { contract_id, is_sold: 1, profit: 10 },
    }));
    let id = 0;
    const buy = jest.fn(async (_trade, _signal, guard) => {
        guard();
        return String(++id);
    });
    render(<RankedRunner currency='USD' stake={10} account='rank-filter' block='' buy={buy} />);
    expect(screen.queryByRole('option', { name: 'Matches / Differs' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '30' } });
    fireEvent.change(screen.getByLabelText(/Take profit/), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText('Rank selection'), { target: { value: ranks } });
    if (only) {
        fireEvent.change(screen.getByLabelText('Trade only'), { target: { value: only } });
        expect(screen.queryByLabelText('Do not trade')).not.toBeInTheDocument();
    }
    if (exclude) {
        fireEvent.change(screen.getByLabelText('Do not trade'), { target: { value: exclude } });
        expect(screen.queryByLabelText('Trade only')).not.toBeInTheDocument();
    }
    fireEvent.click(screen.getByText('Start trading'));
    await screen.findByText(`Run stopped. Session P/L ${markets.length * 10} USD`);
    expect(buy.mock.calls.map(([trade]) => trade.symbol)).toEqual(markets);
});

it.each(['automatic', 'semi-automatic'])(
    'executes all selected contracts with a negative estimated net payout in %s mode',
    async mode => {
        mockRankings(['CALL', 'DIGITOVER:5', 'DIGITEVEN'], [0.8, 0.7, 0.5]);
        mockSend.mockImplementation(async ({ contract_id }) => ({
            proposal_open_contract: { contract_id, is_sold: 1, profit: 10 },
        }));
        let id = 0;
        const buy = jest.fn(async (_trade, _signal, guard) => {
            guard();
            return String(++id);
        });
        render(<RankedRunner currency='USD' stake={10} account='positive-batch' block='' buy={buy} />);
        fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '40' } });
        fireEvent.change(screen.getByLabelText(/Take profit/), { target: { value: '10' } });
        fireEvent.change(screen.getByLabelText('Execution mode'), { target: { value: mode } });
        fireEvent.click(screen.getByText('Start trading'));
        if (mode === 'semi-automatic') {
            fireEvent.click(await screen.findByRole('button', { name: 'Buy all 3' }));
        }
        await screen.findByText('Run stopped. Session P/L 30 USD');
        expect(buy.mock.calls.map(([trade]) => trade.symbol)).toEqual(['Market 1', 'Market 2', 'Market 3']);
    }
);

it('keeps the combined stake within the stop loss after a profitable round', async () => {
    mockRankings(['CALL', 'DIGITOVER:5', 'DIGITEVEN']);
    mockSend.mockImplementation(async ({ contract_id }) => ({
        proposal_open_contract: { contract_id, is_sold: 1, profit: 2 },
    }));
    let id = 0;
    const buy = jest.fn(async (_trade, _signal, guard) => {
        guard();
        return String(++id);
    });
    render(<RankedRunner currency='USD' stake={10} account='absolute-limit' block='' buy={buy} />);
    fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '30' } });
    fireEvent.change(screen.getByLabelText(/Take profit/), { target: { value: '10' } });
    await finishRun(7000, 'Run stopped. Session P/L 12 USD');
    expect(buy.mock.calls.map(([trade]) => trade.stake)).toEqual(Array(6).fill(10));
});

it.each([false, true])(
    'pauses on a rate limit without leaving an unresolved purchase (submitted: %s)',
    async submitted => {
        jest.useFakeTimers();
        try {
            mockRankings(['CALL']);
            const buy = jest.fn(async (_trade, _signal, guard) => {
                if (submitted) guard();
                throw new InsightRateLimitError();
            });
            const { unmount } = render(
                <RankedRunner currency='USD' stake={10} account='quote-limit' block='' buy={buy} />
            );
            fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '20' } });
            fireEvent.click(screen.getByText('Start trading'));
            await screen.findByText('Deriv is limiting quotes. Retrying when the limit clears.');
            expect(buy).toHaveBeenCalledTimes(1);
            expect(localStorage.getItem('fancy-ranked-purchase:quote-limit')).toBeNull();
            unmount();
            await jest.runOnlyPendingTimersAsync();
        } finally {
            jest.useRealTimers();
        }
    }
);

it('checks an open contract again after a settlement rate limit before continuing', async () => {
    jest.useFakeTimers();
    try {
        mockRankings(['CALL']);
        (sendInsightRequest as jest.Mock).mockRejectedValueOnce(new InsightRateLimitError());
        mockSend.mockResolvedValue({ proposal_open_contract: { contract_id: 1, is_sold: 1, profit: 10 } });
        const buy = jest.fn(async (_trade, _signal, guard) => {
            guard();
            return '1';
        });
        render(<RankedRunner currency='USD' stake={10} account='settlement-limit' block='' buy={buy} />);
        fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '20' } });
        fireEvent.change(screen.getByLabelText(/Take profit/), { target: { value: '10' } });
        fireEvent.click(screen.getByText('Start trading'));
        await screen.findByText('Run stopped. Session P/L 10 USD');
        expect(buy).toHaveBeenCalledTimes(1);
        expect(localStorage.getItem('fancy-ranked-purchase:settlement-limit')).toBeNull();
    } finally {
        jest.useRealTimers();
    }
});

it('counts down a quote timeout and waits seven seconds after settlement before the next round', async () => {
    jest.useFakeTimers();
    try {
        mockRankings(['CALL']);
        const compare = jest.mocked(selectRankedTrade);
        compare.mockClear();
        mockSend.mockImplementation(async ({ contract_id }) => ({
            proposal_open_contract: { contract_id, is_sold: 1, profit: 2 },
        }));
        let id = 0;
        const buy = jest.fn(async (_trade, _signal, guard) => {
            guard();
            return String(++id);
        });
        buy.mockRejectedValueOnce(new InsightRequestTimeout());
        render(<RankedRunner currency='USD' stake={10} account='quote-timeout' block='' buy={buy} />);
        fireEvent.change(screen.getByLabelText(/Initial stake/), { target: { value: '7.50' } });
        expect(screen.getByLabelText(/Take profit/)).toHaveValue(22.5);
        fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '20' } });
        fireEvent.change(screen.getByLabelText(/Take profit/), { target: { value: '4' } });
        await act(async () => fireEvent.click(screen.getByText('Start trading')));
        expect(screen.getByText('The quote request timed out. Retrying shortly.')).toBeInTheDocument();
        expect(screen.getByRole('timer')).toHaveTextContent('Next request in 2 s');
        expect(localStorage.getItem('fancy-ranked-purchase:quote-timeout')).toBeNull();

        await act(async () => jest.advanceTimersByTimeAsync(1999));
        expect(compare).toHaveBeenCalledTimes(1);
        await act(async () => jest.advanceTimersByTimeAsync(1));
        expect(compare).toHaveBeenCalledTimes(1);
        expect(screen.getByText('Preparing the next trade round.')).toBeInTheDocument();
        expect(screen.getByText('Round 1 P/L: 2.00 USD. Session P/L: 2.00 USD.')).toBeInTheDocument();
        expect(screen.getByLabelText(/Initial stake/)).toBeDisabled();

        await act(async () => jest.advanceTimersByTimeAsync(6999));
        expect(compare).toHaveBeenCalledTimes(1);
        await act(async () => jest.advanceTimersByTimeAsync(1));
        expect(compare).toHaveBeenCalledTimes(1);
        expect(screen.getByText('Run stopped. Session P/L 4 USD')).toBeInTheDocument();
        expect(screen.getByText('Round 2 P/L: 2.00 USD. Session P/L: 4.00 USD.')).toBeInTheDocument();
        expect(buy.mock.calls.map(([trade]) => trade.stake)).toEqual([7.5, 7.5, 7.5]);
    } finally {
        jest.useRealTimers();
    }
});

it('applies server rank decisions between rounds and resets a contract that returns', async () => {
    jest.useFakeTimers();
    try {
        const compare = jest.mocked(selectRankedTrade);
        compare.mockClear();
        let decision = 0;
        jest.mocked(fetchRankedRound).mockImplementation(async ({ baseStake }) => ({
            nextStake: baseStake,
            dropRanks: ({ 3: [1], 4: [0], 7: [1] } as Record<number, number[]>)[decision++] ?? [],
        }));
        compare.mockImplementation(async (_send, currency, stake, _signal, skipped, onCompared) => {
            const quotes = ['A', 'B', 'C', 'D', 'E']
                .filter(symbol => !skipped?.has(symbol))
                .map<RankedQuote>(symbol => ({
                    rate: 0.6,
                    expectedPayout: stake * 1.2,
                    time: Date.now(),
                    trade: { family: 'digital', symbol, candidate: 'CALL', currency, stake, ticks: 1, payout: stake * 2 },
                }));
            onCompared?.(quotes);
            return quotes[0];
        });
        const outcomes: Record<string, number[]> = {
            A: [3, 3, -1, -1],
            B: [-1, 3, 0, -1, -1, 3],
            C: [-1, 3, 3, -1],
        };
        const profits: number[] = [];
        mockSend.mockImplementation(async ({ contract_id }) => ({
            proposal_open_contract: { contract_id, is_sold: 1, profit: profits[contract_id - 1] },
        }));
        const buy = jest.fn(async (trade, _signal, guard) => {
            guard();
            profits.push(outcomes[trade.symbol]?.shift() ?? 3);
            return String(profits.length);
        });
        render(<RankedRunner currency='USD' stake={5} account='contract-performance' block='' buy={buy} />);
        fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '30' } });
        fireEvent.change(screen.getByLabelText(/Take profit/), { target: { value: '200' } });
        fireEvent.change(screen.getByLabelText('Rank selection'), { target: { value: 'topTwo' } });
        await act(async () => fireEvent.click(screen.getByText('Start trading')));
        await act(async () => jest.advanceTimersByTimeAsync(117000));
        expect(compare).toHaveBeenCalledTimes(4);
        expect(buy.mock.calls.map(([trade]) => trade.symbol)).toEqual([
            'A', 'B', 'A', 'B', 'A', 'B',
            'A', 'C', 'E', 'C', 'E', 'C',
            'E', 'C', 'E', 'B', 'E', 'B',
            'E', 'B',
        ]);
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Stop run' })));
    } finally {
        jest.useRealTimers();
    }
});

it('stops before buying if the server cannot supply trading decisions', async () => {
    jest.mocked(fetchRankedRound).mockRejectedValueOnce(new Error('FancyTrading decisions are unavailable.'));
    const buy = jest.fn();
    render(<RankedRunner currency='USD' stake={5} account='unavailable-decisions' block='' buy={buy} />);
    fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '30' } });
    fireEvent.click(screen.getByText('Start trading'));
    expect(await screen.findByText('FancyTrading decisions are unavailable.')).toBeInTheDocument();
    expect(buy).not.toHaveBeenCalled();
});

it('stops and leaves a pending purchase record if a timeout happens after submission', async () => {
    mockRankings(['CALL']);
    const buy = jest.fn(async (_trade, _signal, guard) => {
        guard();
        throw new InsightRequestTimeout('Purchase status is unknown.');
    });
    const key = 'fancy-ranked-purchase:purchase-timeout';
    try {
        render(<RankedRunner currency='USD' stake={10} account='purchase-timeout' block='' buy={buy} />);
        fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '20' } });
        fireEvent.click(screen.getByText('Start trading'));
        await screen.findByText('Purchase status is unknown.');
        expect(buy).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('timer')).not.toBeInTheDocument();
        expect(localStorage.getItem(key)).toBe('["pending"]');
    } finally {
        localStorage.removeItem(key);
    }
});

it('pauses a settled run during a disconnect and resumes the same rankings when account readiness returns', async () => {
    jest.useFakeTimers();
    try {
        mockRankings(['CALL']);
        const compare = jest.mocked(selectRankedTrade);
        compare.mockClear();
        mockSend.mockImplementation(async ({ contract_id }) => ({
            proposal_open_contract: { contract_id, is_sold: 1, profit: 2 },
        }));
        let id = 0;
        const buy = jest.fn(async (_trade, _signal, guard) => {
            guard();
            return String(++id);
        });
        const props = { currency: 'USD', stake: 10, account: 'reconnect-between-rounds', buy };
        const { rerender } = render(<RankedRunner {...props} block='' />);
        fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '20' } });
        fireEvent.change(screen.getByLabelText(/Take profit/), { target: { value: '4' } });
        await act(async () => fireEvent.click(screen.getByText('Start trading')));
        expect(buy).toHaveBeenCalledTimes(1);

        rerender(<RankedRunner {...props} block='Socket disconnected' reconnecting />);
        await act(async () => jest.advanceTimersByTimeAsync(9000));
        expect(screen.getByText('Waiting for Deriv to reconnect before the next round.')).toBeInTheDocument();
        expect(buy).toHaveBeenCalledTimes(1);

        rerender(<RankedRunner {...props} block='' />);
        await act(async () => jest.advanceTimersByTimeAsync(1000));
        expect(buy).toHaveBeenCalledTimes(2);
        expect(compare).toHaveBeenCalledTimes(1);
        expect(screen.getByText('Run stopped. Session P/L 4 USD')).toBeInTheDocument();
    } finally {
        jest.useRealTimers();
    }
});

it.each([false, true])('counts down the exact cooldown and handles stopping during the wait (%s)', async stop => {
    jest.useFakeTimers();
    const cooldown = jest.mocked(getInsightCooldown);
    let deadline = 0;
    cooldown.mockImplementation(() => Math.max(0, deadline - performance.now()));
    try {
        mockRankings(['CALL']);
        const buy = jest
            .fn(async (_trade, _signal, guard) => {
                guard();
                return '1';
            })
            .mockImplementationOnce(async () => {
                deadline = performance.now() + 2500;
                throw new InsightRateLimitError();
            });
        mockSend.mockResolvedValue({ proposal_open_contract: { contract_id: 1, is_sold: 1, profit: 2 } });
        render(<RankedRunner currency='USD' stake={10} account='countdown' block='' buy={buy} />);
        fireEvent.change(screen.getByLabelText(/Stop loss/), { target: { value: '20' } });
        fireEvent.change(screen.getByLabelText(/Take profit/), { target: { value: '2' } });
        await act(async () => fireEvent.click(screen.getByText('Start trading')));
        expect(screen.getByRole('timer')).toHaveTextContent('Next request in 3 s');

        await act(async () => jest.advanceTimersByTimeAsync(1000));
        expect(screen.getByRole('timer')).toHaveTextContent('Next request in 2 s');
        expect(buy).toHaveBeenCalledTimes(1);
        if (stop) {
            await act(async () => fireEvent.click(screen.getByText('Stop run')));
            expect(screen.getByText('Run stopped. Session P/L 0 USD')).toBeInTheDocument();
            await act(async () => jest.advanceTimersByTimeAsync(1500));
            expect(buy).toHaveBeenCalledTimes(1);
        } else {
            await act(async () => jest.advanceTimersByTimeAsync(1499));
            expect(buy).toHaveBeenCalledTimes(1);
            await act(async () => jest.advanceTimersByTimeAsync(1));
            expect(buy).toHaveBeenCalledTimes(2);
            expect(screen.getByText('Run stopped. Session P/L 2 USD')).toBeInTheDocument();
        }
        expect(screen.queryByRole('timer')).not.toBeInTheDocument();
    } finally {
        cooldown.mockImplementation(jest.requireActual('../tick-insights-data').getInsightCooldown);
        jest.useRealTimers();
    }
});
