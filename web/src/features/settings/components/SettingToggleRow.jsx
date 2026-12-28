import { Label, Switch } from '../../../components/ui';
import { cn } from '../../../lib/utils';

/**
 * Standardized Settings Toggle Row with accessible Label -> Switch binding.
 *
 * Props:
 * - id: string (required, linked via htmlFor)
 * - title: string (required)
 * - description?: string
 * - checked: boolean
 * - onCheckedChange: (checked: boolean) => void
 * - disabled?: boolean
 * - size?: 'sm' | 'md' (default: 'md')
 * - className?: string
 */
export function SettingToggleRow({
  id,
  title,
  description,
  checked,
  onCheckedChange,
  disabled = false,
  size = 'md',
  className,
}) {
  return (
    <div className={cn('flex items-center justify-between gap-4 py-3', className)}>
      <div className="min-w-0">
        <Label
          htmlFor={id}
          className={cn(
            'block text-[13.5px] font-medium text-on-surface',
            disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
          )}
        >
          {title}
        </Label>
        {description && (
          <p className="mt-0.5 text-xs leading-relaxed text-on-surface-variant">
            {description}
          </p>
        )}
      </div>

      <Switch
        id={id}
        size={size}
        checked={Boolean(checked)}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
      />
    </div>
  );
}

export default SettingToggleRow;
