import { relative } from "node:path";

export default async function* annotations(events) {
  for await (const { type, data } of events) {
    if (type !== "test:fail") continue;
    const error = data.details.error;
    const message = (data.name + ": " + (error.cause?.message ?? error.message))
      .split("data:text/javascript;base64,")[0].slice(0, 600)
      .replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
    const file = relative(process.cwd(), data.file).replaceAll("\\", "/");
    yield `::error file=${file},line=${data.line}::${message}\n`;
  }
}
