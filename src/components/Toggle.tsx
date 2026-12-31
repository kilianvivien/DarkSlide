export function Toggle({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative h-6 w-10 shrink-0 overflow-hidden rounded-full transition-colors disabled:opacity-40 ${
        checked ? 'bg-accent-400' : 'bg-zinc-700'
      }`}
    >
      <span
        className={`absolute top-[3px] h-[18px] w-[18px] rounded-full transition-all ${
          checked ? 'left-[19px] bg-zinc-950' : 'left-[3px] bg-zinc-300'
        }`}
      />
    </button>
  );
}
