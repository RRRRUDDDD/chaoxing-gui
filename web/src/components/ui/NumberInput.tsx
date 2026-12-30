import type React from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import Input, { type InputProps } from './Input';
import { cn } from '../../lib/utils';

const parse = (raw: string): number => (raw.trim() === '' ? NaN : Number(raw));

export interface NumberInputProps
  extends Omit<InputProps, 'value' | 'onChange' | 'type' | 'min' | 'max' | 'step'> {
  id?: string;
  value: number;
  onValueChange: (value: number) => void;
  onValidityChange?: (valid: boolean) => void;
  min?: number;
  max?: number;
  step?: number | string;
  integer?: boolean;
  hint?: string;
}

/**
 * Numeric input with draft preservation while typing, live validity callback,
 * and automatic range clamping / last-valid restoration on blur.
 */
const NumberInput = ({
  id,
  value,
  onValueChange,
  onValidityChange,
  min,
  max,
  step,
  integer = false,
  hint = '',
  className,
  ...props
}: NumberInputProps) => {
  const autoId = useId();
  const resolvedId = id || autoId;
  const [text, setText] = useState(String(value));
  const [prevValue, setPrevValue] = useState(value);

  // Keep the draft while it still represents the committed value (e.g. "0.50").
  if (prevValue !== value) {
    setPrevValue(value);
    if (parse(text) !== value) setText(String(value));
  }

  const inRange = (n: number): boolean => Number.isFinite(n)
    && (!integer || Number.isInteger(n))
    && (min === undefined || n >= min)
    && (max === undefined || n <= max);

  const bounds = min !== undefined && max !== undefined
    ? ` ${min}–${max} 之间`
    : min !== undefined
      ? `不小于 ${min} `
      : `不大于 ${max} `;
  const error = inRange(parse(text)) ? '' : `请输入${bounds}的${integer ? '整数' : '数值'}`;
  const hintId = `${resolvedId}-hint`;

  const onValidityChangeRef = useRef(onValidityChange);
  useEffect(() => {
    onValidityChangeRef.current = onValidityChange;
  });
  useEffect(() => {
    onValidityChangeRef.current?.(!error);
    return () => onValidityChangeRef.current?.(true);
  }, [error]);

  const handleChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const raw = event.target.value;
    setText(raw);
    const n = parse(raw);
    if (inRange(n)) onValueChange(n);
  };

  const handleBlur = () => {
    if (!error) return;
    let n = parse(text);
    if (!Number.isFinite(n)) {
      setText(String(value));
      return;
    }
    if (integer) n = Math.round(n);
    if (min !== undefined) n = Math.max(min, n);
    if (max !== undefined) n = Math.min(max, n);
    setText(String(n));
    onValueChange(n);
  };

  return (
    <>
      <Input
        id={resolvedId}
        type="number"
        inputMode={integer ? 'numeric' : 'decimal'}
        min={min}
        max={max}
        step={step}
        value={text}
        onChange={handleChange}
        onBlur={handleBlur}
        invalid={Boolean(error)}
        aria-invalid={Boolean(error)}
        aria-describedby={error || hint ? hintId : undefined}
        className={cn(
          'tnum [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none',
          className,
        )}
        {...props}
      />
      {(error || hint) && (
        <p id={hintId} className={cn('text-xs', error ? 'text-error' : 'text-on-surface-variant')}>
          {error || hint}
        </p>
      )}
    </>
  );
};

export { NumberInput };
export default NumberInput;
