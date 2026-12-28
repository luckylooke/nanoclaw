import { describe, expect, it } from 'bun:test';
import path from 'node:path';

// Claude Code runs compact-instructions.ts as its own process, so nothing the
// agent runner registered exists there. From the mailbox seam until 2026-12-28 it
// died on "No agent mailbox registered" and every compaction silently ran without
// our instructions. Importing the module cannot show that; running it can.
describe('PreCompact hook script', () => {
  it('registers its own mailbox when run as a process', () => {
    const script = path.join(import.meta.dir, '..', 'compact-instructions.ts');
    const run = Bun.spawnSync(['bun', script], { stdout: 'pipe', stderr: 'pipe' });
    const stderr = run.stderr.toString();
    // Without a session database it may still fail, but only past the registry.
    expect(stderr).not.toContain('No agent mailbox registered');
    if (run.exitCode !== 0) expect(stderr).toMatch(/database|inbound|SQLITE/i);
  });
});
