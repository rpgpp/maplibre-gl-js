import {EXTENT} from '../data/extent.ts';
import {Evented} from '../util/evented.ts';
import {mat2, mat4, type vec4} from 'gl-matrix';
import Point from '@mapbox/point-geometry';
import {derefLayers, type StyleSpecification} from '@maplibre/maplibre-gl-style-spec';
import {EvaluationParameters} from '../style/evaluation_parameters.ts';
import {RequestManager, ResourceType, type RequestTransformFunction} from '../util/request_manager.ts';
import {getJSON} from '../util/ajax.ts';
import {Style} from '../style/style.ts';
import {create as createSource, type Source} from '../source/source.ts';
import {Tile} from '../tile/tile.ts';
import {TileCache} from '../tile/tile_cache.ts';
import {OverscaledTileID, UnwrappedTileID, type CanonicalTileID} from '../tile/tile_id.ts';
import {MercatorTransform} from '../geo/projection/mercator_transform.ts';
import {LngLat} from '../geo/lng_lat.ts';
import {LngLatBounds} from '../geo/lng_lat_bounds.ts';
import {MercatorCoordinate} from '../geo/mercator_coordinate.ts';
import {EdgeInsets} from '../geo/edge_insets.ts';
import {Frustum} from '../util/primitives/frustum.ts';
import {now} from '../util/time_control.ts';
import {translatePosition, clamp} from '../util/util.ts';
import {fastInvertTransformMat4} from '../util/fast_maths.ts';
import {pixelsToTileUnits} from '../source/pixels_to_tile_units.ts';
import {evaluateSizeForZoom, evaluateSizeForFeature, type SizeData} from '../symbol/symbol_size.ts';
import {
    getGlCoordMatrix,
    getPerspectiveRatio,
    getPitchedLabelPlaneMatrix,
    hideGlyphs,
    projectTileCoordinatesToClipSpace,
    projectTileCoordinatesToLabelPlane,
    projectWithMatrix,
    updateLineLabels,
    elevationAt,
    type PointProjection,
    type SymbolProjectionContext
} from '../symbol/projection.ts';
import {getAnchorAlignment, WritingMode} from '../symbol/shaping.ts';
import {addDynamicAttributes, type SymbolBucket} from '../data/bucket/symbol_bucket.ts';
import {SymbolStyleLayer} from '../style/style_layer/symbol_style_layer.ts';
import type {CrossTileID, VariableOffset} from '../symbol/placement.ts';
import type {TextAnchor} from '../style/style_layer/variable_text_anchor.ts';
import type {
    IReadonlyTransform,
    ITransform,
    GetElevation,
    TransformConstrainFunction,
    WorldCoordinateHelper
} from '../geo/transform_interface.ts';
import type {AlphaImage} from '../util/image.ts';
import type {Dispatcher} from '../util/dispatcher.ts';
import type {Segment} from '../data/segment.ts';

const WGS84_A = 6378137.0;
const WGS84_E2 = 0.0066943799901413165;
const ONE_OVER_WGS84_A = 1.0 / 6378137.0;
const ONE_OVER_WGS84_C = 1.0 / 6356752.314245179;
const MAX_MERCATOR_LAT = 85.0511287798066;

let nextEngineMapId = 10000;

export type SymbolEngineAlignment = 'auto' | 'map' | 'viewport';

export type SymbolEngineOptions = {
    style: string | StyleSpecification;
    symbolMode?: 'text' | 'full';
    styleBaseURL?: string;
    transformRequest?: RequestTransformFunction;
    localIdeographFontFamily?: string | false;
    fadeDuration?: number;
    crossSourceCollisions?: boolean;
    customFontScale?: number;
    pitchAlignment?: SymbolEngineAlignment;
    rotationAlignment?: SymbolEngineAlignment;
    maxCachedTilesPerSource?: number;
    onChange?: () => void;
};

export type ExternalSymbolTileCoord = {
    z: number;
    x: number;
    y: number;
};

export type ExternalSymbolViewState = {
    width: number;
    height: number;
    zoom: number;
    centerLng: number;
    centerLat: number;
    bearingInRadians: number;
    pitchInRadians: number;
    rollInRadians: number;
    fovInRadians: number;
    cameraToCenterDistance: number;
    metersPerPixel: number;
    isOrthographic?: boolean;
    /** 4x4 column-major float64 relative-to-eye projection * viewRotation matrix (NDC z in [-1, 1] or [0, 1]). */
    viewProjMatrixF64: ArrayLike<number>;
    camPosECEF: [number, number, number];
    camDirECEF: [number, number, number];
};

export type ExtractedPaintChannel = {
    mode: 0 | 1 | 2; // 0 = uniform, 1 = source attribute, 2 = composite attribute
    values?: Float32Array;
};

export type ExtractedSymbolBucket = {
    quadCount: number;
    sdf?: Uint8Array;
    /** Per sprite quad: pixelOffset TL/BR and the minimum stretch scale on both axes. */
    iconFit?: Float32Array;
    /** 12 floats per quad: anchorX, anchorY, tlX, tlY, trX, trY, blX, blY, brX, brY, elevation, aSizeX_aSizeY_packed */
    layout: Float32Array;
    /** 4 uint16 texcoords per quad: tx0, ty0, tx1, ty1 in tile.glyphAtlasImage pixels */
    texCoords: Uint16Array;
    /** 2 floats per quad: sizeMin, sizeMax */
    sizeAttrs?: Float32Array;
    fillColor: ExtractedPaintChannel;
    haloColor: ExtractedPaintChannel;
    opacity: ExtractedPaintChannel;
    haloWidth: ExtractedPaintChannel;
    haloBlur: ExtractedPaintChannel;
};

export type SymbolBucketRenderItem = {
    layerId: string;
    layerOrder: number;
    tileID: OverscaledTileID;
    tileUid: number;
    kind?: 'text' | 'icon';
    glyphAtlasImage: Pick<AlphaImage, 'width' | 'height' | 'data'>;
    bucket: SymbolBucket;
    extracted: ExtractedSymbolBucket;
    segments: Segment[];
    hasSortKey: boolean;
    sortFeaturesByY: boolean;
    sizeKind: SizeData['kind'];
    uSize: number;
    uSizeT: number;
    pitchWithMap: boolean;
    rotateWithMap: boolean;
    rotateInShader: boolean;
    alongLine: boolean;
    shaderVariableAnchor: boolean;
    heightAnchorGround: boolean;
    hasHalo: boolean;
    isGlyphOverlap: boolean;
    pitchedScale: number;
    symbolFadeChange: number;
    translation: [number, number];
    /** 2x2 column-major matrix [m00, m01, m10, m11] */
    labelPlaneMat2: [number, number, number, number];
    /** 2x2 column-major matrix [m00, m01, m10, m11] */
    coordMat2: [number, number, number, number];
    fillColorUniform: [number, number, number, number];
    haloColorUniform: [number, number, number, number];
    opacityUniform: number;
    haloWidthUniform: number;
    haloBlurUniform: number;
    fillColorT: number;
    haloColorT: number;
    opacityT: number;
    haloWidthT: number;
    haloBlurT: number;
    pickId: number;
};

export type SymbolEngineFrameResult = {
    items: SymbolBucketRenderItem[];
    placementRevision: number;
    dynamicChanged: boolean;
    needsRepaint: boolean;
};

const URL_TOKEN_REGEX = /%7B([^{}%]+)%7D/gi;

function resolveURLPreservingTokens(url: string, base: string): string {
    try {
        return new URL(url, base).href.replace(URL_TOKEN_REGEX, '{$1}');
    } catch {
        return url;
    }
}

function scaleTextSizeValue(value: any, scale: number): any {
    if (scale === 1) return value;
    if (value == null) return 16 * scale;
    if (typeof value === 'number') return value * scale;
    if (Array.isArray(value)) return ['*', scale, value];
    if (typeof value === 'object' && Array.isArray(value.stops)) {
        return {
            ...value,
            stops: value.stops.map((stop: any) =>
                Array.isArray(stop) && typeof stop[1] === 'number'
                    ? [stop[0], stop[1] * scale]
                    : stop
            )
        };
    }
    return value;
}

