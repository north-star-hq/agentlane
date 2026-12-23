import type { DeviceBackend, DeviceSpec, Platform } from '../devices/backend.ts';
import { TEMPLATE_KIND } from '../devices/template.ts';
import { messageOf } from '../driver/errors.ts';
import { HOUR_MS } from '../registry/config.ts';
import { formatAge } from '../registry/format.ts';
import { UsageError } from '../registry/refusal.ts';
import type { Registry } from '../registry/registry.ts';
import type { TemplateRow } from '../registry/templates.ts';
import { discardTemplate, TEMPLATE_PAUSE_MS, TEMPLATE_RETRY_MS } from '../registry/templates.ts';

/** How long the sweep leaves an unused template that this Mac's lanes could still use before it looks at it again. */
const LOOK_AGAIN_MS = 24 * HOUR_MS;

export interface TemplateOutcome {
  /** Null when it failed before it had a name. */
  name: string | null;
  kind: 'made' | 'failed' | 'given-up';
  detail: string;
}

type Say = (line: string) => void;

function described(spec: DeviceSpec): string {
  return `${spec.deviceTypeName}, ${spec.runtimeName}`;
}

/** Deletes what the ended makers of templates left, whether or not the pool has room for another. */
function clearInterrupted(devices: Partial<Record<Platform, DeviceBackend>>, registry: Registry, say: Say): void {
  for (const { name, platform, maker } of registry.interruptedTemplates()) {
    const backend = devices[platform];
    if (!backend || name === null) continue;
    try {
      discardTemplate(backend, name);
      registry.endInterrupted(name);
      say(`deleted what was left of template ${name}, whose maker (pid ${String(maker?.pid ?? 'unknown')}) has ended`);
    } catch (error) {
      say(`PROBLEM: could not delete what was left of template ${name}: ${messageOf(error)}`);
    }
  }
}

/** Whether no claim here can copy a template: another version's, or one of builds this Mac no longer has. */
function isForeign(backend: DeviceBackend, template: TemplateRow): boolean {
  if (template.kind !== TEMPLATE_KIND) return true;
  const { deviceType, runtime, build } = template.spec;
  try {
    const now = backend.resolveSpec({ deviceType, runtime }).build;
    return now !== undefined && now !== build;
  } catch (error) {
    return error instanceof UsageError;
  }
}

/**
 * Deletes the devices left by templates that were given up or replaced, and the templates no lane here can use and
 * nothing has used for a week. A template of another version that is in use is that version's to keep.
 */
function clearStale(devices: Partial<Record<Platform, DeviceBackend>>, registry: Registry, say: Say): void {
  for (const template of registry.staleTemplates()) {
    const { name, platform, spec, clearAt } = template;
    const backend = devices[platform];
    if (!backend) continue;
    try {
      if (clearAt !== null && name !== null) {
        discardTemplate(backend, name);
        registry.forgetLeftovers(name);
        say(`deleted what was left of template ${name}`);
      } else if (template.state === 'ready' && !isForeign(backend, template)) {
        registry.putOffTemplate(template, LOOK_AGAIN_MS);
      } else if (registry.forgetStale(template) && name !== null) {
        discardTemplate(backend, name);
        say(`deleted template ${name} (${described(spec)}), which no lane here can use and nothing has used for a week`);
      }
    } catch (error) {
      registry.putOffLeftovers(template, TEMPLATE_PAUSE_MS);
      say(`PROBLEM: could not delete template ${name ?? ''}: ${messageOf(error)}`);
    }
  }
}

async function make(backend: DeviceBackend, registry: Registry, due: TemplateRow, say: Say): Promise<TemplateOutcome | null> {
  if (!backend.templates) return null;
  let name: string | null = null;
  try {
    const spec = backend.resolveSpec({ deviceType: due.spec.deviceType, runtime: due.spec.runtime });
    if (spec.build === undefined) throw new Error("the version of Xcode's simulator software could not be read");
    if (due.name !== null) discardTemplate(backend, due.name);
    const taken = registry.takeTemplate(due, spec);
    if (taken === null) return null;
    name = taken;
    const made = await backend.templates.make(taken, spec, {
      goesOn: () => registry.isMaking(taken),
      shutDown: () => {
        registry.leavePlace(taken);
      },
    });
    if (!registry.finishTemplate(made)) throw new Error('it is no longer wanted');
    say(`made template ${taken} (${described(spec)}), which new simulators are copied from`);
    return { name, kind: 'made', detail: described(spec) };
  } catch (error) {
    const problem = messageOf(error);
    if (name === null) {
      if (error instanceof UsageError && due.name === null) {
        registry.forgetWanted(due);
        return null;
      }
      registry.putOffTemplate(due, TEMPLATE_PAUSE_MS, problem);
      say(
        `PROBLEM: could not make a template for ${described(due.spec)}: ${problem}; the next try is in ${formatAge(TEMPLATE_PAUSE_MS)}`,
      );
      return { name, kind: 'failed', detail: problem };
    }
    const wanted = registry.isMaking(name);
    let left = '';
    try {
      discardTemplate(backend, name);
    } catch (leftover) {
      left = `; its devices could not be deleted yet: ${messageOf(leftover)}`;
    }
    if (wanted) registry.failTemplate(name, problem);
    if (left === '') registry.forgetLeftovers(name);
    if (!wanted) {
      say(`gave up making template ${name}: a lane needed its place${left}`);
      return { name, kind: 'given-up', detail: `a lane needed its place${left}` };
    }
    say(`PROBLEM: could not make template ${name}: ${problem}${left}; the next try is in ${formatAge(TEMPLATE_RETRY_MS)}`);
    return { name, kind: 'failed', detail: `${problem}${left}` };
  }
}

/**
 * Cleans up after templates whose maker ended or that nothing uses, then, when it `makes` any, makes those that are due,
 * one after another, each by booting one device for as long as a first boot takes. A lane that starts meanwhile puts the
 * next one off.
 */
export async function tendTemplates(
  devices: Partial<Record<Platform, DeviceBackend>>,
  registry: Registry,
  say: Say,
  makes = true,
): Promise<TemplateOutcome[]> {
  clearInterrupted(devices, registry, say);
  clearStale(devices, registry, say);
  registry.forgetEndedStarts();
  const outcomes: TemplateOutcome[] = [];
  for (const due of makes ? registry.templatesDue() : []) {
    const backend = devices[due.platform];
    const outcome = backend ? await make(backend, registry, due, say) : null;
    if (outcome) outcomes.push(outcome);
  }
  return outcomes;
}
