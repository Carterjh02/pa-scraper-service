import { rm } from 'node:fs/promises';
// Use the project-relative generated output, not the caller's current directory.
await rm(new URL('../dist/', import.meta.url), { recursive: true, force: true });
