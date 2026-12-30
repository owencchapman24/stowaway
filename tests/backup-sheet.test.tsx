import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert, AppState, Platform, type AppStateStatus } from 'react-native';
import { router } from 'expo-router';
import Library from '../src/app/index';
import type { ExportPhase, ExportResult } from '../src/backup/export';
import type { PreviewResult } from '../src/backup/preview';
import * as audience from '../src/config/build-audience';
import { libraryBackup, libraryPreview, libraryRestore } from '../src/sources/native-operations';
import { useStorage } from '../src/storage/context';
import { retainedPress } from './ui-helpers';

jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react');
  return { router: { push: jest.fn() }, useFocusEffect: (cb: () => void) => useEffect(cb, [cb]) };
});
jest.mock('../src/config/build-audience', () => ({ __esModule: true, BUILD_AUDIENCE: 'internal-personal' }));
jest.mock('../src/storage/context', () => ({ useStorage: jest.fn() }));
jest.mock('../src/sources/native-operations', () => ({
  libraryBackup: { run: jest.fn(), cleanup: jest.fn() }, libraryPreview: { run: jest.fn(), cleanup: jest.fn() },
  libraryRestore: { run: jest.fn() },
}));
const originalOS = Platform.OS;
const press = (label: string) => fireEvent.press(screen.getByLabelText(label));
const run = jest.mocked(libraryBackup.run);
const saved = { status: 'saved', name: 'Stowaway-sample.stowaway', bytes: 4096, cleanupPending: false } as const;

beforeAll(() => {
  jest.mocked(useStorage).mockReturnValue({
    repository: { listStories: async () => [], getContinueReading: async () => null },
    imageWarning: null,
  } as unknown as ReturnType<typeof useStorage>);
  // Load React Native's lazy FlatList modules before timing the individual audience checks.
  const warm = render(<Library />);
  warm.unmount();
});
beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  Object.assign(Platform, { OS: 'ios' });
  Object.assign(audience, { BUILD_AUDIENCE: 'internal-personal' });
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
});
afterEach(async () => {
  // Flush FlatList's deferred cell updates within React's test boundary.
  await act(async () => { jest.runOnlyPendingTimers(); });
  jest.useRealTimers();
  jest.restoreAllMocks();
  Object.assign(Platform, { OS: originalOS });
});

async function open() {
  const view = render(<Library />);
  await waitFor(() => expect(screen.getByLabelText('Back Up Library')).toBeEnabled());
  const add = retainedPress('Add Story');
  press('Back Up Library');
  act(add);
  expect(router.push).not.toHaveBeenCalled();
  expect(screen.getByText('This file is unencrypted')).toBeTruthy();
  expect(screen.getByText(/Restoring a backup on iPhone/)).toBeTruthy();
  expect(run).not.toHaveBeenCalled();
  return view;
}
function handoff(phase: ExportPhase) {
  let finish!: (value: ExportResult) => void;
  run.mockImplementationOnce(async (_, progress) => {
    progress(phase);
    return new Promise((resolve) => { finish = resolve; });
  });
  const start = retainedPress('Create backup');
  act(() => { start(); start(); });
  expect(run).toHaveBeenCalledTimes(1);
  return { finish, signal: run.mock.calls[0]![0], start };
}
function state(status: AppStateStatus) {
  act(() => {
    for (const [event, callback] of jest.mocked(AppState.addEventListener).mock.calls) {
      if (event === 'change') callback(status);
    }
  });
}

