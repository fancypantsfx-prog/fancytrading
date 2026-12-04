import React from 'react';
import { localize } from '@deriv-com/translations';
import { numericStep, riskFieldInfo, stepNumber } from './automation';
import type { ParameterSchema } from './automation';

const NumberInput = ({
    id,
    name,
    definition,
    value,
    disabled,
    onChange,
}: {
    id: string;
    name: string;
    definition: ParameterSchema;
    value: string;
    disabled: boolean;
    onChange: (value: string) => void;
}) => {
    const input = React.useRef<HTMLInputElement>(null);
    const step = numericStep(name, definition);
    const lower = Math.max(
        definition.minimum ?? -Infinity,
        definition.exclusiveMinimum === undefined ? -Infinity : definition.exclusiveMinimum + step,
        ['take_profit', 'stop_loss', 'max_stake'].includes(name) ? step : name === 'multiplier' ? 1 : -Infinity
    );
    const upper = Math.min(
        definition.maximum ?? Infinity,
        definition.exclusiveMaximum === undefined ? Infinity : definition.exclusiveMaximum - step
    );
    const minimum = Number.isFinite(lower) ? lower : undefined;
    const maximum = Number.isFinite(upper) ? upper : undefined;
    const move = React.useCallback(
        (direction: number) => onChange(stepNumber(value, direction, step, minimum, maximum)),
        [value, step, minimum, maximum, onChange]
    );
    React.useEffect(() => {
        const element = input.current;
        if (!element) return;
        const wheel = (event: WheelEvent) => {
            if (disabled || document.activeElement !== element || !event.deltaY) return;
            event.preventDefault();
            move(event.deltaY < 0 ? 1 : -1);
        };
        element.addEventListener('wheel', wheel, { passive: false });
        return () => element.removeEventListener('wheel', wheel);
    }, [disabled, move]);
    const label = definition.title ?? riskFieldInfo(name).label;
    return (
        <div className='auto-trading__number'>
            <button
                type='button'
                aria-label={localize('Decrease') + ' ' + localize(label).toLowerCase()}
                disabled={disabled || (!!value && minimum !== undefined && Number(value) <= minimum)}
                onClick={() => move(-1)}
            >
                −
            </button>
            <input
                ref={input}
                id={id}
                type='number'
                inputMode={definition.type === 'integer' ? 'numeric' : 'decimal'}
                step={step}
                min={minimum}
                max={maximum}
                value={value}
                disabled={disabled}
                aria-describedby={id + '-hint'}
                placeholder={localize('Enter value')}
                onChange={(event) => onChange(event.target.value)}
                onKeyDown={(event) => {
                    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                        event.preventDefault();
                        move(event.key === 'ArrowUp' ? 1 : -1);
                    }
                }}
            />
            <button
                type='button'
                aria-label={localize('Increase') + ' ' + localize(label).toLowerCase()}
                disabled={disabled || (!!value && maximum !== undefined && Number(value) >= maximum)}
                onClick={() => move(1)}
            >
                +
            </button>
        </div>
    );
};

export const ParameterField = ({
    name,
    definition,
    value,
    required,
    disabled,
    onChange,
}: {
    name: string;
    definition: ParameterSchema;
    value?: string;
    required: boolean;
    disabled: boolean;
    onChange: (value: string | undefined) => void;
}) => {
    const id = React.useId();
    const is_limit = name === 'take_profit' || name === 'stop_loss';
    const is_stakes = name === 'stake_list' || name === 'stakes';
    const is_numeric =
        ['number', 'integer'].includes(definition.type ?? '') ||
        (definition.type === 'string' && ['take_profit', 'stop_loss', 'max_stake'].includes(name));
    const label = is_stakes ? localize('Recovery stakes') : (definition.title ?? riskFieldInfo(name).label);
    const enabled = required || !is_limit || value !== undefined;
    const field_disabled = disabled || !enabled;
    return (
        <div className='auto-trading__field'>
            <div className='auto-trading__field-heading'>
                <label htmlFor={id}>
                    {localize(label)}
                    {required && !is_stakes ? ' *' : ''}
                </label>
                {is_limit && !required && (
                    <>
                        <small className='auto-trading__optional'>{localize('Optional')}</small>
                        <button
                            type='button'
                            role='switch'
                            aria-checked={enabled}
                            aria-label={
                                name === 'take_profit' ? localize('Enable take profit') : localize('Enable stop loss')
                            }
                            disabled={disabled}
                            className={'auto-trading__toggle' + (enabled ? ' auto-trading__toggle--on' : '')}
                            onClick={() => onChange(enabled ? undefined : '')}
                        >
                            <span aria-hidden='true'>{enabled ? localize('On') : localize('Off')}</span>
                        </button>
                    </>
                )}
            </div>
            {is_numeric && !definition.enum ? (
                <NumberInput
                    id={id}
                    name={name}
                    definition={definition}
                    value={value ?? ''}
                    disabled={field_disabled}
                    onChange={onChange}
                />
            ) : definition.enum || definition.type === 'boolean' ? (
                <select
                    id={id}
                    value={value ?? ''}
                    disabled={field_disabled}
                    aria-describedby={id + '-hint'}
                    onChange={(e) => onChange(e.target.value)}
                >
                    <option value=''>{required ? localize('Select a value') : localize('Not set')}</option>
                    {(definition.enum ?? [true, false]).map((item) => (
                        <option key={JSON.stringify(item)} value={JSON.stringify(item)}>
                            {typeof item === 'boolean' ? (item ? localize('Yes') : localize('No')) : String(item)}
                        </option>
                    ))}
                </select>
            ) : is_stakes || definition.type === 'object' || definition.type === 'array' || !definition.type ? (
                <textarea
                    id={id}
                    value={value ?? ''}
                    disabled={field_disabled}
                    aria-describedby={id + '-hint'}
                    placeholder={is_stakes ? localize('Later stakes, separated by commas') : undefined}
                    onChange={(e) => onChange(e.target.value)}
                />
            ) : (
                <input
                    id={id}
                    type='text'
                    value={value ?? ''}
                    disabled={field_disabled}
                    aria-describedby={id + '-hint'}
                    onChange={(e) => onChange(e.target.value)}
                />
            )}
            <small id={id + '-hint'}>
                {is_limit && !enabled
                    ? localize('Off — no run limit set.')
                    : is_stakes
                      ? localize('The first stake is your Automatic stake. Enter only the later recovery stakes.')
                      : (definition.description ??
                        (name === 'max_stake'
                            ? localize('Caps later stakes; it must cover your Automatic stake.')
                            : !required
                              ? localize('Optional')
                              : ''))}
            </small>
        </div>
    );
};
