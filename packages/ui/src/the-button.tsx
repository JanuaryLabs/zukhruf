import { cn } from 'cn';
import { type LucideIcon } from 'lucide-react';
import { useEffect, useState } from 'react';

import {
  Button,
  Spinner,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@zukhruf/shadcn';

import { useClock } from './clock.tsx';

export interface TheButtonProps extends React.ComponentProps<typeof Button> {
  /**
   * Shows a loading spinner after the delay period.
   * Disables the button while loading: it ignores clicks, Enter and Space, and
   * it keeps the keyboard focus. With `disabled` also true, the button loses
   * the focus, as each disabled button does.
   */
  loading?: boolean;
  /**
   * Icon to display before the button text.
   * Can be a React node or a Lucide icon component.
   */
  icon?: React.ReactNode | LucideIcon;
  /**
   * Delay in milliseconds before showing the loading spinner.
   * @default 300
   */
  delay?: number;
  /**
   * Tooltip text shown on hover. When provided with `size="icon"`,
   * creates an icon-only button with tooltip.
   */
  tooltip?: string;
  /**
   * The indicator shown in place of the icon while loading. It replaces the
   * default `Spinner` of `@zukhruf/shadcn`. It is hidden from assistive
   * technology, so the button keeps its label as its name while loading.
   * @default <Spinner />
   */
  spinner?: React.ReactNode;
}

// --- Internal Components ---

function useDelayedLoading(loading: boolean, delay: number) {
  const clock = useClock();
  const [delayPassed, setDelayPassed] = useState(false);

  useEffect(() => {
    if (!loading) {
      return;
    }

    const timerId = clock.setTimeout(() => {
      setDelayPassed(true);
    }, delay);

    return () => {
      clock.clearTimeout(timerId);
      queueMicrotask(() => setDelayPassed(false));
    };
  }, [clock, loading, delay]);

  return loading && delayPassed;
}

/** The time of the spinner's slide, the `duration-300` of its classes. */
const SLIDE_MS = 300;

// The spinner is in the document only while it shows and while it slides out.
// An infinite CSS animation runs as long as its element is in the document,
// also when opacity hides it: Chromium drew the hidden spinner of an idle
// button at about 12% of a CPU core (#9625).
function useSpinnerMounted(showSpinner: boolean) {
  const clock = useClock();
  const [mounted, setMounted] = useState(showSpinner);
  if (showSpinner && !mounted) {
    setMounted(true);
  }

  useEffect(() => {
    if (showSpinner || !mounted) {
      return;
    }
    const timerId = clock.setTimeout(() => setMounted(false), SLIDE_MS);
    return () => clock.clearTimeout(timerId);
  }, [clock, showSpinner, mounted]);

  return mounted;
}

function isComponent(
  value: unknown,
): value is React.ComponentType<{ className?: string }> {
  if (typeof value === 'function') return true;
  return (
    typeof value === 'object' &&
    value !== null &&
    '$$typeof' in value &&
    'render' in value &&
    typeof value.render === 'function'
  );
}

function IconRenderer({ icon }: { icon: React.ReactNode | LucideIcon }) {
  if (isComponent(icon)) {
    const Icon = icon;
    return <Icon className="size-4" />;
  }
  // Not a useless fragment: `isComponent` takes `unknown` and narrows only its
  // positive branch, so `icon` is still `ReactNode | LucideIcon` here and
  // `LucideIcon` is not assignable to `ReactNode`. The fragment is what makes
  // this an Element. Returning `icon` bare fails with TS2786 at both call sites.
  return <>{icon}</>;
}

function IconButtonContent({
  icon,
  spinner,
  showSpinner,
}: {
  icon?: React.ReactNode | LucideIcon;
  spinner: React.ReactNode;
  showSpinner: boolean;
}) {
  const spinnerMounted = useSpinnerMounted(showSpinner);
  return (
    <span className="relative size-4 overflow-hidden">
      {Boolean(icon) && (
        <span
          className={cn(
            'absolute inset-0 flex items-center justify-center transition-all duration-300 ease-in-out',
            showSpinner
              ? '-translate-x-full opacity-0'
              : 'translate-x-0 opacity-100',
          )}
        >
          <IconRenderer icon={icon} />
        </span>
      )}
      {spinnerMounted && (
        <span
          aria-hidden
          className={cn(
            'absolute inset-0 transition-all duration-300 ease-in-out starting:translate-x-full starting:opacity-0',
            showSpinner
              ? 'translate-x-0 opacity-100'
              : 'translate-x-full opacity-0',
          )}
        >
          {spinner}
        </span>
      )}
    </span>
  );
}

function TextButtonContent({
  icon,
  spinner,
  showSpinner,
  children,
}: {
  icon?: React.ReactNode | LucideIcon;
  spinner: React.ReactNode;
  showSpinner: boolean;
  children: React.ReactNode;
}) {
  const spinnerMounted = useSpinnerMounted(showSpinner);
  return (
    <span className="inline-flex items-center gap-2">
      {Boolean(icon) && (
        <span
          className={cn(
            'overflow-hidden transition-all duration-300 ease-in-out',
            showSpinner ? 'w-0 opacity-0' : 'w-4 opacity-100',
          )}
        >
          <IconRenderer icon={icon} />
        </span>
      )}
      {spinnerMounted && (
        <span
          aria-hidden
          className={cn(
            'overflow-hidden transition-all duration-300 ease-in-out starting:-ms-2 starting:w-0 starting:opacity-0',
            showSpinner ? 'w-4 opacity-100' : '-ms-2 w-0 opacity-0',
            Boolean(icon) && '-ms-2',
          )}
        >
          {spinner}
        </span>
      )}
      {children}
    </span>
  );
}

function WithTooltip({
  tooltip,
  children,
}: {
  tooltip: string | undefined;
  children: React.ReactElement;
}) {
  if (tooltip === undefined || tooltip === '') {
    return children;
  }

  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}

/**
 * A versatile button component with loading state and tooltip support.
 *
 * Supports all standard Button variants and sizes from shadcn/ui,
 * plus additional features for loading states and icon-only buttons.
 *
 * @example
 * // Basic button
 * <TheButton>Click me</TheButton>
 *
 * @example
 * // Primary button with loading state
 * <TheButton loading={isSubmitting}>
 *   Submit
 * </TheButton>
 *
 * @example
 * // Loading with a smaller spinner in place of the default one
 * <TheButton loading={isSaving} spinner={<Spinner className="size-3" />}>
 *   Save
 * </TheButton>
 *
 * @example
 * // Button with icon
 * <TheButton icon={<Save className="size-4" />}>
 *   Save Changes
 * </TheButton>
 *
 * @example
 * // Using Lucide icon directly
 * <TheButton icon={Trash}>
 *   Delete
 * </TheButton>
 *
 * @example
 * // Icon-only button with tooltip
 * <TheButton
 *   size="icon"
 *   variant="outline"
 *   icon={Settings}
 *   tooltip="Open settings"
 * />
 *
 * @example
 * // Destructive variant
 * <TheButton variant="destructive" icon={Trash}>
 *   Delete Item
 * </TheButton>
 *
 * @example
 * // Ghost variant (for toolbars, menus)
 * <TheButton variant="ghost" size="sm">
 *   Cancel
 * </TheButton>
 *
 * @example
 * // Secondary variant
 * <TheButton variant="secondary">
 *   Secondary Action
 * </TheButton>
 *
 * @example
 * // Link variant
 * <TheButton variant="link">
 *   Learn more
 * </TheButton>
 *
 * @example
 * // Outline variant with custom delay
 * <TheButton variant="outline" loading={isPending} delay={500}>
 *   Processing...
 * </TheButton>
 *
 * @example
 * // Small size
 * <TheButton size="sm" icon={Plus}>
 *   Add Item
 * </TheButton>
 *
 * @example
 * // Large size
 * <TheButton size="lg">
 *   Get Started
 * </TheButton>
 */
export function TheButton({
  loading = false,
  disabled = false,
  focusableWhenDisabled = loading && !disabled,
  children,
  delay = 300,
  icon,
  tooltip,
  spinner,
  size,
  ...props
}: TheButtonProps) {
  const showSpinner = useDelayedLoading(loading, delay);
  // Not a parameter default: the React Compiler cannot compile a JSX default.
  const shownSpinner = spinner === undefined ? <Spinner /> : spinner;
  const isIconButton = size?.startsWith('icon');

  return (
    <WithTooltip tooltip={tooltip}>
      <Button
        disabled={disabled || loading}
        focusableWhenDisabled={focusableWhenDisabled}
        size={size}
        {...props}
        className={cn('cursor-pointer', props.className)}
      >
        {isIconButton ? (
          <IconButtonContent
            icon={icon}
            spinner={shownSpinner}
            showSpinner={showSpinner}
          />
        ) : (
          <TextButtonContent
            icon={icon}
            spinner={shownSpinner}
            showSpinner={showSpinner}
          >
            {children}
          </TextButtonContent>
        )}
      </Button>
    </WithTooltip>
  );
}
