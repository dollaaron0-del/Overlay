// Clickable choice chips under an Emmy reply — see EmmyMessage.options's doc
// comment in shared/src/emmy-types.ts. Same "model emits a marker line, server
// parses it out and turns it into structured data" shape as the ATTACH: marker
// in emmy-attachments.ts, kept in its own module because this one is pure text
// parsing with no filesystem/attachment concerns to share.

/** Matches an `OPTIONS: <a> | <b> | ...` line — see splitOptionMarkers. */
const OPTIONS_MARKER_RE = /^OPTIONS:[ \t]*(.+)$/gm;

/** More than this many chips stops being a quick pick and starts being a wall of buttons. */
const MAX_OPTIONS = 6;
/** A chip this long doesn't read as "tap instead of type" anymore. */
const MAX_OPTION_CHARS = 80;

/**
 * Pulls an `OPTIONS: <a> | <b> | <c>` line out of a raw agent reply (see the
 * "So antwortest du" instructions in emmy-turn-message.ts) and turns it into
 * a clean list of choices, stripping the marker line itself out of the
 * visible text — Aaron should never see the raw marker syntax.
 *
 * Only the *last* matching line counts if more than one somehow appears
 * (the instructions ask for exactly one, but a reasoning aside earlier in
 * the reply mentioning the word in passing is cheaper to tolerate than to
 * prevent at the prompt level) — picking the last one favours her actual
 * final offer over anything said while still thinking out loud.
 */
export function splitOptionMarkers(text: string): { text: string; options: string[] } {
  const matches = [...text.matchAll(OPTIONS_MARKER_RE)];
  if (matches.length === 0) return { text, options: [] };

  const options = matches[matches.length - 1][1]
    .split("|")
    .map((option) => option.trim())
    .filter((option) => option.length > 0 && option.length <= MAX_OPTION_CHARS)
    .slice(0, MAX_OPTIONS);

  const cleaned = text.replace(OPTIONS_MARKER_RE, "").replace(/\n{3,}/g, "\n\n").trim();
  return { text: cleaned, options };
}
