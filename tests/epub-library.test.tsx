import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert, AppState } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import AddStory from '../src/app/add-story';
import Library from '../src/app/index';
import StoryContents from '../src/app/story';
import { useStorage } from '../src/storage/context';
import * as audience from '../src/config/build-audience';
import { importFile, manageFile, recoverFiles } from '../src/importing/epub-native';
import { importNativeStory } from '../src/importing/native';
import { epubBookId, epubChapterId } from '../src/domain/epub';
import type { StorySummary } from '../src/domain/types';
import { retainedPress } from './ui-helpers';

jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react');
  return { router: { push: jest.fn(), replace: jest.fn() }, Stack: { Screen: () => null },
    useLocalSearchParams: jest.fn(), useFocusEffect: (callback: () => void) => useEffect(callback, [callback]) };
});
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }));
jest.mock('../src/storage/context', () => ({ useStorage: jest.fn() }));
jest.mock('../src/config/build-audience', () => ({ __esModule: true, BUILD_AUDIENCE: 'internal-personal' }));
jest.mock('../src/importing/epub-native', () => ({ importFile: jest.fn(), manageFile: jest.fn(), recoverFiles: jest.fn() }));
jest.mock('../src/importing/native', () => ({ importNativeStory: jest.fn(), updateNativeStory: jest.fn() }));
jest.mock('../src/images/native', () => ({ downloadNativeImages: jest.fn() }));
jest.mock('../src/storage/management-native', () => ({ manageNativeStory: jest.fn(), cleanupNativeStoryFiles: jest.fn() }));

const id = epubBookId('c'.repeat(64)), first = epubChapterId(id, 0), second = epubChapterId(id, 1);
const book: StorySummary = { id, threadId: id.slice(5), packageId: 'aaaaaaaa-1111-4222-9333-cccccccccccc',
  source: 'epub', title: 'The Tide Almanac', author: 'Test Author', sourceUrl: '', categoryId: null,
  downloaded: 2, total: 2, unread: 1, lastUpdateAttemptAt: null, lastUpdateSuccessAt: null };
const entries = [first, second].map((key, i) => ({ id: key, postId: 'spine:' + i, position: i, title: i ? 'Notes' : 'Tides',
  role: i ? 'auxiliary' : 'primary', isRead: !i, downloaded: true, sourceUrl: '' }));
const resume = { storyId: id, storyTitle: book.title, chapterId: first, chapterTitle: 'Tides', currentlyListed: true };
const repo = { getStory: jest.fn(), listStories: jest.fn(), listContents: jest.fn(), getImageSummary: jest.fn(),
  listSavedUnlisted: jest.fn(), getContinueReading: jest.fn(), setEntryRead: jest.fn() };