test.each([['public', 'ios'], ['unconfigured', 'ios'], ['internal-personal', 'android']])(
  '%s on %s has no backup control', async (value, OS) => {
    Object.assign(audience, { BUILD_AUDIENCE: value }); Object.assign(Platform, { OS });
    render(<Library />);
    await waitFor(() => expect(screen.getByText('No stories yet')).toBeTruthy());
    expect(screen.queryByLabelText('Back Up Library')).toBeNull();
    expect(screen.queryByLabelText('Preview Backup')).toBeNull();
    expect(screen.queryByLabelText('Restore Backup')).toBeNull();
    expect(libraryRestore.run).not.toHaveBeenCalled();
    expect(libraryPreview.run).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

test.each(['button', 'background', 'unmount'])('a %s cancellation stops preparation and never announces success', async (how) => {
  const view = await open();
  const { finish, signal } = handoff('choosing');
  state('inactive');
  expect(signal.aborted).toBe(false);
  if (how === 'unmount') view.unmount();
  else if (how === 'button') press('Cancel backup');
  else state('background');
  expect(signal.aborted).toBe(true);
  await act(async () => { finish({ status: 'cancelled', cleanupPending: false }); });
  if (how !== 'unmount') {
    expect(screen.getByText(/Backup cancelled/)).toBeTruthy();
    expect(screen.queryByText('Backup saved and verified')).toBeNull();
  }
});

test('copy cannot be cancelled after handoff and success waits for provider verification', async () => {
  await open();
  const { start, signal, finish } = handoff('copying');
  expect(screen.queryByLabelText('Cancel backup')).toBeNull();
  expect(screen.queryByLabelText('Close back up library')).toBeNull();
  state('background');
  expect(signal.aborted).toBe(false);
  act(() => run.mock.calls[0]![1]('verifying'));
  expect(screen.queryByText('Backup saved and verified')).toBeNull();
  await act(async () => { finish(saved); });
  expect(screen.getByText('Backup saved and verified')).toBeTruthy();
  expect(screen.getByText('Stowaway-sample.stowaway · 4 KB')).toBeTruthy();
  act(start);
  expect(run).toHaveBeenCalledTimes(1);
  press('Close back up library');
  expect(screen.getByLabelText('Back Up Library')).toBeEnabled();
});

test('a failed readback warns about a possible partial file and offers scoped cleanup and retry', async () => {
  await open();
  run.mockResolvedValueOnce({ status: 'unconfirmed', name: saved.name, cleanupPending: true });
  press('Create backup');
  await waitFor(() => expect(screen.getByText(/may be incomplete/)).toBeTruthy());
  expect(screen.getByText(/temporary copy may remain/)).toBeTruthy();
  jest.mocked(libraryBackup.cleanup).mockReturnValueOnce(true);
  press('Clear temporary backups');
  expect(screen.getByText(/Saved copies are unchanged/)).toBeTruthy();
  run.mockResolvedValueOnce(saved);
  press('Create backup');
  await waitFor(() => expect(screen.getByText('Backup saved and verified')).toBeTruthy());
});

const preview = jest.mocked(libraryPreview.run);
const verified: Extract<PreviewResult, { status: 'verified' }> = { status: 'verified', cleanupPending: false, bytes: 4096,
  counts: { stories: 1, editions: 2, listed: 18, available: 17, readCount: 7,
    positions: 6, unlisted: 1, images: 4, reading: 1, style: 1 } };

async function openPreview() {
  const view = render(<Library />);
  await waitFor(() => expect(screen.getByLabelText('Preview Backup')).toBeEnabled());
  const other = retainedPress('Back Up Library');
  press('Preview Backup');
  act(other);
  expect(screen.queryByLabelText('Create backup')).toBeNull();
  expect(screen.getByText('Choose a backup you trust')).toBeTruthy();
  expect(screen.getByText(/unencrypted/)).toBeTruthy();
  expect(preview).not.toHaveBeenCalled();
  return view;
}

test('shows verified counts, warns of replacement and forgets them immediately on a fresh choice', async () => {
  await openPreview();
  preview.mockResolvedValueOnce(verified);
  press('Choose backup from Files');
  await waitFor(() => expect(screen.getByText('Backup checked')).toBeTruthy());
  expect(screen.getByText(/Your Library is unchanged/)).toBeTruthy();
  expect(screen.getByText(/replace your entire Library/)).toBeTruthy();
  expect(screen.getByLabelText('Chapters available offline, 17 of 18')).toBeTruthy();
  expect(screen.getByLabelText('Chapters marked Read, 7 of 18')).toBeTruthy();
  expect(screen.getByLabelText('Settings, Reader · App Style')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /restore/i })).toBeNull();
  preview.mockResolvedValueOnce({ status: 'invalid', cleanupPending: true });
  press('Choose another backup');
  expect(screen.queryByText('Backup checked')).toBeNull();
  await waitFor(() => expect(screen.getByText(/Couldn’t verify this backup/)).toBeTruthy());
  expect(screen.queryByText('17 of 18')).toBeNull();
  expect(screen.getByText(/temporary preview may remain/)).toBeTruthy();
  jest.mocked(libraryPreview.cleanup).mockReturnValueOnce(true);
  press('Clear temporary previews');
  expect(screen.getByText(/Temporary previews cleared/)).toBeTruthy();
  expect(libraryBackup.cleanup).not.toHaveBeenCalled();
  press('Close preview backup');
  expect(screen.getByLabelText('Back Up Library')).toBeEnabled();
});

