import type React from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { Drawer } from 'vaul';
import { X } from 'lucide-react';
import { useIsMobileSheet } from '../../hooks/useMediaQuery';
import { useRegisterBackHandler } from '../../lib/backHandler';
import { cn } from '../../lib/utils';

export type ResponsiveSheetDesktopVariant = 'dialog' | 'side';
export type ResponsiveSheetDesktopSize = 'sm' | 'md' | 'lg' | 'xl';

export interface ResponsiveSheetProps {
  open: boolean;
  onOpenChange?: (open: boolean) => void;
  title?: React.ReactNode;
  description?: React.ReactNode;
  titleHidden?: boolean;
  children?: React.ReactNode;
  footer?: React.ReactNode;
  desktopVariant?: ResponsiveSheetDesktopVariant;
  desktopSize?: ResponsiveSheetDesktopSize;
  snapPoints?: (number | string)[];
  activeSnapPoint?: number | string | null;
  setActiveSnapPoint?: (snapPoint: number | string | null) => void;
  handleOnly?: boolean;
  dismissible?: boolean;
  showCloseButton?: boolean;
  closeLabel?: string;
  zIndexClass?: string;
  overlayClassName?: string;
  contentClassName?: string;
  headerClassName?: string;
  bodyClassName?: string;
  footerClassName?: string;
}

const DIALOG_WIDTH_CLASSES: Record<ResponsiveSheetDesktopSize, string> = {
  sm: 'max-w-sm',
  md: 'max-w-lg',
  lg: 'max-w-2xl',
  xl: 'max-w-4xl',
};

const SIDE_WIDTH_CLASSES: Record<ResponsiveSheetDesktopSize, string> = {
  sm: 'w-full max-w-[360px]',
  md: 'w-full max-w-[440px]',
  lg: 'w-full max-w-[560px]',
  xl: 'w-full max-w-[720px]',
};

/**
 * Core cross-device MD3 overlay primitive driven by the sole `<768px` threshold (`useIsMobileSheet`):
 * - `< 768px`: Vaul MD3 Modal Bottom Sheet (`28px` top corners, `36x4px` drag handle, `snapPoints` 65%/95%/55%, `pb-safe`, scroll-through guard).
 * - `>= 768px`: Radix Dialog (`28px` rounded) when `desktopVariant="dialog"`, or right-docked Side Sheet (`24px` rounded) when `desktopVariant="side"`.
 */