export function normalizeSymbolStyle(
    styleInput: StyleSpecification,
    options: {
        symbolMode?: 'text' | 'full';
        baseURL?: string;
        customFontScale?: number;
        pitchAlignment?: SymbolEngineAlignment;
        rotationAlignment?: SymbolEngineAlignment;
    } = {}
): StyleSpecification {
    if (!styleInput || styleInput.version !== 8 || !Array.isArray(styleInput.layers)) {
        throw new Error('[SymbolEngine] Style must be a version 8 MapLibre StyleSpecification');
    }
    const base = options.baseURL;
    const scale = options.customFontScale ?? 1;
    const dereferenced = derefLayers(styleInput.layers as any);
    const usedSources = new Set<string>();
    const symbolLayers: any[] = [];

    for (const rawLayer of dereferenced) {
        if (rawLayer.type !== 'symbol') continue;
        const rawLayout = rawLayer.layout ?? {};
        if (rawLayout.visibility === 'none') continue;
        const full = options.symbolMode === 'full';
        if (rawLayout['text-field'] === undefined && !(full && rawLayout['icon-image'] !== undefined)) continue;

        const layout: Record<string, any> = {};
        for (const [k, v] of Object.entries(rawLayout)) {
            if (!full && (k.startsWith('icon-') || k === 'text-optional')) continue;
            layout[k] = v;
        }
        if (options.pitchAlignment && options.pitchAlignment !== 'auto') {
            layout['text-pitch-alignment'] = options.pitchAlignment;
        }
        if (options.rotationAlignment && options.rotationAlignment !== 'auto') {
            layout['text-rotation-alignment'] = options.rotationAlignment;
        }
        if (scale !== 1) {
            layout['text-size'] = scaleTextSizeValue(layout['text-size'], scale);
        }

        const paint: Record<string, any> = {};
        for (const [k, v] of Object.entries(rawLayer.paint ?? {})) {
            if (!full && k.startsWith('icon-')) continue;
            paint[k] = v;
        }

        const sourceId = (rawLayer as any).source;
        if (sourceId) usedSources.add(sourceId);
        symbolLayers.push({
            ...rawLayer,
            layout,
            paint
        });
    }

    const sources: Record<string, any> = {};
    for (const id of usedSources) {
        const src = styleInput.sources?.[id];
        if (!src) continue;
        const copy: any = {...src};
        if (base) {
            if (typeof copy.url === 'string') {
                copy.url = resolveURLPreservingTokens(copy.url, base);
            }
            if (Array.isArray(copy.tiles)) {
                copy.tiles = copy.tiles.map((u: string) => resolveURLPreservingTokens(u, base));
            }
            if (typeof copy.data === 'string') {
                copy.data = resolveURLPreservingTokens(copy.data, base);
            }
        }
        sources[id] = copy;
    }

    const normalized: any = {
        version: 8,
        sources,
        layers: symbolLayers
    };
    if (options.symbolMode === 'full' && styleInput.sprite) {
        const resolve = (url: string) => base ? resolveURLPreservingTokens(url, base) : url;
        normalized.sprite = typeof styleInput.sprite === 'string' ? resolve(styleInput.sprite)
            : styleInput.sprite.map(entry => ({...entry, url: resolve(entry.url)}));
    }
    if (typeof styleInput.glyphs === 'string') {
        normalized.glyphs = base ? resolveURLPreservingTokens(styleInput.glyphs, base) : styleInput.glyphs;
    }
    if ((styleInput as any)['font-faces']) {
        normalized['font-faces'] = (styleInput as any)['font-faces'];
    }
    if (styleInput.state) {
        normalized.state = styleInput.state;
    }
    return normalized as StyleSpecification;
}

/**
 * Computes WGS84 ECEF position from canonical tile coordinates + elevation in meters.
 */
export function tileCoordsToECEF(
    canonical: CanonicalTileID,
    wrap: number,
    x: number,
    y: number,
    elevation: number = 0
): [number, number, number] {
    const n = Math.pow(2, canonical.z);
    const wx = (canonical.x + x / EXTENT) / n + wrap;
    const wy = (canonical.y + y / EXTENT) / n;
    const lon = (wx * 2.0 - 1.0) * Math.PI;
    const psi = Math.PI * (1.0 - 2.0 * wy);
    const ePsi = Math.exp(psi);
    const sinLat = (ePsi - 1.0 / ePsi) / (ePsi + 1.0 / ePsi);
    const cosLat = Math.sqrt(Math.max(0.0, 1.0 - sinLat * sinLat));
    const N = WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinLat * sinLat);
    const Nh = N + elevation;
    const sinLon = Math.sin(lon);
    const cosLon = Math.cos(lon);
    return [
        Nh * cosLat * cosLon,
        Nh * cosLat * sinLon,
        (N * (1.0 - WGS84_E2) + elevation) * sinLat
    ];
}

const sharedMercatorHelper = new MercatorTransform().worldCoordinateHelper;

/**
 * Implements the subset of ITransform/IReadonlyTransform needed by MapLibre's
 * PauseablePlacement, Placement, CollisionIndex, CrossTileSymbolIndex, and updateLineLabels
 * against an external Cesium 3D globe/terrain camera.
 */
export class CesiumSymbolTransform implements ITransform {
    tileSize: number = 512;
    width: number = 1;
    height: number = 1;
    zoom: number = 0;
    tileZoom: number = 0;
    scale: number = 1;
    worldSize: number = 512;
    center: LngLat = new LngLat(0, 0);
    bearingInRadians: number = 0;
    pitchInRadians: number = 0;
    rollInRadians: number = 0;
    fovInRadians: number = 0.6435011087932844;
    cameraToCenterDistance: number = 500;
    metersPerPixel: number = 1;
    isOrthographic: boolean = false;
    elevation: number = 0;
    minElevationForCurrentTile: number = 0;
    minZoom: number = 0;
    maxZoom: number = 24;
    minPitch: number = 0;
    maxPitch: number = 85;
    lngRange: [number, number] = [-180, 180];
    latRange: [number, number] = [-MAX_MERCATOR_LAT, MAX_MERCATOR_LAT];
    padding: EdgeInsets = new EdgeInsets();
    unmodified: boolean = false;
    renderWorldCopies: boolean = false;
    nearZ: number = 0.1;
    farZ: number = 1e8;
    autoCalculateNearFarZ: boolean = false;
    constrainOverride: TransformConstrainFunction = null as any;
    worldCoordinateHelper: WorldCoordinateHelper = {
        ...sharedMercatorHelper,
        wraps: false
    };

    modelViewProjectionMatrix: mat4 = new Float64Array(16) as unknown as mat4;
    projectionMatrix: mat4 = new Float64Array(16) as unknown as mat4;
    inverseProjectionMatrix: mat4 = new Float64Array(16) as unknown as mat4;
    pixelsToClipSpaceMatrix: mat4 = new Float64Array(16) as unknown as mat4;
    clipSpaceToPixelsMatrix: mat4 = new Float64Array(16) as unknown as mat4;
    pixelsToGLUnits: [number, number] = [2, -2];
    centerOffset: Point = new Point(0, 0);
    rotationMatrix: mat2 = mat2.create();
    camPosECEF: [number, number, number] = [0, 0, WGS84_A * 2];
    camDirECEF: [number, number, number] = [0, 0, -1];

    constructor() {
        mat4.identity(this.modelViewProjectionMatrix);
        mat4.identity(this.projectionMatrix);
        mat4.identity(this.inverseProjectionMatrix);
        this._recomputeScreenMatrices();
    }

    get bearing(): number { return this.bearingInRadians * 180 / Math.PI; }
    get pitch(): number { return this.pitchInRadians * 180 / Math.PI; }
    get roll(): number { return this.rollInRadians * 180 / Math.PI; }
    get fov(): number { return this.fovInRadians * 180 / Math.PI; }
    get size(): Point { return new Point(this.width, this.height); }
    get centerPoint(): Point { return new Point(this.width * 0.5, this.height * 0.5); }
    get pixelsPerMeter(): number { return 1 / Math.max(1e-6, this.metersPerPixel); }
    get cameraPosition(): [number, number, number] { return [...this.camPosECEF]; }

