/**
 * The start screen's "… are supported today." sentence, built from the
 * engines this build registers so it can't fall out of date. The in-memory
 * engine is a development aid, not something to advertise.
 */
export function supportedSentence(engines: readonly { engine: string; displayName: string }[]): string | null {
  const names = engines.filter((e) => e.engine !== "memory").map((e) => e.displayName);
  if (names.length === 0) return null;
  if (names.length === 1) return `${names[0]} is supported today.`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]} are supported today.`;
}
