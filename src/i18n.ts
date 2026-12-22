import { isLanguageCode, LanguageCode, LANGUAGES } from "./languages";
import { translations } from "./locales";
import { format, Label } from "./messages";

function languageCode(tag: string): LanguageCode | undefined {
  const [language, ...variants] = tag.toLowerCase().split(/[-_]/);
  if (language === "zh") return variants.includes("yue") ? "yue" : "cmn";
  if (language === "no") return "nb";
  if (language === "iw") return "he";
  if (language === "in") return "id";
  return isLanguageCode(language) ? language : undefined;
}

export function interfaceLanguage(preference: LanguageCode | "auto", obsidian: string): LanguageCode {
  return preference === "auto" ? languageCode(obsidian) ?? "en" : preference;
}

export function systemSpeechLanguage(preferred: readonly string[], fallback: string): LanguageCode {
  for (const tag of preferred) {
    if (/^zh[-_](?:hant[-_])?(hk|mo)(?:[-_]|$)/i.test(tag)) return "yue";
    const code = languageCode(tag);
    if (code) return code;
  }
  return languageCode(fallback) ?? "en";
}

function locale(code: LanguageCode): string {
  return code === "cmn" ? "zh-Hans" : code;
}

const codes = Object.keys(LANGUAGES).filter(isLanguageCode);
const nativeNames: Partial<Record<LanguageCode, string>> = {
  ba: "Башҡортса", cmn: "普通话", gn: "Avañe’ẽ", yue: "粵語"
};

function nativeName(code: LanguageCode): string {
  const names = new Intl.DisplayNames(locale(code), { type: "language", fallback: "none" });
  return names.of(locale(code)) ?? LANGUAGES[code].label;
}

export const interfaceNames = codes.map((code) => ({
  code, name: nativeNames[code] ?? nativeName(code)
})).sort((first, second) => first.name.localeCompare(second.name, "en"));

export class UiText {
  readonly strings = translations[this.language];
  readonly locale = locale(this.language);
  readonly direction = ["ar", "fa", "he", "sd", "ug", "ur"].includes(this.language) ? "rtl" : "ltr";

  constructor(readonly language: LanguageCode) {}

  format(message: Label | Error): string {
    return format(this.strings, message);
  }

  speechNames() {
    const names = new Intl.DisplayNames(this.locale, { type: "language", fallback: "none" });
    const collator = new Intl.Collator(this.locale);
    return interfaceNames.map(({ code, name }) => ({
      code, name: names.of(locale(code)) ?? name
    })).sort((first, second) => collator.compare(first.name, second.name));
  }
}
