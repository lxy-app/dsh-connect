import { Directory, File, Paths } from 'expo-file-system';

import type { WorkspaceOrderStorage } from '@shared/lib/workspace-order';

function preferenceDirectory(): Directory {
  return new Directory(Paths.document, 'dsh-workspace-order-v1');
}

function preferenceFile(directory: Directory, key: string): File {
  return new File(directory, `${key}.json`);
}

/** Non-sensitive display preferences only; credentials never use this store. */
export const workspaceOrderStorage: WorkspaceOrderStorage = {
  async read(key) {
    const file = preferenceFile(preferenceDirectory(), key);
    return file.exists ? await file.text() : null;
  },
  async write(key, value) {
    const directory = preferenceDirectory();
    directory.create({ intermediates: true, idempotent: true });
    const file = preferenceFile(directory, key);
    file.create({ intermediates: true, overwrite: true });
    await file.write(value);
  },
};
