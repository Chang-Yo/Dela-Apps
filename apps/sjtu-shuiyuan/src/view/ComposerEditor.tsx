import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { EditorView, keymap, placeholder } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import type { Extension } from '@codemirror/state';
import { marked } from 'marked';
import { ShuiyuanHtmlBody } from './ShuiyuanHtmlBody';

type EditorProps = {
  value: string;
  onChange: (value: string) => void;
  onSave?: () => void;
  placeholderText: string;
  ariaLabel: string;
  extensions?: Extension;
};

export function TextEditor({
  value,
  onChange,
  onSave,
  placeholderText,
  ariaLabel,
  extensions,
}: EditorProps) {
  const root = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const [initial] = useState(value);
  const changed = useEffectEvent((text: string) => onChange(text));
  const submit = useEffectEvent(() => onSave?.());
  useLayoutEffect(() => {
    const view = new EditorView({
      parent: root.current!,
      doc: initial,
      extensions: [
        extensions ?? [],
        history(),
        keymap.of([
          {
            key: 'Mod-Enter',
            run: () => {
              submit();
              return true;
            },
          },
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ 'aria-label': ariaLabel }),
        placeholder(placeholderText),
        EditorView.theme({
          '&': { height: '100%', color: 'var(--kynthos-ink)', fontSize: '0.875rem' },
          '&.cm-focused': { outline: 'none' },
          '.cm-scroller': { fontFamily: 'inherit', lineHeight: '1.65', overflow: 'auto' },
          '.cm-content': { padding: '0.625rem 0.75rem', caretColor: 'var(--kynthos-ink)' },
          '.cm-placeholder': { color: 'var(--kynthos-ink-3)' },
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) changed(update.state.doc.toString());
        }),
      ],
    });
    editor.current = view;
    return () => {
      editor.current = null;
      view.destroy();
    };
  }, [initial, ariaLabel, extensions, placeholderText]);
  useLayoutEffect(() => {
    const view = editor.current;
    if (view && value !== view.state.doc.toString())
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  }, [value, ariaLabel, extensions, placeholderText]);
  return <div ref={root} className="min-h-0 flex-1 overflow-hidden" />;
}

export function MarkdownPreview({
  text,
  resolveImage,
}: {
  text: string;
  resolveImage?: (url: string, alt: string) => string | null;
}) {
  return (
    <div className="min-h-0 flex-1 overflow-auto px-3 py-2">
      <ShuiyuanHtmlBody
        title="Markdown 预览"
        html={marked.parse(text, { async: false, breaks: true })}
        resolveImage={resolveImage}
      />
    </div>
  );
}
