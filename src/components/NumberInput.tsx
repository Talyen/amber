"use client";

import { useState, type InputHTMLAttributes } from "react";

interface NumberInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "onChange" | "onBlur"> {
  value: number;
  onValueChange: (value: number) => void;
  /** Treat anything below zero as zero. */
  nonNegative?: boolean;
}

/**
 * Number field that keeps what the reader is typing. The browser reports a lone
 * minus sign as an empty value, so writing the parsed number straight back would
 * erase the sign and turn "-5" into 5. An empty field counts as zero.
 */
export function NumberInput({ value, onValueChange, nonNegative = false, ...props }: NumberInputProps) {
  const [draft, setDraft] = useState<{ text: string; value: number } | null>(null);
  // A value set elsewhere, such as by a company preset, replaces the draft.
  const text = draft?.value === value ? draft.text : String(value);

  return (
    <input
      {...props}
      type="number"
      step="any"
      value={text}
      onChange={(event) => {
        const parsed = Number(event.target.value) || 0;
        const next = nonNegative ? Math.max(0, parsed) : parsed;
        setDraft({ text: next === parsed ? event.target.value : String(next), value: next });
        onValueChange(next);
      }}
      onBlur={() => setDraft(null)}
    />
  );
}
