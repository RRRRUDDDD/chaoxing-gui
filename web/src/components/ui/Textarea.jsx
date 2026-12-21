import React from 'react';
import { cn } from '../../lib/utils';

/** 多行文本输入：与 Input 同语义表面、描边与聚焦环 */
const Textarea = React.forwardRef(({ className, ...props }, ref) => (
  <textarea
    ref={ref}
    className={cn(
      'flex w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink',
      'placeholder:text-faint',
      'transition-[border-color,box-shadow] duration-150',
      'hover:border-faint/50',
      'focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15',
      'disabled:cursor-not-allowed disabled:bg-soft disabled:opacity-60',
      className,
    )}
    {...props}
  />
));

Textarea.displayName = 'Textarea';

export default Textarea;
