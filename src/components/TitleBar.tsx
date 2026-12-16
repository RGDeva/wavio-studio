export function TitleBar() {
  return (
    <div className="titlebar-drag flex h-11 shrink-0 items-center justify-center border-b border-border-subtle bg-background">
      <div className="flex items-center gap-2 titlebar-no-drag select-none">
        <img src="./icon.png" alt="" className="size-4 object-contain" />
        <span className="text-xs font-semibold text-fg-secondary">Wavi Studio</span>
      </div>
    </div>
  );
}
