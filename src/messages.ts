import ru from "./locales/ru.json";

export type Label = keyof typeof ru | { key: keyof typeof ru; value: string | number };

export class UiError extends Error {
  constructor(readonly label: Label, readonly detail = "") {
    super([format(ru, label), detail].filter(Boolean).join(" · "));
  }
}

export function format(strings: typeof ru, message: Label | Error): string {
  if (message instanceof UiError && message.detail) return format(strings, message.label) + " · " + message.detail;
  const label = message instanceof UiError ? message.label : message;
  if (label instanceof Error) return label.message;
  if (typeof label === "string") return strings[label];
  return strings[label.key].replace("{value}", () => String(label.value));
}
