// Pure wire-shape checks. Graph ownership and batch validation remain in Rust.
export type ProjectContext = { projectId: string; openGeneration: number; graphVersion: number };
export type CharacterActionRule = {
  anchor: { mode: 'feet' | 'center'; offsetX: number; offsetY: number; tolerancePx: number };
  background: { mode: 'transparent' | 'solid'; color: string; tolerance: number };
  grid: { enabled: boolean; columns: number; rows: number; phaseX: number; phaseY: number };
  padding: { top: number; right: number; bottom: number; left: number };
  qc: { anchor: boolean; background: boolean; grid: boolean; size: boolean; minWidth: number; minHeight: number; maxWidth: number; maxHeight: number };
};
export type CanvasNodeData = {
  id: string; type: string; title: string; position: { x: number; y: number };
  width: number; height: number; metadata?: Record<string, unknown>;
};
export type GraphPatch = {
  addNodes?: CanvasNodeData[];
  updateNodes?: { id: string; title?: string; position?: { x: number; y: number }; width?: number; height?: number; metadata?: Record<string, unknown> }[];
  removeNodeIds?: string[];
  addConnections?: { id: string; fromNodeId: string; toNodeId: string }[];
  removeConnectionIds?: string[];
};
export const WORKBENCH_LIMITS = {
  maxNodes: 128, maxConnections: 512, maxTitleLength: 64, maxTextContentLength: 200000,
  maxIdLength: 128, maxCoordinate: 1000000, minNodeSize: 1, maxNodeSize: 100000,
  maxImageBytes: 12 * 1024 * 1024, maxVideoBytes: 32 * 1024 * 1024, maxProjectBytes: 96 * 1024 * 1024,
} as const;
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isPlainObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
type Issue = { code: string; path: string; message: string };
export function checkExactKeys(value: Record<string, unknown>, keys: readonly string[], path: string, issues: Issue[]): void {
  if (Object.keys(value).some(key => !keys.includes(key))) issues.push({ code: 'invalid_field', path, message: 'invalid field' });
}
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/.test(value);
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const number = (value: unknown, low: number, high: number, integer = false): value is number => typeof value === 'number'
  && Number.isFinite(value) && value >= low && value <= high && (!integer || Number.isInteger(value));
export function parseProjectContext(value: unknown): ProjectContext | null {
  return exact(value, ['projectId', 'openGeneration', 'graphVersion']) && id(value.projectId)
    && positive(value.openGeneration) && positive(value.graphVersion) ? value as ProjectContext : null;
}
export function validateCharacterActionRule(value: unknown): Issue[] {
  const invalid = [{ code: 'invalid_rule', path: 'rule', message: 'invalid rule' }];
  if (!exact(value, ['anchor', 'background', 'grid', 'padding', 'qc'])) return invalid;
  const { anchor, background, grid, padding, qc } = value;
  if (!exact(anchor, ['mode', 'offsetX', 'offsetY', 'tolerancePx']) || !['feet', 'center'].includes(String(anchor.mode))
    || !number(anchor.offsetX, -100000, 100000) || !number(anchor.offsetY, -100000, 100000)
    || !number(anchor.tolerancePx, 0, 512)) return invalid;
  if (!exact(background, ['mode', 'color', 'tolerance']) || !['transparent', 'solid'].includes(String(background.mode))
    || typeof background.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(background.color)
    || !number(background.tolerance, 0, 255)) return invalid;
  if (!exact(grid, ['enabled', 'columns', 'rows', 'phaseX', 'phaseY']) || typeof grid.enabled !== 'boolean'
    || !number(grid.columns, 1, 64, true) || !number(grid.rows, 1, 64, true)
    || !number(grid.phaseX, -1, 1) || !number(grid.phaseY, -1, 1)) return invalid;
  if (!exact(padding, ['top', 'right', 'bottom', 'left']) || Object.values(padding).some(value => !number(value, 0, 4096))) return invalid;
  if (!exact(qc, ['anchor', 'background', 'grid', 'size', 'minWidth', 'minHeight', 'maxWidth', 'maxHeight'])
    || ['anchor', 'background', 'grid', 'size'].some(key => typeof qc[key] !== 'boolean')
    || !number(qc.minWidth, 1, 100000, true) || !number(qc.minHeight, 1, 100000, true)
    || !number(qc.maxWidth, qc.minWidth, 100000, true) || !number(qc.maxHeight, qc.minHeight, 100000, true)) return invalid;
  return [];
}
export function validateWorkbenchConnection(value: unknown): Issue[] {
  return exact(value, ['id', 'fromNodeId', 'toNodeId']) && id(value.id) && id(value.fromNodeId)
    && id(value.toNodeId) && value.fromNodeId !== value.toNodeId ? [] : [{ code: 'invalid_connection', path: 'connection', message: 'invalid connection' }];
}
export function validateWorkbenchNode(value: unknown): Issue[] {
  const invalid = [{ code: 'invalid_node', path: 'node', message: 'invalid node' }];
  if (!isPlainObject(value) || !id(value.id) || !['text', 'rule:character-action'].includes(String(value.type))
    || typeof value.title !== 'string' || value.title.length > 64 || /[\u0000-\u001f\u007f]/.test(value.title)
    || !exact(value.position, ['x', 'y']) || !number(value.position.x, -1000000, 1000000)
    || !number(value.position.y, -1000000, 1000000) || !number(value.width, 1, 100000) || !number(value.height, 1, 100000)) return invalid;
  const issues: Issue[] = [];
  checkExactKeys(value, ['id', 'type', 'title', 'position', 'width', 'height', 'metadata'], 'node', issues);
  if (issues.length) return invalid;
  const metadata = value.metadata ?? {};
  if (!isPlainObject(metadata)) return invalid;
  if (value.type === 'rule:character-action') return exact(metadata, ['rule']) ? validateCharacterActionRule(metadata.rule) : invalid;
  checkExactKeys(metadata, ['content', 'fontSize'], 'metadata', issues);
  if (issues.length || (metadata.content !== undefined && (typeof metadata.content !== 'string' || metadata.content.length > 200000))
    || (metadata.fontSize !== undefined && !number(metadata.fontSize, 8, 96, true))) return invalid;
  return [];
}