export function ResponsiveSheet({
  open,
  onOpenChange,
  title,
  description,
  titleHidden = false,
  children,
  footer = null,
  desktopVariant = 'dialog',
  desktopSize = 'md',
  snapPoints,
  activeSnapPoint,
  setActiveSnapPoint,
  handleOnly = true,
  dismissible = true,
  showCloseButton = true,
  closeLabel = '关闭',
  zIndexClass = 'z-[50]',
  overlayClassName,
  contentClassName,
  headerClassName,
  bodyClassName,
  footerClassName,
}: ResponsiveSheetProps) {
  const isMobileSheet = useIsMobileSheet();

  useRegisterBackHandler(open && dismissible, () => {
    onOpenChange?.(false);
    return true;
  });

  const handleInteractOutside = (event: Event) => {
    if (!dismissible) event.preventDefault();
  };

  const handleEscapeKeyDown = (event: KeyboardEvent) => {
    if (!dismissible) {
      event.preventDefault();
      return;
    }
    onOpenChange?.(false);
  };

  if (isMobileSheet) {
    const drawerProps: React.ComponentProps<typeof Drawer.Root> = {
      open,
      onOpenChange,
      onClose: () => onOpenChange?.(false),
      dismissible,
      handleOnly,
      modal: true,
      shouldScaleBackground: false,
    };
    if (Array.isArray(snapPoints) && snapPoints.length > 0) {
      drawerProps.snapPoints = snapPoints;
      if (activeSnapPoint !== undefined) {
        drawerProps.activeSnapPoint = activeSnapPoint;
      }
    }
    if (typeof setActiveSnapPoint === 'function') {
      drawerProps.setActiveSnapPoint = setActiveSnapPoint;
    }

    return (
      <Drawer.Root {...drawerProps}>
        <Drawer.Portal>
          <Drawer.Overlay
            data-sheet-surface="mobile-overlay"
            onClick={() => {
              if (dismissible) onOpenChange?.(false);
            }}
            className={cn('fixed inset-0 bg-md-scrim', zIndexClass, overlayClassName)}
          />
          <Drawer.Content
            data-sheet-mode="mobile-sheet"
            onPointerDownOutside={handleInteractOutside}
            onEscapeKeyDown={handleEscapeKeyDown}
            className={cn(
              'fixed inset-x-0 bottom-0 flex max-h-[var(--vkb-viewport-height,95dvh)] flex-col',
              'rounded-t-[28px] bg-surface-container-high text-on-surface shadow-md-3',
              'pb-safe focus:outline-none',
              zIndexClass,
              contentClassName,
            )}
          >
            {/* MD3 Modal Bottom Sheet drag handle (36x4px) */}
            <div className="flex shrink-0 flex-col items-center pt-3 pb-1">
              <Drawer.Handle
                aria-hidden="true"
                data-sheet-handle="true"
                className="h-1 w-9 rounded-full bg-outline/40"
              />
            </div>

            <div
              className={cn(
                'flex shrink-0 items-start justify-between gap-3 px-5 pb-3 pt-1',
                titleHidden && !description && 'sr-only p-0',
                headerClassName,
              )}
            >
              <div className="min-w-0 flex-1 space-y-1">
                <Drawer.Title
                  className={cn(
                    'text-[17px] font-semibold leading-[1.35] tracking-[-0.01em] text-on-surface',
                    titleHidden && 'sr-only',
                  )}
                >
                  {title || '面板'}
                </Drawer.Title>
                {description ? (
                  <Drawer.Description className="text-sm leading-relaxed text-on-surface-variant">
                    {description}
                  </Drawer.Description>
                ) : (
                  <Drawer.Description className="sr-only">
                    {title || '底部抽屉内容'}
                  </Drawer.Description>
                )}
              </div>

              {showCloseButton && dismissible && !titleHidden && (
                <Drawer.Close
                  type="button"
                  aria-label={closeLabel}
                  onClick={() => onOpenChange?.(false)}
                  className="md-state-layer md-touch-target inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </Drawer.Close>
              )}
            </div>

            <div
              data-vaul-no-drag=""
              className={cn(
                'min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-5',
                bodyClassName,
              )}
            >
              {children}
            </div>

            {footer && (
              <div
                className={cn(
                  'shrink-0 border-t border-outline-variant/60 px-5 py-3',
                  footerClassName,
                )}
              >
                {footer}
              </div>
            )}
          </Drawer.Content>
        </Drawer.Portal>
      </Drawer.Root>
    );
  }

  const isSide = desktopVariant === 'side';

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          data-sheet-surface="desktop-overlay"
          className={cn(
            'fixed inset-0 bg-md-scrim',
            'data-[state=open]:animate-in data-[state=closed]:animate-out',
            'data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0',
            'duration-200 ease-md-emphasized',
            zIndexClass,
            overlayClassName,
          )}
        />
        <DialogPrimitive.Content
          data-sheet-mode={isSide ? 'desktop-side' : 'desktop-dialog'}
          onPointerDownOutside={handleInteractOutside}
          onEscapeKeyDown={handleEscapeKeyDown}
          className={cn(
            'fixed flex flex-col bg-surface-container-high text-on-surface shadow-md-3 focus:outline-none',
            zIndexClass,
            isSide
              ? [
                  'inset-y-3 right-3 max-h-[calc(100dvh-1.5rem)] rounded-[24px]',
                  SIDE_WIDTH_CLASSES[desktopSize] || SIDE_WIDTH_CLASSES.md,
                  'data-[state=open]:animate-in data-[state=closed]:animate-out',
                  'data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right',
                  'duration-200 ease-md-decel',
                ]
              : [
                  'left-1/2 top-1/2 max-h-[calc(100dvh-2.5rem)] w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 rounded-[28px]',
                  DIALOG_WIDTH_CLASSES[desktopSize] || DIALOG_WIDTH_CLASSES.md,
                  'data-[state=open]:animate-in data-[state=closed]:animate-out',
                  'data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0',
                  'data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95',
                  'duration-200 ease-md-decel',
                ],
            contentClassName,
          )}
        >
          <div
            className={cn(
              'flex shrink-0 items-start justify-between gap-3 px-6 pb-3 pt-6',
              titleHidden && !description && 'sr-only p-0',
              headerClassName,
            )}
          >
            <div className="min-w-0 flex-1 space-y-1">
              <DialogPrimitive.Title
                className={cn(
                  'text-[18px] font-semibold leading-[1.35] tracking-[-0.01em] text-on-surface',
                  titleHidden && 'sr-only',
                )}
              >
                {title || '对话框'}
              </DialogPrimitive.Title>
              {description ? (
                <DialogPrimitive.Description className="text-sm leading-relaxed text-on-surface-variant">
                  {description}
                </DialogPrimitive.Description>
              ) : (
                <DialogPrimitive.Description className="sr-only">
                  {title || '对话框内容'}
                </DialogPrimitive.Description>
              )}
            </div>

            {showCloseButton && dismissible && !titleHidden && (
              <DialogPrimitive.Close
                type="button"
                aria-label={closeLabel}
                className="md-state-layer inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </DialogPrimitive.Close>
            )}
          </div>

          <div
            className={cn(
              'min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-6',
              bodyClassName,
            )}
          >
            {children}
          </div>

          {footer && (
            <div
              className={cn(
                'shrink-0 border-t border-outline-variant/60 px-6 py-4',
                footerClassName,
              )}
            >
              {footer}
            </div>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export default ResponsiveSheet;
