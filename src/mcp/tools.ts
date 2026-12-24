import fs from 'node:fs';
import path from 'node:path';
import { lookAtBrowser, screenshotBrowser, type BrowserScreenTarget } from '../browser/screen.ts';
import { realBrowserTools, type BrowserTools } from '../browser/tools.ts';
import { callEngine, type EngineTarget } from '../driver/client.ts';
import { browserRow, enterCallerLane, resolveCallerLane } from '../driver/caller.ts';
import { messageOf } from '../driver/errors.ts';
import type { EngineResponse } from '../driver/engine.ts';
import type { LookArgs, RunArgs, ScreenshotArgs } from '../driver/session.ts';
import { CLI, TOOL } from '../name.ts';
import { aimedOn, fromIt, oneCall } from '../printed.ts';
import type { ProcessTable } from '../processes.ts';
import { resolveOwner, type Owner } from '../registry/owner.ts';
import { UsageError } from '../registry/refusal.ts';
import { LaneToucher } from '../registry/touch.ts';
import type { LaneWaker } from '../up/wake.ts';

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
}

const ON = {
  type: 'string',
  description: 'Which phone or browser, by name: ios, android, web. Needed only when the lane has several.',
};

export const TOOLS: ToolDefinition[] = [
  {
    name: 'look',
    description:
      "What's on this session's simulator screen now, one line per element: role, id (testID), label and state. " +
      'Read it before acting and after the screen changes. A nearly empty read (maps, canvases) comes with a screenshot: tap what it shows by point. ' +
      "On a lane that holds a browser and no simulator, or with browser: true, it reads the page in the lane's browser instead: role, ref (what the browser driver's CLI acts on), name and state.",
    inputSchema: {
      type: 'object',
      properties: {
        interactiveOnly: { type: 'boolean', description: 'Only elements you can tap, toggle or type into.' },
        within: { type: 'string', description: "An id or label: show only that element's subtree." },
        depth: { type: 'integer', minimum: 1, description: 'How many levels of elements to show.' },
        bounds: { type: 'boolean', description: "Add each element's bounds in points, [x1,y1][x2,y2]. Simulator only." },
        browser: { type: 'boolean', description: "Read the lane's browser, when the lane holds a simulator as well." },
        on: ON,
      },
      additionalProperties: false,
    },
    annotations: { title: 'Look at the screen', readOnlyHint: true },
  },
  {
    name: 'run',
    description:
      "Run Maestro flow YAML on this session's simulator and get back what changed on screen. " +
      'A failure names the step, its kind, whether it reached the device, the screen now and selectors to try. ' +
      `Passing steps are recorded: '${CLI} record save <file>' writes them as a flow.`,
    inputSchema: {
      type: 'object',
      properties: {
        yaml: {
          type: 'string',
          description:
            'Maestro commands, with or without an `appId:` header and `---`. Without one, appId or the last app used is added.',
        },
        file: { type: 'string', description: "A flow file instead, absolute or relative to the lane's folder." },
        appId: { type: 'string', description: 'The bundle id for YAML without a header.' },
        quick: { type: 'boolean', description: 'Tap without waiting for the screen to settle; for exploring, not for proof.' },
        env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Flow variables, read as ${NAME}.' },
        on: ON,
      },
      additionalProperties: false,
    },
    annotations: { title: 'Run a Maestro flow', readOnlyHint: false },
  },
  {
    name: 'screenshot',
    description:
      "This session's simulator screen as a JPEG, or the lane's browser viewport as a PNG when the lane holds a browser and no simulator, or with browser: true. " +
      '`look` finds elements more cheaply; use this to judge how the screen looks.',
    inputSchema: {
      type: 'object',
      properties: {
        scale: { type: 'number', exclusiveMinimum: 0, maximum: 1, description: 'Shrink the image, e.g. 0.5.' },
        browser: { type: 'boolean', description: "Screenshot the lane's browser, when the lane holds a simulator as well." },
        crop: {
          type: 'object',
          description: 'A region in points, as look prints bounds. Simulator only.',
          properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } },
          required: ['x', 'y', 'width', 'height'],
          additionalProperties: false,
        },
        on: ON,
      },
      additionalProperties: false,
    },
    annotations: { title: 'Screenshot the simulator', readOnlyHint: true },
  },
];

export type ToolContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

