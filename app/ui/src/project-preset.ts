import { CATALOGS, t } from "./i18n";

export type ProjectPreset = "novel" | "short" | "nonfiction" | "collection";

export function projectPreset(value: unknown): ProjectPreset {
  return value === "short" || value === "nonfiction" || value === "collection" ? value : "novel";
}

export function referenceTitle(preset: ProjectPreset, storedTitle?: string): string {
  if (storedTitle !== undefined && (preset !== "nonfiction" || !Object.values(CATALOGS).some((catalog) => catalog["outline.bible-title"] === storedTitle))) return storedTitle;
  return t(preset === "nonfiction" ? "preset.reference-notes" : "outline.bible-title");
}

export function addReferenceLabel(name: string): string {
  return name === t("preset.reference-notes") ? t("preset.add-reference") : t("preset.add-reference-to", { name });
}

/** What a writer calls the book. The preset is the broader type it behaves as
 *  and is stored under, which every earlier version knows. `short` is the type
 *  of books made before the finer ones; no new book is offered it. */
export type ProjectType = "novel" | "novella" | "novelette" | "story" | "short" | "collection" | "nonfiction" | "essay";

export const PROJECT_TYPES = ["novel", "novella", "novelette", "story", "collection", "nonfiction", "essay"] as const;

/** Null for a type a later version wrote. */
export function projectType(value: unknown): ProjectType | null {
  return value === "short" || (PROJECT_TYPES as readonly unknown[]).includes(value) ? value as ProjectType : null;
}

/** An essay is nonfiction whose scenes need no chapter around them. */
export function outlinePreset(preset: ProjectPreset, type: ProjectType | null): ProjectPreset {
  return type === "essay" ? "short" : preset;
}

/** The project type as pills, the pen-name strip's own control, with the usual
 *  length of the pressed one under them. */
export function createTypeChoice(id: string, onPick?: (type: ProjectType) => void): {
  field: HTMLElement;
  value: () => ProjectType;
  show: (type: ProjectType | null) => void;
} {
  const field = document.createElement("div");
  field.className = "field-with-label";
  const label = document.createElement("span");
  label.id = `${id}-label`;
  label.className = "field-label";
  label.textContent = t(onPick === undefined ? "preset.label" : "preset.label.open");
  const group = document.createElement("div");
  group.id = id;
  group.className = "pill-row";
  group.setAttribute("role", "group");
  group.setAttribute("aria-labelledby", label.id);
  const hint = document.createElement("span");
  hint.id = `${id}-hint`;
  hint.className = "type-hint";
  group.setAttribute("aria-describedby", hint.id);
  let selected: ProjectType | null = "novel";
  const pills = ([...PROJECT_TYPES, "short"] as ProjectType[]).map((type) => {
    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = "pill";
    pill.dataset.preset = type;
    pill.textContent = t(`preset.${type}`);
    pill.addEventListener("click", () => {
      if (type === selected) return;
      if (onPick === undefined) show(type);
      else onPick(type);
    });
    return pill;
  });
  const show = (type: ProjectType | null): void => {
    selected = type;
    for (const pill of pills) {
      pill.setAttribute("aria-pressed", String(pill.dataset.preset === type));
      if (pill.dataset.preset === "short") pill.hidden = type !== "short";
    }
    const known = type ?? "unknown";
    hint.textContent = t(`preset.hint.${known}`);
  };
  show(selected);
  group.append(...pills);
  field.append(label, group, hint);
  return { field, value: () => selected ?? "novel", show };
}
