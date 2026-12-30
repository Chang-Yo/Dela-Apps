import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { EditorView, keymap, placeholder } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { Compartment, Transaction, type Extension } from '@codemirror/state';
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
  const [compartments] = useState(() => ({
    extensions: new Compartment(),
    ariaLabel: new Compartment(),
    placeholder: new Compartment(),
  }));
  const changed = useEffectEvent((text: string) => onChange(text));
  const submit = useEffectEvent(() => onSave?.());

  useLayoutEffect(() => {
    const view = new EditorView({
      parent: root.current!,
      doc: initial,
      extensions: [
        compartments.extensions.of(extensions ?? []),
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
        compartments.ariaLabel.of(EditorView.contentAttributes.of({ 'aria-label': ariaLabel })),
        compartments.placeholder.of(placeholder(placeholderText)),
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
    // 编辑器只挂载一次，可变配置通过 Compartment 就地重配，避免上传中途销毁视图。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    editor.current?.dispatch({
      effects: compartments.extensions.reconfigure(extensions ?? []),
    });
  }, [compartments, extensions]);

  useLayoutEffect(() => {
    editor.current?.dispatch({
      effects: compartments.ariaLabel.reconfigure(
        EditorView.contentAttributes.of({ 'aria-label': ariaLabel }),
      ),
    });
  }, [compartments, ariaLabel]);

  useLayoutEffect(() => {
    editor.current?.dispatch({
      effects: compartments.placeholder.reconfigure(placeholder(placeholderText)),
    });
  }, [compartments, placeholderText]);

  useLayoutEffect(() => {
    const view = editor.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (value === current) return;
    let prefix = 0;
    const minLen = Math.min(current.length, value.length);
    while (prefix < minLen && current.charCodeAt(prefix) === value.charCodeAt(prefix)) prefix++;
    let suffix = 0;
    const maxSuffix = minLen - prefix;
    while (
      suffix < maxSuffix &&
      current.charCodeAt(current.length - 1 - suffix) ===
        value.charCodeAt(value.length - 1 - suffix)
    ) {
      suffix++;
    }
    view.dispatch({
      changes: {
        from: prefix,
        to: current.length - suffix,
        insert: value.slice(prefix, value.length - suffix),
      },
      annotations: Transaction.addToHistory.of(false),
    });
  }, [value]);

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
