import * as Crypto from 'expo-crypto';
import { sourceClient } from '../sources/spacebattles/native';
import { imageDigest, nativeFiles } from '../storage/files';
import type { Repository } from '../storage/repository';
import { libraryRoot } from '../storage/library-session';
import { createSourceImageFiles } from './files';
import { downloadImages, type ImageOptions } from './download';

export function getSourceImageFiles(repository: Repository) {
  return createSourceImageFiles(nativeFiles(libraryRoot(repository)), imageDigest, Crypto.randomUUID);
}
export function downloadNativeImages(id: string, repository: Repository, options?: ImageOptions) {
  return downloadImages(id, repository, sourceClient,
    (text) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, text), getSourceImageFiles(repository), options);
}
