"use client";

import { useState } from "react";
import { decidePostAction } from "../../actions";

const LIMIT = 280;

export function PostEditor({ id, parts }: { id: string; parts: string[] }) {
  const [values, setValues] = useState(parts);
  const over = values.some((v) => v.length > LIMIT);
  return (
    <form action={decidePostAction} className="post-editor">
      <input type="hidden" name="id" value={id} />
      {values.map((v, i) => (
        <label key={i} className="post-part">
          <span className="muted small">{values.length > 1 ? `Part ${i + 1}` : "Post"} · <span className={v.length > LIMIT ? "over" : ""}>{v.length}/{LIMIT}</span></span>
          <textarea
            name="part"
            value={v}
            rows={Math.min(8, Math.max(3, Math.ceil(v.length / 70)))}
            onChange={(e) => setValues((xs) => xs.map((x, j) => (j === i ? e.target.value : x)))}
          />
        </label>
      ))}
      <div className="row">
        <button type="submit" name="approve" value="true">{over ? "Approve (over 280)" : "Approve"}</button>
        <button type="submit" name="approve" value="false" className="danger">Reject</button>
      </div>
    </form>
  );
}

export function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="link"
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      }}
    >
      {done ? "Copied" : "Copy"}
    </button>
  );
}
