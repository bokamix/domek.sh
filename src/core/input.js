// Simple text field for Ink: cursor ←→, home (ctrl+a), backspace/delete, ctrl+u (clear), ctrl+w (delete word), paste.
import React, { useState, useEffect } from 'react';
import { Text, useInput } from 'ink';

const h = React.createElement;

export default function TextField({ value, onChange, onSubmit, placeholder = '', focus = true }) {
  const [cursor, setCursor] = useState(value.length);
  useEffect(() => {
    if (cursor > value.length) setCursor(value.length);
  }, [value, cursor]);

  useInput(
    (input, key) => {
      if (key.upArrow || key.downArrow || key.tab || key.escape || (key.shift && key.tab)) return;
      if (key.return) return onSubmit && onSubmit(value);
      if (key.leftArrow) return setCursor((c) => Math.max(0, c - 1));
      if (key.rightArrow) return setCursor((c) => Math.min(value.length, c + 1));
      if (key.ctrl) {
        if (input === 'u') {
          onChange(value.slice(cursor));
          setCursor(0);
        } else if (input === 'w') {
          const left = value.slice(0, cursor).replace(/\S+\s*$/, '');
          onChange(left + value.slice(cursor));
          setCursor(left.length);
        } else if (input === 'a') setCursor(0);
        return; // other ctrl shortcuts are handled by the parent
      }
      if (key.meta) return;
      if (key.backspace || key.delete) {
        // in many terminals Backspace arrives as "delete"
        if (cursor === 0) return;
        onChange(value.slice(0, cursor - 1) + value.slice(cursor));
        return setCursor((c) => c - 1);
      }
      if (!input) return;
      const clean = input.replace(/\r?\n/g, ' ');
      onChange(value.slice(0, cursor) + clean + value.slice(cursor));
      setCursor((c) => c + clean.length);
    },
    { isActive: focus },
  );

  if (!value) {
    return h(Text, null, h(Text, { inverse: true }, placeholder[0] || ' '), h(Text, { dimColor: true }, placeholder.slice(1)));
  }
  const before = value.slice(0, cursor);
  const at = value[cursor] || ' ';
  const after = value.slice(cursor + 1);
  return h(Text, null, before, h(Text, { inverse: true }, at), after);
}
