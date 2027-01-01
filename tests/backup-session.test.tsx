import { readFileSync } from 'node:fs';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';
import Layout from '../src/app/_layout';
import Library from '../src/app/index';
import { StorageProvider } from '../src/storage/context';
import { libraryPreview, libraryRestore } from '../src/sources/native-operations';
import { usingTestLibrary } from '../src/config/backup-session';
import { retainedPress } from './ui-helpers';

jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react');
  return { Stack: () => null, useFocusEffect: (cb: () => void) => useEffect(cb, [cb]) };
});
jest.mock('../src/storage/context', () => {
  const repository = { listStories: async () => [{ id: 'fixture', title: 'Sample', source: 'fixture' }],
    getContinueReading: async () => null };
  return { StorageProvider: jest.fn(() => null), useStorage: () => ({ repository }) };
});
jest.mock('../src/config/build-audience', () => ({ BUILD_AUDIENCE: 'internal-personal' }));
jest.mock('../src/config/backup-session', () => {
  const key = 'EXPO_PUBLIC_STOWAWAY_BACKUP_DIAGNOSTIC';
  const previous = process.env.EXPO_PUBLIC_STOWAWAY_BACKUP_DIAGNOSTIC;
  process.env[key] = 'enabled';
  try { return jest.requireActual('../src/config/backup-session'); }
  finally { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; }
});
jest.mock('../src/sources/native-operations', () => ({ libraryRestore: { run: jest.fn() }, libraryPreview: { run: jest.fn() } }));

test('only the dedicated internal profile opts into the test chooser', () => {
  const { build } = JSON.parse(readFileSync('eas.json', 'utf8'));
  const flag = 'EXPO_PUBLIC_STOWAWAY_BACKUP_DIAGNOSTIC';
  expect(build['backup-diagnostic']).toEqual({ extends: 'preview', env: {
    EXPO_PUBLIC_STOWAWAY_BUILD_AUDIENCE: 'internal-personal', [flag]: 'enabled',
  } });
  expect(Object.keys(build).filter(name => build[name].env?.[flag])).toEqual(['backup-diagnostic']);
});

test('the launch choice precedes storage, ignores stale taps and keeps confirmation specific to the Test Library', async () => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  try {
    const view = render(<Layout />);
    expect(StorageProvider).not.toHaveBeenCalled();
    const personal = retainedPress('Open My Library');
    fireEvent.press(screen.getByLabelText('Open Test Library'));
    expect(StorageProvider).toHaveBeenCalled();
    act(personal);
    expect(usingTestLibrary()).toBe(true);
    expect(screen.queryByLabelText('Open My Library')).toBeNull();
    view.unmount();
    const library = render(<Library />);
    await waitFor(() => expect(screen.getByLabelText('Restore Backup')).toBeEnabled());
    expect(screen.getByText('Test Library')).toBeTruthy();
    expect(screen.queryByLabelText('Add Story')).toBeNull();
    fireEvent.press(screen.getByLabelText('Restore Backup'));
    expect(screen.getByText(/Backups are unencrypted/)).toBeTruthy();
    const counts = { stories: 1, editions: 1, listed: 5, available: 4, readCount: 2,
      unlisted: 1, positions: 1, images: 2, style: 1, reading: 1 };
    jest.mocked(libraryRestore.run).mockImplementationOnce(async ({ confirm }) => {
      const result = await confirm(counts, 41812);
      return result === 'cancel' ? 'cancelled' : 'restored';
    });
    fireEvent.press(screen.getByLabelText('Choose backup to restore'));
    fireEvent.press(await screen.findByLabelText('Review Library replacement'));
    expect(alert).toHaveBeenCalledTimes(1);
    const [title, message, buttons] = alert.mock.calls[0]!;
    expect(title).toBe('Replace the Test Library?');
    expect(message).toContain('personal Library stays separate');
    expect(buttons?.map(b => b.style)).toEqual(['cancel', 'destructive']);
    await act(async () => { buttons![0]!.onPress?.(); });
    expect(screen.getByText(/Restore cancelled/)).toBeTruthy();
    fireEvent.press(screen.getByLabelText('Close restore backup'));
    fireEvent.press(screen.getByLabelText('Back Up Library'));
    expect(screen.getByText(/Save just the Test Library/)).toBeTruthy();
    expect(screen.getByText('This file is unencrypted')).toBeTruthy();
    fireEvent.press(screen.getByLabelText('Close back up library'));
    fireEvent.press(screen.getByLabelText('Preview Backup'));
    jest.mocked(libraryPreview.run).mockResolvedValueOnce({ status: 'verified', counts, bytes: 41812, cleanupPending: false,
      testReport: { matchesSample: true, elapsedMs: 350, freeMiB: 1024 } });
    fireEvent.press(screen.getByLabelText('Choose backup from Files'));
    expect(await screen.findByText('Harbor sample matched')).toBeTruthy();
    expect(screen.getByText(/350 ms · 1024 MiB/)).toBeTruthy();
    expect(libraryRestore.run).toHaveBeenCalledTimes(1);
    library.unmount();
  } finally {
    alert.mockRestore();
  }
}, 15000);
