import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { getPlatformLogo, redirectToSignUp, routes } from '@deriv/shared';
import { observer, useStore } from '@deriv/stores';
import { localize } from '@deriv-com/translations';
import './help.scss';

const getLessons = () => [
    {
        id: 'fancy-finder',
        title: localize('Fancy Finder'),
        summary: localize('Find candidate contracts and check live prices before you trade.'),
        steps: [
            localize(
                'Sign in to Deriv, switch to your demo account, then open FancyTrading and select Fancy Strategy Finder.'
            ),
            localize(
                'Choose a contract group and Tick target. A tick is one price update, so a five-tick contract lasts for five price updates. For digit groups that show a Barrier field, choose the digit the contract will use.'
            ),
            localize(
                'Read the historical hit rate as the share of sampled outcomes that would have won. Use Refresh rankings to request the latest available rankings. Use Get live quote to check the current stake and payout on Deriv before buying once.'
            ),
            localize(
                'Choose Add to Compare to move a result out of Finder. You can keep scanning for other contracts while your selections are in Compare.'
            ),
        ],
    },
    {
        id: 'compare',
        title: localize('Compare'),
        summary: localize('Test different contracts and durations against the same recent tick history window.'),
        steps: [
            localize(
                'Open Compare to see your Finder selections. Use Add setup to include another market and contract, or Add duration to apply a new tick duration to every setup.'
            ),
            localize(
                'Use the same duration and History window for a fair comparison. Check the historical hit rate and maximum consecutive losses. A longer loss streak can matter even when two setups have similar hit rates.'
            ),
            localize(
                'Use Go live to refresh the simulation as ticks arrive. Pause freezes the display. Remove setup or Clear all returns those contracts to Finder whenever they qualify for the current rankings.'
            ),
            localize(
                'Use Buy once to review a single contract. Check the live stake and payout on the confirmation screen because prices may change.'
            ),
        ],
    },
    {
        id: 'ranked-trading',
        title: localize('FancyTrading'),
        summary: localize('Review ranked contracts, choose an execution mode, and monitor the run.'),
        steps: [
            localize(
                'In the FancyTrading tab, set your initial stake, stop loss, take profit and rank selection. Fixed stake uses your initial stake as the target. Martingale can increase the stake during a drawdown.'
            ),
            localize(
                'Choose Semi-automatic to review quotes and decide whether to buy or skip. Automatic can submit eligible contracts within your selected ranks and run limits without asking at each round.'
            ),
            localize(
                'Read the Top 3 table. Historical win probability comes from sampled ticks. Expected payout multiplies that probability by the quoted payout and is an estimate. Track round and session profit or loss as contracts settle.'
            ),
            localize(
                'Use Stop run to stop new purchases. Open contracts can still settle. For a Finder or Compare setup with Review automatic available, open Automatic settings to set run limits before confirming that separate run.'
            ),
        ],
    },
];

const Help = observer(() => {
    const [part, setPart] = React.useState(0);
    const lessonHeading = React.useRef(null);
    const lessons = getLessons();
    const lesson = lessons[part];
    const video = `/brand/tutorials/${lesson.id}`;
    const { client } = useStore();
    const { hash } = useLocation();
    React.useEffect(() => {
        if (hash === '#tutorial' || hash === '#questions') {
            document.getElementById(hash.slice(1))?.scrollIntoView?.();
        }
    }, [hash]);

    const openPart = nextPart => {
        setPart(nextPart);
        window.requestAnimationFrame(() => lessonHeading.current?.focus());
    };

    return (
        <main className='fancy-help'>
            <header className='fancy-help__hero'>
                <img src={`/${getPlatformLogo()}`} alt='' width={56} height={56} />
                <h1>{localize('FancyTrading Help')}</h1>
                <p>{localize('Learn to find contracts, compare setups, and practise on your Deriv demo account.')}</p>
                <nav aria-label={localize('Help topics')}>
                    <a href='#tutorial'>{localize('Start tutorial')}</a>
                    <a href='#questions'>{localize('Common questions')}</a>
                    <Link to={routes.index}>{localize('Open trading')}</Link>
                </nav>
            </header>
            <section id='tutorial' className='fancy-help__panel' aria-labelledby='tutorial-title'>
                <h2 id='tutorial-title'>{localize('FancyTrading tutorial')}</h2>
                <nav className='fancy-help__lessons' aria-label={localize('Tutorial parts')}>
                    {lessons.map(({ id, title }, index) => (
                        <button
                            key={id}
                            type='button'
                            aria-current={index === part ? 'step' : undefined}
                            onClick={() => openPart(index)}
                        >
                            {title}
                        </button>
                    ))}
                </nav>
                <div>
                    <p className='fancy-help__progress'>
                        {localize('Part {{part}} of {{total}}', {
                            part: String(part + 1),
                            total: String(lessons.length),
                        })}
                    </p>
                    <h3 id='lesson-title' ref={lessonHeading} tabIndex={-1}>
                        {lesson.title}
                    </h3>
                    <p>{lesson.summary}</p>
                </div>
                <video
                    key={lesson.id}
                    className='fancy-help__video'
                    aria-labelledby='lesson-title'
                    controls
                    playsInline
                    preload='metadata'
                    poster={`${video}.png`}
                >
                    <source src={`${video}.webm`} type='video/webm' />
                    <a href={`${video}.webm`}>{localize('Download the tutorial video')}</a>
                </video>
                <ol className='fancy-help__steps'>
                    {lesson.steps.map(text => (
                        <li key={text}>{text}</li>
                    ))}
                </ol>
                <div className='fancy-help__actions'>
                    {part > 0 && (
                        <button type='button' onClick={() => openPart(part - 1)}>
                            {localize('Previous part')}
                        </button>
                    )}
                    {part < lessons.length - 1 ? (
                        <button type='button' onClick={() => openPart(part + 1)}>
                            {localize('Next part')}
                        </button>
                    ) : (
                        <>
                            <button type='button' onClick={() => openPart(0)}>
                                {localize('Restart tutorial')}
                            </button>
                            <Link to={routes.index}>{localize('Open trading')}</Link>
                        </>
                    )}
                    {!client.is_logged_in && part === 0 && (
                        <button type='button' onClick={() => void redirectToSignUp()}>
                            {localize('Create a Deriv account')}
                        </button>
                    )}
                </div>
            </section>
            <section id='questions' className='fancy-help__panel'>
                <h2>{localize('Common questions')}</h2>
                <details>
                    <summary>{localize('Why is Fancy Strategy Finder empty?')}</summary>
                    <p>
                        {localize(
                            'The finder refreshes automatically and shows the latest cached sample for each result. Try a different duration or contract group if the current selection is empty.'
                        )}
                    </p>
                </details>
                <details>
                    <summary>{localize('Why did the payout change during trade review?')}</summary>
                    <p>
                        {localize(
                            'Deriv quotes the payout for your account and stake when you select a contract. If the price changes before purchase, review the updated payout before confirming again.'
                        )}
                    </p>
                </details>
                <details>
                    <summary>{localize('Where are Accumulators and Multipliers?')}</summary>
                    <p>
                        {localize(
                            'Close FancyTrading to use the full contract selector on the manual trading screen. The contracts you can select depend on your market and account.'
                        )}
                    </p>
                </details>
            </section>
        </main>
    );
});

export default Help;
