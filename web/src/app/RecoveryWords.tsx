import { useState } from 'react';
import { copyText } from './components';

// The 12 words as numbered cards, to be written down (first start). Printing shows only them (styles/shell.css).
export function RecoveryWords({ words }: { words: string }) {
  return (
    <div className="words-print">
      <p className="words-print-title">The 12 words of this Harbor. Keep them away from the machine.</p>
      <ol className="words" aria-label="Your 12 words">
        {words.split(' ').map((w, i) => (
          <li key={i}>
            <span className="muted" aria-hidden="true">
              {i + 1}
            </span>{' '}
            <b>{w}</b>
          </li>
        ))}
      </ol>
    </div>
  );
}
export function WordButtons({ words }: { words: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="words-do">
      <button className="btn" type="button" onClick={() => window.print()}>
        Print or save
      </button>
      <button
        className="btn"
        type="button"
        onClick={() => {
          copyText(words);
          setCopied(true);
        }}
      >
        {copied ? 'Copied' : 'Copy the words'}
      </button>
    </div>
  );
}
