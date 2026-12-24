import { version } from "../manifest.json";
import type { Task } from "./environment";
import en from "./locales/en.json";
import { format, Label, UiError } from "./messages";
import { isRecord } from "./types";

const modelProblems: [RegExp, string][] = [
  [/weights are missing/i, "Missing model weights"],
  [/model file is missing or corrupt|checksum mismatch/i, "Missing or corrupt model file"],
  [/Missing language resources/i, "Missing language resources"],
  [/speaker encoder is missing/i, "Missing speaker encoder"],
  [/could not find eSpeak NG/i, "Missing eSpeak NG"]
];

export function modelProblem(text: string): string | undefined {
  return modelProblems.find(([pattern]) => pattern.test(text))?.[1];
}

const causes: [RegExp, string][] = [
  [/[\\/]rupostagger\.py", line \d+|Error opening model file [^\r\n]*rupostagger\.model/i, "RUAccent tagger failed"],
  [/LocalEntryNotFoundError/i, "Model file unavailable"],
  [/text is empty after cleanup/i, "Empty text after cleanup"],
  [/word exceeds the phoneme budget/i, "Word exceeds phoneme budget"],
  [/produced no audio/i, "No audio generated"],
  [/reached the duration limit/i, "Duration limit reached"],
  [/voice sample not found/i, "Voice sample not found"],
  [/could not (?:open|encode) the (?:MP3 )?voice sample/i, "Invalid voice sample"],
  [/Pydantic is required/i, "Missing Pydantic"],
  [/No module named ['"]tts_core['"]/i, "Missing tts_core"],
  [/no space left on device|disk full/i, "Disk full"],
  [/permission denied|access is denied/i, "Permission denied"],
  [/out of memory|cannot allocate memory/i, "Out of memory"],
  [/did not load a CPU backend/i, "Missing llama.cpp CPU backend"],
  [/illegal instruction|0xc000001d/i, "Illegal CPU instruction"],
  [/certificate verify failed|certificate_verify_failed|SSL certificate problem/i, "TLS certificate verification failed"],
  [/SSL_connect|SSL connect error|SSL_ERROR_SYSCALL|TLS handshake|curl: \(35\)/i, "TLS handshake failed"],
  [/timed? out|timeout/i, "Timeout"],
  [/could not resolve host|name resolution/i, "DNS lookup failed"],
  [/connection (?:refused|reset)/i, "Connection failed"]
];

function diagnostic(text: string): string {
  const cause = modelProblem(text) ?? causes.find(([pattern]) => pattern.test(text))?.[1];
  const exception = text.match(/\b(?:OSError|RuntimeError|ValueError|TypeError|MemoryError|FileNotFoundError|ModuleNotFoundError|ImportError|SynthesisError|ConnectionError|HTTPError|HfHubHTTPError|SSLError|PermissionError|TimeoutError|ReadTimeout|ConnectTimeout|BadZipFile|KeyError|IndexError|AssertionError)\b/g)?.at(-1);
  const status = text.match(/(?:HTTP(?:\/[\d.]+)?[ :]+|returned error: |status code ['"]?)([45]\d\d)\b|([45]\d\d) (?:Client|Server) Error/i);
  const system = text.match(/\b(?:WinError|Errno) -?\d{1,10}\b/);
  const native = text.match(/\b0x[cC]0000[\da-fA-F]{3}\b/);
  const frame = [...text.matchAll(/[\\/](backend|assets|voxtream_backend|voxtream_bootstrap|speaker_encoder|prepare_environment|runner|generator|runtime|llama_cpp|ruaccent|rupostagger|rule_accent_engine|accent_model|omograph_model|stress_usage_model|yo_homograph_model)\.py", line (\d{1,6})\b/g)].at(-1);
  return [cause, exception, status && "HTTP " + (status[1] ?? status[2]), system?.[0], native?.[0],
    frame && frame[1] + ".py:" + frame[2]].filter(Boolean).join(" · ");
}

export function systemCode(error: unknown): string {
  const code = isRecord(error) ? error.code : undefined;
  return typeof code === "string" && /^(?:ENOENT|ENOSPC|EACCES|EPERM|EROFS|EBUSY|EEXIST|ENOTDIR|ENAMETOOLONG|EIO|EMFILE|ENOMEM|EPIPE|ETIMEDOUT|ECONNRESET)$/.test(code) ? code : "";
}

export class ProcessFailure extends UiError {
  constructor(label: Label, detail: string, readonly exit: number | NodeJS.Signals | null) {
    super(label, detail);
  }
}

export function processFailure(label: Label, stderr: string, code: number | NodeJS.Signals | null): ProcessFailure {
  const native = typeof code === "number" && (code >>> 0) >= 0x80000000 ? "0x" + (code >>> 0).toString(16) : "";
  const details = [code != null && "exit " + code, diagnostic(stderr + "\n" + native)].filter(Boolean);
  return new ProcessFailure(label, details.join(" · "), code);
}

export type Operation = Task | "migrate" | "load" | "speak" | "playback" | "youtube";
export type Stage = { label: Label; percent: number };

export function issueReport(apiVersion: string, operation: Operation, error: unknown, stage?: Stage): string {
  const reason = error instanceof UiError ? format(en, error)
    : systemCode(error) || (error instanceof Error && diagnostic(error.message)) || "Unknown error";
  return [
    "VoXtream3 TTS " + version + " · Obsidian " + apiVersion,
    process.platform + " " + process.arch + " · " + new Date().toISOString(),
    "Operation: " + operation,
    stage && "Stage: " + stage.percent + "% · " + format(en, stage.label),
    "Error: " + reason.replace(/^Error: /, "")
  ].filter(Boolean).join("\n");
}
