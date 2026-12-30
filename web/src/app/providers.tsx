import { useState, type ReactNode } from 'react';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { Toaster, toast } from 'sonner';
import { TooltipProvider } from '../components/ui/Tooltip';
import { useWindowSizeClass } from '../hooks/useMediaQuery';
import { createAppQueryClient } from './queryClient';

export interface AppProvidersProps {
  children: ReactNode;
  queryClient?: QueryClient;
  tooltipDelayDuration?: number;
}

/**
 * Application root providers aggregating:
 * - TanStack Query (`QueryClientProvider`)
 * - Radix Tooltip (`TooltipProvider`)
 * - MD3 Snackbar-styled Sonner `Toaster` (`z-[75]`), pinned at `top-center` on compact mobile
 *   so toasts never cover bottom navigation or Home Bar.
 */
export function AppProviders({
  children,
  queryClient,
  tooltipDelayDuration = 250,
}: AppProvidersProps) {
  const [fallbackQueryClient] = useState(() => createAppQueryClient());
  const activeQueryClient = queryClient ?? fallbackQueryClient;
  const sizeClass = useWindowSizeClass();
  const isCompact = sizeClass === 'compact';

  return (
    <QueryClientProvider client={activeQueryClient}>
      <TooltipProvider delayDuration={tooltipDelayDuration}>
        {children}
        <Toaster
          position={isCompact ? 'top-center' : 'bottom-center'}
          offset={isCompact ? 'calc(env(safe-area-inset-top, 0px) + 12px)' : 16}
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
