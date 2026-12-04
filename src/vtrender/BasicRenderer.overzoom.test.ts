import {expect, test, vi} from 'vitest';
import BasicRenderer from './BasicRenderer.ts';
import type {OverscaledTileID} from '../tile/tile_id.ts';

test('concurrent display zooms acquire separate worker tiles for the same canonical parent', async () => {
    let finish: () => void;
    const loadedPromise = new Promise<void>(resolve => { finish = resolve; });
    const cache = {
        acquireTile: vi.fn((tileID: OverscaledTileID) => ({tileID, loadedPromise, cache, uses: 1})),
        releaseTile: vi.fn()
    };
    const renderer: BasicRenderer = Object.assign(Object.create(BasicRenderer.prototype), {
        _style: {sourceCaches: {roads: cache}}, _pendingRenders: new Map(), _nextRenderId: 0
    });
    const spec = [{source: 'roads', z: 14, x: 2, y: 1, left: 0, top: 0, size: 1024}];
    const draw = {srcLeft: 0, srcTop: 0, destLeft: 0, destTop: 0, width: 512, height: 512};
    const renders = [15, 17, 17, 20].map(z =>
        renderer.renderTiles({} as CanvasRenderingContext2D, draw, spec, vi.fn(), z));
    expect(cache.acquireTile.mock.calls.map(([id]) => [id.overscaledZ, id.canonical.z])).toEqual([
        [15, 14], [17, 14], [20, 14]
    ]);
    expect(new Set(renders.map(ref => ref.tileSetID)).size).toBe(3);
    expect(renders[1].renderId).toBe(renders[2].renderId);
    for (const ref of renders) renderer.releaseRender(ref);
    expect(cache.releaseTile).toHaveBeenCalledTimes(4);
    finish!();
    await loadedPromise;
});
