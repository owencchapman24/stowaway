import { useCallback, useRef, useState } from 'react';
import { AppState, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { usingTestLibrary } from '../config/backup-session';
import type { PreviewCounts, PreviewPhase, PreviewResult } from '../backup/preview';
import { libraryPreview } from '../sources/native-operations';
import { AppearanceModal } from './appearance-modal';
import { AppText, Button, Card, InlineBanner, OperationPanel } from './components';

const steps: Record<PreviewPhase, string> = {
  choosing: 'Choose a .stowaway file in Files.',
  checking: 'Checking the file for damage…',
  validating: 'Checking stories, original EPUBs, images and progress. Keep Stowaway open.',
  counting: 'Counting books and chapters…',
};
const messages = {
  cancelled: 'Preview cancelled. Your Library is unchanged.',
  unavailable: 'Backup preview is unavailable in this build.',
  busy: 'Wait for the current backup or preview to finish, then try again.',
  picker: 'Couldn’t read the file. Make sure it’s available in Files and try again.',
  size: 'This file exceeds the 2 GB backup limit.',
  space: 'Free up space on your iPhone for a temporary copy, then try again.',
  storage: 'Couldn’t prepare the preview. Check available storage and try again.',
  invalid: 'Couldn’t verify this backup. Check free space and try again, or choose another copy.',
};

export function BackupContents({ counts: c, bytes, restoring = false }: { counts: PreviewCounts; bytes: number; restoring?: boolean }) {
  const size = bytes < 1048576 ? Math.ceil(bytes / 1024) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB';
  const settings = [c.reading && 'Reader', c.style && 'App Style'].filter(Boolean).join(' · ') || 'None';
  const rows = [
    ['SpaceBattles stories', c.stories], ['EPUB editions', c.editions],
    ['Chapters available offline', c.available + ' of ' + c.listed],
    ['Chapters marked Read', c.readCount + ' of ' + c.listed],
    ['Saved chapters no longer listed', c.unlisted], ['Saved positions', c.positions],
    ['Image files', c.images], ['Settings', settings],
  ] as const;
  return <>
    <InlineBanner tone="success" title="Backup checked" message={size + ' · Your Library is unchanged.'} />
    <InlineBanner tone="warning" title={restoring ? 'Review before replacing' : 'Preview only'}
      message={usingTestLibrary() ? 'Only an exact Harbor sample can replace the Test Library and its settings.' :
        'Restoring would replace your entire Library and settings. You could lose newer books and reading progress.' +
          (restoring ? '' : ' To proceed, close this preview and choose Restore Backup.')} />
    <Card>
      {rows.map(([label, value]) => <View key={label} accessible accessibilityLabel={label + ', ' + value}
        style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, justifyContent: 'space-between' }}>
        <AppText tone="secondary">{label}</AppText>
        <AppText style={{ fontWeight: '600', fontVariant: ['tabular-nums'] }}>{value}</AppText>
      </View>)}
      <AppText tone="caption">Chapter totals cover current listings. Counts exclude the built-in sample.</AppText>
    </Card>
  </>;
}

export function BackupPreviewSheet({ onClose }: { onClose(): void }) {
  const [phase, setPhase] = useState<PreviewPhase | null>(null);
  const [result, setResult] = useState<PreviewResult | null>(null);
  const [cleaned, setCleaned] = useState<boolean | null>(null);
  const current = useRef<AbortController | null>(null);
  const focused = useRef(false);
  const cancel = useCallback(() => current.current?.abort(), []);
  useFocusEffect(useCallback(() => {
    focused.current = true;
    const events = AppState.addEventListener('change', state => {
      if (state === 'background') cancel();
    });
    return () => { focused.current = false; cancel(); events.remove(); };
  }, [cancel]));

  async function start() {
    if (!focused.current || current.current) return;
    const controller = new AbortController();
    current.current = controller;
    setResult(null); setCleaned(null); setPhase('choosing');
    try {
      const outcome = await libraryPreview.run(controller.signal, setPhase);
      setResult(controller.signal.aborted ? { status: 'cancelled', cleanupPending: outcome.cleanupPending } : outcome);
    } catch { setResult({ status: 'storage', cleanupPending: true }); }
    finally { current.current = null; setPhase(null); }
  }
  function close() {
    if (current.current) { cancel(); return; }
    focused.current = false;
    onClose();
  }

  const verified = result?.status === 'verified';
  return <AppearanceModal visible title="Preview Backup" busy={!!phase} onClose={close}>
    {phase ? <OperationPanel title="Checking backup" message={steps[phase]} cancelLabel="Cancel preview" onCancel={cancel} /> : <>
      {verified ? <>
        {usingTestLibrary() && result.testReport && <InlineBanner
          title={result.testReport.matchesSample ? 'Harbor sample matched' : 'Different from the Harbor sample'}
          tone={result.testReport.matchesSample ? 'success' : 'warning'}
          message={`Preview took ${result.testReport.elapsedMs} ms · ${result.testReport.freeMiB} MiB free before staging.`} />}
        <BackupContents counts={result.counts} bytes={result.bytes} />
      </> : <>
        <AppText>Check what’s in a .stowaway file without changing your Library. Stowaway uses a temporary copy on this iPhone.</AppText>
        <InlineBanner tone="warning" title="Choose a backup you trust"
          message="Backups are unencrypted. Stowaway can check the contents but can’t tell who made the file." />
        {result && <InlineBanner tone={result.status === 'cancelled' ? 'info' : 'warning'} message={messages[result.status]} />}
      </>}
      <Button label={verified ? 'Choose another backup' : 'Choose backup from Files'}
        text={verified ? 'Choose Another Backup' : 'Choose Backup from Files'} variant={verified ? 'secondary' : 'primary'}
        onPress={() => { void start(); }} />
      {(cleaned === false || (cleaned === null && result?.cleanupPending)) &&
        <InlineBanner tone="warning" message="A temporary preview may remain on this iPhone. Reopen Stowaway and try clearing temporary previews." />}
      {cleaned === true ? <InlineBanner message="Temporary previews cleared. Your Library and backups in Files are unchanged." /> :
        <Button label="Clear temporary previews" text="Clear Temporary Previews" variant="tertiary" quiet onPress={() => {
          if (focused.current && !current.current) setCleaned(libraryPreview.cleanup());
        }} />}
    </>}
  </AppearanceModal>;
}