    private _recomputeScreenMatrices(): void {
        const w = Math.max(1, this.width);
        const h = Math.max(1, this.height);
        this.pixelsToGLUnits = [2 / w, -2 / h];

        const c2p = this.clipSpaceToPixelsMatrix as unknown as Float64Array;
        mat4.identity(c2p);
        mat4.scale(c2p, c2p, [w / 2, -h / 2, 1]);
        mat4.translate(c2p, c2p, [1, -1, 0]);

        const p2c = this.pixelsToClipSpaceMatrix as unknown as Float64Array;
        mat4.identity(p2c);
        mat4.scale(p2c, p2c, [1, -1, 1]);
        mat4.translate(p2c, p2c, [-1, -1, 0]);
        mat4.scale(p2c, p2c, [2 / w, 2 / h, 1]);

        mat2.identity(this.rotationMatrix);
        mat2.rotate(this.rotationMatrix, this.rotationMatrix, -this.bearingInRadians);
    }

    updateFromViewState(view: ExternalSymbolViewState): void {
        const w = Math.max(1, view.width);
        const h = Math.max(1, view.height);
        const sizeChanged = this.width !== w || this.height !== h;
        this.width = w;
        this.height = h;
        this.zoom = clamp(view.zoom, 0, 24);
        this.tileZoom = Math.floor(this.zoom);
        this.scale = Math.pow(2, this.zoom);
        this.worldSize = this.tileSize * this.scale;
        this.center = new LngLat(view.centerLng, clamp(view.centerLat, -MAX_MERCATOR_LAT, MAX_MERCATOR_LAT));
        this.bearingInRadians = view.bearingInRadians;
        this.pitchInRadians = view.pitchInRadians;
        this.rollInRadians = view.rollInRadians;
        this.fovInRadians = view.fovInRadians;
        this.cameraToCenterDistance = Math.max(1, view.cameraToCenterDistance);
        this.metersPerPixel = Math.max(1e-6, view.metersPerPixel);
        this.isOrthographic = view.isOrthographic === true;

        const mvp = this.modelViewProjectionMatrix as unknown as Float64Array;
        for (let i = 0; i < 16; i++) mvp[i] = view.viewProjMatrixF64[i];
        this.camPosECEF[0] = view.camPosECEF[0];
        this.camPosECEF[1] = view.camPosECEF[1];
        this.camPosECEF[2] = view.camPosECEF[2];
        this.camDirECEF[0] = view.camDirECEF[0];
        this.camDirECEF[1] = view.camDirECEF[1];
        this.camDirECEF[2] = view.camDirECEF[2];

        if (sizeChanged) {
            this._recomputeScreenMatrices();
        } else {
            mat2.identity(this.rotationMatrix);
            mat2.rotate(this.rotationMatrix, this.rotationMatrix, -this.bearingInRadians);
        }
    }

    clone(): ITransform {
        const copy = new CesiumSymbolTransform();
        copy.width = this.width;
        copy.height = this.height;
        copy.zoom = this.zoom;
        copy.tileZoom = this.tileZoom;
        copy.scale = this.scale;
        copy.worldSize = this.worldSize;
        copy.center = new LngLat(this.center.lng, this.center.lat);
        copy.bearingInRadians = this.bearingInRadians;
        copy.pitchInRadians = this.pitchInRadians;
        copy.rollInRadians = this.rollInRadians;
        copy.fovInRadians = this.fovInRadians;
        copy.cameraToCenterDistance = this.cameraToCenterDistance;
        copy.metersPerPixel = this.metersPerPixel;
        copy.isOrthographic = this.isOrthographic;
        (copy.modelViewProjectionMatrix as unknown as Float64Array).set(this.modelViewProjectionMatrix as unknown as Float64Array);
        copy.camPosECEF = [...this.camPosECEF];
        copy.camDirECEF = [...this.camDirECEF];
        copy._recomputeScreenMatrices();
        return copy;
    }

    apply(that: IReadonlyTransform): void {
        if (that instanceof CesiumSymbolTransform) {
            this.width = that.width;
            this.height = that.height;
            this.zoom = that.zoom;
            this.tileZoom = that.tileZoom;
            this.scale = that.scale;
            this.worldSize = that.worldSize;
            this.center = new LngLat(that.center.lng, that.center.lat);
            this.bearingInRadians = that.bearingInRadians;
            this.pitchInRadians = that.pitchInRadians;
            this.rollInRadians = that.rollInRadians;
            this.fovInRadians = that.fovInRadians;
            this.cameraToCenterDistance = that.cameraToCenterDistance;
            this.metersPerPixel = that.metersPerPixel;
            this.isOrthographic = that.isOrthographic;
            (this.modelViewProjectionMatrix as unknown as Float64Array).set(that.modelViewProjectionMatrix as unknown as Float64Array);
            this.camPosECEF = [...that.camPosECEF];
            this.camDirECEF = [...that.camDirECEF];
            this._recomputeScreenMatrices();
        }
    }

    getFastPathSimpleProjectionMatrix(): mat4 {
        return undefined as unknown as mat4;
    }

    getCircleRadiusCorrection(): number {
        return Math.max(0.01, Math.cos(this.center.lat * Math.PI / 180));
    }

    getPitchedTextCorrection(textAnchorX: number, textAnchorY: number, tileID: UnwrappedTileID): number {
        const n = Math.pow(2, tileID.canonical.z);
        const wy = (tileID.canonical.y + textAnchorY / EXTENT) / n;
        const psi = Math.PI * (1.0 - 2.0 * wy);
        const coshPsi = 0.5 * (Math.exp(psi) + Math.exp(-psi));
        return this.getCircleRadiusCorrection() * coshPsi;
    }

    getPixelScale(): number {
        return 1 / this.getCircleRadiusCorrection();
    }

    projectTileCoordinates(x: number, y: number, unwrappedTileID: UnwrappedTileID, elevation: number = 0): PointProjection {
        const [px, py, pz] = tileCoordsToECEF(unwrappedTileID.canonical, unwrappedTileID.wrap, x, y, elevation);
        const dx = px - this.camPosECEF[0];
        const dy = py - this.camPosECEF[1];
        const dz = pz - this.camPosECEF[2];

        const m = this.modelViewProjectionMatrix as unknown as Float64Array;
        const cx = m[0] * dx + m[4] * dy + m[8] * dz + m[12];
        const cy = m[1] * dx + m[5] * dy + m[9] * dz + m[13];
        const cw = m[3] * dx + m[7] * dy + m[11] * dz + m[15];

        let signedDistanceFromCamera: number;
        let ndcX: number;
        let ndcY: number;

        if (this.isOrthographic) {
            const forward = dx * this.camDirECEF[0] + dy * this.camDirECEF[1] + dz * this.camDirECEF[2];
            signedDistanceFromCamera = forward > 0 ? this.cameraToCenterDistance : -this.cameraToCenterDistance;
            const invW = Math.abs(cw) > 1e-6 ? 1 / cw : 1;
            ndcX = cx * invW;
            ndcY = cy * invW;
        } else {
            signedDistanceFromCamera = cw / this.metersPerPixel;
            if (cw > 1e-3) {
                ndcX = cx / cw;
                ndcY = cy / cw;
            } else {
                ndcX = -2;
                ndcY = -2;
            }
        }

        // Ellipsoid horizon culling in scaled unit-sphere space (matching WeSymbolWebGPU)
        const ex = this.camPosECEF[0] * ONE_OVER_WGS84_A;
        const ey = this.camPosECEF[1] * ONE_OVER_WGS84_A;
        const ez = this.camPosECEF[2] * ONE_OVER_WGS84_C;
        const horizonSq = ex * ex + ey * ey + ez * ez - 1.0;
        let isOccluded = false;
        if (horizonSq > 0.0) {
            const sx = px * ONE_OVER_WGS84_A;
            const sy = py * ONE_OVER_WGS84_A;
            const sz = pz * ONE_OVER_WGS84_C;
            const tx = sx - ex;
            const ty = sy - ey;
            const tz = sz - ez;
            const towardCenter = -(tx * ex + ty * ey + tz * ez);
            if (towardCenter > horizonSq + 1e-5 && towardCenter * towardCenter > horizonSq * (tx * tx + ty * ty + tz * tz)) {
                isOccluded = true;
            }
        }

        return {
            point: new Point(ndcX, ndcY),
            signedDistanceFromCamera,
            isOccluded
        };
    }

