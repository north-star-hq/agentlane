import { printCommandsFor } from './printed.ts';

function folder(): string | null {
  try {
    return process.cwd();
  } catch {
    return null;
  }
}

printCommandsFor({ cwd: folder(), script: process.argv[1] ?? '', args: process.argv.slice(2), env: process.env });
