import { Copy } from './components';

// One command to type on the machine, with a copy button.
export function Command({ text }: { text: string }) {
  return (
    <div className="cmd">
      <pre className="code wrap">{text}</pre>
      <Copy text={text} />
    </div>
  );
}