    // Minimal stubs to satisfy ITransform interface
    setMinZoom(): void {}
    setMaxZoom(): void {}
    setMinPitch(): void {}
    setMaxPitch(): void {}
    setRenderWorldCopies(): void {}
    setBearing(): void {}
    setPitch(): void {}
    setRoll(): void {}
    setFov(): void {}
    setZoom(): void {}
    setCenter(): void {}
    setElevation(): void {}
    setMinElevationForCurrentTile(): void {}
    setPadding(): void {}
    overrideNearFarZ(): void {}
    clearNearFarZOverride(): void {}
    resize(): void {}
    interpolatePadding(): void {}
    recalculateZoomAndCenter(): void {}
    setLocationAtPoint(): void {}
    setMaxBounds(): void {}
    setConstrainOverride(): void {}
    populateCache(): void {}
    setTransitionState(): void {}
    isPaddingEqual(): boolean { return true; }
    getVisibleUnwrappedCoordinates(tileID: CanonicalTileID): UnwrappedTileID[] { return [new UnwrappedTileID(0, tileID)]; }
    getCameraFrustum(): Frustum { return null as any; }
    getClippingPlane(): vec4 | null { return null; }
    getCoveringTilesDetailsProvider(): any { return null; }
    locationToScreenPoint(): Point { return new Point(0, 0); }
    screenPointToLocation(): LngLat { return this.center; }
    screenPointToLocationAtElevation(): LngLat { return this.center; }
    screenPointToMercatorCoordinate(): MercatorCoordinate { return new MercatorCoordinate(0.5, 0.5, 0); }
    screenTerrainPointToMercatorCoordinate(): MercatorCoordinate | null { return null; }
    getBounds(): LngLatBounds { return new LngLatBounds([-180, -85, 180, 85]); }
    getMaxBounds(): LngLatBounds | null { return null; }
    getCameraToTileDistance(): number { return this.cameraToCenterDistance; }
    calculateFogMatrix(): mat4 { return mat4.create(); }
    calculatePosMatrix(): mat4 { return mat4.create(); }
    getProjectionData(): any { return {}; }
    isLocationOccluded(): boolean { return false; }
    transformLightDirection(dir: any): any { return dir; }
    getRayDirectionFromPixel(): any { return [0, 0, -1]; }
    getMatrixForModel(): mat4 { return mat4.create(); }
    calculateCameraOptionsFromTo(): any { return {}; }
    getCameraPosition(): LngLat { return this.center; }
    getCameraAltitude(): number { return 0; }
    maxPitchScaleFactor(): number { return 1; }
    getZoomAdjustment(): number { return 0; }
    anyCornerOffEdge(): boolean { return false; }
    isHorizonVisible(): boolean { return false; }
    getShaderVariantName(): string { return 'mercator'; }
    getProjectionUniforms(): any { return {}; }
}

type ManagedTile = Tile & {
    loadedPromise?: Promise<void>;
    _isDud?: boolean;
};

class SymbolSourceCache extends Evented {
    id: string;
    style: SymbolStyle;
    map: any;
    _source: Source;
    _tilesInUse: Record<string, ManagedTile> = {};
    _tileCache: TileCache;
    _renderableIds: string[] = [];
    used = false;
    private _onChange: () => void;

    constructor(id: string, sourceSpec: any, dispatcher: Dispatcher, onChange: () => void, maxCache: number) {
        super();
        this.id = id;
        this._onChange = onChange;
        this._source = createSource(id, sourceSpec, dispatcher, this);
        this._tileCache = new TileCache(maxCache, (tile) => {
            this._source.unloadTile?.(tile);
        });
    }

    getSource<T extends Source = Source>(): T {
        return this._source as T;
    }

    onAdd(map: any): void {
        this.map = map;
        this._source.onAdd?.(map);
    }

    onRemove(map: any): void {
        for (const key of Object.keys(this._tilesInUse)) {
            const tile = this._tilesInUse[key];
            delete this._tilesInUse[key];
            this._source.abortTile?.(tile);
            this._source.unloadTile?.(tile);
        }
        this._renderableIds = [];
        this._tileCache.reset();
        this._source.onRemove?.(map);
    }

    loaded(): boolean {
        return Boolean(this._source.loaded?.());
    }

    hasTransition(): boolean {
        return false;
    }

    serialize(): any {
        return this._source.serialize();
    }

    syncVisibleDisplayTiles(coords: ExternalSymbolTileCoord[], fadeDuration: number): {pending: number} {
        const idealMap = new Map<string, OverscaledTileID>();
        const minzoom = this._source.minzoom ?? 0;
        const maxzoom = this._source.maxzoom ?? 22;

        for (const c of coords) {
            if (!Number.isInteger(c.z) || !Number.isInteger(c.x) || !Number.isInteger(c.y)) continue;
            if (c.z < minzoom) continue;
            const overscaledZ = Math.min(22, c.z);
            const canonicalZ = Math.min(overscaledZ, maxzoom);
            const shift = overscaledZ - canonicalZ;
            const tileID = new OverscaledTileID(overscaledZ, 0, canonicalZ, c.x >>> shift, c.y >>> shift);
            if (this._source.hasTile && !this._source.hasTile(tileID)) continue;
            idealMap.set(tileID.key, tileID);
        }

        const retain = new Set<string>();
        const renderable: ManagedTile[] = [];
        let pending = 0;

        for (const [key, tileID] of idealMap) {
            let tile = this._tilesInUse[key] ?? (this._tileCache.getAndRemove(tileID) as ManagedTile | null);
            if (!tile) {
                tile = new Tile(tileID, 512 * tileID.overscaleFactor()) as ManagedTile;
                this._tilesInUse[key] = tile;
            } else {
                this._tilesInUse[key] = tile;
                tile.clearSymbolFadeHold();
            }
            retain.add(key);

            if (!tile.loadedPromise) {
                tile.loadedPromise = Promise.resolve(this._source.loadTile(tile)).then(() => {
                    if (this._tilesInUse[key] === tile || this._tileCache.has(tileID)) {
                        tile.state = 'loaded';
                        this._onChange();
                    }
                }).catch(() => {
                    tile._isDud = true;
                    tile.state = 'errored';
                });
            }

            if (tile.hasData()) {
                renderable.push(tile);
            } else {
                if (tile.state === 'loading') pending++;
                // Fallback to loaded children or nearest loaded parent so labels never blink out
                let foundChild = false;
                for (const existing of Object.values(this._tilesInUse)) {
                    if (existing.hasData() && existing.tileID.isChildOf(tileID)) {
                        retain.add(existing.tileID.key);
                        existing.clearSymbolFadeHold();
                        if (!renderable.includes(existing)) renderable.push(existing);
                        foundChild = true;
                    }
                }
                if (!foundChild) {
                    for (let pz = tileID.overscaledZ - 1; pz >= minzoom; pz--) {
                        const parentID = tileID.scaledTo(pz);
                        const parent = this._tilesInUse[parentID.key] ?? (this._tileCache.getAndRemove(parentID) as ManagedTile | null);
                        if (parent?.hasData()) {
                            this._tilesInUse[parentID.key] = parent;
                            parent.clearSymbolFadeHold();
                            retain.add(parentID.key);
                            if (!renderable.includes(parent)) renderable.push(parent);
                            break;
                        }
                    }
                }
            }
        }

        for (const [key, tile] of Object.entries(this._tilesInUse)) {
            if (retain.has(key)) continue;
            if (!tile.hasData()) {
                delete this._tilesInUse[key];
                this._source.abortTile?.(tile);
                this._source.unloadTile?.(tile);
                continue;
            }
            if (!tile.hasSymbolBuckets || fadeDuration <= 0) {
                tile.clearSymbolFadeHold();
                delete this._tilesInUse[key];
                this._tileCache.add(tile.tileID, tile, undefined);
                continue;
            }
            if (!tile.holdingForSymbolFade()) {
                tile.setSymbolHoldDuration(fadeDuration);
                renderable.push(tile);
            } else if (tile.symbolFadeFinished()) {
                tile.clearSymbolFadeHold();
                delete this._tilesInUse[key];
                this._tileCache.add(tile.tileID, tile, undefined);
            } else {
                renderable.push(tile);
            }
        }

        renderable.sort((a, b) => (b.tileID.overscaledZ - a.tileID.overscaledZ) || (a.tileID.isLessThan(b.tileID) ? -1 : 1));
        this._renderableIds = renderable.map((t) => t.tileID.key);
        return {pending};
    }

