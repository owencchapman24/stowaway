import { useCallback, useRef, useState, useSyncExternalStore } from 'react';
import { useFocusEffect, router } from 'expo-router';
import { FlatList, View } from 'react-native';
import { backupAllowed, usingTestLibrary } from '../config/backup-session';
import type { AppStyle, ContinueReadingTarget, StorySummary } from '../domain/types';
import { isStoryBusy, subscribeStoryOperations, subscribeStorySettled } from '../importing/ownership';
import { useStorage } from '../storage/context';
import { AppStyleSheet } from '../ui/appearance-modal';
import { BackupSheet } from '../ui/backup-sheet';
import { BackupPreviewSheet } from '../ui/backup-preview-sheet';
import { RestoreSheet } from '../ui/restore-sheet';
import { dismissRestoreNotice, restoreNotice } from '../storage/library-session';
import { diagnosticAllowed } from '../epub-spike/policy';
import { BUILD_AUDIENCE } from '../config/build-audience';
import { EPUB_ORIGIN, sourceEligibility } from '../sources/registry';
import { AppScreen, AppText, Button, ContinueReadingCard, InlineBanner, LoadingState, ScreenHeader, SectionHeader, StoryRow, uiStyles } from '../ui/components';

export default function Library() {
  const filesAllowed = sourceEligibility(EPUB_ORIGIN, 'import-file', BUILD_AUDIENCE).status === 'allowed';
  const { repository, imageWarning, appStyle = 'stowaway', changeAppStyle } = useStorage();
  const [appearance, setAppearance] = useState(false);
  const [backup, setBackup] = useState<'export' | 'preview' | 'restore' | null>(null);
  const [notice, setNotice] = useState(restoreNotice);
  const backupOpen = useRef(false);
  const allowBackup = backupAllowed();
  const testing = usingTestLibrary();
  const [styleSaving, setStyleSaving] = useState(false);
  const [styleError, setStyleError] = useState<string | null>(null);
  const styleWrite = useRef(false);
  const [stories, setStories] = useState<StorySummary[]>([]);
  const [target, setTarget] = useState<ContinueReadingTarget | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const targetRef = useRef<ContinueReadingTarget | null>(null);
  const refreshing = useRef(true);
  const focused = useRef(false);
  const targetBusy = useSyncExternalStore(subscribeStoryOperations, () => !!target && isStoryBusy(target.storyId));
  const [refreshPending, setRefreshPending] = useState(true);
  useFocusEffect(useCallback(() => {
    let active = true; focused.current = true;
    let version = 0;
    const refresh = () => {
      const request = ++version; refreshing.current = true; setRefreshPending(true);
      void Promise.all([repository.listStories(), repository.getContinueReading()]).then(([list, resume]) => {
      if (active && request === version) { setStories(list); setTarget(resume); targetRef.current = resume; setError(null); }
    }).catch(() => { if (active && request === version) { setTarget(null); targetRef.current = null; setError('Local storage failure: could not read the library. Please reopen and retry.'); } })
      .finally(() => { if (active && request === version) { setLoaded(true); refreshing.current = false; setRefreshPending(false); } });
    };
    refresh();
    const unsubscribe = subscribeStorySettled(() => { if (active) refresh(); });
    return () => { active = false; focused.current = false; unsubscribe(); };
  }, [repository]));
  async function selectStyle(value: AppStyle) {
    if (styleWrite.current || backupOpen.current) return;
    styleWrite.current = true; setStyleSaving(true); setStyleError(null);
    try { await changeAppStyle(value); }
    catch { setStyleError('Could not confirm App Style. Please retry or reopen Stowaway.'); }
    finally { styleWrite.current = false; setStyleSaving(false); }
  }
  function showBackup(kind: 'export' | 'preview' | 'restore') {
    if (!allowBackup || backupOpen.current || !focused.current || refreshing.current || styleWrite.current || appearance || !loaded || error) return;
    backupOpen.current = true;
    setBackup(kind);
  }
  function closeBackup() { backupOpen.current = false; setBackup(null); }
  const backupDisabled = !loaded || !!error || refreshPending || styleSaving;
  return <AppScreen><View style={{ flex: 1 }} pointerEvents={backup ? 'none' : 'auto'} accessibilityElementsHidden={appearance || !!backup} importantForAccessibility={appearance || backup ? 'no-hide-descendants' : 'auto'}><FlatList data={stories} keyExtractor={(story) => story.id}
    contentContainerStyle={uiStyles.content} ListHeaderComponent={<View style={uiStyles.section}>
      <ScreenHeader title={testing ? 'Test Library' : 'Stowaway'} large action={!testing && <Button label="Add Story" text={filesAllowed ? '＋ Add' : '＋'} variant="tertiary" onPress={() => { if (!backupOpen.current) router.push('/add-story'); }} />} />
      {testing && <InlineBanner title="Backup test" message="Your personal Library is separate. Use only the Harbor sample. Close and reopen Stowaway to switch Libraries." />}
      {imageWarning && <InlineBanner tone="warning" message={imageWarning} />}
      {notice && loaded && !error && <InlineBanner tone={notice === 'restored' ? 'success' : 'warning'}
        message={notice === 'restored' ? 'Library restored. Your backup in Files is unchanged.' :
          'The switch could not be confirmed. Check your books and progress before making changes.'}>
        <Button label="Dismiss restore notice" text="Dismiss" variant="tertiary" onPress={() => {
          dismissRestoreNotice(); setNotice(null);
        }} />
      </InlineBanner>}
      {error && <InlineBanner tone="error" message={error} />}
      {target && <View><SectionHeader>Continue Reading</SectionHeader><ContinueReadingCard target={target} disabled={targetBusy || refreshPending}
        onPress={() => { if (!backupOpen.current && focused.current && !refreshing.current && !isStoryBusy(target.storyId) && targetRef.current?.chapterId === target.chapterId) router.push({ pathname: '/reader', params: { chapter: target.chapterId } }); }} /></View>}
      {stories.length > 0 && <SectionHeader>Library</SectionHeader>}
    </View>} renderItem={({ item }) => <StoryRow story={item}
      onPress={() => { if (!backupOpen.current) router.push({ pathname: '/story', params: { story: item.id } }); }} />}
    ListEmptyComponent={!loaded ? <LoadingState text="Opening your library…" /> : !error && !testing ? <View style={uiStyles.section}>
      <SectionHeader>No stories yet</SectionHeader><AppText>{filesAllowed ? 'Import an EPUB from Files or paste a public SpaceBattles thread URL.' : 'Paste a public SpaceBattles thread URL to build your offline library.'}</AppText>
      <Button label="Add your first story" text="Add Story" variant="primary" onPress={() => { if (!backupOpen.current) router.push('/add-story'); }} />
    </View> : null} ListFooterComponent={<View style={{ marginTop: 32, gap: 24 }}>
      {allowBackup && <View style={{ gap: 8 }}>
        <Button label="Back Up Library" text="Back Up Library" disabled={backupDisabled} onPress={() => showBackup('export')} />
        <Button label="Preview Backup" text="Preview Backup" disabled={backupDisabled} onPress={() => showBackup('preview')} />
        <Button label="Restore Backup" text="Restore Backup" disabled={backupDisabled} onPress={() => showBackup('restore')} />
      </View>}
      <Button label="App Style" text={'App Style · ' + (appStyle === 'classic' ? 'Classic' : 'Stowaway')} variant="tertiary" quiet onPress={() => { if (!backupOpen.current) setAppearance(true); }} />
      {diagnosticAllowed() && <Button label="Open EPUB feasibility diagnostic" text="EPUB feasibility diagnostic" variant="tertiary" onPress={() => router.push('./epub-diagnostic')} />}
      {__DEV__ && <View>
      <SectionHeader>Development diagnostics</SectionHeader>
      <Button label="Open S1 development diagnostic" text="S1 diagnostic (dev only)" variant="tertiary" onPress={() => router.push('/s1')} />
      <Button label="Open S2A recovery diagnostic" text="S2A recovery diagnostic (dev only)" variant="tertiary" onPress={() => router.push('/s2a')} />
    </View>}</View>} /></View>
    <AppStyleSheet visible={appearance} value={appStyle} saving={styleSaving} error={styleError} onChange={(value) => { void selectStyle(value); }} onClose={() => setAppearance(false)} />
    {allowBackup && backup === 'export' && <BackupSheet onClose={closeBackup} />}
    {allowBackup && backup === 'preview' && <BackupPreviewSheet onClose={closeBackup} />}
    {allowBackup && backup === 'restore' && <RestoreSheet onClose={closeBackup} />}
  </AppScreen>;
}