test.each(['button', 'background', 'unmount'])('preview ignores double taps and late completion after %s', async how => {
  const view = await openPreview();
  let finish!: (value: PreviewResult) => void;
  preview.mockImplementationOnce(async (_, progress) => {
    progress('validating');
    return new Promise(resolve => { finish = resolve; });
  });
  const choose = retainedPress('Choose backup from Files'), clear = retainedPress('Clear temporary previews');
  act(() => { choose(); choose(); clear(); });
  expect(preview).toHaveBeenCalledTimes(1);
  expect(libraryPreview.cleanup).not.toHaveBeenCalled();
  expect(screen.queryByLabelText('Close preview backup')).toBeNull();
  const signal = preview.mock.calls[0]![0];
  state('inactive');
  expect(signal.aborted).toBe(false);
  if (how === 'button') press('Cancel preview');
  else if (how === 'background') state('background');
  else view.unmount();
  expect(signal.aborted).toBe(true);
  await act(async () => { finish(verified); });
  if (how !== 'unmount') {
    expect(screen.getByText(/Preview cancelled/)).toBeTruthy();
    expect(screen.queryByText('Backup checked')).toBeNull();
  }
});

async function reviewRestore() {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const view = render(<Library />);
  await waitFor(() => expect(screen.getByLabelText('Restore Backup')).toBeEnabled());
  press('Restore Backup');
  expect(screen.getByText(/Backups are unencrypted/)).toBeTruthy();
  expect(libraryRestore.run).not.toHaveBeenCalled();
  const decision = jest.fn();
  jest.mocked(libraryRestore.run).mockImplementationOnce(async ({ confirm, progress }) => {
    progress('validating');
    const choice = await confirm(verified.counts, verified.bytes);
    decision(choice);
    if (choice === 'cancel') return 'cancelled';
    progress('switching');
    return 'restored';
  });
  const start = retainedPress('Choose backup to restore');
  act(() => { start(); start(); });
  expect(libraryRestore.run).toHaveBeenCalledTimes(1);
  expect(screen.getByLabelText('Chapters available offline, 17 of 18')).toBeTruthy();
  expect(screen.getByText(/replace your entire Library/)).toBeTruthy();
  expect(decision).not.toHaveBeenCalled();
  expect(alert).not.toHaveBeenCalled();
  const replace = retainedPress('Review Library replacement');
  act(() => { replace(); replace(); });
  expect(alert).toHaveBeenCalledTimes(1);
  const [title, message, actions] = alert.mock.calls[0]!;
  expect(title).toBe('Replace your entire Library?');
  expect(message).toContain('no Undo');
  expect(actions?.map(a => a.style)).toEqual(['cancel', 'destructive']);
  return { view, decision, actions: actions! };
}

test('restore requires an explicit destructive native confirmation after the summary', async () => {
  const { decision, actions } = await reviewRestore();
  await act(async () => { actions[1]!.onPress?.(); });
  expect(decision).toHaveBeenCalledWith('replace');
  expect(screen.getByText(/Library restored/)).toBeTruthy();
});

test.each(['cancel', 'background', 'unmount'])('ignores late approval following restore %s', async mode => {
  const { view, decision, actions } = await reviewRestore();
  state('inactive');
  expect(decision).not.toHaveBeenCalled();
  if (mode === 'background') state('background');
  else if (mode === 'unmount') view.unmount();
  else act(() => { actions[0]!.onPress?.(); });
  await act(async () => { actions[1]!.onPress?.(); });
  expect(decision.mock.calls).toEqual([['cancel']]);
  if (mode !== 'unmount') expect(screen.getByText(/Restore cancelled/)).toBeTruthy();
});