    getRenderableIds(): string[] {
        return this._renderableIds;
    }

    getVisibleCoordinates(): OverscaledTileID[] {
        return this._renderableIds
            .map((id) => this._tilesInUse[id]?.tileID)
            .filter((id): id is OverscaledTileID => Boolean(id));
    }

    getTile(tileID: OverscaledTileID): ManagedTile | undefined {
        return this._tilesInUse[tileID.key];
    }

    getTileByID(id: OverscaledTileID | string): ManagedTile | undefined {
        return typeof id === 'string' ? this._tilesInUse[id] : this.getTile(id);
    }

    releaseSymbolFadeTiles(): void {
        for (const [key, tile] of Object.entries(this._tilesInUse)) {
            if (tile.holdingForSymbolFade()) {
                tile.clearSymbolFadeHold();
                delete this._tilesInUse[key];
                this._tileCache.add(tile.tileID, tile, undefined);
            }
        }
    }

    reload(): void {
        for (const tile of Object.values(this._tilesInUse)) {
            if (!tile._isDud) {
                tile.loadedPromise = Promise.resolve(this._source.loadTile(tile)).then(() => {
                    tile.state = 'loaded';
                    this._onChange();
                }).catch(() => {});
            }
        }
        this._tileCache.reset();
    }

    reloadTilesForDependencies(): void {
        this.reload();
    }

    clearTiles(): void {
        for (const [key, tile] of Object.entries(this._tilesInUse)) {
            delete this._tilesInUse[key];
            this._source.abortTile?.(tile);
            this._source.unloadTile?.(tile);
        }
        this._renderableIds = [];
        this._tileCache.reset();
    }

    pause(): void {}
    resume(): void {}
    setDependencies(): void {}
    setRasterFadeDuration(): void {}
}

class SymbolStyle extends Style {
    loadedPromise: Promise<void>;
    private _onChange: () => void;
    private _maxCache: number;

    constructor(style: StyleSpecification, map: any, options: {localIdeographFontFamily?: string | false; onChange: () => void; maxCache: number}) {
        super(map, {localIdeographFontFamily: options.localIdeographFontFamily});
        this._onChange = options.onChange;
        this._maxCache = options.maxCache;
        this.loadedPromise = new Promise<void>((resolve, reject) => {
            const check = () => {
                if (!this._loaded) return;
                const managers = Object.values(this.tileManagers);
                if (managers.some((source) => !source.loaded())) return;
                resolve();
            };
            this.on('style.load', check);
            this.on('data', (event: any) => {
                if (event?.dataType === 'source') {
                    check();
                    this._onChange();
                }
            });
            this.once('error', (event: any) => reject(event?.error ?? event));
        });
        this.loadJSON(style, {validate: false});
    }

    addSource(id: string, source: any = {}): void {
        this._checkLoaded();
        if (this.tileManagers[id]) throw new Error(`Source "${id}" already exists.`);
        const sourceCache = new SymbolSourceCache(id, source, this.dispatcher, this._onChange, this._maxCache);
        sourceCache.style = this;
        sourceCache.setEventedParent(this, () => ({
            isSourceLoaded: sourceCache.loaded(),
            source: sourceCache.serialize(),
            sourceId: id
        }));
        sourceCache.onAdd(this.map);
        this.tileManagers[id] = sourceCache as any;
        this._changed = true;
    }
}

function unpremultiplyAndPackColor(premulR: number, premulG: number, premulB: number, alpha: number): [number, number] {
    const aByte = clamp(Math.round(alpha * 255), 0, 255);
    if (aByte === 0 || alpha <= 0) return [0, 0];
    const rByte = clamp(Math.round((premulR / alpha) * 255), 0, 255);
    const gByte = clamp(Math.round((premulG / alpha) * 255), 0, 255);
    const bByte = clamp(Math.round((premulB / alpha) * 255), 0, 255);
    return [256 * rByte + gByte, 256 * bByte + aByte];
}

function unpremultiplyPackedPair(f0: number, f1: number): [number, number] {
    const p0 = Math.floor(f0);
    const p1 = Math.floor(f1);
    const pr = Math.floor(p0 / 256) / 255;
    const pg = (p0 - Math.floor(p0 / 256) * 256) / 255;
    const pb = Math.floor(p1 / 256) / 255;
    const pa = (p1 - Math.floor(p1 / 256) * 256) / 255;
    return unpremultiplyAndPackColor(pr, pg, pb, pa);
}

function extractColorChannel(binder: any, quadCount: number): ExtractedPaintChannel {
    if (!binder || !binder.paintVertexArray) return {mode: 0};
    const src = binder.paintVertexArray.float32 as Float32Array;
    if (binder.paintVertexAttributes?.[0]?.components === 4) {
        const out = new Float32Array(quadCount * 4);
        for (let q = 0; q < quadCount; q++) {
            const s = q * 16; // 4 vertices * 4 floats
            const [m0, m1] = unpremultiplyPackedPair(src[s], src[s + 1]);
            const [x0, x1] = unpremultiplyPackedPair(src[s + 2], src[s + 3]);
            const o = q * 4;
            out[o] = m0; out[o + 1] = m1; out[o + 2] = x0; out[o + 3] = x1;
        }
        return {mode: 2, values: out};
    }
    const out = new Float32Array(quadCount * 2);
    for (let q = 0; q < quadCount; q++) {
        const s = q * 8; // 4 vertices * 2 floats
        const [v0, v1] = unpremultiplyPackedPair(src[s], src[s + 1]);
        const o = q * 2;
        out[o] = v0; out[o + 1] = v1;
    }
    return {mode: 1, values: out};
}

function extractNumberChannel(binder: any, quadCount: number): ExtractedPaintChannel {
    if (!binder || !binder.paintVertexArray) return {mode: 0};
    const src = binder.paintVertexArray.float32 as Float32Array;
    if (binder.paintVertexAttributes?.[0]?.components === 2) {
        const out = new Float32Array(quadCount * 2);
        for (let q = 0; q < quadCount; q++) {
            const s = q * 8; // 4 vertices * 2 floats
            const o = q * 2;
            out[o] = src[s]; out[o + 1] = src[s + 1];
        }
        return {mode: 2, values: out};
    }
    const out = new Float32Array(quadCount);
    for (let q = 0; q < quadCount; q++) {
        out[q] = src[q * 4]; // 4 vertices * 1 float
    }
    return {mode: 1, values: out};
}

