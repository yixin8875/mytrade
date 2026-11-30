// 为 CI 生成 TradingView Charting Library 的最小类型占位。
//
// 真实的 public/charting_library/ 是 TradingView 授权文件，不提交到仓库，
// 但 src/chart/tv 下有多个文件以 `import type` 引用它的类型。干净 checkout
// 里没有这份 .d.ts，`tsc --noEmit` 会直接报模块找不到。
//
// 这里只补类型（多数为 any，少数保留结构化签名），不提供运行时实现：
// 源码里对库的引用全是 `import type`，编译后会被擦除，
// vitest / vite build 不需要真实文件。
// 本地开发时真实文件存在，脚本会跳过，不会覆盖授权文件。
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';

const DIR = 'public/charting_library';
const TARGET = `${DIR}/charting_library.d.ts`;

if (existsSync(TARGET)) {
  console.log(`[stub-charting-library] 已存在 ${TARGET}，跳过`);
  process.exit(0);
}

// 与 src 中实际 import 的名字保持一致；新增引用时同步这里。
const TYPES = [
  'ActionId',
  'ActionOptions',
  'ActionsFactory',
  'Bar',
  'ChartPropertiesOverrides',
  'ChartingLibraryWidgetOptions',
  'ContextMenuItem',
  'ContextMenuItemsProcessor',
  'CreateContextMenuParams',
  'CustomIndicator',
  'DatafeedConfiguration',
  'DatafeedErrorCallback',
  'DrawingToolIdentifier',
  'EntityId',
  'HistoryCallback',
  'HistoryMetadata',
  'IActionVariant',
  'IChartWidgetApi',
  'IChartingLibraryWidget',
  'IContext',
  'IDatafeedChartApi',
  'IExternalSaveLoadAdapter',
  'ILineDataSourceApi',
  'ISeparator',
  'IStudyApi',
  'LibrarySymbolInfo',
  'LineToolsAndGroupsLoadRequestContext',
  'LineToolsAndGroupsLoadRequestType',
  'LineToolsAndGroupsState',
  'PeriodParams',
  'PineJS',
  'ResolutionString',
  'ResolveCallback',
  'SearchSymbolsCallback',
  'StudyTemplateData',
  'StudyTemplateMetaInfo',
  'SubscribeBarsCallback',
  'SupportedLineTools',
  'Timezone',
];

// 少数接口必须保留结构，否则调用方传入的回调拿不到上下文类型，
// strict 下的 noImplicitAny 会把 `(params) => …` 判为隐式 any。
// 其余成员用索引签名兜底，避免因为成员不全而误报。
const STRUCTS = {
  IChartWidgetApi: `export interface IChartWidgetApi {
  [key: string]: any;
  subscribe(event: any, callback: (...args: any[]) => void): void;
  getAllStudies(): Array<{ id: any; name: string }>;
  getAllShapes(): Array<{ id: any; name: string }>;
  selection(): {
    allItems(): unknown[];
    isEmpty(): boolean;
    onChanged(): { subscribe(a: any, cb: () => void): void; unsubscribe(...args: any[]): void };
  };
  onIntervalChanged(): {
    subscribe(a: any, cb: (interval: any) => void): void;
    unsubscribe(...args: any[]): void;
  };
  crossHairMoved(): {
    subscribe(a: any, cb: (params: any) => void): void;
    unsubscribe(...args: any[]): void;
  };
}`,
  IChartingLibraryWidget: `export interface IChartingLibraryWidget {
  [key: string]: any;
  subscribe(event: any, callback: (...args: any[]) => void): void;
  chartReady(): Promise<any>;
  activeChart(): IChartWidgetApi;
  save(): Promise<any>;
}`,
  ContextMenuItemsProcessor:
    'export type ContextMenuItemsProcessor = (items: any, actionsFactory: any, params: any) => any;',
  HistoryCallback: 'export type HistoryCallback = (bars: any[], meta: any) => void;',
};

const body = [
  '// 由 scripts/stub-charting-library.mjs 在 CI 中生成，请勿提交。',
  '// 真实库为 TradingView 授权文件，仅在本地存在。',
  ...TYPES.filter((name) => !(name in STRUCTS)).map((name) => `export type ${name} = any;`),
  ...Object.values(STRUCTS),
  '',
].join('\n');

mkdirSync(DIR, { recursive: true });
writeFileSync(TARGET, body, 'utf8');
console.log(`[stub-charting-library] 已生成 ${TYPES.length} 个占位类型：${TARGET}`);
