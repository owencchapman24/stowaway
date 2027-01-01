import { Platform } from 'react-native';
import { BUILD_AUDIENCE } from './build-audience';

const diagnostic = process.env.EXPO_PUBLIC_STOWAWAY_BACKUP_DIAGNOSTIC === 'enabled';
const internalPhone = () => Platform.OS === 'ios' && BUILD_AUDIENCE === 'internal-personal';

// The diagnostic build asks before opening any storage. This choice lives only
// in this JS process, never in a route, backup, preference or SQLite selector.
type Choice = 'personal' | 'test';
let choice: Choice | null = null;
export const chooseAtLaunch = () => diagnostic && internalPhone() && choice === null;
export const usingTestLibrary = () => choice === 'test';
export const backupAllowed = () => internalPhone() && (!diagnostic || usingTestLibrary());

export function chooseLibrary(value: Choice) {
  if (!chooseAtLaunch() || (value !== 'test' && value !== 'personal')) return false;
  choice = value;
  return true;
}

export function requireLaunchChoice() {
  if (chooseAtLaunch() || (usingTestLibrary() && !internalPhone())) throw Error('Choose a Library first.');
}