function extractBucketData(bucket: SymbolBucket, layerId: string, kind: 'icon' | 'text'): ExtractedSymbolBucket {
    const layoutArr = bucket[kind].layoutVertexArray;
    const quadCount = (layoutArr.length / 4) | 0;
    const int16 = layoutArr.int16;
    const uint16 = layoutArr.uint16;
    const float32 = layoutArr.float32;

    const sdf = kind === 'icon' ? new Uint8Array(quadCount) : undefined;
    const iconFit = kind === 'icon' ? new Float32Array(quadCount * 6) : undefined;
    const layout = new Float32Array(quadCount * 12);
    const texCoords = new Uint16Array(quadCount * 4);
    const sizeMode = (kind === 'icon' ? bucket.iconSizeData : bucket.textSizeData).kind;
    const hasSizeAttr = sizeMode === 'source' || sizeMode === 'composite';
    const sizeAttrs = hasSizeAttr ? new Float32Array(quadCount * 2) : undefined;

    for (let q = 0; q < quadCount; q++) {
        const v0 = q * 4;
        const o2_0 = v0 * 14;
        const o2_1 = (v0 + 1) * 14;
        const o2_2 = (v0 + 2) * 14;
        const o2_3 = (v0 + 3) * 14;
        const o4_0 = v0 * 7;

        const lo = q * 12;
        layout[lo] = int16[o2_0];
        layout[lo + 1] = int16[o2_0 + 1];
        layout[lo + 2] = int16[o2_0 + 2] / 32;
        layout[lo + 3] = int16[o2_0 + 3] / 32;
        layout[lo + 4] = int16[o2_1 + 2] / 32;
        layout[lo + 5] = int16[o2_1 + 3] / 32;
        layout[lo + 6] = int16[o2_2 + 2] / 32;
        layout[lo + 7] = int16[o2_2 + 3] / 32;
        layout[lo + 8] = int16[o2_3 + 2] / 32;
        layout[lo + 9] = int16[o2_3 + 3] / 32;
        layout[lo + 10] = float32[o4_0 + 6];
        if (iconFit) {
            const fit = q * 6;
            iconFit[fit] = int16[o2_0 + 8] / 16;
            iconFit[fit + 1] = int16[o2_0 + 9] / 16;
            iconFit[fit + 2] = int16[o2_3 + 8] / 16;
            iconFit[fit + 3] = int16[o2_3 + 9] / 16;
            iconFit[fit + 4] = int16[o2_0 + 10] / 256;
            iconFit[fit + 5] = int16[o2_0 + 11] / 256;
        }
        if (sdf) sdf[q] = uint16[o2_0 + 6] & 1;
        layout[lo + 11] = (uint16[o2_0 + 6] >> 1); // a_size_min (1/128 px)

        const to = q * 4;
        texCoords[to] = uint16[o2_0 + 4];
        texCoords[to + 1] = uint16[o2_0 + 5];
        texCoords[to + 2] = uint16[o2_3 + 4];
        texCoords[to + 3] = uint16[o2_3 + 5];

        if (sizeAttrs) {
            sizeAttrs[q * 2] = (uint16[o2_0 + 6] >> 1) / 128;
            sizeAttrs[q * 2 + 1] = uint16[o2_0 + 7] / 128;
        }
    }

    const binders = bucket[kind].programConfigurations.get(layerId)?.binders ?? {};
    return {
        quadCount,
        sdf,
        iconFit,
        layout,
        texCoords,
        sizeAttrs,
        fillColor: extractColorChannel(binders[`${kind}-color`], quadCount),
        haloColor: extractColorChannel(binders[`${kind}-halo-color`], quadCount),
        opacity: extractNumberChannel(binders[`${kind}-opacity`], quadCount),
        haloWidth: extractNumberChannel(binders[`${kind}-halo-width`], quadCount),
        haloBlur: extractNumberChannel(binders[`${kind}-halo-blur`], quadCount)
    };
}

function getBinderCompositeT(binder: any, zoom: number): number {
    if (!binder || binder.paintVertexAttributes?.[0]?.components === undefined) return 0;
    const isComposite = binder.paintVertexAttributes[0].components === (binder.type === 'color' ? 4 : 2);
    if (!isComposite || !binder.expression) return 0;
    const currentZoom = binder.useIntegerZoom ? Math.floor(zoom) : zoom;
    return clamp(binder.expression.interpolationFactor(currentZoom, binder.zoom, binder.zoom + 1), 0, 1);
}

function toStraightColor(color: any): [number, number, number, number] {
    const a = Number(color?.a ?? 0);
    if (!(a > 0)) return [0, 0, 0, 0];
    return [
        clamp(Number(color.r ?? 0) / a, 0, 1),
        clamp(Number(color.g ?? 0) / a, 0, 1),
        clamp(Number(color.b ?? 0) / a, 0, 1),
        clamp(a, 0, 1)
    ];
}

function calculateVariableRenderShift(
    anchor: TextAnchor,
    width: number,
    height: number,
    textOffset: [number, number],
    textBoxScale: number,
    renderTextSize: number
): Point {
    const {horizontalAlign, verticalAlign} = getAnchorAlignment(anchor);
    const shiftX = -(horizontalAlign - 0.5) * width;
    const shiftY = -(verticalAlign - 0.5) * height;
    return new Point(
        (shiftX / textBoxScale + textOffset[0]) * renderTextSize,
        (shiftY / textBoxScale + textOffset[1]) * renderTextSize
    );
}

function getShiftedAnchor(
    projectedAnchorPoint: Point,
    projectionContext: SymbolProjectionContext,
    rotateWithMap: boolean,
    shift: Point,
    transformAngle: number,
    pitchedTextShiftCorrection: number
): Point {
    const translatedAnchor = projectionContext.tileAnchorPoint.add(new Point(projectionContext.translation[0], projectionContext.translation[1]));
    if (projectionContext.pitchWithMap) {
        let adjustedShift = shift.mult(pitchedTextShiftCorrection);
        if (!rotateWithMap) {
            adjustedShift = adjustedShift.rotate(-transformAngle);
        }
        const tileAnchorShifted = translatedAnchor.add(adjustedShift);
        return projectWithMatrix(
            tileAnchorShifted.x,
            tileAnchorShifted.y,
            projectionContext.pitchedLabelPlaneMatrix,
            elevationAt(projectionContext, tileAnchorShifted.x, tileAnchorShifted.y)
        ).point;
    } else if (rotateWithMap) {
        const projectedAnchorRight = projectTileCoordinatesToLabelPlane(
            projectionContext.tileAnchorPoint.x + 1,
            projectionContext.tileAnchorPoint.y,
            projectionContext
        );
        const east = projectedAnchorRight.point.sub(projectedAnchorPoint);
        const angle = Math.atan(east.y / east.x) + (east.x < 0 ? Math.PI : 0);
        return projectedAnchorPoint.add(shift.rotate(angle));
    } else {
        return projectedAnchorPoint.add(shift);
    }
}

function updateVariableAnchorsForTextBucket(
    bucket: SymbolBucket,
    rotateWithMap: boolean,
    pitchWithMap: boolean,
    variableOffsets: {[_ in CrossTileID]: VariableOffset},
    transform: IReadonlyTransform,
    pitchedLabelPlaneMatrix: mat4,
    tileScale: number,
    size: {uSizeT: number; uSize: number},
    translation: [number, number],
    unwrappedTileID: UnwrappedTileID,
    getElevation: GetElevation | undefined,
    heightAnchorGround: boolean
): void {
    const placedSymbols = bucket.text.placedSymbolArray;
    const dynamicTextLayoutVertexArray = bucket.text.dynamicLayoutVertexArray;
    dynamicTextLayoutVertexArray.clear();

    for (let s = 0; s < placedSymbols.length; s++) {
        const symbol = placedSymbols.get(s);
        const skipOrientation = bucket.allowVerticalPlacement && !symbol.placedOrientation;
        const variableOffset = (!symbol.hidden && symbol.crossTileID && !skipOrientation) ? variableOffsets[symbol.crossTileID] : null;
        if (!variableOffset) {
            hideGlyphs(symbol.numGlyphs, dynamicTextLayoutVertexArray);
        } else {
            const tileAnchor = new Point(symbol.anchorX, symbol.anchorY);
            const projectionContext: SymbolProjectionContext = {
                getElevation,
                heightOffset: symbol.heightOffset,
                heightAnchorGround,
                width: transform.width,
                height: transform.height,
                pitchedLabelPlaneMatrix,
                lineVertexArray: null as any,
                pitchWithMap,
                transform,
                projectionCache: null as any,
                tileAnchorPoint: tileAnchor,
                translation,
                unwrappedTileID
            };
            const projectedAnchor = pitchWithMap
                ? projectTileCoordinatesToClipSpace(tileAnchor.x, tileAnchor.y, projectionContext)
                : projectTileCoordinatesToLabelPlane(tileAnchor.x, tileAnchor.y, projectionContext);
            const perspectiveRatio = getPerspectiveRatio(transform.cameraToCenterDistance, projectedAnchor.signedDistanceFromCamera);
            let renderTextSize = evaluateSizeForFeature(bucket.textSizeData, size, symbol) * perspectiveRatio / 24;
            if (pitchWithMap) {
                renderTextSize *= bucket.tilePixelRatio / tileScale;
            }
            const {width, height, anchor, textOffset, textBoxScale} = variableOffset;
            const shift = calculateVariableRenderShift(anchor, width, height, textOffset, textBoxScale, renderTextSize);
            const pitchedTextCorrection = transform.getPitchedTextCorrection(tileAnchor.x + translation[0], tileAnchor.y + translation[1], unwrappedTileID);
            const shiftedAnchor = getShiftedAnchor(projectedAnchor.point, projectionContext, rotateWithMap, shift, -transform.bearingInRadians, pitchedTextCorrection);
            const angle = (bucket.allowVerticalPlacement && symbol.placedOrientation === WritingMode.vertical) ? Math.PI / 2 : 0;
            for (let g = 0; g < symbol.numGlyphs; g++) {
                addDynamicAttributes(dynamicTextLayoutVertexArray, shiftedAnchor, angle);
            }
        }
    }
}

