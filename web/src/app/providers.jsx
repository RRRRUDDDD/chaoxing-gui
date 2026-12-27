import { useState } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { Toaster, toast } from 'sonner';
import { TooltipProvider } from '../components/ui/Tooltip';
import { createAppQueryClient } from './queryClient';

/**
 * Application root providers aggregating:
 * - TanStack Query (`QueryClientProvider`)
 * - Radix Tooltip (`TooltipProvider`)
 * - MD3 Snackbar-styled Sonner `Toaster` (`z-[75]`)
 */
export function AppProviders({
  children,
  queryClient,
  tooltipDelayDuration = 250,
}) {
  const [fallbackQueryClient] = useState(() => createAppQueryClient());
  const activeQueryClient = queryClient ?? fallbackQueryClient;

  return (
    <QueryClientProvider client={activeQueryClient}>
      <TooltipProvider delayDuration={tooltipDelayDuration}>
        {children}
        <Toaster
          position="bottom-center"
          closeButton={false}
          richColors={false}
          className="z-[75]"
          toastOptions={{
            duration: 3600,
            classNames: {
              toast:
                'z-[75] rounded-[8px] border-0 bg-inverse-surface px-4 py-3 text-[13.5px] font-medium text-inverse-on-surface shadow-md-2',
              title: 'text-[13.5px] font-medium text-inverse-on-surface',
              description: 'text-[12.5px] text-inverse-on-surface/85',
              actionButton:
                'rounded-full bg-transparent px-2.5 py-1 text-[13px] font-semibold text-inverse-primary hover:opacity-90',
              cancelButton:
                'rounded-full bg-transparent px-2.5 py-1 text-[13px] font-medium text-inverse-on-surface/80',
            },
          }}
        />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export { toast };
export default AppProviders;
