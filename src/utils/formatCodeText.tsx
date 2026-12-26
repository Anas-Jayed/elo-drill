import React, { useState } from 'react';
import { splitTextWithGlossary, type GlossaryMap } from './glossary';

const INLINE_CODE_CLASS =
  'font-mono text-[0.9em] px-1.5 py-0.5 rounded bg-[#141C2B] text-[#7DD3FC] border border-[#243247] tracking-normal';

// Fallback matcher for bare CLI flags / Makefile automatic vars when backticks are omitted.
// Single-dash flags must start with a letter so negative numbers (-1, -5) stay plain text.
// Deliberately avoids regex lookbehind (`(?<!...)`) because Safari < 16.4 throws a
// parse-time SyntaxError on lookbehind literals in the main bundle.
const BARE_TOKEN_REGEX =
  /(?:-[A-Za-z][A-Za-z0-9_=-]*|--[a-zA-Z0-9-]+(?:=[a-zA-Z0-9._/-]+)?|\$[@<^?*]|%\.[a-z]+|\.[A-Z_]{3,})(?![A-Za-z0-9_`])/g;
const BLOCKED_PREV_CHAR = /[A-Za-z0-9_`]/;

/**
 * Locate bare CLI/Makefile tokens without regex lookbehind while preserving
 * adjacent-token matches (e.g. `$@$<`) and skipping tokens preceded by
 * `[A-Za-z0-9_\`]`.
 */
export function findBareTokens(text: string): Array<{ index: number; token: string }> {
  const re = new RegExp(BARE_TOKEN_REGEX.source, 'g');
  const out: Array<{ index: number; token: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > 0 && BLOCKED_PREV_CHAR.test(text[m.index - 1])) {
      re.lastIndex = m.index + 1;
      continue;
    }
    out.push({ index: m.index, token: m[0] });
  }
  return out;
}

function GlossaryTerm({
  label,
  definition,
  isCode = false,
}: {
  label: string;
  definition: string;
  isCode?: boolean;
}) {
  const [open, setOpen] = useState(false);

  return (
    <span
      className="relative inline-block"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <span
        role="button"
        tabIndex={0}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setOpen((v) => !v);
          } else if (e.key === 'Escape') {
            setOpen(false);
          }
        }}
        aria-label={`${label}: ${definition}`}
        className={
          isCode
            ? `${INLINE_CODE_CLASS} cursor-help underline decoration-[#38BDF8]/80 decoration-dashed underline-offset-4`
            : 'cursor-help border-b border-dashed border-[#38BDF8]/75 text-[#BAE6FD]'
        }
      >
        {label}
      </span>
      {open && (
        <span
          role="tooltip"
          className="pointer-events-none absolute bottom-full left-1/2 z-50 mb-1.5 w-60 max-w-[80vw] -translate-x-1/2 rounded-lg border border-[#38BDF8]/40 bg-[#070C16] px-2.5 py-2 text-left font-sans text-[11px] font-normal leading-snug text-[#E2E8F0] shadow-xl shadow-black/70"
        >
          <span className="block font-mono text-[10px] font-semibold text-[#7DD3FC]">
            {label}
          </span>
          <span className="mt-0.5 block">{definition}</span>
        </span>
      )}
    </span>
  );
}

function renderTextWithGlossary(
  segment: string,
  keyPrefix: string,
  glossary?: GlossaryMap | null
): React.ReactNode[] {
  if (!glossary) return [segment];
  const parts = splitTextWithGlossary(segment, glossary);
  return parts.map((p, idx) =>
    p.type === 'term' ? (
      <GlossaryTerm
        key={`${keyPrefix}-g-${idx}`}
        label={p.value}
        definition={p.definition}
      />
    ) : (
      <React.Fragment key={`${keyPrefix}-p-${idx}`}>{p.value}</React.Fragment>
    )
  );
}

function renderPlainWithBareTokens(
  segment: string,
  keyPrefix: string,
  glossary?: GlossaryMap | null
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;

  for (const { index, token } of findBareTokens(segment)) {
    if (index > lastIndex) {
      nodes.push(
        ...renderTextWithGlossary(
          segment.slice(lastIndex, index),
          `${keyPrefix}-s-${index}`,
          glossary
        )
      );
    }
    const def = glossary?.[token];
    nodes.push(
      def ? (
        <GlossaryTerm
          key={`${keyPrefix}-b-${index}`}
          label={token}
          definition={def}
          isCode
        />
      ) : (
        <code key={`${keyPrefix}-b-${index}`} className={INLINE_CODE_CLASS}>
          {token}
        </code>
      )
    );
    lastIndex = index + token.length;
  }

  if (lastIndex < segment.length) {
    nodes.push(
      ...renderTextWithGlossary(
        segment.slice(lastIndex),
        `${keyPrefix}-tail`,
        glossary
      )
    );
  }

  return nodes;
}

export function FormatCodeText({
  text,
  glossary,
}: {
  text: string;
  glossary?: GlossaryMap | null;
}) {
  // Split on backtick-wrapped inline code spans first
  const parts = text.split(/(`[^`]+`)/g);

  return (
    <>
      {parts.map((part, idx) => {
        if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
          const inner = part.slice(1, -1);
          const def = glossary?.[inner];
          if (def) {
            return (
              <GlossaryTerm
                key={`c-${idx}`}
                label={inner}
                definition={def}
                isCode
              />
            );
          }
          return (
            <code key={`c-${idx}`} className={INLINE_CODE_CLASS}>
              {inner}
            </code>
          );
        }
        return (
          <React.Fragment key={`t-${idx}`}>
            {renderPlainWithBareTokens(part, `t-${idx}`, glossary)}
          </React.Fragment>
        );
      })}
    </>
  );
}
