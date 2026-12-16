import { Button, type ButtonProps } from './Button';

export function IconButton({ label, ...props }: Omit<ButtonProps, 'aria-label' | 'size'> & { label: string }) {
  return <Button type="button" variant="ghost" size="icon" aria-label={label} title={label} {...props} />;
}
