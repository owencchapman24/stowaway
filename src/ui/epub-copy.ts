import type { EpubActionResult, EpubProgress } from '../importing/epub-import';

export function fileProgress(value: EpubProgress) {
  if (value.phase === 'select') return 'Choose an EPUB in Files.';
  if (value.phase === 'copy') return 'Copying and checking the original file…';
  if (value.phase === 'save') return 'Verifying and saving your book…';
  return value.chapters ? `Checked ${value.chapters} ${value.chapters === 1 ? 'section' : 'sections'}…` : 'Checking EPUB contents…';
}

export function fileMessage(result: EpubActionResult) {
  switch (result.status) {
    case 'busy': return 'Another book operation is finishing. Try again shortly.';
    case 'cancelled': return 'Cancelled. Your saved books are unchanged.';
    case 'uncertain': return 'Could not confirm the save. Check the Library before retrying. Stowaway kept the files for recovery.';
    case 'failed': return {
      io: 'Could not read or copy the file. Make sure it is available on this device.',
      size: 'Choose a nonempty EPUB up to 100 MB.',
      space: 'Free up space and try again. Stowaway needs room for a working copy and 512 MB of free space.',
      invalid: 'This file could not be read as a valid EPUB.',
      unsupported: 'This EPUB uses an unsupported format, protection, or exceeds the reading limits.',
      storage: 'Could not verify or save the book. Reopen the Library before trying again.',
      different: 'This is a different edition. Choose the exact original, or import it separately from the Library.',
      original: 'The saved original is missing or changed. Choose Select Original File to use the exact same EPUB.',
      version: 'This version of Stowaway cannot reproduce the saved edition. Your saved text is unchanged.',
    }[result.reason];
    case 'duplicate': return 'Already in your Library. Your reading position and Read marks are unchanged.';
    case 'published': return 'Saved for offline reading.';
    case 'removed': return 'Book removed from this device.';
  }
}
