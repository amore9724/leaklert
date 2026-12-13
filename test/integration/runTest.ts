/**
 * Launches an isolated VS Code (fresh user-data and extensions dirs) with this
 * extension loaded from source, exactly like F5, and runs ./suite inside it.
 *
 *   npm run test:integration
 */
import * as path from 'path';
import { runTests } from '@vscode/test-electron';

async function main(): Promise<void> {
  const root = path.resolve(__dirname, '../../..');
  try {
    await runTests({
      extensionDevelopmentPath: root,
      extensionTestsPath: path.resolve(__dirname, 'suite'),
      launchArgs: [path.join(root, 'samples'), '--disable-extensions', '--disable-workspace-trust', '--skip-welcome'],
    });
  } catch (e) {
    console.error('Integration tests failed:', e);
    process.exit(1);
  }
}

void main();
