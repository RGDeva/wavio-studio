import { forwardRef } from 'react';
import { cn } from '../../lib/utils';

export const Input = forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className, ...props }, ref,
) {
  return <input ref={ref} className={cn('control-focus h-9 min-w-0 rounded-md border border-border bg-background px-3 text-sm text-fg placeholder:text-fg-quaternary disabled:opacity-50', className)} {...props} />;
});