export interface ToolContext {
  env: NodeJS.ProcessEnv;
  cwd: string;
  processes: ProcessTable;
  browser?: BrowserTools;
  touchRetryMs?: number;
  /** Brings a parked lane back before a tool call on it runs; without it, a call on a parked lane is refused. */
  wake?: LaneWaker;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bad(problem: string): never {
  throw new UsageError(problem, 'see the tool schema');
}

function optional<T>(
  args: Record<string, unknown>,
  key: string,
  check: (value: unknown) => value is T,
  what: string,
): T | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!check(value)) bad(`${key} must be ${what}`);
  return value;
}

const isString = (value: unknown): value is string => typeof value === 'string';
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function onlyKeys(tool: string, args: Record<string, unknown>): void {
  const properties = TOOLS.find(definition => definition.name === tool)?.inputSchema.properties;
  const known = typeof properties === 'object' && properties !== null ? Object.keys(properties) : [];
  const unknown = Object.keys(args).filter(key => !known.includes(key));
  if (unknown.length > 0) {
    throw new UsageError(
      `${tool} takes ${known.join(', ')}, not ${unknown.join(', ')}`,
      "drop them; the simulator and the browser always come from this session's lane",
    );
  }
}

/** The names a call gives; an empty one counts as none, since some agents fill in every field. */
function namesIn(args: Record<string, unknown>): string[] {
  const on = optional(args, 'on', isString, "a phone's or browser's name");
  return on === undefined || on === '' ? [] : [on];
}

/** How the answer to a call that leaves open which phone or browser it is for says to make it again. */
function again(tool: string, names: readonly string[]): string {
  return `call ${tool} again with ${names.map(name => `on: ${JSON.stringify(name)}`).join(' or ')}`;
}

export function lookArgs(args: Record<string, unknown>): LookArgs {
  onlyKeys('look', args);
  const out: LookArgs = {};
  const interactiveOnly = optional(args, 'interactiveOnly', isBoolean, 'true or false');
  const within = optional(args, 'within', isString, 'a string');
  const depth = optional(args, 'depth', isNumber, 'a number');
  const bounds = optional(args, 'bounds', isBoolean, 'true or false');
  if (interactiveOnly !== undefined) out.interactiveOnly = interactiveOnly;
  if (within !== undefined) out.within = within;
  if (depth !== undefined) {
    if (!Number.isInteger(depth) || depth < 1) bad('depth must be a whole number of at least 1');
    out.depth = depth;
  }
  if (bounds !== undefined) out.bounds = bounds;
  return out;
}

export function runArgs(args: Record<string, unknown>, base: string): RunArgs {
  onlyKeys('run', args);
  const out: RunArgs = {};
  const yaml = optional(args, 'yaml', isString, 'a string');
  const file = optional(args, 'file', isString, 'a string');
  if ((yaml === undefined || yaml.trim() === '') === (file === undefined || file === ''))
    bad('give exactly one of yaml and file');
  if (yaml !== undefined && yaml.trim() !== '') out.yaml = yaml;
  if (file !== undefined && file !== '') out.file = path.resolve(base, file);
  const appId = optional(args, 'appId', isString, 'a bundle id');
  if (appId !== undefined) out.appId = appId;
  const quick = optional(args, 'quick', isBoolean, 'true or false');
  if (quick !== undefined) out.quick = quick;
  const env = args.env;
  if (env !== undefined) {
    if (!isRecord(env) || !Object.values(env).every(isString)) bad('env must map variable names to strings');
    out.env = env as Record<string, string>;
  }
  return out;
}

export function screenshotArgs(args: Record<string, unknown>): ScreenshotArgs {
  onlyKeys('screenshot', args);
  const out: ScreenshotArgs = {};
  const scale = optional(args, 'scale', isNumber, 'a number');
  if (scale !== undefined) {
    if (scale <= 0 || scale > 1) bad('scale must be above 0 and at most 1');
    out.scale = scale;
  }
  const crop = args.crop;
  if (crop !== undefined) {
    if (!isRecord(crop) || !['x', 'y', 'width', 'height'].every(key => isNumber(crop[key])))
      bad('crop needs x, y, width and height');
    const { x, y, width, height } = crop as { x: number; y: number; width: number; height: number };
    if (width <= 0 || height <= 0) bad('crop needs a positive width and height');
    out.crop = { x, y, width, height };
  }
  return out;
}

export function contentOf(response: EngineResponse): ToolResult {
  const content: ToolContent[] = [];
  const text = response.text ?? response.error;
  if (response.image) content.push({ type: 'image', data: response.image.data, mimeType: response.image.mimeType });
  if (text !== undefined && text !== '') content.push({ type: 'text', text });
  return response.ok ? { content } : { content, isError: true };
}

