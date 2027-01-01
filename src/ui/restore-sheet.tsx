import { useCallback, useRef, useState } from 'react';
import { Alert, AppState } from 'react-native';
import { usingTestLibrary } from '../config/backup-session';
import { useFocusEffect } from 'expo-router';
import type { PreviewCounts } from '../backup/preview';
import type { RestorePhase, RestoreStatus } from '../backup/restore';
import { libraryRestore } from '../sources/native-operations';
import { AppearanceModal } from './appearance-modal';
import { BackupContents } from './backup-preview-sheet';
import { AppText, Button, InlineBanner, LoadingState, OperationPanel } from './components';

const stages: Record<RestorePhase, string> = {
  choosing: 'Choose a trusted .stowaway file in Files.',
  checking: 'Checking the backup for damage…',
  validating: 'Checking stories, images and original EPUBs…',
  counting: 'Preparing your summary…',
  staging: 'Checking the selected file again and preparing a separate Library…',
  reopening: 'Reopening the new Library and verifying its contents…',
  switching: 'Switching Libraries. Keep Stowaway open.',
};
const feedback: Record<RestoreStatus, string> = {
  'sample-only': 'Only the original Harbor sample can replace the Test Library. Select Harbor.stowaway.',
  cancelled: 'Restore cancelled. Your Library is unchanged.',
  busy: 'Finish reading or wait for Library changes to finish, then try again.',
  picker: 'Couldn’t read this file. Check that it’s available in Files.',
  size: 'This file exceeds the 2 GB backup limit.',
  space: 'Free up iPhone storage for a separate Library, then try again.',
  unavailable: 'Restore is unavailable in this build.',
  storage: 'Couldn’t prepare the replacement. Check available storage or try a different backup. Your Library is unchanged.',
  invalid: 'Couldn’t verify the selected backup. It may have changed. Your Library is unchanged.',
  'preview-cleanup': 'A temporary preview may remain. Open Preview Backup and choose Clear Temporary Previews before trying again.',
  cleanup: 'Your Library is unchanged. Some restore files may remain on this iPhone. Stowaway will retry cleanup at the next confirmed restore.',
  uncertain: 'Reopening the saved Library. Check your books and progress before making changes.',
  restored: 'Library restored. Your backup in Files is unchanged.',
};
interface Review {
  counts: PreviewCounts;
  bytes: number;
  finish(choice: 'replace' | 'cancel'): void;
}

export function RestoreSheet({ onClose }: { onClose(): void }) {
  const [phase, setPhase] = useState<RestorePhase | null>(null);
  const [status, setStatus] = useState<RestoreStatus | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const active = useRef<AbortController | null>(null);
  const pending = useRef<Review | null>(null);
  const focused = useRef(false), committing = useRef(false), alertOpen = useRef(false);
  const cancel = useCallback(() => {
    if (committing.current) return;
    active.current?.abort();
    pending.current?.finish('cancel');
  }, []);
  useFocusEffect(useCallback(() => {
    focused.current = true;
    const events = AppState.addEventListener('change', state => { if (state === 'background') cancel(); });
    return () => { focused.current = false; cancel(); events.remove(); };
  }, [cancel]));

  async function start() {
    if (!focused.current || active.current) return;
    const request = new AbortController();
    active.current = request;
    setStatus(null); setPhase('choosing');
    try {
      const outcome = await libraryRestore.run({
        signal: request.signal,
        progress(step) {
          committing.current = step === 'switching';
          setPhase(step);
        },
        confirm(counts, bytes) {
          if (!focused.current || request.signal.aborted) return Promise.resolve('cancel');
          return new Promise(resolve => {
            const item: Review = { counts, bytes, finish(choice) {
              if (pending.current !== item) return;
              pending.current = null;
              alertOpen.current = false;
              setReview(null);
              resolve(focused.current && !request.signal.aborted ? choice : 'cancel');
            } };
            pending.current = item;
            setReview(item);
          });
        },
      });
      setStatus(outcome);
    } catch { setStatus('uncertain'); }
    finally {
      committing.current = false;
      active.current = null;
      setPhase(null);
    }
  }
  function confirm(item: Review) {
    if (!focused.current || pending.current !== item || alertOpen.current) return;
    alertOpen.current = true;
    const test = usingTestLibrary();
    Alert.alert(test ? 'Replace the Test Library?' : 'Replace your entire Library?',
      test ? 'This replaces only test books, progress and settings. Your personal Library stays separate. There is no Undo.' :
        'This replaces all stories, books, reading progress and settings on this iPhone. Newer changes will be lost. There is no Undo.',
      [{ text: 'Keep Current Library', style: 'cancel', onPress: () => item.finish('cancel') },
        { text: 'Replace Library', style: 'destructive', onPress: () => item.finish('replace') }],
      { cancelable: true, onDismiss: () => item.finish('cancel') });
  }
  function close() {
    if (active.current) { cancel(); return; }
    focused.current = false;
    onClose();
  }

  return <AppearanceModal visible title="Restore Backup" onClose={close} busy={!!phase}>
    {review ? <>
      <BackupContents counts={review.counts} bytes={review.bytes} restoring />
      {!review.counts.editions && !review.counts.stories &&
        <InlineBanner tone="warning" message="This backup has no imported stories or books." />}
      <Button label="Keep current Library" text="Keep Current Library" onPress={cancel} />
      <Button label="Review Library replacement" text="Replace Library…" variant="destructive" onPress={() => confirm(review)} />
    </> : phase ? phase === 'switching' ? <LoadingState text={stages[phase]} /> :
      <OperationPanel title="Restoring backup" message={stages[phase]} cancelLabel="Cancel restore" onCancel={cancel} />
      : <>
        {status && <InlineBanner tone={status === 'cancelled' ? 'info' : status === 'restored' ? 'success' : 'warning'}
          message={feedback[status]} />}
        {status !== 'restored' && status !== 'uncertain' && <>
          <AppText>{usingTestLibrary() ? 'Choose the Harbor sample to replace only the Test Library. Keep personal backups out of this test.' :
            'Choose a backup to review before replacing your entire Library. Back up your current Library first to keep newer changes.'}</AppText>
          <InlineBanner tone="warning" title="Choose a backup you trust"
            message="Backups are unencrypted. Checking the file can’t tell you who created it." />
          <AppText tone="secondary">Keep Stowaway open. Restoring needs extra storage because Stowaway keeps the previous files on this iPhone.</AppText>
          <Button label="Choose backup to restore" text="Choose Backup from Files" variant="primary" onPress={() => { void start(); }} />
        </>}
      </>}
  </AppearanceModal>;
}
