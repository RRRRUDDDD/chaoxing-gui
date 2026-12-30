import React from 'react';
import * as SelectPrimitive from '@radix-ui/react-select';
import { Check, ChevronDown, ChevronUp } from 'lucide-react';
import { cn } from '../../lib/utils';

export type SelectProps = React.SelectHTMLAttributes<HTMLSelectElement>;

/**
 * Backward-compatible native `<select>` styled to MD3 Outlined tokens.
 * Uses `text-base sm:text-sm` to prevent iOS Safari focus zoom.
 */
const Select = React.forwardRef<HTMLSelectElement, SelectProps>(({ className, ...props }, ref) => (
  <select
    ref={ref}
    className={cn(
      'h-10 w-full cursor-pointer rounded-[8px] border border-outline bg-app-canvas px-3 py-0 text-base leading-[2.375rem] text-on-surface [@media(pointer:fine)]:text-sm',
      'transition-[border-color,box-shadow] duration-150 ease-md-emphasized',
      'hover:border-on-surface/70',
      'focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20',
      'disabled:cursor-not-allowed disabled:bg-surface-container-highest/60 disabled:opacity-50',
      className,
    )}
    {...props}
  />
));
Select.displayName = 'Select';

/**
 * Headless MD3 Radix Select composite primitives for new pages and rich option lists.
 */
const RadixSelect = SelectPrimitive.Root;
const RadixSelectGroup = SelectPrimitive.Group;
const RadixSelectValue = SelectPrimitive.Value;

const RadixSelectTrigger = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger>
>(({ className, children, ...props }, ref) => (
  <SelectPrimitive.Trigger
    ref={ref}
    className={cn(
      'md-state-layer flex h-10 w-full items-center justify-between gap-2 rounded-[8px] border border-outline bg-app-canvas px-3.5 text-base text-on-surface [@media(pointer:fine)]:text-sm',
      'placeholder:text-on-surface-variant/70',
      'transition-[border-color,box-shadow] duration-150 ease-md-emphasized',
      'hover:border-on-surface/70',
      'focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20',
      'disabled:cursor-not-allowed disabled:bg-surface-container-highest/60 disabled:opacity-50',
      '[&>span]:line-clamp-1',
      className,
    )}
    {...props}
  >
    {children}
    <SelectPrimitive.Icon asChild>
      <ChevronDown className="h-4 w-4 shrink-0 text-on-surface-variant" aria-hidden="true" />
    </SelectPrimitive.Icon>
  </SelectPrimitive.Trigger>
));
RadixSelectTrigger.displayName = SelectPrimitive.Trigger.displayName;

const RadixSelectScrollUpButton = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.ScrollUpButton>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.ScrollUpButton>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.ScrollUpButton
    ref={ref}
    className={cn('flex cursor-default items-center justify-center py-1 text-on-surface-variant', className)}
    {...props}
  >
    <ChevronUp className="h-4 w-4" aria-hidden="true" />
  </SelectPrimitive.ScrollUpButton>
));
RadixSelectScrollUpButton.displayName = SelectPrimitive.ScrollUpButton.displayName;

const RadixSelectScrollDownButton = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.ScrollDownButton>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.ScrollDownButton>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.ScrollDownButton
    ref={ref}
    className={cn('flex cursor-default items-center justify-center py-1 text-on-surface-variant', className)}
    {...props}
  >
    <ChevronDown className="h-4 w-4" aria-hidden="true" />
  </SelectPrimitive.ScrollDownButton>
));
RadixSelectScrollDownButton.displayName = SelectPrimitive.ScrollDownButton.displayName;

const RadixSelectContent = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Content>
>(({ className, children, position = 'popper', ...props }, ref) => (
  <SelectPrimitive.Portal>
    <SelectPrimitive.Content
      ref={ref}
      position={position}
      className={cn(
        'relative z-[68] max-h-[var(--radix-select-content-available-height,20rem)] max-w-[calc(100vw-1rem)] min-w-[8rem] overflow-hidden rounded-[12px] bg-surface-container-high text-on-surface shadow-md-2',
        'data-[state=open]:animate-in data-[state=closed]:animate-out',
        'data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0',
        'data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95',
        position === 'popper'
          && 'data-[side=bottom]:translate-y-1 data-[side=left]:-translate-x-1 data-[side=right]:translate-x-1 data-[side=top]:-translate-y-1',
        className,
      )}
      {...props}
    >
      <RadixSelectScrollUpButton />
      <SelectPrimitive.Viewport
        className={cn(
          'p-1.5',
          position === 'popper'
            && 'h-[var(--radix-select-trigger-height)] w-full min-w-[var(--radix-select-trigger-width)]',
        )}
      >
        {children}
      </SelectPrimitive.Viewport>
      <RadixSelectScrollDownButton />
    </SelectPrimitive.Content>
  </SelectPrimitive.Portal>
));
RadixSelectContent.displayName = SelectPrimitive.Content.displayName;

const RadixSelectLabel = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Label>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Label>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.Label
    ref={ref}
    className={cn('px-3 py-1.5 text-xs font-medium text-on-surface-variant', className)}
    {...props}
  />
));
RadixSelectLabel.displayName = SelectPrimitive.Label.displayName;

const RadixSelectItem = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Item>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Item>
>(({ className, children, ...props }, ref) => (
  <SelectPrimitive.Item
    ref={ref}
    className={cn(
      'md-state-layer relative flex w-full cursor-pointer select-none items-center rounded-[8px] py-2 pl-8 pr-3 text-[13px] text-on-surface outline-none',
      'focus:bg-secondary-container/70 focus:text-on-secondary-container',
      'data-[state=checked]:bg-secondary-container data-[state=checked]:font-medium data-[state=checked]:text-on-secondary-container',
      'data-[disabled]:pointer-events-none data-[disabled]:opacity-38',
      className,
    )}
    {...props}
  >
    <span className="absolute left-2.5 flex h-4 w-4 items-center justify-center">
      <SelectPrimitive.ItemIndicator>
        <Check className="h-3.5 w-3.5" aria-hidden="true" />
      </SelectPrimitive.ItemIndicator>
    </span>
    <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
  </SelectPrimitive.Item>
));
RadixSelectItem.displayName = SelectPrimitive.Item.displayName;

const RadixSelectSeparator = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.Separator
    ref={ref}
    className={cn('-mx-1 my-1 h-px bg-outline-variant', className)}
    {...props}
  />
));
RadixSelectSeparator.displayName = SelectPrimitive.Separator.displayName;

export {
  Select,
  RadixSelect,
  RadixSelectGroup,
  RadixSelectValue,
  RadixSelectTrigger,
  RadixSelectContent,
  RadixSelectLabel,
  RadixSelectItem,
  RadixSelectSeparator,
  RadixSelectScrollUpButton,
  RadixSelectScrollDownButton,
};
export default Select;
