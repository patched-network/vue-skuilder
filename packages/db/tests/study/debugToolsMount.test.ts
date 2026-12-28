import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The console tools (window.skuilder.*) mount on first use, not on import:
 * an import with side effects lands in the entry script of every app that
 * touches the package (package.json `sideEffects`).
 */
describe('console debug tools', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('mounts nothing on import, session and mixer with the first session', async () => {
    const win: { skuilder?: Record<string, unknown> } = {};
    vi.stubGlobal('window', win);
    const { SessionController } = await import('../../src/study/SessionController');
    const { sessionDebugAPI } = await import('../../src/study/SessionDebugger');
    const { mixerDebugAPI } = await import('../../src/study/MixerDebugger');
    expect(win.skuilder?.session).toBeUndefined();
    expect(win.skuilder?.mixer).toBeUndefined();

    const dataLayer = { getUserDB: () => ({}), getCourseDB: () => ({}) };
    new SessionController([], 300, dataLayer as never, () => ({}) as never);
    expect(win.skuilder?.session).toBe(sessionDebugAPI);
    expect(win.skuilder?.mixer).toBe(mixerDebugAPI);
  });

  it('mounts the pipeline tools with the first pipeline', async () => {
    const win: { skuilder?: Record<string, unknown> } = {};
    vi.stubGlobal('window', win);
    const { pipelineDebugAPI, registerPipelineForDebug } = await import(
      '../../src/core/navigators/PipelineDebugger'
    );
    expect(win.skuilder?.pipeline).toBeUndefined();

    registerPipelineForDebug({} as never);
    expect(win.skuilder?.pipeline).toBe(pipelineDebugAPI);
  });
});
