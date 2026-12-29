import { useCallback, useRef, useState } from 'react';
import { AppState, Keyboard, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import type { EpubImportResult, EpubProgress } from '../importing/epub-import';
import type { ContinueReadingTarget, StorySummary } from '../domain/types';
import { sourceOperations } from '../sources/native-operations';
import { useStorage } from '../storage/context';
import { AppText, Button, Card, InlineBanner, OperationPanel, SectionHeader } from './components';
import { fileMessage, fileProgress } from './epub-copy';

export function EpubImport({ allowPicker, disabled, busy, setOperation }: {
  allowPicker: boolean; disabled: boolean; busy: () => boolean; setOperation: (controller: AbortController | null) => void;
}) {
  const { repository } = useStorage();
  const [progress, setProgress] = useState<EpubProgress | null>(null);
  const [result, setResult] = useState<EpubImportResult | null>(null);
  const [book, setBook] = useState<StorySummary | null>(null);
  const [resume, setResume] = useState<ContinueReadingTarget | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [cleaning, setCleaning] = useState(false);
  const focused = useRef(false);
  const own = useRef<AbortController | null>(null);
  useFocusEffect(useCallback(() => {
    focused.current = true;
    const listener = AppState.addEventListener('change', (state) => {
      // A native Files sheet can make iOS inactive while the user is choosing.
      if (state === 'background') own.current?.abort();
    });
    return () => { focused.current = false; own.current?.abort(); listener.remove(); };
  }, []));
  async function run(cleanup: boolean) {
    if (!focused.current || busy() || disabled || (!cleanup && !allowPicker)) return;
    Keyboard.dismiss();
    const controller = new AbortController();
    own.current = controller; setOperation(controller); setNotice(null);
    const active = () => focused.current && own.current === controller;
    try {
      if (cleanup) {
        setCleaning(true);
        const { removed, pending } = await sourceOperations.recoverFiles();
        if (active()) {
          setNotice(pending ? 'Some unfinished files could not be cleared. Retry cleanup later.' :
            removed ? 'Unfinished imports cleared. Saved books are unchanged.' : 'No unfinished imports found.');
          if (!pending) setResult((prior) => prior ? { ...prior, cleanupPending: false } : null);
        }
        return;
      }
      setBook(null); setResume(null); setResult(null); setProgress({ phase: 'select' });
      const outcome = await sourceOperations.importFile(controller.signal, (value) => { if (active()) setProgress(value); });
      if (!active()) return;
      setResult(outcome);
      if (outcome.status === 'published' || outcome.status === 'duplicate') {
        const [saved, target] = await Promise.all([repository.getStory(outcome.bookId), repository.getContinueReading(outcome.bookId)]);
        if (active() && saved?.id === outcome.bookId && saved.source === 'epub') {
          setBook(saved); setResume(target?.storyId === outcome.bookId ? target : null);
        } else if (active()) setNotice('Reopen the Library to check this edition.');
      }
    } catch {
      if (active()) setNotice('Could not confirm the local result. Check the Library before retrying.');
    } finally {
      if (own.current === controller) {
        own.current = null; setOperation(null);
        setProgress(null); setCleaning(false);
      }
    }
  }
  const canOpen = () => focused.current && !busy() && !disabled;
  return <View style={{ gap: 10 }}>
    {allowPicker && <>
    <SectionHeader>EPUB</SectionHeader>
    <AppText tone="secondary">Choose a book from Files. Stowaway keeps a private copy for offline reading.</AppText>
    {progress ? <OperationPanel title="Importing EPUB" message={fileProgress(progress)}
      cancelLabel="Cancel EPUB import" onCancel={() => own.current?.abort()} /> :
      <Button label="Import EPUB from Files" text="Import EPUB from Files" variant="primary" disabled={disabled || cleaning} onPress={() => { void run(false); }} />}
    {!progress && result && <InlineBanner tone={book ? 'success' : result.status === 'cancelled' ? 'info' : 'warning'} message={fileMessage(result)} />}
    {!progress && book && <Card>
      <AppText>{book.title}</AppText>
      {book.author && <AppText tone="secondary">{book.author}</AppText>}
      <AppText tone="caption">Simplified formatting. Some images may be omitted. Links within the book are inactive.</AppText>
      {resume && <Button label="Continue Reading" text="Continue Reading" disabled={disabled} onPress={() => {
        if (canOpen()) router.replace({ pathname: '/reader', params: { chapter: resume.chapterId } });
      }} />}
      <Button label="Open book contents" text="Open Contents" disabled={disabled} onPress={() => {
        if (canOpen()) router.replace({ pathname: '/story', params: { story: book.id } });
      }} />
    </Card>}
    {result?.cleanupPending && <InlineBanner tone="warning" message="Unused files may remain. Run cleanup when storage is available." />}
    </>}
    {notice && <InlineBanner tone="info" message={notice} />}
    <Button label="Clean up unfinished imports" text={cleaning ? 'Cleaning up…' : 'Clean Up Unfinished Imports'} variant="tertiary"
      quiet disabled={disabled || !!progress || cleaning} onPress={() => { void run(true); }} />
  </View>;
}
