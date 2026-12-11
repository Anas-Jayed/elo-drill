import React from 'react';

const INLINE_CODE_CLASS =
  'font-mono text-[0.9em] px-1.5 py-0.5 rounded bg-[#141C2B] text-[#7DD3FC] border border-[#243247] tracking-normal';

// Fallback matcher for bare CLI flags / Makefile automatic vars when backticks are omitted.
// Single-dash flags must start with a letter so negative numbers (-1, -5) stay plain text.
const BARE_TOKEN_REGEX =
  /(?<![A-Za-z0-9_`])(-[A-Za-z][A-Za-z0-9_=-]*|--[a-zA-Z0-9-]+(?:=[a-zA-Z0-9._/-]+)?|\$[@<^?*]|%\.[a-z]+|\.[A-Z_]{3,})(?![A-Za-z0-9_`])/g;

function renderPlainWithBareTokens(segment: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  BARE_TOKEN_REGEX.lastIndex = 0;

  while ((match = BARE_TOKEN_REGEX.exec(segment)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(segment.slice(lastIndex, match.index));
    }
    const token = match[0];
    nodes.push(
      <code key={`${keyPrefix}-b-${match.index}`} className={INLINE_CODE_CLASS}>
        {token}
      </code>
    );
    lastIndex = match.index + token.length;
  }

  if (lastIndex < segment.length) {
    nodes.push(segment.slice(lastIndex));
  }

  return nodes;
}

export function FormatCodeText({ text }: { text: string }) {
  // Split on backtick-wrapped inline code spans first
  const parts = text.split(/(`[^`]+`)/g);

  return (
    <>
      {parts.map((part, idx) => {
        if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
          const inner = part.slice(1, -1);
          return (
            <code key={`c-${idx}`} className={INLINE_CODE_CLASS}>
              {inner}
            </code>
          );
        }
        return (
          <React.Fragment key={`t-${idx}`}>
            {renderPlainWithBareTokens(part, `t-${idx}`)}
          </React.Fragment>
        );
      })}
    </>
  );
}
