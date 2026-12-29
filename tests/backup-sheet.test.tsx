import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AppState, Platform, type AppStateStatus } from 'react-native';
import { router } from 'expo-router';
import Library from '../src/app/index';
import type { ExportPhase, ExportResult } from '../src/backup/export';
import * as audience from '../src/config/build-audience';
import { libraryBackup } from '../src/sources/native-operations';
import { useStorage } from '../src/storage/context';
import { retainedPress } from './ui-helpers';

jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react');
  return { router: { push: jest.fn() }, useFocusEffect: (cb: () => void) => useEffect(cb, [cb]) };
});
jest.mock('../src/config/build-audience', () => ({ __esModule: true, BUILD_AUDIENCE: 'internal-personal' }));
jest.mock('../src/storage/context', () => ({ useStorage: jest.fn() }));
jest.mock('../src/sources/native-operations', () => ({ libraryBackup: { run: jest.fn(), cleanup: jest.fn() } }));
const originalOS = Platform.OS;
const press = (label: string) => fireEvent.press(screen.getByLabelText(label));
const run = jest.mocked(libraryBackup.run);
const saved = { status: 'saved', name: 'Stowaway-sample.stowaway', bytes: 4096, cleanupPending: false } as const;

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(Platform, { OS: 'ios' });
  Object.assign(audience, { BUILD_AUDIENCE: 'internal-personal' });
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
  jest.mocked(useStorage).mockReturnValue({
    repository: { listStories: async () => [], getContinueReading: async () => null },
    imageWarning: null,
  } as unknown as ReturnType<typeof useStorage>);
});
afterEach(() => { jest.restoreAllMocks(); Object.assign(Platform, { OS: originalOS }); });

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
