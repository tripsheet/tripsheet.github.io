import { useEffect, useState } from 'react';
import { answerSaved, watchUnconfirmed, type UnconfirmedFile } from '../worker/client';
import './savedQuestion.css';

/**
 * STO-08 (D-120): after an export or backup, from any screen, asks whether the file was saved; only "Yes" can clear the
 * change mark. At the bottom of the screen, so it is in view wherever the button was. Text only.
 */
export function SavedQuestion() {
  const [file, setFile] = useState<UnconfirmedFile | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => watchUnconfirmed((f) => { setFile(f); setError(null); }), []);
  if (file === null) return null;
  const answer = (saved: boolean): void => {
    setBusy(true);
    setError(null);
    answerSaved(file, saved).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e))).finally(() => setBusy(false));
  };
  return (
    <div role="group" aria-labelledby="saved-question" className="savedquestion">
      <p id="saved-question" role="status"><strong>Was the file saved?</strong> {file.name}</p>
      <p>
        <button type="button" disabled={busy} onClick={() => answer(true)}>Yes</button>{' '}
        <button type="button" disabled={busy} onClick={() => answer(false)}>No</button>
      </p>
      {error !== null && <p role="alert">{error}</p>}
    </div>
  );
}
