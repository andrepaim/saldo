import { useEffect, useRef, useState, type KeyboardEvent } from "react";

export type CategoryPickerProps = {
  id: string;
  value: string;
  categories: Array<{ name: string }>;
  suggestions?: string[];
  currentCategory?: string | null;
  recentCategories?: string[];
  frequentCategories?: string[];
  disabled?: boolean;
  onChange: (category: string) => void;
};

const normalized = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase().trim();
const categoryKey = (value: string) => value.toLocaleLowerCase().trim();

/** Existing flat category names only. Search and shortcuts change the draft. */
export function CategoryPicker({ id, value, categories, suggestions = [], currentCategory, recentCategories = [], frequentCategories = [], disabled = false, onChange }: CategoryPickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const options = useRef<Array<HTMLButtonElement | null>>([]);
  const listId = id + "-options";
  const hintId = id + "-hint";
  const canonical = new Map<string, string>();
  for (const category of categories) {
    const key = categoryKey(category.name);
    if (key && !canonical.has(key)) canonical.set(key, category.name);
  }
  const names = [...canonical.values()].sort((a, b) => a.localeCompare(b));
  const selected = canonical.get(categoryKey(value)) ?? value;
  const filtered = names.filter((name) => normalized(name).includes(normalized(search)));
  const active = filtered.length ? Math.min(activeIndex, filtered.length - 1) : -1;
  const seen = new Set<string>();
  const shortcuts = (values: string[], limit: number) => {
    const result: string[] = [];
    for (const candidate of values) {
      const key = categoryKey(candidate), name = canonical.get(key);
      if (name && !seen.has(key)) { seen.add(key); result.push(name); }
      if (result.length >= limit) break;
    }
    return result;
  };
  const suggested = shortcuts(suggestions, 5);
  const current = shortcuts(currentCategory ? [currentCategory] : [], 1);
  const recent = shortcuts(recentCategories, 5);
  const frequent = shortcuts(frequentCategories, 5);

  const close = (restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  };
  const select = (category: string) => {
    if (disabled) return;
    const name = canonical.get(categoryKey(category));
    if (!name) return;
    onChange(name);
    close(true);
  };
  useEffect(() => {
    if (open && !disabled) searchInput.current?.focus();
  }, [open, disabled]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !container.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  useEffect(() => {
    if (open && active >= 0) options.current[active]?.scrollIntoView?.({ block: "nearest" });
  }, [open, active, search]);

  const navigate = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!disabled && filtered.length) setActiveIndex(event.key === "ArrowDown" ? (active + 1) % filtered.length : (active - 1 + filtered.length) % filtered.length);
    } else if (event.key === "Enter") {
      event.preventDefault(); // Searching never submits the surrounding review form.
      if (active >= 0) select(filtered[active]);
    } else if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation(); close(true);
    }
    // Tab follows native focus order; the container's blur handler closes the
    // list after focus has moved, without removing its focused input early.
  };
  const group = (label: string, entries: string[], explanation: string) => entries.length ? <div className="category-picker-group" role="group" aria-label={label}>
    <div className="category-picker-group-label">{label}</div>
    <p>{explanation}</p>
    <div className="category-picker-chips">{entries.map((name) => <button type="button" key={name} disabled={disabled} aria-pressed={categoryKey(name) === categoryKey(value)} onClick={() => select(name)}>{name}</button>)}</div>
  </div> : null;

  return <div className="category-picker" role="group" aria-label="Category picker" ref={container} onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
  }}>
    <div className="category-picker-selection"><div><span>Selected category</span><strong>{selected || "No category selected"}</strong></div>
      <button id={id} type="button" className="secondary category-picker-trigger" ref={trigger} disabled={disabled} aria-haspopup="listbox" aria-expanded={open && !disabled} aria-controls={open && !disabled ? listId : undefined} aria-describedby={hintId} onClick={() => { if (!disabled) setOpen((visible) => !visible); }} onKeyDown={(event) => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); if (!disabled) setOpen(true); }
      }}>Choose another...</button>
    </div>
    <p className="category-picker-hint" id={hintId}>Choose an existing category. Your selection stays in this draft until you save the correction.</p>
    {group("Suggested categories", suggested, "From this transaction's classification suggestion.")}
    {group("Current category", current, "Currently saved on this transaction.")}
    {group("Recent categories", recent, "From recent reviews.")}
    {group("Frequently used categories", frequent, "Used repeatedly in confirmed reviews; shortcuts rather than predictions.")}
    {open && !disabled && <div className="category-picker-popover">
      <label htmlFor={id + "-search"}>Search categories</label>
      <input ref={searchInput} id={id + "-search"} role="combobox" aria-label="Search categories" aria-autocomplete="list" aria-expanded="true" aria-controls={listId} aria-activedescendant={active >= 0 ? id + "-option-" + active : undefined} autoComplete="off" value={search} onChange={(event) => { setSearch(event.target.value); setActiveIndex(0); }} onKeyDown={navigate}/>
      <p className="category-picker-result-count" aria-live="polite">{filtered.length} existing {filtered.length === 1 ? "category" : "categories"}</p>
      <div id={listId} role="listbox" tabIndex={-1} aria-label="Categories" className="category-picker-options">{filtered.map((name, index) => <button ref={(element) => { options.current[index] = element; }} id={id + "-option-" + index} type="button" role="option" tabIndex={-1} key={name} aria-selected={categoryKey(name) === categoryKey(value)} className={active === index ? "is-active" : ""} onMouseDown={(event) => event.preventDefault()} onPointerMove={() => setActiveIndex(index)} onClick={() => select(name)}>{name}{categoryKey(name) === categoryKey(value) && <span aria-hidden="true">Selected</span>}</button>)}</div>
      {!filtered.length && <p className="category-picker-empty">No existing categories match. Try another search.</p>}
    </div>}
  </div>;
}