/**
 * Headless, 100% WebGL-free MapLibre symbol engine.
 * Drives MapLibre's worker tile pipeline, SymbolBucket shaping/atlas, CrossTileSymbolIndex,
 * Placement/CollisionIndex, and line/variable-anchor projection against an external Cesium camera.
 */
export class SymbolEngine {
    static readonly supportsFullSymbols = true;
    readonly transform: CesiumSymbolTransform = new CesiumSymbolTransform();
    readonly readyPromise: Promise<void>;
    private _style!: SymbolStyle;
    private _requestManager: RequestManager;
    private _options: SymbolEngineOptions;
    private _abortController = new AbortController();
    private _disposed = false;
    private _ready = false;
    private _fadeDuration: number;
    private _crossSourceCollisions: boolean;
    private _placementRevision = 0;
    private _lastPlacementObj: any;
    private _lastEye = new Float64Array(3);
    private _lastViewMatrix = new Float64Array(16);
    private _lastViewZoom = NaN;
    private _lastViewPlacementRev = -1;
    private _extractedBuckets = new WeakMap<object, ExtractedSymbolBucket>();
    private _pickIds = new WeakMap<SymbolBucket, number>();
    private _nextPickId = 1;
    private _pendingTiles = 0;
    private _visibleCoords: ExternalSymbolTileCoord[] = [];
    private _currentElevation?: (tileID: OverscaledTileID, x: number, y: number) => number;

    constructor(options: SymbolEngineOptions) {
        this._options = options;
        this._fadeDuration = Math.max(0, options.fadeDuration ?? 300);
        this._crossSourceCollisions = options.crossSourceCollisions !== false;
        this._requestManager = new RequestManager(options.transformRequest);
        this.readyPromise = this._init();
    }

    get ready(): boolean { return this._ready; }
    get disposed(): boolean { return this._disposed; }

    private _notifyChange(): void {
        if (!this._disposed) this._options.onChange?.();
    }

    private async _init(): Promise<void> {
        let rawStyle: StyleSpecification;
        let baseURL = this._options.styleBaseURL;
        if (typeof this._options.style === 'string') {
            const href = typeof window !== 'undefined' ? window.location.href : 'http://localhost/';
            const resolved = new URL(this._options.style, baseURL ?? href).href;
            baseURL = resolved;
            const req = await this._requestManager.transformRequest(resolved, ResourceType.Style);
            const res = await getJSON<StyleSpecification>(req, this._abortController);
            rawStyle = res.data;
        } else {
            rawStyle = this._options.style;
            if (!baseURL && typeof window !== 'undefined') baseURL = window.location.href;
        }

        if (this._disposed) return;

        const normalized = normalizeSymbolStyle(rawStyle, {
            baseURL,
            symbolMode: this._options.symbolMode,
            customFontScale: this._options.customFontScale,
            pitchAlignment: this._options.pitchAlignment,
            rotationAlignment: this._options.rotationAlignment
        });

        const mapId = ++nextEngineMapId;
        const engine = this;
        const mapStub: any = {
            _requestManager: this._requestManager,
            _ownerWindow: typeof window !== 'undefined' ? window : globalThis,
            _refreshExpiredTiles: false,
            _missingStyleImageResolver: null,
            _container: typeof document !== 'undefined' ? document.documentElement : undefined,
            showCollisionBoxes: false,
            _camera: {transform: this.transform},
            getPixelRatio: () => 1,
            _getMapId: () => mapId,
            getTerrain: () => mapStub.terrain,
            setTerrain: () => {},
            migrateProjection: () => {},
            triggerRepaint: () => engine._notifyChange(),
            get terrain() {
                if (!engine._currentElevation) return undefined;
                const fn = engine._currentElevation;
                return {
                    getElevation: (tileID: OverscaledTileID, x: number, y: number) => fn(tileID, x, y)
                };
            }
        };

        this._style = new SymbolStyle(normalized, mapStub, {
            localIdeographFontFamily: this._options.localIdeographFontFamily ?? 'sans-serif',
            onChange: () => this._notifyChange(),
            maxCache: Math.max(16, this._options.maxCachedTilesPerSource ?? 128)
        });
        mapStub.style = this._style;

        await this._style.loadedPromise;
        if (this._disposed) return;
        this._ready = true;
        this._notifyChange();
    }

    getMetadata(): {attributions: string[]; minzoom: number; maxzoom: number} {
        if (!this._style) return {attributions: [], minzoom: 0, maxzoom: 22};
        const attributions = new Set<string>();
        let minzoom = 22;
        let maxzoom = 0;
        for (const tm of Object.values(this._style.tileManagers)) {
            const src = tm.getSource();
            if (src.attribution) attributions.add(src.attribution);
            if (typeof src.minzoom === 'number') minzoom = Math.min(minzoom, src.minzoom);
            if (typeof src.maxzoom === 'number') maxzoom = Math.max(maxzoom, src.maxzoom);
        }
        return {
            attributions: [...attributions],
            minzoom: minzoom <= maxzoom ? minzoom : 0,
            maxzoom: maxzoom >= minzoom ? maxzoom : 22
        };
    }

    syncVisibleTiles(coords: ExternalSymbolTileCoord[]): void {
        this._visibleCoords = coords;

    }

