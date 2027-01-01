import { useCallback, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { usingTestLibrary } from '../config/backup-session';
import type { ExportPhase, ExportResult } from '../backup/export';
import { libraryBackup } from '../sources/native-operations';
import { AppearanceModal } from './appearance-modal';
import { AppText, Button, InlineBanner, LoadingState, OperationPanel } from './components';

const stages: Record<ExportPhase, string> = {
  planning: 'Checking your Library and available space…',
  writing: 'Preparing books, images and reading progress…',
  checking: 'Checking the backup before opening Files…',
  choosing: 'Choose a private folder in Files.',
  confirming: 'Checking the temporary file again…',
  copying: 'Saving a new file. Keep Stowaway open.',
  verifying: 'Checking the copy in Files…',
};

function feedback(result: ExportResult) {
  switch (result.status) {
    case 'saved': {
      const size = result.bytes < 1048576 ? Math.ceil(result.bytes / 1024) + ' KB' : (result.bytes / 1048576).toFixed(1) + ' MB';
      return <InlineBanner tone="success" title="Backup saved and verified" message={result.name + ' · ' + size} />;
    }
    case 'unconfirmed': return <InlineBanner tone="warning" title="Couldn’t verify the copy"
      message={'Check Files for ' + result.name + '. The file may be incomplete. Keep your previous backup and try again.'} />;
    case 'cancelled': return <InlineBanner message="Backup cancelled. No file was saved to Files." />;
    case 'no-folder': return <InlineBanner message="No folder selected. Nothing was saved to Files." />;
    case 'busy': return <InlineBanner message="Finish reading or wait for Library changes to finish, then try again." />;
    case 'space': return <InlineBanner tone="warning" message="Free up space on your iPhone for the backup and a temporary copy, then try again." />;
    case 'size': return <InlineBanner tone="warning" message="This Library exceeds the current 2 GB backup limit." />;
    case 'picker': return <InlineBanner tone="warning" message="Couldn’t open that folder. Try another location in Files." />;
    case 'verification': return <InlineBanner tone="error" message="The temporary file didn’t pass verification. Nothing was saved to Files." />;
    case 'unavailable': return <InlineBanner tone="warning" message="Backup is unavailable in this build." />;
    case 'export': return <InlineBanner tone="error" message="Couldn’t prepare a complete backup. Check storage, downloaded images and original books, then retry." />;
  }
}

export function BackupSheet({ onClose }: { onClose(): void }) {
  const [phase, setPhase] = useState<ExportPhase | null>(null);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [cleaned, setCleaned] = useState<boolean | null>(null);
  const current = useRef<AbortController | null>(null);
  const saved = useRef(false);
  const focused = useRef(false);
  const publishing = useRef(false);
  const cancel = useCallback(() => {
    if (!publishing.current) current.current?.abort();
  }, []);
  useFocusEffect(useCallback(() => {
    focused.current = true;
    const events = AppState.addEventListener('change', (state) => {
      // Files may temporarily make iOS inactive. Backgrounding cancels up to the copy.
      if (state === 'background') cancel();
    });
    return () => { focused.current = false; cancel(); events.remove(); };
  }, [cancel]));

  async function start() {
    if (!focused.current || current.current || saved.current) return;
    const controller = new AbortController();
    current.current = controller;
    setPhase('planning'); setResult(null); setCleaned(null);
    try {
      const outcome = await libraryBackup.run(controller.signal, (step) => {
        if (current.current !== controller) return;
        publishing.current = step === 'copying' || step === 'verifying';
        setPhase(step);
      });
      saved.current = outcome.status === 'saved';
      setResult(outcome);
    } catch { setResult({ status: 'export', cleanupPending: true }); }
    finally { current.current = null; publishing.current = false; setPhase(null); }
  }
  function close() {
    if (current.current) { cancel(); return; }
    focused.current = false;
    onClose();
  }

  return <AppearanceModal visible title="Back Up Library" busy={!!phase} onClose={close}>
    {phase ? (phase === 'copying' || phase === 'verifying'
      ? <LoadingState text={stages[phase]} />
      : <OperationPanel title="Creating backup" message={stages[phase]} cancelLabel="Cancel backup" onCancel={cancel} />)
      : <>
        {result?.status !== 'saved' && <>
          <AppText>{usingTestLibrary() ? 'Save just the Test Library. For an exact match, export before reading or changing any settings.' :
            'Save your stories, original EPUBs, downloaded images, reading progress and settings in one file.'}</AppText>
          <InlineBanner tone="warning" title="This file is unencrypted" message="Anyone with the file can read your Library. Choose a private folder in Files." />
          <AppText tone="secondary">Keep Stowaway open until the copy is verified. {usingTestLibrary()
            ? 'Then open Preview Backup and choose the new file.' : 'Restoring a backup on iPhone replaces the entire Library.'}</AppText>
        </>}
        {result && feedback(result)}
        {result?.status !== 'saved' && <Button variant="primary" label="Create backup" text="Create Backup" onPress={() => { void start(); }} />}
        {(cleaned === false || (cleaned === null && result?.cleanupPending)) &&
          <InlineBanner tone="warning" message="A temporary copy may remain in Stowaway. Try clearing temporary backups." />}
        {cleaned === true && <InlineBanner message="Temporary backups cleared. Saved copies are unchanged." />}
        {(result?.status !== 'saved' || result.cleanupPending) && cleaned !== true &&
          <Button label="Clear temporary backups" text="Clear Temporary Backups" quiet variant="tertiary" onPress={() => {
            if (focused.current && !current.current) setCleaned(libraryBackup.cleanup());
          }} />}
      </>}
  </AppearanceModal>;
}