async function browserLook(target: BrowserScreenTarget, args: LookArgs): Promise<ToolResult> {
  if (args.bounds === true) bad("bounds are a simulator's; the lane's browser is read by role, ref and name");
  const page = await lookAtBrowser(target, {
    ...(args.interactiveOnly === undefined ? {} : { interactiveOnly: args.interactiveOnly }),
    ...(args.within === undefined ? {} : { within: args.within }),
    ...(args.depth === undefined ? {} : { depth: args.depth }),
  });
  return { content: [{ type: 'text', text: page.text }] };
}

async function browserScreenshot(target: BrowserScreenTarget, args: ScreenshotArgs): Promise<ToolResult> {
  if (args.scale !== undefined || args.crop !== undefined)
    bad("scale and crop are a simulator's; the lane's browser screenshot is its whole viewport");
  const file = await screenshotBrowser(target);
  return {
    content: [
      { type: 'image', data: fs.readFileSync(file).toString('base64'), mimeType: 'image/png' },
      { type: 'text', text: `Saved to ${file}` },
    ],
  };
}

function errorResult(error: unknown): ToolResult {
  return { content: [{ type: 'text', text: `${aimedOn() ?? TOOL}: ${messageOf(error)}` }], isError: true };
}

/** The answer starting with the name of the phone or browser it came from, ahead of an image too. */
function named({ content, ...rest }: ToolResult): ToolResult {
  const name = aimedOn();
  if (name === null) return { ...rest, content };
  const [first, ...others] = content;
  if (first?.type === 'text') return { ...rest, content: [{ type: 'text', text: fromIt(first.text) }, ...others] };
  return { ...rest, content: [{ type: 'text', text: `${name}:` }, ...content] };
}

/** The MCP tools' handler. It resolves the owner once, and the lane on every call, so a new lane is picked up. */
export function createToolHandler(context: ToolContext): (name: string, args: Record<string, unknown>) => Promise<ToolResult> {
  const { env, cwd, processes } = context;
  let owner: Owner | undefined;
  let toucher: LaneToucher | undefined;
  const answer = async (name: string, args: Record<string, unknown>, say: (line: string) => void): Promise<ToolResult> => {
    owner ??= resolveOwner(env, processes);
    const reads = name === 'look' || name === 'screenshot';
    const asked = reads && optional(args, 'browser', isBoolean, 'true or false') === true;
    const called = resolveCallerLane({
      env,
      cwd,
      processes,
      owner,
      need: !reads ? 'device' : asked ? 'browser' : 'either',
      on: namesIn(args),
      words: { what: name, again: names => again(name, names) },
      counts: true,
    });
    const entered = await enterCallerLane(called, {
      processes,
      wake: context.wake,
      log: line => process.stderr.write(`${TOOL}: ${line}\n`),
      say,
    });
    const { stateDir, lane } = entered;
    const web = browserRow(entered);
    if (web) {
      toucher ??= new LaneToucher({ dir: stateDir, processes }, context.touchRetryMs);
      toucher.touch({ id: lane.id, token: lane.token }, `${name}: browser`);
      const browser: BrowserScreenTarget = {
        tools: context.browser ?? realBrowserTools,
        stateDir,
        lane: web,
        env,
        on: aimedOn(),
      };
      return name === 'look'
        ? await browserLook(browser, lookArgs(args))
        : await browserScreenshot(browser, screenshotArgs(args));
    }
    const target: EngineTarget = { stateDir, lane: entered.screen.row, on: entered.screen.name, env };
    if (name === 'look') return contentOf(await callEngine(target, { op: 'look', args: lookArgs(args) }));
    if (name === 'screenshot') return contentOf(await callEngine(target, { op: 'screenshot', args: screenshotArgs(args) }));
    const label = aimedOn();
    const run = { ...runArgs(args, lane.worktree), ...(label === null ? {} : { label }) };
    return contentOf(await callEngine(target, { op: 'run', args: run }));
  };
  const call = async (name: string, args: Record<string, unknown>): Promise<ToolResult> => {
    const notes: ToolContent[] = [];
    const noted = (result: ToolResult): ToolResult => ({ ...result, content: [...notes, ...result.content] });
    try {
      const result = await answer(name, args, text => notes.push({ type: 'text', text }));
      return named(noted(result));
    } catch (error) {
      const failed = errorResult(error);
      return notes.length > 0 ? named(noted(failed)) : failed;
    }
  };
  return (name, args) => {
    if (TOOLS.some(tool => tool.name === name)) return oneCall(() => call(name, args));
    const known = TOOLS.map(tool => tool.name).join(', ');
    return Promise.resolve({
      content: [{ type: 'text', text: `Unknown tool ${JSON.stringify(name)}; this server has ${known}.` }],
      isError: true,
    });
  };
}