    updateFrame(
        view: ExternalSymbolViewState,
        getElevation?: (tileID: OverscaledTileID, x: number, y: number) => number,
        forceFullPlacement: boolean = false
    ): SymbolEngineFrameResult {
        if (!this._ready || this._disposed) {
            return {items: [], placementRevision: this._placementRevision, dynamicChanged: false, needsRepaint: false};
        }

        this._currentElevation = getElevation;
        this.transform.updateFromViewState(view);

        // Keep source caches synced when called directly without separate syncVisibleTiles call
        let pending = 0;
        for (const tm of Object.values(this._style.tileManagers)) {
            pending += (tm as unknown as SymbolSourceCache).syncVisibleDisplayTiles(this._visibleCoords, this._fadeDuration).pending;
        }
        this._pendingTiles = pending;

        const currentTime = now();
        const zoom = this.transform.zoom;
        this._style.zoomHistory.update(zoom, currentTime);

        const params = new EvaluationParameters(zoom, {
            now: currentTime,
            fadeDuration: this._fadeDuration,
            zoomHistory: this._style.zoomHistory,
            transition: this._style.getTransition()
        });
        this._style.update(params);

        const prevPlacement = this._style.placement;
        const placementDirty = this._style._updatePlacement(
            this.transform,
            false,
            this._fadeDuration,
            this._crossSourceCollisions,
            forceFullPlacement
        );
        if (this._style.placement !== prevPlacement) {
            this._placementRevision++;
            this._lastPlacementObj = this._style.placement;
        }
        if (!placementDirty) {
            this._style._releaseSymbolFadeTiles();
        }

        let viewChanged = forceFullPlacement || view.camPosECEF.some((n, i) => n !== this._lastEye[i]) || zoom !== this._lastViewZoom || this._placementRevision !== this._lastViewPlacementRev;
        if (!viewChanged) {
            for (let i = 0; i < 16; i++) {
                if (view.viewProjMatrixF64[i] !== this._lastViewMatrix[i]) {
                    viewChanged = true;
                    break;
                }
            }
        }
        if (viewChanged) {
            this._lastEye.set(view.camPosECEF);
            for (let i = 0; i < 16; i++) this._lastViewMatrix[i] = view.viewProjMatrixF64[i];
            this._lastViewZoom = zoom;
            this._lastViewPlacementRev = this._placementRevision;
        }

        const symbolFadeChange = this._style.placement?.symbolFadeChange(currentTime) ?? 1;
        const variableOffsets = this._style.placement?.variableOffsets ?? {};
        const pitchedTextRescaling = this.transform.getCircleRadiusCorrection();

        const items: SymbolBucketRenderItem[] = [];
        let dynamicChanged = false;
        const order = (this._style as any)._order as string[];
        const layers = (this._style as any)._layers as Record<string, SymbolStyleLayer>;

        for (let layerOrder = 0; layerOrder < order.length; layerOrder++) {
            const layerID = order[layerOrder];
            const layer = layers[layerID];
            if (!layer || layer.type !== 'symbol' || layer.isHidden(zoom)) continue;

            const tileManager = this._style.tileManagers[layer.source] as unknown as SymbolSourceCache | undefined;
            if (!tileManager) continue;
            const coords = tileManager.getVisibleCoordinates();
            if (!coords.length) continue;

            const channels = this._options.symbolMode === 'full' ? (['icon', 'text'] as const) : (['text'] as const);
            for (const kind of channels) {
                const opacityProp = layer.paint.get(`${kind}-opacity`);
                if (opacityProp.constantOr(1) === 0) continue;

                const rotationAlignment = layer.layout.get(`${kind}-rotation-alignment`);
                const pitchAlignment = layer.layout.get(`${kind}-pitch-alignment`);
                const keepUpright = layer.layout.get(`${kind}-keep-upright`);
                const translate = layer.paint.get(`${kind}-translate`);
                const translateAnchor = layer.paint.get(`${kind}-translate-anchor`);
                const hasVariablePlacement = layer._unevaluatedLayout.hasValue('text-variable-anchor')
                    || layer._unevaluatedLayout.hasValue('text-variable-anchor-offset');
                const heightAnchorGround = layer.layout.get('symbol-height-anchor') === 'ground';
                const rotateWithMap = rotationAlignment === 'map';
                const pitchWithMap = pitchAlignment === 'map';
                const alongLine = rotationAlignment !== 'viewport' && layer.layout.get('symbol-placement') !== 'point';
                const rotateInShader = rotateWithMap && !pitchWithMap && !alongLine;

                const haloWidthProp = layer.paint.get(`${kind}-halo-width`);
                const hasHalo = haloWidthProp.constantOr(1) !== 0;
                const hasSortKey = !layer.layout.get('symbol-sort-key').isConstant();
                const haloWidthConst = haloWidthProp.constantOr(null as any) ?? Infinity;
                const isGlyphOverlap = (layer.layout.get('text-letter-spacing').constantOr(0) as number) * 24 < 0 || haloWidthConst > 1;

                const fillColorUniform = toStraightColor(layer.paint.get(`${kind}-color`).constantOr(undefined));
                const haloColorUniform = toStraightColor(layer.paint.get(`${kind}-halo-color`).constantOr(undefined));
                const opacityUniform = Number(opacityProp.constantOr(1));
                const haloWidthUniform = Number(haloWidthProp.constantOr(0));
                const haloBlurUniform = Number(layer.paint.get(`${kind}-halo-blur`).constantOr(0));

                for (const coord of coords) {
                    const tile = tileManager.getTile(coord);
                    const atlas = kind === 'icon' ? tile?.imageAtlas?.image : tile?.glyphAtlasImage;
                    if (!atlas) continue;
                    const bucket = tile.getBucket(layer) as SymbolBucket | undefined;
                    if (!bucket || !bucket[kind]?.segments.get().length || !bucket[kind].hasVisibleVertices) continue;

                    // Grouped style layers share geometry but have separate data-driven paint arrays.
                    const paintConfig = bucket[kind].programConfigurations.get(layer.id);
                    const extractionKey = paintConfig ?? bucket[kind];
                    let extracted = this._extractedBuckets.get(extractionKey);
                    if (!extracted) {
                        extracted = extractBucketData(bucket, layer.id, kind);
                        this._extractedBuckets.set(extractionKey, extracted);
                    }
                    if (extracted.quadCount === 0) continue;

                    let pickId = this._pickIds.get(bucket);
                    if (!pickId) {
                        pickId = this._nextPickId++;
                        this._pickIds.set(bucket, pickId);
                    }

                    const s = pixelsToTileUnits(tile, 1, zoom);
                    const pitchedLabelPlaneMatrix = getPitchedLabelPlaneMatrix(rotateWithMap, this.transform, s);
                    const glCoordMatrix = getGlCoordMatrix(pitchWithMap, rotateWithMap, this.transform, s);
                    const translation = translatePosition(this.transform, tile, translate, translateAnchor);
                    const sizeEval = evaluateSizeForZoom((kind === 'icon' ? bucket.iconSizeData : bucket.textSizeData), zoom);

                    if (viewChanged) {
                        if (kind === 'text' && hasVariablePlacement && bucket.hasTextData()) {
                            const tileScale = Math.pow(2, zoom - tile.tileID.overscaledZ);
                            const elevFn = getElevation ? (x: number, y: number) => getElevation(coord, x, y) : undefined;
                            updateVariableAnchorsForTextBucket(
                                bucket,
                                rotateWithMap,
                                pitchWithMap,
                                variableOffsets,
                                this.transform,
                                pitchedLabelPlaneMatrix,
                                tileScale,
                                sizeEval,
                                translation,
                                coord.toUnwrapped(),
                                elevFn,
                                heightAnchorGround
                            );
                            dynamicChanged = true;
                        }
                        if (alongLine) {
                            const pitchedLabelPlaneMatrixInverse = mat4.create();
                            fastInvertTransformMat4(pitchedLabelPlaneMatrixInverse, pitchedLabelPlaneMatrix);
                            const elevFn = getElevation ? (x: number, y: number) => getElevation(coord, x, y) : undefined;
                            const rotateToLine = rotationAlignment === 'map';
                            updateLineLabels(
                                bucket,
                                null as any,
                                this.transform,
                                kind === 'text',
                                pitchedLabelPlaneMatrix,
                                pitchedLabelPlaneMatrixInverse,
                                pitchWithMap,
                                keepUpright,
                                rotateToLine,
                                coord.toUnwrapped(),
                                translation,
                                elevFn
                            );
                            dynamicChanged = true;
                        }
                    }

                    const binders = paintConfig?.binders ?? {};
                    const lp = pitchedLabelPlaneMatrix;
                    const cm = glCoordMatrix;
                    const segments = bucket[kind].segments.get();

                    items.push({
                        layerId: layer.id,
                        layerOrder,
                        tileID: coord,
                        kind,
                        tileUid: kind === 'icon' ? -tile.uid - 1 : tile.uid,
                        glyphAtlasImage: atlas,
                        bucket,
                        extracted,
                        segments,
                        hasSortKey: hasSortKey && bucket.canOverlap,
                        sortFeaturesByY: bucket.sortFeaturesByY && bucket.canOverlap && segments.length === 1,
                        sizeKind: (kind === 'icon' ? bucket.iconSizeData : bucket.textSizeData).kind,
                        uSize: sizeEval.uSize,
                        uSizeT: sizeEval.uSizeT,
                        pitchWithMap,
                        rotateWithMap,
                        rotateInShader,
                        alongLine,
                        shaderVariableAnchor: hasVariablePlacement && kind === 'text',
                        heightAnchorGround,
                        hasHalo,
                        isGlyphOverlap,
                        pitchedScale: pitchedTextRescaling,
                        symbolFadeChange,
                        translation,
                        labelPlaneMat2: [lp[0], lp[1], lp[4], lp[5]],
                        coordMat2: [cm[0], cm[1], cm[4], cm[5]],
                        fillColorUniform,
                        haloColorUniform,
                        opacityUniform,
                        haloWidthUniform,
                        haloBlurUniform,
                        fillColorT: getBinderCompositeT(binders[`${kind}-color`], zoom),
                        haloColorT: getBinderCompositeT(binders[`${kind}-halo-color`], zoom),
                        opacityT: getBinderCompositeT(binders[`${kind}-opacity`], zoom),
                        haloWidthT: getBinderCompositeT(binders[`${kind}-halo-width`], zoom),
                        haloBlurT: getBinderCompositeT(binders[`${kind}-halo-blur`], zoom),
                        pickId
                    });
                }
            }
        }

        return {
            items,
            placementRevision: this._placementRevision,
            dynamicChanged,
            needsRepaint: placementDirty || this._pendingTiles > 0 || (this._style.placement?.hasTransitions(currentTime) ?? false)
        };
    }

    destroy(): void {
        if (this._disposed) return;
        this._disposed = true;
        this._ready = false;
        this._abortController.abort();
        this._style?._remove(true);
    }
}

export default SymbolEngine;
