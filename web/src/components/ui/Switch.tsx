import React from 'react';
import * as SwitchPrimitive from '@radix-ui/react-switch';
import { Check } from 'lucide-react';
import { cn } from '../../lib/utils';

export type SwitchSize = 'sm' | 'md';

export interface SwitchProps
  extends React.ComponentPropsWithoutRef<typeof SwitchPrimitive.Root> {
  size?: SwitchSize;
}

/**
 * MD3 Switch built on `@radix-ui/react-switch` with checked checkmark inside the thumb.
 */
const Switch = React.forwardRef<
  React.ElementRef<typeof SwitchPrimitive.Root>,
  SwitchProps
>(({ className, size = 'md', ...props }, ref) => {
  const isCompact = size === 'sm';

  return (
    <SwitchPrimitive.Root
      ref={ref}
      className={cn(
        'peer inline-flex shrink-0 cursor-pointer items-center rounded-full border-2 transition-[background-color,border-color] duration-150 ease-md-emphasized',
        'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary',
        'disabled:cursor-not-allowed disabled:opacity-38',
        'data-[state=unchecked]:border-outline data-[state=unchecked]:bg-surface-container-highest',
        'data-[state=checked]:border-primary data-[state=checked]:bg-primary',
        isCompact ? 'h-[26px] w-[44px]' : 'h-8 w-[52px]',
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        className={cn(
          'pointer-events-none flex items-center justify-center rounded-full transition-all duration-150 ease-md-emphasized',
          'data-[state=unchecked]:bg-outline data-[state=checked]:bg-on-primary',
          isCompact
            ? [
                'data-[state=unchecked]:h-3.5 data-[state=unchecked]:w-3.5 data-[state=unchecked]:translate-x-1',
                'data-[state=checked]:h-5 data-[state=checked]:w-5 data-[state=checked]:translate-x-[19px]',
              ]
            : [
                'data-[state=unchecked]:h-4 data-[state=unchecked]:w-4 data-[state=unchecked]:translate-x-1.5',
                'data-[state=checked]:h-6 data-[state=checked]:w-6 data-[state=checked]:translate-x-[22px]',
              ],
        )}
      >
        <Check
          aria-hidden="true"
          className={cn(
            'text-primary opacity-0 transition-opacity duration-150 group-data-[state=checked]:opacity-100',
            '[[data-state=checked]>&]:opacity-100',
            isCompact ? 'h-3 w-3 stroke-[2.5]' : 'h-3.5 w-3.5 stroke-[2.5]',
          )}
        />
      </SwitchPrimitive.Thumb>
    </SwitchPrimitive.Root>
  );
});

Switch.displayName = SwitchPrimitive.Root.displayName;

export { Switch };
export default Switch;
