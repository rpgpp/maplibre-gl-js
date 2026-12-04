import {describe, expect, test} from 'vitest';
import {mat4} from 'gl-matrix';
import {
    CesiumSymbolTransform,
    normalizeSymbolStyle,
    tileCoordsToECEF
} from './SymbolEngine.ts';
import {UnwrappedTileID, CanonicalTileID, OverscaledTileID} from '../tile/tile_id.ts';
import {EXTENT} from '../data/extent.ts';
import {Placement} from '../symbol/placement.ts';
import {CrossTileSymbolIndex} from '../symbol/cross_tile_symbol_index.ts';
import {updateLineLabels} from '../symbol/projection.ts';
import {createSymbolTile} from '../../test/unit/lib/create_symbol_layer.ts';
import {loadVectorTile} from '../../test/unit/lib/tile.ts';
import {CollisionBoxArray} from '../data/array_types.g.ts';
import type {IndexedFeature} from '../data/bucket.ts';
import type {SymbolBucket} from '../data/bucket/symbol_bucket.ts';

describe('SymbolEngine normalizeSymbolStyle', () => {
    test('keeps only visible symbol text layers, strips icons/sprites, resolves URLs, and scales text-size', () => {
        const style: any = {
            version: 8,
            sprite: './sprites/sprite',
            glyphs: './fonts/{fontstack}/{range}.pbf',
            sources: {
                openmaptiles: {type: 'vector', url: './tiles.json'},
                unused: {type: 'vector', tiles: ['https://example.com/{z}/{x}/{y}.pbf']}
            },
            layers: [
                {id: 'bg', type: 'background', paint: {'background-color': '#000'}},
                {id: 'roads', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation'},
                {
                    id: 'hidden-place',
                    type: 'symbol',
                    source: 'openmaptiles',
                    'source-layer': 'place',
                    layout: {visibility: 'none', 'text-field': '{name}'}
                },
                {
                    id: 'icon-only',
                    type: 'symbol',
                    source: 'openmaptiles',
                    'source-layer': 'poi',
                    layout: {'icon-image': 'marker'}
                },
                {
                    id: 'place-city',
                    type: 'symbol',
                    source: 'openmaptiles',
                    'source-layer': 'place',
                    layout: {
                        'text-field': '{name}',
                        'text-size': 16,
                        'icon-image': 'dot',
                        'text-optional': true
                    },
                    paint: {
                        'text-color': '#111111',
                        'icon-color': '#ffffff'
                    }
                },
                {
                    id: 'road-label',
                    type: 'symbol',
                    source: 'openmaptiles',
                    'source-layer': 'transportation_name',
                    layout: {
                        'symbol-placement': 'line',
                        'text-field': '{name}',
                        'text-size': ['interpolate', ['linear'], ['zoom'], 10, 12, 16, 18]
                    }
                }
            ]
        };

        const full = normalizeSymbolStyle(style, {symbolMode: 'full', baseURL: 'https://example.org/maps/style.json'});
        expect(full.sprite).toBe('https://example.org/maps/sprites/sprite');
        expect(full.layers.map(layer => layer.id)).toEqual(['icon-only', 'place-city', 'road-label']);
        expect(full.layers[1].layout).toEqual(style.layers[4].layout);
        expect(full.layers[1].paint).toEqual(style.layers[4].paint);

        const result = normalizeSymbolStyle(style, {
            baseURL: 'https://assets.example.com/styles/bright.json',
            customFontScale: 1.25,
            pitchAlignment: 'map',
            rotationAlignment: 'auto'
        });

        expect((result as any).sprite).toBeUndefined();
        expect(result.glyphs).toBe('https://assets.example.com/styles/fonts/{fontstack}/{range}.pbf');
        expect(Object.keys(result.sources)).toEqual(['openmaptiles']);
        expect(result.sources.openmaptiles.url).toBe('https://assets.example.com/styles/tiles.json');
        expect(result.layers.map(l => l.id)).toEqual(['place-city', 'road-label']);

        const place = result.layers[0] as any;
        expect(place.layout['icon-image']).toBeUndefined();
        expect(place.layout['text-optional']).toBeUndefined();
        expect(place.paint['icon-color']).toBeUndefined();
        expect(place.layout['text-pitch-alignment']).toBe('map');
        expect(place.layout['text-size']).toBe(20);

        const road = result.layers[1] as any;
        expect(road.layout['text-size']).toEqual(['*', 1.25, ['interpolate', ['linear'], ['zoom'], 10, 12, 16, 18]]);
    });
});

describe('CesiumSymbolTransform', () => {
    function makeCameraLookingAtEquatorialPrimeMeridian() {
        // Camera at (WGS84_A + 100000, 0, 0) looking along (-1, 0, 0) with up = (0, 0, 1)
        const camPos: [number, number, number] = [6378137 + 100000, 0, 0];
        const viewRot = mat4.lookAt(mat4.create(), [0, 0, 0], [-1, 0, 0], [0, 0, 1]);
        const proj = mat4.perspective(mat4.create(), Math.PI / 3, 1, 10, 1e8);
        const vp = mat4.multiply(mat4.create(), proj, viewRot);
        const tr = new CesiumSymbolTransform();
        tr.updateFromViewState({
            width: 800,
            height: 800,
            zoom: 8,
            centerLng: 0,
            centerLat: 0,
            bearingInRadians: 0,
            pitchInRadians: 0,
            rollInRadians: 0,
            fovInRadians: Math.PI / 3,
            cameraToCenterDistance: 0.5 / Math.tan(Math.PI / 6) * 800,
            metersPerPixel: (2 * 100000 * Math.tan(Math.PI / 6)) / 800,
            viewProjMatrixF64: vp,
            camPosECEF: camPos,
            camDirECEF: [-1, 0, 0]
        });
        return tr;
    }

    test('projects visible front point and marks far side of globe occluded', () => {
        const tr = makeCameraLookingAtEquatorialPrimeMeridian();
        // z=1, x=1, y=1 top-left corner is (lng=0, lat=0)
        const frontTile = new UnwrappedTileID(0, new CanonicalTileID(1, 1, 1));
        const front = tr.projectTileCoordinates(0, 0, frontTile, 0);
        expect(front.isOccluded).toBe(false);
        expect(front.signedDistanceFromCamera).toBeGreaterThan(0);
        expect(Math.abs(front.point.x)).toBeLessThan(0.01);
        expect(Math.abs(front.point.y)).toBeLessThan(0.01);

        // z=1, x=0, y=1 top-left corner is (lng=-180, lat=0) on opposite side of Earth
        const backTile = new UnwrappedTileID(0, new CanonicalTileID(1, 0, 1));
        const back = tr.projectTileCoordinates(0, 0, backTile, 0);
        expect(back.isOccluded).toBe(true);
        expect(back.signedDistanceFromCamera).toBeGreaterThan(front.signedDistanceFromCamera);

        // Point above camera (elevation = +200000 > camera altitude 100000) is behind camera plane
        const behind = tr.projectTileCoordinates(0, 0, frontTile, 200000);
        expect(behind.signedDistanceFromCamera).toBeLessThan(0);
    });

    test('supports Placement and headless updateLineLabels without WebGL context', () => {
        const tr = makeCameraLookingAtEquatorialPrimeMeridian();
        const collisionBoxArray = new CollisionBoxArray();
        const features = [{feature: loadVectorTile().layers.place_label.feature(10)} as unknown as IndexedFeature];
        const tileID = new OverscaledTileID(8, 0, 8, 128, 128);
        const tile = createSymbolTile(tileID, features, collisionBoxArray, {
            'text-allow-overlap': true,
            'text-ignore-placement': true
        });
        const bucket = tile.buckets.test as SymbolBucket;
        const layer = bucket.layers[0];
        tile.latestFeatureIndex = {rawTileData: new ArrayBuffer(0)} as any;
        new CrossTileSymbolIndex().addLayer(layer, [tile], 0);

        const placement = new Placement(tr, null as any, 0, true);
        const bucketParts: any[] = [];
        placement.getBucketParts(bucketParts, layer, tile, false);
        for (const part of bucketParts) {
            placement.placeLayerBucketPart(part, {}, false);
        }
        placement.commit(100);
        placement.updateLayerOpacities(layer, [tile]);

        expect(() => {
            updateLineLabels(
                bucket,
                null as any,
                tr,
                true,
                mat4.create(),
                mat4.create(),
                true,
                true,
                true,
                tileID.toUnwrapped(),
                [0, 0],
                undefined
            );
        }).not.toThrow();
        const ecef = tileCoordsToECEF(new CanonicalTileID(0, 0, 0), 0, EXTENT / 2, EXTENT / 2, 0);
        expect(Math.hypot(ecef[0], ecef[1], ecef[2])).toBeCloseTo(6378137, -2);
    });
});
