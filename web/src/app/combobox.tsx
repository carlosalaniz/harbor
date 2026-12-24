import { useEffect, useId, useRef, useState } from "react";

export type ComboOption = {
  value: string;
  label: string;
  // quiet words at the right end ("Private")
  note?: string;
};

// A text field that filters a list (WAI-ARIA combobox with a listbox popup). The list opens in the page flow, under the
// field, so a scrolling dialog never clips it. Typing only filters: the value changes when an option is picked.
export function Combobox({
  label,
  options,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  options: ComboOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  const id = useId();
  const list = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  // null = nothing typed since the list opened: show the picked option's name and every option
  const [text, setText] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);

  const words = (text ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = options.filter((o) =>
    words.every((w) => o.label.toLowerCase().includes(w)),
  );
  const at = Math.min(cursor, shown.length - 1);

  useEffect(() => {
    if (open)
      list.current
        ?.querySelector('[data-active="true"]')
        ?.scrollIntoView({ block: "nearest" });
  }, [open, at]);

  const show = () => {
    if (open) return;
    setCursor(
      Math.max(
        0,
        options.findIndex((o) => o.value === value),
      ),
    );
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    setText(null);
  };
  const pick = (o: ComboOption) => {
    onChange(o.value);
    close();
  };

  return (
    <div className="combo">
      <input
        type="text"
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={open && shown[at] ? `${id}-${at}` : undefined}
        autoComplete="off"
        spellCheck={false}
        placeholder={placeholder}
        value={text ?? options.find((o) => o.value === value)?.label ?? value}
        onClick={show}
        onFocus={(e) => e.target.select()}
        onBlur={close}
        onChange={(e) => {
          setText(e.target.value);
          setCursor(0);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (!open) show();
            else
              setCursor(
                Math.max(
                  0,
                  Math.min(
                    shown.length - 1,
                    at + (e.key === "ArrowDown" ? 1 : -1),
                  ),
                ),
              );
          } else if (e.key === "Enter" && open) {
            e.preventDefault();
            if (shown[at]) pick(shown[at]);
          } else if (e.key === "Escape" && open) {
            // closes the list, not the dialog around it
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }}
      />
      {open && (
        <ul
          ref={list}
          id={`${id}-list`}
          className="combo-list"
          role="listbox"
          aria-label={label}
          // a press on the list (or its scrollbar) keeps the focus in the field, so the list stays open
          onMouseDown={(e) => e.preventDefault()}
        >
          {shown.map((o, i) => (
            <li
              key={o.value}
              id={`${id}-${i}`}
              role="option"
              aria-selected={o.value === value}
              data-active={i === at}
              className="combo-option"
              onMouseMove={() => setCursor(i)}
              onClick={() => pick(o)}
            >
              <span>{o.label}</span>
              {o.note && <span className="muted small">{o.note}</span>}
            </li>
          ))}
          {shown.length === 0 && (
            <li className="muted small combo-empty" role="presentation">
              Nothing matches “{text}”.
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
