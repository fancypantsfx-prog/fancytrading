import React from 'react';
import { useWS } from '@deriv/shared';
import { localize } from '@deriv-com/translations';
import { candidateLabel } from './insights-compare';
import type { TInsightTrade } from './tick-insights-data';

export type RankedContractPosition = {
    contract_id: number | string;
    is_sold?: number;
    status?: string;
    profit?: number | string;
    entry_spot?: number | string;
    current_spot?: number | string;
    exit_spot?: number | string;
};

export type RankedRunContract = {
    id: string;
    round: number;
    trade: TInsightTrade;
    position?: RankedContractPosition;
};

const ContractRow = React.memo(function ContractRow({
    contract,
    reconnecting,
    decimals,
}: {
    contract: RankedRunContract;
    reconnecting: boolean;
    decimals: number;
}) {
    const { id, round, trade, position } = contract;
    const subscribe = useWS()?.subscribeProposalOpenContract;
    const [live, setLive] = React.useState<RankedContractPosition>();
    const settled = Number(position?.is_sold) === 1;
    const closedOnStream = Number(live?.is_sold) === 1;

    React.useEffect(() => {
        if (!subscribe || reconnecting || settled || closedOnStream) return;
        let listening = true;
        setLive(undefined);
        let subscription: { unsubscribe: () => void } | undefined;
        try {
            subscription = subscribe(
                Number(id),
                (response?: { proposal_open_contract?: RankedContractPosition; error?: unknown }) => {
                    if (!listening) return;
                    if (response?.error) {
                        setLive(undefined);
                        return;
                    }
                    const update = response?.proposal_open_contract;
                    if (update && String(update.contract_id) === id) {
                        setLive(previous => (Number(previous?.is_sold) === 1 ? previous : { ...previous, ...update }));
                    }
                },
                { fancytrading_insights: true }
            );
        } catch {
            // The runner's regular settlement checks can still provide updates.
        }
        return () => {
            listening = false;
            subscription?.unsubscribe();
        };
    }, [id, reconnecting, settled, closedOnStream, subscribe]);

    const update = settled || (reconnecting && !closedOnStream) ? { ...live, ...position } : { ...position, ...live };
    const profit = update?.profit == null ? NaN : Number(update.profit);
    const closed = Number(update?.is_sold) === 1;
    const status = !closed
        ? localize('Open')
        : update?.status === 'sold'
          ? localize('Sold')
          : update?.status === 'won' || profit > 0
            ? localize('Won')
            : update?.status === 'lost' || profit < 0
              ? localize('Lost')
              : localize('Settled');
    const money = (value: number) => `${value.toFixed(decimals)} ${trade.currency}`;

    return (
        <tr>
            <th scope='row'>
                {trade.symbol} · {candidateLabel(trade.candidate)}
                <small>
                    <a href={'/contract/' + id} target='_blank' rel='noopener noreferrer'>
                        #{id}
                    </a>
                </small>
            </th>
            <td>{round}</td>
            <td>{money(trade.stake)}</td>
            <td>{update?.entry_spot ?? '—'}</td>
            <td>{(closed ? update.exit_spot : undefined) ?? update.current_spot ?? '—'}</td>
            <td>{Number.isFinite(profit) ? money(profit) : '—'}</td>
            <td>{status}</td>
        </tr>
    );
});

export function RankedContracts({
    contracts,
    reconnecting,
    decimals,
}: {
    contracts: RankedRunContract[];
    reconnecting: boolean;
    decimals: number;
}) {
    const heading = React.useId();
    return (
        <section className='tick-insights__rankings' aria-labelledby={heading}>
            <h3 id={heading}>{localize('Run contracts')}</h3>
            <div className='tick-insights__table tick-insights__table--run-contracts' tabIndex={0}>
                <table>
                    <thead>
                        <tr>
                            <th scope='col'>{localize('Contract')}</th>
                            <th scope='col'>{localize('Round')}</th>
                            <th scope='col'>{localize('Stake')}</th>
                            <th scope='col'>{localize('Entry spot')}</th>
                            <th scope='col'>{localize('Latest spot')}</th>
                            <th scope='col'>{localize('Profit/loss')}</th>
                            <th scope='col'>{localize('Status')}</th>
                        </tr>
                    </thead>
                    <tbody>
                        {contracts.map(contract => (
                            <ContractRow
                                key={contract.id}
                                contract={contract}
                                reconnecting={reconnecting}
                                decimals={decimals}
                            />
                        ))}
                    </tbody>
                </table>
            </div>
        </section>
    );
}