const press = (label: string) => fireEvent.press(screen.getByLabelText(label));
function confirm(label: string) {
  const options = jest.mocked(Alert.alert).mock.calls.at(-1)![2]!;
  act(() => options.find((option) => option.text === label)!.onPress!());
}
beforeEach(() => {
  jest.useFakeTimers(); jest.clearAllMocks();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
  jest.mocked(useStorage).mockReturnValue({ repository: repo, imageWarning: null } as unknown as ReturnType<typeof useStorage>);
  jest.mocked(useLocalSearchParams).mockReturnValue({});
  repo.getStory.mockResolvedValue(book); repo.listStories.mockResolvedValue([book]);
  repo.listContents.mockResolvedValue(entries); repo.listSavedUnlisted.mockResolvedValue([]);
  repo.getImageSummary.mockResolvedValue({ local: 2, omitted: 1 }); repo.getContinueReading.mockResolvedValue(resume);
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

test.each(['published', 'duplicate'] as const)('Files selection, %s result and existing Contents route', async (status) => {
  jest.mocked(importFile).mockResolvedValueOnce({ status, bookId: id, cleanupPending: false });
  render(<AddStory />);
  expect(importFile).not.toHaveBeenCalled(); expect(recoverFiles).not.toHaveBeenCalled();
  const select = retainedPress('Import EPUB from Files');
  act(() => { select(); select(); });
  await waitFor(() => expect(screen.getByText(book.title)).toBeTruthy());
  expect(importFile).toHaveBeenCalledTimes(1); expect(importNativeStory).not.toHaveBeenCalled();
  expect(screen.getByText(/links within the book are inactive/i)).toBeTruthy();
  if (status === 'duplicate') expect(screen.getByText(/Already in your Library/)).toBeTruthy();
  press('Open book contents');
  expect(router.replace).toHaveBeenCalledWith({ pathname: '/story', params: { story: id } });
});

test('the Files sheet tolerates inactive iOS state, manual cancellation and explicit cleanup', async () => {
  let signal: AbortSignal | undefined;
  jest.mocked(importFile).mockImplementationOnce((next) => new Promise((resolve) => {
    signal = next;
    next!.addEventListener('abort', () => resolve({ status: 'cancelled', cleanupPending: true }));
  }));
  jest.mocked(recoverFiles).mockResolvedValueOnce({ removed: 1, pending: false });
  render(<AddStory />); press('Import EPUB from Files');
  await waitFor(() => expect(signal).toBeDefined());
  act(() => { for (const [event, notify] of jest.mocked(AppState.addEventListener).mock.calls) {
    if (event === 'change') notify('inactive');
  } });
  expect(signal?.aborted).toBe(false);
  expect(screen.getByLabelText('Import story')).toBeDisabled();
  press('Cancel EPUB import');
  await waitFor(() => expect(screen.getByText(/Unused files/)).toBeTruthy());
  expect(recoverFiles).not.toHaveBeenCalled();
  press('Clean up unfinished imports');
  await waitFor(() => expect(screen.getByText(/Unfinished imports cleared/)).toBeTruthy());
  expect(screen.queryByText(/Unused files/)).toBeNull();
});

test('Library and Contents navigate within a saved EPUB without exposing remote actions', async () => {
  const view = render(<Library />);
  await waitFor(() => expect(screen.getByText('EPUB · 2 sections · 1 unread')).toBeTruthy());
  press('Continue Reading: The Tide Almanac, Tides');
  expect(router.push).toHaveBeenCalledWith({ pathname: '/reader', params: { chapter: first } });
  view.unmount(); jest.mocked(useLocalSearchParams).mockReturnValue({ story: id });
  render(<StoryContents />);
  await waitFor(() => expect(screen.getByText('Supplement')).toBeTruthy());
  expect(screen.getByText('Repair Images from Original')).toBeTruthy();
  expect(screen.getByText('Edition CCCCCCCC')).toBeTruthy();
  for (const text of ['View Source', 'Resume Download', 'Retry Images', 'Check for Updates', 'Remove Downloads']) {
    expect(screen.queryByText(text)).toBeNull();
  }
  press('Read Notes');
  expect(router.push).toHaveBeenLastCalledWith({ pathname: '/reader', params: { chapter: second } });
  press('Mark Notes as read');
  await waitFor(() => expect(repo.setEntryRead).toHaveBeenCalledWith(id, 'spine:1', true));
  expect(manageFile).not.toHaveBeenCalled(); expect(importFile).not.toHaveBeenCalled();
});

test('reading copy removal requires confirmation and a fresh projection before restoration', async () => {
  jest.mocked(useLocalSearchParams).mockReturnValue({ story: id });
  jest.mocked(manageFile).mockImplementationOnce(async (_target, _action, options) => {
    repo.getStory.mockResolvedValue({ ...book, downloaded: 0 });
    repo.listContents.mockResolvedValue(entries.map((e) => ({ ...e, downloaded: false })));
    repo.getContinueReading.mockResolvedValue(null);
    await options.onSettled?.();
    return { status: 'published', bookId: id, cleanupPending: false };
  });
  render(<StoryContents />);
  await waitFor(() => expect(screen.getByLabelText('Remove Reading Copy')).toBeEnabled());
  press('Remove Reading Copy'); confirm('Cancel'); expect(manageFile).not.toHaveBeenCalled();
  press('Remove Reading Copy'); confirm('Remove Reading Copy');
  await waitFor(() => expect(screen.getByLabelText('Restore Reading Copy')).toBeEnabled());
  expect(screen.queryByLabelText('Continue Reading')).toBeNull();
  expect(screen.getByLabelText('Read Notes')).toBeDisabled();
  expect(manageFile).toHaveBeenCalledWith({ bookId: id, packageId: book.packageId }, 'remove-copy', expect.anything());
});

test('cleanup after two cancelled repairs retries both temporary folders and retains only the unresolved one', async () => {
  jest.mocked(useLocalSearchParams).mockReturnValue({ story: id });
  const attempts = ['aaaaaaaa-1111-4222-9333-cccccccccc01', 'aaaaaaaa-1111-4222-9333-cccccccccc02'];
  for (const pendingAttempt of attempts) {
    jest.mocked(manageFile).mockImplementationOnce(async (_, _action, options) => {
      await options.onSettled?.();
      return { status: 'cancelled', cleanupPending: true, pendingAttempt };
    });
  }
  render(<StoryContents />);
  const repair = 'Repair Images from Original';
  await waitFor(() => expect(screen.getByLabelText(repair)).toBeEnabled());
  for (let i = 1; i <= 2; i++) {
    press(repair);
    await waitFor(() => {
      expect(manageFile).toHaveBeenCalledTimes(i);
      expect(screen.getByLabelText('Retry local cleanup')).toBeEnabled();
    });
  }
  jest.mocked(recoverFiles).mockResolvedValueOnce({ removed: 0, pending: true }).mockResolvedValue({ removed: 1, pending: false });
  press('Retry local cleanup');
  await waitFor(() => {
    expect(recoverFiles).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Retry local cleanup')).toBeEnabled();
  });
  press('Retry local cleanup');
  await waitFor(() => expect(screen.queryByLabelText('Retry local cleanup')).toBeNull());
  expect(jest.mocked(recoverFiles).mock.calls.map(([target]) => target?.packageId)).toEqual([...attempts, attempts[0]]);
});

test.each(['public', 'unconfigured'] as const)('%s keeps reading and confirmed removal without a picker', async (value) => {
  jest.replaceProperty(audience, 'BUILD_AUDIENCE', value);
  const add = render(<AddStory />);
  expect(screen.queryByLabelText('Import EPUB from Files')).toBeNull();
  jest.mocked(recoverFiles).mockResolvedValueOnce({ removed: 0, pending: false });
  press('Clean up unfinished imports');
  await waitFor(() => expect(screen.getByText('No unfinished imports found.')).toBeTruthy());
  expect(importFile).not.toHaveBeenCalled();
  jest.mocked(recoverFiles).mockClear();
  add.unmount();
  jest.mocked(useLocalSearchParams).mockReturnValue({ story: id });
  jest.mocked(manageFile).mockImplementationOnce(async (_, _action, options) => {
    repo.getStory.mockResolvedValue(null); repo.listContents.mockResolvedValue([]); repo.getContinueReading.mockResolvedValue(null);
    await options.onSettled?.(); return { status: 'removed', cleanupPending: true };
  });
  render(<StoryContents />);
  const label = 'Remove book ' + book.title + ' and its data from the current Library';
  await waitFor(() => expect(screen.getByLabelText(label)).toBeEnabled());
  expect(screen.queryByLabelText('Select Original File')).toBeNull();
  expect(screen.getByLabelText('Continue Reading')).toBeEnabled();
  press(label); confirm('Continue'); confirm('Cancel'); expect(manageFile).not.toHaveBeenCalled();
  press(label); confirm('Continue'); expect(manageFile).not.toHaveBeenCalled(); confirm('Remove Book');
  await waitFor(() => expect(screen.getByText('Book removed from the current Library.')).toBeTruthy());
  expect(manageFile).toHaveBeenCalledTimes(1);
  expect(screen.queryByLabelText(label)).toBeNull();
  jest.mocked(recoverFiles).mockResolvedValueOnce({ removed: 1, pending: false });
  press('Retry local cleanup');
  await waitFor(() => expect(recoverFiles).toHaveBeenCalledWith({ bookId: id, packageId: book.packageId }));
});
