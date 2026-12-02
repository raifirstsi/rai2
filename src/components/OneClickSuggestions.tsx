export interface SuggestionItem {
  id: string;
  label: string;
  prompt: string;
  icon?: string;
}

export interface OneClickSuggestionsProps {
  suggestions: SuggestionItem[];
  onSelect: (prompt: string) => void;
  disabled?: boolean;
}

export function OneClickSuggestions({ suggestions, onSelect, disabled }: OneClickSuggestionsProps) {
  if (!suggestions || suggestions.length === 0) return null;

  return (
    <div
      data-one-click-suggestions
      className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-hairline pt-2"
    >
      <span className="mr-1 text-[11px] font-semibold text-ink-secondary">
        Gợi ý tiếp theo:
      </span>
      {suggestions.slice(0, 3).map((item) => (
        <button
          key={item.id}
          type="button"
          disabled={disabled}
          onClick={() => onSelect(item.prompt)}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-accent/25 bg-raised px-3 py-1 text-[12px] font-medium text-ink transition-all hover:border-accent/60 hover:bg-accent/15 hover:text-accent-text active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {item.icon && <span className="text-[11px] opacity-80">{item.icon}</span>}
          <span>{item.label}</span>
        </button>
      ))}
    </div>
  );
}
