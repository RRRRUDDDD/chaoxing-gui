import React, { createContext, useContext } from 'react';
import * as TabsPrimitive from '@radix-ui/react-tabs';
import { cn } from '../../lib/utils';

const TabsVariantContext = createContext('underline');

const Tabs = TabsPrimitive.Root;

const TabsList = React.forwardRef(({ className, variant = 'underline', ...props }, ref) => (
  <TabsVariantContext.Provider value={variant}>
    <TabsPrimitive.List
      ref={ref}
      className={cn(
        variant === 'segmented'
          ? 'inline-flex items-center gap-1 rounded-full bg-surface-container-high p-1 text-on-surface-variant'
          : 'inline-flex items-center gap-1 border-b border-outline-variant text-on-surface-variant',
        className,
      )}
      {...props}
    />
  </TabsVariantContext.Provider>
));
TabsList.displayName = TabsPrimitive.List.displayName;

const TabsTrigger = React.forwardRef(({ className, variant: variantProp, ...props }, ref) => {
  const ctxVariant = useContext(TabsVariantContext);
  const variant = variantProp || ctxVariant;

  return (
    <TabsPrimitive.Trigger
      ref={ref}
      className={cn(
        'md-state-layer inline-flex select-none items-center justify-center gap-1.5 whitespace-nowrap text-[13px] font-medium',
        'transition-[color,background-color] duration-150 ease-md-emphasized',
        'disabled:pointer-events-none disabled:opacity-38',
        variant === 'segmented'
          ? [
              'h-8 rounded-full px-3.5 text-on-surface-variant',
              'data-[state=active]:bg-secondary-container data-[state=active]:text-on-secondary-container',
            ]
          : [
              'relative h-10 rounded-t-[8px] px-4 text-on-surface-variant',
              'data-[state=active]:text-primary',
              'before:pointer-events-none before:absolute before:inset-x-3 before:bottom-0 before:h-[3px] before:rounded-t-full before:bg-primary before:opacity-0 before:transition-opacity before:duration-150',
              'data-[state=active]:before:opacity-100',
            ],
        className,
      )}
      {...props}
    />
  );
});
TabsTrigger.displayName = TabsPrimitive.Trigger.displayName;

const TabsContent = React.forwardRef(({ className, ...props }, ref) => (
  <TabsPrimitive.Content
    ref={ref}
    className={cn(
      'mt-3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary',
      className,
    )}
    {...props}
  />
));
TabsContent.displayName = TabsPrimitive.Content.displayName;

export { Tabs, TabsList, TabsTrigger, TabsContent };
export default Tabs;
