/**
 * Emmy's face, used in the "working" bubble instead of a generic three-dot
 * typing indicator. Animation state is derived from what she's actually
 * doing (see classifyActivityKind below) — not decorative, so a glance at
 * the ears/eyes should hint at coding vs. researching vs. writing.
 */

export type EmmyActivityKind = "thinking" | "coding" | "researching" | "writing";

const KIND_KEYWORDS: Record<Exclude<EmmyActivityKind, "thinking">, RegExp> = {
  coding: /\b(code|codiere|programm|deploy|baue?|build|debugg|commit|implementier|fix(e|t)?|refactor|test(e|s)?)\w*/i,
  researching: /\b(recherch|such(e|t)?|lese|liest|quelle|web|artikel|scan(ne)?|prüf|check)\w*/i,
  writing: /\b(schreib|formulier|antwort|zusammenfass|bericht|text)\w*/i,
};

/** Sniffs Emmy's free-text activity note for a rough "what kind of work" signal. */
export function classifyActivityKind(note: string | undefined): EmmyActivityKind {
  if (!note) return "thinking";
  for (const [kind, pattern] of Object.entries(KIND_KEYWORDS) as [
    Exclude<EmmyActivityKind, "thinking">,
    RegExp,
  ][]) {
    if (pattern.test(note)) return kind;
  }
  return "thinking";
}

export function EmmyAvatar({ kind, size = 28 }: { kind: EmmyActivityKind; size?: number }) {
  return (
    <svg
      className={`emmy2-avatar emmy2-avatar--${kind}`}
      width={size}
      height={size}
      viewBox="0 0 200 190"
      aria-hidden="true"
      focusable="false"
    >
      <g
        className="emmy2-avatar-body"
        transform="translate(0 -8)"
        fill="none"
        stroke="#f4efe2"
        strokeWidth="5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {/* ears: soft rounded triangles, small fold line inside each */}
        <path d="M66 66 Q52 30 44 16 Q72 34 86 58" />
        <path d="M134 66 Q148 30 156 16 Q128 34 114 58" />
        <path d="M66 58 Q60 40 56 30" />
        <path d="M134 58 Q140 40 144 30" />

        {/* head: one continuous cute rounded muzzle outline */}
        <path d="M100 52 C124 52 142 72 144 98 C146 124 132 148 112 160 C104 165 96 165 88 160 C68 148 54 124 56 98 C58 72 76 52 100 52 Z" />

        {/* cheek fluff, a couple of soft tufts on each side */}
        <path d="M58 100 Q50 104 48 112" />
        <path d="M142 100 Q150 104 152 112" />

        {/* whiskers */}
        <path d="M70 138 Q54 136 44 138" />
        <path d="M72 148 Q57 150 48 154" />
        <path d="M130 138 Q146 136 156 138" />
        <path d="M128 148 Q143 150 152 154" />

        {/* eyes: round cute outline + a small bright pupil that animates per activity kind */}
        <circle cx="78" cy="100" r="9" strokeWidth="4" />
        <circle cx="122" cy="100" r="9" strokeWidth="4" />
        <circle className="emmy2-avatar-pupil emmy2-avatar-pupil--l" cx="78" cy="100" r="3.4" fill="#33b071" stroke="none" />
        <circle className="emmy2-avatar-pupil emmy2-avatar-pupil--r" cx="122" cy="100" r="3.4" fill="#33b071" stroke="none" />

        {/* nose: tiny filled heart-ish dot, the one warm accent on an otherwise line-only face */}
        <path d="M97 144 Q100 140 103 144 Q100 149 97 144 Z" fill="#33b071" stroke="none" />
      </g>
    </svg>
  );
}
